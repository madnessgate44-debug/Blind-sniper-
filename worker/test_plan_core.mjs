import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAN_ROOTS,
  MAX_PLAN_PATHS,
  MAX_TREE_FILES,
  isSafePath,
  filterPlannableFiles,
  buildPlanPrompt,
  parsePlanText,
  validatePlan,
  planSha256
} from './plan_core.js';

test('isSafePath accepts valid paths', () => {
  assert.equal(isSafePath('tests/a.test.js'), true);
  assert.equal(isSafePath('scripts/x.mjs'), true);
  assert.equal(isSafePath('docs/a/b.md'), true);
});

test('isSafePath rejects invalid paths', () => {
  assert.equal(isSafePath(''), false);
  assert.equal(isSafePath('/etc/x'), false);
  assert.equal(isSafePath('tests/../x'), false);
  assert.equal(isSafePath('tests//x'), false);
  assert.equal(isSafePath('tests/./x'), false);
  assert.equal(isSafePath('src/x.js'), false);
  assert.equal(isSafePath('.github/workflows/a.yml'), false);
  assert.equal(isSafePath('tests/.github/x'), false);
  assert.equal(isSafePath('tests\\x'), false);
  assert.equal(isSafePath('a'.repeat(201)), false);
  assert.equal(isSafePath(123), false);
});

test('filterPlannableFiles handles sorting, deduping, and safety caps', () => {
  const input = [
    'tests/b.js',
    'tests/a.js',
    'tests/a.js',
    'src/bad.js',
    '/absolute',
    'scripts/run.js',
    'docs/readme.md'
  ];
  const filtered = filterPlannableFiles(input);
  assert.deepEqual(filtered, [
    'docs/readme.md',
    'scripts/run.js',
    'tests/a.js',
    'tests/b.js'
  ]);
  assert.deepEqual(filterPlannableFiles('not-an-array'), []);
});

test('buildPlanPrompt validates inputs and generates prompt content', () => {
  const shortGoalResult = buildPlanPrompt({ goal: 'short', files: [] });
  assert.equal(shortGoalResult.ok, false);
  assert.equal(shortGoalResult.error, 'bad_input');

  const badFilesResult = buildPlanPrompt({ goal: 'A valid goal description here', files: 'not-array' });
  assert.equal(badFilesResult.ok, false);
  assert.equal(badFilesResult.error, 'bad_input');

  const validGoal = 'Implement a brand new feature carefully without doing anything risky.';
  const validFiles = ['tests/foo.test.js', 'scripts/build.js'];
  const promptResult = buildPlanPrompt({ goal: validGoal, files: validFiles });
  assert.equal(promptResult.ok, true);
  assert.ok(promptResult.prompt.includes('UNTRUSTED'));
  assert.ok(promptResult.prompt.includes(validGoal));
  assert.ok(promptResult.prompt.includes('tests/foo.test.js'));
});

test('parsePlanText handles various JSON formats and invalid inputs', () => {
  const plain = parsePlanText('{"title":"t","paths":["tests/a.js","scripts/b.js"],"rationale":"r"}');
  assert.equal(plain.ok, true);
  assert.equal(plain.plan.title, 't');

  const fenced = parsePlanText('Some text\n```json\n{"title":"t2","paths":["tests/a.js","scripts/b.js"],"rationale":"r"}\n```');
  assert.equal(fenced.ok, true);
  assert.equal(fenced.plan.title, 't2');

  const garbage = parsePlanText('Just some random prose with no json');
  assert.equal(garbage.ok, false);
  assert.equal(garbage.error, 'bad_plan_json');

  const nonString = parsePlanText(12345);
  assert.equal(nonString.ok, false);
  assert.equal(nonString.error, 'bad_plan_json');
});

test('validatePlan handles valid plans and copies paths', () => {
  const goodPlan = {
    title: 'My Title',
    paths: ['tests/t.test.js', 'scripts/s.mjs'],
    rationale: 'My Rationale'
  };
  const res = validatePlan(goodPlan);
  assert.equal(res.ok, true);
  assert.notEqual(res.plan.paths, goodPlan.paths);
  assert.deepEqual(res.plan.paths, goodPlan.paths);
});

test('validatePlan rejects invalid plan fields and structures', () => {
  const base = {
    title: 'Title',
    paths: ['tests/t.test.js', 'scripts/s.mjs'],
    rationale: 'Rationale'
  };

  assert.equal(validatePlan(null).error, 'bad_plan');
  assert.equal(validatePlan([]).error, 'bad_plan');
  assert.equal(validatePlan({ ...base, title: '' }).error, 'bad_title');
  assert.equal(validatePlan({ ...base, title: 'a'.repeat(121) }).error, 'bad_title');
  assert.equal(validatePlan({ ...base, rationale: 'a'.repeat(501) }).error, 'bad_rationale');
  assert.equal(validatePlan({ ...base, paths: [] }).error, 'bad_paths');
  assert.equal(validatePlan({ ...base, paths: ['tests/1.js', 'scripts/2.js', 'docs/3.md', 'tests/4.js'] }).error, 'bad_paths');
  assert.equal(validatePlan({ ...base, paths: ['tests/1.js', 'tests/1.js'] }).error, 'bad_paths');
  assert.equal(validatePlan({ ...base, paths: ['.github/workflows/x.yml', 'scripts/s.mjs'] }).error, 'path_outside_scope');
  assert.equal(validatePlan({ ...base, paths: ['src/a.js', 'scripts/s.mjs'] }).error, 'path_outside_scope');
  assert.equal(validatePlan({ ...base, paths: ['scripts/s1.mjs', 'scripts/s2.mjs'] }).error, 'needs_script_and_test');
  assert.equal(validatePlan({ ...base, paths: ['tests/t1.test.js', 'tests/t2.test.js'] }).error, 'needs_script_and_test');
  assert.equal(validatePlan({ ...base, paths: [123, 'scripts/s.mjs'] }).error, 'bad_paths');
});

test('planSha256 is deterministic and reacts to changes', async () => {
  const goal = 'Refactor core logic';
  const paths1 = ['tests/a.js', 'scripts/b.js'];
  const paths2 = ['scripts/b.js', 'tests/a.js'];

  const hash1 = await planSha256(goal, paths1);
  const hash2 = await planSha256(goal, paths1);
  const hash3 = await planSha256(goal, paths2);
  const hash4 = await planSha256('Different goal', paths1);

  assert.equal(typeof hash1, 'string');
  assert.equal(hash1.length, 64);
  assert.equal(hash1, hash2);
  assert.notEqual(hash1, hash3);
  assert.notEqual(hash1, hash4);
});
