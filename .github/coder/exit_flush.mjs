export function exitAfterFlush(code) {
  process.exitCode = code;
  let stdoutDone = false;
  let stderrDone = false;
  function checkDone() {
    if (stdoutDone && stderrDone) {
      process.exit(code);
    }
  }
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
