export function exitAfterFlush(code) {
  process.exitCode = code;
  let stdoutDone = false;
  let stderrDone = false;
  function checkDone() {
    if (stdoutDone && stderrDone) {
      process.exit(code);
    }
  }
  // If stdout/stderr flush does not complete within the 10s safety window, the
  // process exits anyway and residual buffered output can be lost; the 10s value
  // is a deliberate cap, not a guarantee of delivery.
  setTimeout(() => {
    process.exit(code);
  }, 10000);
  process.stdout.write('', () => {
    stdoutDone = true;
    checkDone();
  });
  process.stderr.write('', () => {
    stderrDone = true;
    checkDone();
  });
  return undefined;
}
