/**
 * Decodes a base64url string into a Uint8Array.
 * Handles missing padding and rejects invalid characters.
 * @param {string} str The base64url string.
 * @returns {Uint8Array | null} The decoded bytes or null if invalid.
 */
function base64UrlDecode(str) {
  // Replace non-url-safe characters with url-safe ones
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  // Add padding if missing
  while (base64.length % 4) {
    base64 += '=';
  }
  try {
    const binaryString = atob(base64);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes;
  } catch (e) {
    return null; // Malformed base64
  }
}

/**
 * Verifies a GitHub Actions OIDC JWT.
 * @param {string} token The JWT string.
 * @param {object} options Verification options.
 * @param {string | string[]} options.audience Expected audience claim.
 * @param {string} options.repository Expected repository claim.
 * @param {string} options.ref Expected ref claim.
 * @param {string} options.workflowRefPrefix Expected job_workflow_ref prefix.
 * @param {string} options.actor Expected actor claim.
 * @param {object} options.jwks JWKS object {keys:[{kty,kid,n,e,alg,use}]}.
 * @param {number} options.nowSec Current time in seconds since epoch.
 * @returns {Promise<{ok: true, claims: object} | {ok: false, error: string}>} Verification result.
 */
async function verifyGithubOidc(token, { audience, repository, ref, workflowRefPrefix, actor, jwks, nowSec }) {
  if (typeof token !== 'string' || token.length === 0) {
    return { ok: false, error: 'malformed' };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, error: 'malformed' };
  }

  const [headerB64, payloadB64, signatureB64] = parts;

  const decodedHeader = base64UrlDecode(headerB64);
  const decodedPayload = base64UrlDecode(payloadB64);
  const decodedSignature = base64UrlDecode(signatureB64);

  if (!decodedHeader || !decodedPayload || !decodedSignature) {
    return { ok: false, error: 'malformed' };
  }

  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(decodedHeader));
    claims = JSON.parse(new TextDecoder().decode(decodedPayload));
  } catch (e) {
    return { ok: false, error: 'malformed' };
  }

  if (header.alg !== 'RS256') {
    return { ok: false, error: 'bad_alg' };
  }

  const kid = header.kid;
  if (!kid) {
    return { ok: false, error: 'unknown_kid' }; // kid is mandatory for RS256
  }

  const jwk = jwks.keys.find(k => k.kid === kid && k.kty === 'RSA');
  if (!jwk) {
    return { ok: false, error: 'unknown_kid' };
  }

  let publicKey;
  try {
    publicKey = await globalThis.crypto.subtle.importKey(
      'jwk',
      jwk,
      {
        name: 'RSASSA-PKCS1-v1_5',
        hash: 'SHA-256',
      },
      false,
      ['verify']
    );
  } catch (e) {
    return { ok: false, error: 'unknown_kid' }; // JWK malformed or invalid for import
  }

  const dataToVerify = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  let isSignatureValid;
  try {
    isSignatureValid = await globalThis.crypto.subtle.verify(
      { name: 'RSASSA-PKCS1-v1_5' },
      publicKey,
      decodedSignature,
      dataToVerify
    );
  } catch (e) {
    // crypto.subtle.verify can throw on malformed signature, treat as bad_signature
    isSignatureValid = false;
  }

  if (!isSignatureValid) {
    return { ok: false, error: 'bad_signature' };
  }

  // Claims validation
  const iss = claims.iss;
  if (iss !== 'https://token.actions.githubusercontent.com') {
    return { ok: false, error: 'bad_iss' };
  }

  const aud = claims.aud;
  const expectedAudienceArray = Array.isArray(audience) ? audience : [audience];
  const audArr = typeof aud === 'string' ? [aud] : aud;
  if (expectedAudienceArray.length !== 1 || !Array.isArray(audArr) || audArr.length !== 1 || audArr[0] !== expectedAudienceArray[0]) {
      return { ok: false, error: 'bad_aud' };
  }

  const skew = 60; // seconds

  if (typeof claims.exp !== 'number' || claims.exp <= nowSec) {
    return { ok: false, error: 'expired' };
  }

  if (typeof claims.nbf !== 'number' || claims.nbf > nowSec + skew) {
    return { ok: false, error: 'not_yet_valid' };
  }

  if (typeof claims.iat !== 'number' || claims.iat > nowSec + skew) {
    return { ok: false, error: 'not_yet_valid' };
  }

  if (claims.exp - claims.iat > 3600) {
    return { ok: false, error: 'lifetime_too_long' };
  }

  if (claims.repository !== repository) {
    return { ok: false, error: 'bad_repository' };
  }

  if (claims.ref !== ref) {
    return { ok: false, error: 'bad_ref' };
  }

  if (claims.actor !== actor) {
    return { ok: false, error: 'bad_actor' };
  }

  if (typeof claims.job_workflow_ref !== 'string' || !claims.job_workflow_ref.startsWith(workflowRefPrefix)) {
    return { ok: false, error: 'bad_workflow' };
  }

  if (typeof claims.run_id !== 'string' || claims.run_id.length === 0) {
    return { ok: false, error: 'missing_run_id' };
  }

  if (claims.event_name !== 'workflow_dispatch') {
    return { ok: false, error: 'bad_event' };
  }

  return { ok: true, claims };
}

export { verifyGithubOidc };
