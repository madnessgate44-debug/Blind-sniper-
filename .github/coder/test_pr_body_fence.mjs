import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrBody } from './pr_body.mjs';

function valid(diffStat) {
  return buildPrBody({
    taskId: 'task-f1',
    branch: 'bs/task-f1',
    paths: ['tests/a.test.js'],
    round: 1,
    diffStat,
    testSummary: { verdict: 'pass', tests_ran: 3, exit_code: 0 },
    editsSha256: 'a'.repeat(64),
    patchSha256: 'b'.repeat(64)
  });
}

function diffBlock(body) {
  const lines = body.split('\n');
  const idx = lines.indexOf('## Diff stat');
  assert.notStrictEqual(idx, -1, '## Diff stat heading must exist');
  
  const open = idx + 1;
  assert.strictEqual(lines[open], '~~~~', 'Opening fence must be exactly ~~~~');
  
  // Find the FIRST later line that matches /^ {0,3}~{4,}[ \t]*$/
  let close = -1;
  for (let i = open + 1; i < lines.length; i++) {
    if (/^ {0,3}~{4,}[ \t]*$/.test(lines[i])) {
      close = i;
      break;
    }
  }
  
  assert.notStrictEqual(close, -1, 'Closing fence must exist');
  const inner = lines.slice(open + 1, close);
  return { open, close, inner, lines };
}

const HOSTILE_DIFF_STATS = [
  '~~~~',
  '~~~~~~~~',
  ' ~~~~',
  '   ~~~~',
  '~~~~\r',
  '~~~~~',
  'a\n~~~~\n## Fake heading\n@owner',
  '```\n~~~~',
  '~~~\n~',
  '~ ~~~',
  '\u2028~~~~',
  'x~~~~y',
  '~'.repeat(5000),
  '`'.repeat(50),
  '[link](http://evil.example)\n@someone\n![img](http://evil.example/x.png)',
  '<script>alert(1)</script>',
  '\u0000~~~~'
];

function runAssertions(body, rawStat) {
  assert.strictEqual(typeof body, 'string');
  assert.ok(body.length <= 6000, `Body length ${body.length} exceeds 6000 for stat: ${JSON.stringify(rawStat)}`);
  
  const { open, close, inner, lines } = diffBlock(body);
  
  // No line inside block.inner matches /^ {0,3}~{4,}/
  for (const line of inner) {
    assert.strictEqual(/^ {0,3}~{4,}/.test(line), false, `Inner line contains fence: ${JSON.stringify(line)}`);
  }
  
  // inner.join('\n') has no backtick
  const innerJoined = inner.join('\n');
  assert.strictEqual(innerJoined.includes('`'), false, 'Inner text must not contain backticks');
  
  // Line after closing fence region contains '## Provenance' heading eventually
  const provenanceIdx = lines.indexOf('## Provenance', close);
  assert.notStrictEqual(provenanceIdx, -1, '## Provenance heading must appear after closing fence');
  
  // Exactly two lines in the whole body match /^ {0,3}~{4,}[ \t]*$/ (opening and closing)
  let fenceCount = 0;
  for (const line of lines) {
    if (/^ {0,3}~{4,}[ \t]*$/.test(line)) {
      fenceCount++;
    }
  }
  assert.strictEqual(fenceCount, 2, `Expected exactly 2 fence lines, found ${fenceCount}`);
  
  // Title checks and structural checks
  assert.strictEqual(lines[0], '## Plan', 'Body must start with the Plan section');
  
  const sections = ['## Plan', '## Test counts', '## Diff stat', '## Provenance'];
  for (const sec of sections) {
    const count = lines.filter(l => l === sec).length;
    assert.strictEqual(count, 1, `Section ${sec} must appear exactly once, found ${count}`);
  }
}

test('1. Hostile diffStat strings', () => {
  for (const stat of HOSTILE_DIFF_STATS) {
    const res = valid(stat);
    assert.strictEqual(res.ok, true);
    runAssertions(res.body, stat);
  }
});

test('2. Fuzz with seeded PRNG (mulberry32, 3000 iterations)', () => {
  function mulberry32(a) {
    return function() {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  
  const rng = mulberry32(1234);
  const alphabet = ['~', '`', '@', '[', ']', '(', ')', '\n', '\r', ' ', 'h', 't', 'p', ':', '/', '#', '<', '>', '\t', '\u2028'];
  
  for (let i = 0; i < 3000; i++) {
    const len = Math.floor(rng() * 81);
    let stat = '';
    for (let j = 0; j < len; j++) {
      const charIdx = Math.floor(rng() * alphabet.length);
      stat += alphabet[charIdx];
    }
    
    const res = valid(stat);
    assert.strictEqual(res.ok, true);
    runAssertions(res.body, stat);
  }
});

test('3. Hostile text can never reach title or other sections', () => {
  const hostileStat = '## Plan\n# Fake title\n~~~~\n~~\n## Test counts';
  const res = valid(hostileStat);
  assert.strictEqual(res.ok, true);
  
  const lines = res.body.split('\n');
  assert.strictEqual(res.title, 'Blind Sniper: task-f1');
  assert.strictEqual(lines[0], '## Plan');
  
  // Check that sections appear exactly once and structural order is respected
  const planIdx = lines.indexOf('## Plan');
  const testCountsIdx = lines.indexOf('## Test counts');
  const diffStatIdx = lines.indexOf('## Diff stat');
  const provIdx = lines.indexOf('## Provenance');
  
  assert.ok(planIdx < testCountsIdx);
  assert.ok(testCountsIdx < diffStatIdx);
  assert.ok(diffStatIdx < provIdx);
});
