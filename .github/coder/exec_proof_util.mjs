export function parseLastJsonLine(stdout) {
  if (typeof stdout !== 'string') {
    throw new Error('No valid JSON found in stdout');
  }
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (
      (line.startsWith('{') && line.endsWith('}')) ||
      (line.startsWith('[') && line.endsWith(']'))
    ) {
      try {
        return JSON.parse(line);
      } catch (e) {
        // continue scanning previous lines
      }
    }
  }
  throw new Error('No valid JSON found in stdout');
}

export function ensureContainerGone(name, dockerExec, opts = {}) {
  const maxAttempts = typeof opts.maxAttempts === 'number' ? opts.maxAttempts : 20;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : () => {};

  const rmUnexpected = [];
  const verifyErrors = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const rmResult = dockerExec(['rm', '-f', name]);
    if (rmResult.status !== 0) {
      const stderr = typeof rmResult.stderr === 'string' ? rmResult.stderr : '';
      const isExpected =
        /No such container/i.test(stderr) ||
        /is already in progress/i.test(stderr) ||
        /removal of container/i.test(stderr);

      if (!isExpected) {
        if (rmUnexpected.length < 20) {
          rmUnexpected.push({
            attempt,
            status: rmResult.status,
            stderr: stderr.slice(0, 300),
          });
        }
      }
    }

    const psResult = dockerExec([
      'ps',
      '-a',
      '--filter',
      'name=^/' + name + '$',
      '--format',
      '{{.Names}}',
    ]);

    if (psResult.status !== 0) {
      const vErr =
        (psResult.stderr && psResult.stderr.trim()) ||
        'ps failed with status ' + psResult.status;
      if (verifyErrors.length < 20) {
        verifyErrors.push(vErr);
      }
    } else {
      const stdout = typeof psResult.stdout === 'string' ? psResult.stdout : '';
      const names = stdout
        .split(/\r?\n/)
        .map((n) => n.trim())
        .filter((n) => n.length > 0);

      const exactMatch = names.includes(name);
      if (!exactMatch) {
        return {
          gone: true,
          attempts: attempt,
          rmUnexpected,
          verifyErrors,
        };
      }
    }

    if (attempt < maxAttempts) {
      sleep(500);
    }
  }

  return {
    gone: false,
    attempts: maxAttempts,
    rmUnexpected,
    verifyErrors,
  };
}

export function utilSelfTest() {
  const failures = [];

  // (a) parseLastJsonLine tests
  try {
    const obj = parseLastJsonLine('some noise\n{"foo": 123}\nother noise');
    if (!obj || obj.foo !== 123) failures.push('parseLastJsonLine object failed');
  } catch (e) {
    failures.push('parseLastJsonLine object threw unexpectedly: ' + e.message);
  }

  try {
    const arr = parseLastJsonLine('noise\n[1, 2, 3]');
    if (!Array.isArray(arr) || arr.length !== 3) failures.push('parseLastJsonLine array failed');
  } catch (e) {
    failures.push('parseLastJsonLine array threw unexpectedly: ' + e.message);
  }

  try {
    parseLastJsonLine('no json here');
    failures.push('parseLastJsonLine should have thrown on no JSON');
  } catch (e) {
    // expected
  }

  // (b) container gone on first verification
  {
    const res = ensureContainerGone('test-cont', () => ({ status: 0, stdout: '', stderr: '' }), { sleep: () => {} });
    if (!res.gone || res.attempts !== 1 || res.rmUnexpected.length !== 0) {
      failures.push('Test (b) failed');
    }
  }

  // (c) container present for first 3 verifications then gone
  {
    let calls = 0;
    const dockerExec = (args) => {
      if (args[0] === 'rm') {
        calls++;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'ps') {
        if (calls <= 3) {
          return { status: 0, stdout: 'test-cont\n', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const res = ensureContainerGone('test-cont', dockerExec, { sleep: () => {} });
    if (!res.gone || res.attempts !== 4 || calls !== 4) {
      failures.push('Test (c) failed: gone=' + res.gone + ', attempts=' + res.attempts + ', calls=' + calls);
    }
  }

  // (d) container present forever (maxAttempts 5)
  {
    let rmCount = 0;
    const dockerExec = (args) => {
      if (args[0] === 'rm') rmCount++;
      return { status: 0, stdout: 'test-cont\n', stderr: '' };
    };
    const res = ensureContainerGone('test-cont', dockerExec, { maxAttempts: 5, sleep: () => {} });
    if (res.gone !== false || res.attempts !== 5 || rmCount !== 5) {
      failures.push('Test (d) failed');
    }
  }

  // (e) rm returns status 1 with stderr 'permission denied', ps shows absent
  {
    const dockerExec = (args) => {
      if (args[0] === 'rm') {
        return { status: 1, stdout: '', stderr: 'permission denied' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const res = ensureContainerGone('test-cont', dockerExec, { sleep: () => {} });
    if (!res.gone || res.rmUnexpected.length === 0) {
      failures.push('Test (e) failed');
    }
  }

  // (f) rm returns status 1 with No such container, ps shows absent
  {
    const dockerExec = (args) => {
      if (args[0] === 'rm') {
        return { status: 1, stdout: '', stderr: 'Error response from daemon: No such container: x' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const res = ensureContainerGone('test-cont', dockerExec, { sleep: () => {} });
    if (!res.gone || res.rmUnexpected.length !== 0) {
      failures.push('Test (f) failed');
    }
  }

  // (g) ps returns status 1 always
  {
    const dockerExec = (args) => {
      if (args[0] === 'rm') return { status: 0, stdout: '', stderr: '' };
      return { status: 1, stdout: '', stderr: 'daemon error' };
    };
    const res = ensureContainerGone('test-cont', dockerExec, { maxAttempts: 3, sleep: () => {} });
    if (res.gone !== false || res.verifyErrors.length === 0) {
      failures.push('Test (g) failed');
    }
  }

  // (h) ps output contains longer name such as name + '-other' but not exact name
  {
    const dockerExec = (args) => {
      if (args[0] === 'rm') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'ps') return { status: 0, stdout: 'test-cont-other\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const res = ensureContainerGone('test-cont', dockerExec, { sleep: () => {} });
    if (!res.gone || res.attempts !== 1) {
      failures.push('Test (h) failed');
    }
  }

  return failures;
}
