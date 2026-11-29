import { runSandboxed, enumerateBaseline } from './coder_sandbox.js';

const sandboxImage = process.env.SANDBOX_IMAGE;
if (!sandboxImage || !sandboxImage.trim()) {
  process.exit(2);
}

const manifest = await enumerateBaseline({
  repoDir: process.cwd(),
  backend: 'docker',
  image: sandboxImage,
  timeoutMs: 900000,
});
if (!manifest || !manifest.ok || !Array.isArray(manifest.ids) || manifest.ids.length === 0) {
  process.stdout.write("BASELINE verdict=infra_error error=manifest_enumeration_failed\n");
  process.exit(3);
}
process.stdout.write(`BASELINE manifest_ids=${manifest.ids.length}\n`);
const res = await runSandboxed({
  repoDir: process.cwd(),
  backend: 'docker',
  image: sandboxImage,
  timeoutMs: 900000,
  maxLogBytes: 4000000,
  manifestIds: manifest.ids,
});

const verdict = res?.verdict ?? 'unknown';
const exitCode = res?.exit_code ?? 'unknown';
const testsRan = res?.tests_ran ?? 'unknown';
const attested = res?.attested ?? 'unknown';
const errStr = res?.error ? String(res.error) : 'none';

process.stdout.write(
  `BASELINE verdict=${verdict} exit_code=${exitCode} tests_ran=${testsRan} attested=${attested} error=${errStr}\n`
);

const logText = typeof res?.log === 'string' ? res.log : '';
const logLines = logText.split(/\r?\n/);
if (logLines.length > 0 && logLines[logLines.length - 1] === '') {
  logLines.pop();
}
const last40 = logLines.slice(-40);
for (const line of last40) {
  process.stdout.write(`${line}\n`);
}

const attestLines = logLines.filter((line) => line.startsWith('BS_ATTEST '));
if (attestLines.length !== 1) {
  process.stdout.write('ATTEST_PARSE_FAILED\n');
} else {
  let parsed;
  try {
    parsed = JSON.parse(attestLines[0].slice('BS_ATTEST '.length));
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== 'object') {
    process.stdout.write('ATTEST_PARSE_FAILED\n');
  } else {
    const summary = {
      expected: parsed.expected,
      ok: parsed.ok,
      skipped: parsed.skipped,
      not_a_test: parsed.not_a_test,
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);

    const nonOkIds = [];
    if (Array.isArray(parsed.results)) {
      for (const item of parsed.results) {
        if (item && typeof item === 'object' && item.outcome !== 'ok') {
          nonOkIds.push(item.id);
          if (nonOkIds.length >= 60) {
            break;
          }
        }
      }
    }
    process.stdout.write(`${JSON.stringify(nonOkIds)}\n`);
    const targetOutcomes = new Set(['fail', 'unattested', 'timeout', 'bad_record']);
    const outcomeById = new Map();
    for (const item of parsed.results || []) {
      if (item && item.id && item.outcome !== 'skipped') {
        outcomeById.set(item.id, item.outcome);
      }
    }
    let printedLines = 0;
    const maxTotalLines = 400;
    for (const id of nonOkIds) {
      if (printedLines >= maxTotalLines) break;
      if (!targetOutcomes.has(outcomeById.get(id))) continue;
      const startMarker = `== ${id} ==`;
      const endPrefix = `-- ${id}:`;
      const startIdx = logLines.findIndex((line) => line === startMarker);
      if (startIdx === -1) continue;
      const blockLines = [];
      for (let i = startIdx; i < logLines.length && blockLines.length < 80; i++) {
        const line = logLines[i];
        blockLines.push(line);
        if (i > startIdx && line.startsWith(endPrefix)) {
          break;
        }
      }
      process.stdout.write(`FAILED_TEST_OUTPUT ${id}\n`);
      const annotation = blockLines.slice(0, 60).map((l) => l.slice(0, 200)).join('\n');
      const escaped = annotation.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').slice(0, 3500);
      process.stdout.write(`::error title=FAILED_TEST_OUTPUT::${id}%0A${escaped}\n`);
      printedLines += 1;
      for (const line of blockLines) {
        if (printedLines >= maxTotalLines) break;
        process.stdout.write(`${line.slice(0, 300)}\n`);
        printedLines += 1;
      }
    }
  }
}

{
  let attestationValid = false;
  const attestLines = Array.isArray(logLines) ? logLines.filter((line) => typeof line === 'string' && line.startsWith('BS_ATTEST ')) : [];
  if (attestLines.length === 1) {
    try {
      const parsed = JSON.parse(attestLines[0].slice('BS_ATTEST '.length));
      if (parsed && typeof parsed === 'object' && Number.isInteger(parsed.expected) && parsed.expected === manifest.ids.length) {
        attestationValid = true;
      }
    } catch {
      attestationValid = false;
    }
  }
  if (verdict === 'pass' && attestationValid) {
    process.exitCode = 0;
  } else {
    process.exitCode = 1;
    process.stdout.write("BASELINE_EXPECTATION_MISMATCH\n");
  }
}

