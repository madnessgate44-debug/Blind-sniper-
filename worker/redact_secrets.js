export function redactSecrets(str) {
  if (typeof str !== 'string') {
    return '';
  }

  let redactedStr = str;

  redactedStr = redactedStr.replace(/(gh[opsur]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})/g, '[REDACTED]');
  redactedStr = redactedStr.replace(/(A[KS]IA[A-Z0-9]{16})/g, '[REDACTED]');
  redactedStr = redactedStr.replace(/(AIza[a-zA-Z0-9_-]{30,})/g, '[REDACTED]');
  redactedStr = redactedStr.replace(/(sk-[a-zA-Z0-9_-]{20,})/g, '[REDACTED]');
  redactedStr = redactedStr.replace(/(xox[baprs]-[A-Za-z0-9-]{10,})/g, '[REDACTED]');
  redactedStr = redactedStr.replace(/\b(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[REDACTED]');
  redactedStr = redactedStr.replace(
    /(-{5}BEGIN(?:[A-Z\s]+)?PRIVATE KEY-{5}[\s\S]*?-{5}END(?:[A-Z\s]+)?PRIVATE KEY-{5}|-{5}BEGIN(?:[A-Z\s]+)?PRIVATE KEY-{5}[\s\S]*$)/g,
    '[REDACTED]'
  );
  redactedStr = redactedStr.replace(/(\b[Bb]earer\s+)[A-Za-z0-9-._~+/=]{16,}/g, '$1[REDACTED]');
  redactedStr = redactedStr.replace(
    /([a-zA-Z][a-zA-Z0-9+\-.]*:\/\/[^:@/]+):[^@]+(@[^\s\/?#]+)/g,
    '$1:[REDACTED]$2'
  );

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
