import assert from 'node:assert/strict';

export function sanitizeText(value, maxLen) {
  if (typeof value !== 'string') return '';
  
  let res = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) {
      res += ' ';
    } else {
      res += value[i];
    }
  }
  
  res = res.replace(/@/g, '(at)');
  res = res.replace(/`/g, '');
  res = res.replace(/:\/\//g, ':/ /');
  res = res.replace(/\s+/g, ' ');
  res = res.trim();
  
  if (typeof maxLen === 'number' && maxLen > 0) {
    res = res.slice(0, maxLen);
  }
  
  return res;
}

export function buildPrBody(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'bad_summary' };
  }

  const { taskId, branch, paths, round, diffStat, testSummary, editsSha256, patchSha256 } = input;

  const taskIdRegex = /^[A-Za-z0-9_-]{1,80}$/;
  if (typeof taskId !== 'string' || !taskIdRegex.test(taskId)) {
    return { ok: false, error: 'bad_task_id' };
  }

  if (typeof branch !== 'string' || branch !== 'bs/' + taskId) {
    return { ok: false, error: 'bad_branch' };
  }

  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 12) {
    return { ok: false, error: 'bad_paths' };
  }

  const pathRegex = /^(tests|scripts|docs)\/[A-Za-z0-9._\/-]{1,180}$/;
  for (const p of paths) {
    if (typeof p !== 'string' || !pathRegex.test(p) || p.includes('..')) {
      return { ok: false, error: 'bad_paths' };
    }
  }

  if (typeof round !== 'number' || !Number.isInteger(round) || round < 1 || round > 3) {
    return { ok: false, error: 'bad_round' };
  }

  const shaRegex = /^[0-9a-f]{64}$/;
  if (typeof editsSha256 !== 'string' || !shaRegex.test(editsSha256) ||
      typeof patchSha256 !== 'string' || !shaRegex.test(patchSha256)) {
    return { ok: false, error: 'bad_sha' };
  }

  if (!testSummary || typeof testSummary !== 'object' || Array.isArray(testSummary)) {
    return { ok: false, error: 'bad_summary' };
  }

  const validVerdicts = ['pass', 'fail', 'timeout', 'no_tests', 'infra_error'];
  if (!validVerdicts.includes(testSummary.verdict)) {
    return { ok: false, error: 'bad_summary' };
  }

  if (typeof testSummary.tests_ran !== 'number' || !Number.isInteger(testSummary.tests_ran) || testSummary.tests_ran < 0) {
    return { ok: false, error: 'bad_summary' };
  }

  if (testSummary.exit_code !== null && (typeof testSummary.exit_code !== 'number' || !Number.isInteger(testSummary.exit_code))) {
    return { ok: false, error: 'bad_summary' };
  }

  const title = 'Blind Sniper: ' + taskId;

  const planLines = ['## Plan'];
  for (const p of paths) {
    planLines.push(`- \`${p}\``);
  }

  const testCountsLines = ['## Test counts'];
  if (testSummary.verdict !== 'pass') {
    testCountsLines.push('- WARNING: tests did not pass.');
  }
  testCountsLines.push(`- Verdict: ${testSummary.verdict}`);
  testCountsLines.push(`- Tests ran: ${testSummary.tests_ran}`);
  const exitCodeStr = testSummary.exit_code === null ? 'none' : String(testSummary.exit_code);
  testCountsLines.push(`- Exit code: ${exitCodeStr}`);
  testCountsLines.push(`- Repair rounds used: ${round} of 3 (round 1 is the first run)`);

  let sanitizedDiff = '';
  if (typeof diffStat === 'string') {
    let cleanDiff = '';
    for (let i = 0; i < diffStat.length; i++) {
      const code = diffStat.charCodeAt(i);
      if (code === 10 || code === 13 || code >= 32 && code !== 127) {
        cleanDiff += diffStat[i];
      } else {
        cleanDiff += ' ';
      }
    }
    cleanDiff = cleanDiff.replace(/`/g, "'");
    cleanDiff = cleanDiff.replace(/~~~~/g, '----');
    if (cleanDiff.length > 1500) {
      cleanDiff = cleanDiff.slice(0, 1500);
    }
    sanitizedDiff = cleanDiff;
  }

  const diffStatLines = [
    '## Diff stat',
    '~~~~',
    sanitizedDiff,
    '~~~~'
  ];

  const provenanceLines = [
    '## Provenance',
    `- Task ID: ${taskId}`,
    `- Branch: ${branch}`,
    `- Edits SHA256: ${editsSha256}`,
    `- Patch SHA256: ${patchSha256}`
  ];

  const trailingLine = 'Draft opened by automation. Not reviewed by a human.';

  let sections = [
    planLines.join('\n'),
    testCountsLines.join('\n'),
    diffStatLines.join('\n'),
    provenanceLines.join('\n'),
    trailingLine
  ];

  let body = sections.join('\n\n');

  if (body.length > 6000) {
    const overhead = body.length - sanitizedDiff.length;
    const allowedDiffLen = Math.max(0, 6000 - overhead);
    sanitizedDiff = sanitizedDiff.slice(0, allowedDiffLen);
    
    const newDiffStatLines = [
      '## Diff stat',
      '~~~~',
      sanitizedDiff,
      '~~~~'
    ];
    sections[2] = newDiffStatLines.join('\n');
    body = sections.join('\n\n');
  }

  return { ok: true, title, body };
}
