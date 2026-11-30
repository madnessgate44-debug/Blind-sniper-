export function formatCleanupLine(cleanup) {
  const gone = Boolean(cleanup && cleanup.gone);
  const attempts = Number(cleanup && cleanup.attempts) || 0;
  const deadlineHit = Boolean(cleanup && cleanup.deadline_hit);
  const rmUnexpected = Array.isArray(cleanup && cleanup.rmUnexpected) ? cleanup.rmUnexpected.length : 0;
  const verifyErrors = Array.isArray(cleanup && cleanup.verifyErrors) ? cleanup.verifyErrors.length : 0;
  const totalMs = Number(cleanup && cleanup.total_ms) || 0;
  return 'SANDBOX_CLEANUP gone=' + gone + ' attempts=' + attempts + ' deadline_hit=' + deadlineHit + ' rm_unexpected=' + rmUnexpected + ' verify_errors=' + verifyErrors + ' total_ms=' + totalMs;
}
