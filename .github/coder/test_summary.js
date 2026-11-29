import fs from 'node:fs';

export function redactSecrets(str) {
  if (typeof str !== 'string') {
    return '';
  }

  let redactedStr = str;

  // GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_ followed by 20+ alphanumerics)
  // GitHub PAT (github_pat_ followed by 20+ word chars)
  redactedStr = redactedStr.replace(/(gh[opsur]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})/g, '[REDACTED]');

  // AWS access key IDs (AKIA or ASIA followed by 16 uppercase alphanumerics)
  redactedStr = redactedStr.replace(/(A[KS]IA[A-Z0-9]{16})/g, '[REDACTED]');

  // Google API keys (AIza followed by 30+ word or dash chars)
  redactedStr = redactedStr.replace(/(AIza[a-zA-Z0-9_-]{30,})/g, '[REDACTED]');

  // OpenAI style keys (sk- followed by 20+ word or dash chars)
  redactedStr = redactedStr.replace(/(sk-[a-zA-Z0-9_-]{20,})/g, '[REDACTED]');

  // Slack tokens (xox[baprs]- followed by 10+ chars of [A-Za-z0-9-])
  redactedStr = redactedStr.replace(/(xox[baprs]-[A-Za-z0-9-]{10,})/g, '[REDACTED]');

  // JWTs (eyJ + base64url chars, a dot, base64url, a dot, base64url)
  // Base64url chars: [A-Za-z0-9_-]
  redactedStr = redactedStr.replace(/\b(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[REDACTED]');

  // PEM private key blocks
  redactedStr = redactedStr.replace(
    /(-{5}BEGIN(?:[A-Z\s]+)?PRIVATE KEY-{5}[\s\S]*?-{5}END(?:[A-Z\s]+)?PRIVATE KEY-{5}|-{5}BEGIN(?:[A-Z\s]+)?PRIVATE KEY-{5}[\s\S]*$)/g,
    '[REDACTED]'
  );

  // HTTP Authorization/Bearer values (Bearer followed by 16+ token chars, case-insensitive)
  redactedStr = redactedStr.replace(/(\b[Bb]earer\s+)[A-Za-z0-9-._~+/=]{16,}/g, '$1[REDACTED]');

  // URL credentials (scheme://user:pass@host: replace the user:pass part)
  redactedStr = redactedStr.replace(
    /([a-zA-Z][a-zA-Z0-9+\-.]*:\/\/[^:@/]+):[^@]+(@[^\s\/?#]+)/g,
    '$1:[REDACTED]$2'
  );

  // Generic assignments rule: keyword anywhere inside identifier
  const genericAssignmentRegex = new RegExp(
    `([A-Za-z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)[A-Za-z0-9_.-]*)(\\s*[:=]\\s*)(\\S{8,})`,
    'gi'
  );
  redactedStr = redactedStr.replace(genericAssignmentRegex, (match, p1, p2, p3) => {
    if (/^\[REDACTED\][.,;:)\]]*$/.test(p3)) {
      return match;
    }
    return `${p1}${p2}[REDACTED]`;
  });

  return redactedStr;
}

export function buildTestSummary({verdict, exitCode, testsRan, attested, log}) {
  const cleanLogTail = (logStr) => {
    if (typeof logStr !== 'string') {
      return '';
    }
    // 1. Remove all control characters except \n and \t
    const cleaned = logStr
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

    // 2. Redact secrets BEFORE slicing
    const redacted = redactSecrets(cleaned);

    // 3. Slice to the last 3000 characters
    return redacted.slice(-3000);
  };

  let finalVerdict = 'infra_error';
  const validVerdicts = ['pass', 'fail', 'timeout', 'no_tests', 'infra_error'];
  if (typeof verdict === 'string' && validVerdicts.includes(verdict)) {
    finalVerdict = verdict;
  }

  const finalExitCode = Number.isInteger(exitCode) ? exitCode : null;

  let finalTestsRan = 0;
  if (typeof testsRan === 'number' && !isNaN(testsRan)) {
    finalTestsRan = Math.max(0, Math.min(100000, Math.floor(testsRan)));
  }

  const finalAttested = Boolean(attested);

  const finalLogTail = cleanLogTail(log);

  return {
    verdict: finalVerdict,
    exit_code: finalExitCode,
    tests_ran: finalTestsRan,
    attested: finalAttested,
    log_tail: finalLogTail,
  };
}

export function readTestSummary(filePath) {
  try {
    const data = fs.readFileSync(filePath, 'utf8');
    const obj = JSON.parse(data);

    const expectedKeys = ['verdict', 'exit_code', 'tests_ran', 'attested', 'log_tail'];
    const actualKeys = Object.keys(obj);
    if (actualKeys.length !== expectedKeys.length || !expectedKeys.every(key => actualKeys.includes(key))) {
      return null;
    }

    const { verdict, exit_code, tests_ran, attested, log_tail } = obj;

    const validVerdicts = ['pass', 'fail', 'timeout', 'no_tests', 'infra_error'];
    if (typeof verdict !== 'string' || !validVerdicts.includes(verdict)) {
      return null;
    }

    if (exit_code !== null && !Number.isInteger(exit_code)) {
      return null;
    }

    if (typeof tests_ran !== 'number' || !Number.isInteger(tests_ran) || tests_ran < 0 || tests_ran > 100000) {
      return null;
    }

    if (typeof attested !== 'boolean') {
      return null;
    }

    if (typeof log_tail !== 'string' || log_tail.length > 3000) {
      return null;
    }

    if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g.test(log_tail)) {
      return null;
    }

    if (redactSecrets(log_tail) !== log_tail) {
      return null;
    }

    return obj;

  } catch (error) {
    return null;
  }
}
