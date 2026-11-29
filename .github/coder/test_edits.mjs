import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateAndApplyEdits } from './edits.js';

const enc = new TextEncoder();
const byteLen = (s) => enc.encode(s).byteLength;

// Error codes

test('error: not_array', () => {
  const res = validateAndApplyEdits(null, {}, {});
  assert.equal(res.ok, false);
  assert.equal(res.error, 'not_array');
});

test('error: empty_edits', () => {
  const res = validateAndApplyEdits([], { 'tests/a.js': 'x' }, { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'empty_edits');
});

test('error: too_many_edits', () => {
  const res = validateAndApplyEdits(
    [
      { path: 'tests/a.js', oldText: '1', newText: '2' },
      { path: 'tests/a.js', oldText: '2', newText: '3' },
    ],
    { 'tests/a.js': '1' },
    { allowedPrefixes: ['tests/'], maxEdits: 1 }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'too_many_edits');
});

test('error: bad_shape', () => {
  const res = validateAndApplyEdits(['not-an-object'], { 'tests/a.js': 'x' }, { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_shape');
});

test('error: bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: '../escape.js', oldText: 'x', newText: 'y' }],
    { 'tests/a.js': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('error: path_not_allowed', () => {
  const res = validateAndApplyEdits(
    [{ path: 'src/app.js', oldText: 'x', newText: 'y' }],
    { 'src/app.js': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'path_not_allowed');
});

test('error: denied_path', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/secret.js', oldText: 'x', newText: 'y' }],
    { 'tests/secret.js': 'x' },
    { allowedPrefixes: ['tests/'], deniedPrefixes: ['tests/secret'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'denied_path');
});

test('error: edit_too_large', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: 'x', newText: '123456' }],
    { 'tests/a.js': 'x' },
    { allowedPrefixes: ['tests/'], maxEditBytes: 5 }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'edit_too_large');
});

test('error: noop_edit', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: 'same', newText: 'same' }],
    { 'tests/a.js': 'same' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'noop_edit');
});

test('error: new_file_exists', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: '', newText: 'init' }],
    { 'tests/a.js': 'exists' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'new_file_exists');
});

test('error: unknown_file', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/missing.js', oldText: 'old', newText: 'new' }],
    {},
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'unknown_file');
});

test('error: old_text_not_found', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: 'absent', newText: 'new' }],
    { 'tests/a.js': 'hello' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'old_text_not_found');
});

test('error: old_text_not_unique', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: 'dup', newText: 'single' }],
    { 'tests/a.js': 'dup and dup' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'old_text_not_unique');
});

test('error: binary_content', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: 'hi', newText: 'hi\0bye' }],
    { 'tests/a.js': 'hi' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'binary_content');
});

test('error: file_too_large', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: 'x', newText: '12345678' }],
    { 'tests/a.js': 'x' },
    { allowedPrefixes: ['tests/'], maxFileBytes: 7 }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'file_too_large');
});

test('error: total_too_large when sum of newText bytes exceeds maxTotalBytes', () => {
  const res = validateAndApplyEdits(
    [
      { path: 'file.txt', oldText: 'a'.repeat(1000), newText: 'b'.repeat(30000) },
      { path: 'file.txt', oldText: 'b'.repeat(30000), newText: 'c'.repeat(60001) },
    ],
    { 'file.txt': 'a'.repeat(1000) },
    { maxEditBytes: 70000, maxTotalBytes: 60000 }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'total_too_large');
});

test('allowed: sum of newText bytes within maxTotalBytes passes', () => {
  const res = validateAndApplyEdits(
    [
      { path: 'tests/a.js', oldText: 'a', newText: 'x'.repeat(20000) },
      { path: 'tests/b.js', oldText: 'b', newText: 'y'.repeat(20000) },
    ],
    { 'tests/a.js': 'a', 'tests/b.js': 'b' },
    { allowedPrefixes: ['tests/'], maxEditBytes: 25000, maxTotalBytes: 60000 }
  );
  assert.equal(res.ok, true);
});

// bad_shape variants

test('bad_shape variant: edit is not an object', () => {
  const res = validateAndApplyEdits([123], { 'tests/a.js': 'x' }, { allowedPrefixes: ['tests/'] });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_shape');
});

test('bad_shape variant: missing key', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: 'x' }],
    { 'tests/a.js': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_shape');
});

test('bad_shape variant: extra key', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: 'x', newText: 'y', extra: 'nope' }],
    { 'tests/a.js': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_shape');
});

test('bad_shape variant: non-string value', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/a.js', oldText: 'x', newText: null }],
    { 'tests/a.js': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_shape');
});

// Path tricks and control characters

test('path trick: a/../b -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: 'a/../b', oldText: 'x', newText: 'y' }],
    { 'a/b': 'x' },
    { allowedPrefixes: ['a/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path trick: tests//x -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests//x', oldText: 'x', newText: 'y' }],
    { 'tests/x': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path trick: tests/./x -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/./x', oldText: 'x', newText: 'y' }],
    { 'tests/x': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path trick: /etc/passwd -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: '/etc/passwd', oldText: 'x', newText: 'y' }],
    { 'etc/passwd': 'x' },
    { allowedPrefixes: ['etc/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path trick: tests\\x -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests\\x', oldText: 'x', newText: 'y' }],
    { 'tests/x': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path trick: .git/config -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: '.git/config', oldText: 'x', newText: 'y' }],
    { '.git/config': 'x' },
    { allowedPrefixes: ['.git/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path trick: tests/.git/x -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/.git/x', oldText: 'x', newText: 'y' }],
    { 'tests/.git/x': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path trick: .github/workflows/x.yml -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: '.github/workflows/x.yml', oldText: 'x', newText: 'y' }],
    { '.github/workflows/x.yml': 'x' },
    { allowedPrefixes: ['.github/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path trick: TESTS/x denied check (case-insensitive)', () => {
  const res = validateAndApplyEdits(
    [{ path: 'TESTS/x', oldText: 'x', newText: 'y' }],
    { 'TESTS/x': 'x' },
    { allowedPrefixes: ['TESTS/'], deniedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'denied_path');
});

test('path trick: leading/trailing whitespace -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: ' tests/x.js ', oldText: 'x', newText: 'y' }],
    { 'tests/x.js': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path rule: NUL character in path -> bad_path', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/x\0.js', oldText: 'x', newText: 'y' }],
    { 'tests/x.js': 'x' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_path');
});

test('path rule: ASCII control characters in path -> bad_path', () => {
  for (const ch of ['\t', '\r', '\n', '\x07', '\x1b', '\x7f']) {
    const res = validateAndApplyEdits(
      [{ path: `tests/x${ch}.js`, oldText: 'x', newText: 'y' }],
      { 'tests/x.js': 'x' },
      { allowedPrefixes: ['tests/'] }
    );
    assert.equal(res.ok, false);
    assert.equal(res.error, 'bad_path');
  }
});

// Valid behaviors and edge cases

test('successful multi-edit on two files', () => {
  const f1Before = 'one two';
  const f2Before = 'alpha beta';
  const res = validateAndApplyEdits(
    [
      { path: 'docs/one.md', oldText: 'one', newText: 'ONE' },
      { path: 'scripts/two.sh', oldText: 'beta', newText: 'BETA' },
    ],
    { 'docs/one.md': f1Before, 'scripts/two.sh': f2Before },
    { allowedPrefixes: ['docs/', 'scripts/'] }
  );
  assert.equal(res.ok, true);
  assert.equal(res.files['docs/one.md'], 'ONE two');
  assert.equal(res.files['scripts/two.sh'], 'alpha BETA');
  assert.deepEqual(res.summary, [
    { path: 'docs/one.md', replacements: 1, bytes_before: byteLen(f1Before), bytes_after: byteLen('ONE two') },
    { path: 'scripts/two.sh', replacements: 1, bytes_before: byteLen(f2Before), bytes_after: byteLen('alpha BETA') },
  ]);
});

test('sequential edits on same file', () => {
  const initial = 'v0 start';
  const res = validateAndApplyEdits(
    [
      { path: 'tests/chain.js', oldText: 'v0', newText: 'v1' },
      { path: 'tests/chain.js', oldText: 'v1 start', newText: 'v2 end' },
    ],
    { 'tests/chain.js': initial },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, true);
  assert.equal(res.files['tests/chain.js'], 'v2 end');
  assert.deepEqual(res.summary, [
    { path: 'tests/chain.js', replacements: 2, bytes_before: byteLen(initial), bytes_after: byteLen('v2 end') },
  ]);
});

test('$& and $1 literal in newText', () => {
  const res = validateAndApplyEdits(
    [{ path: 'tests/lit.js', oldText: 'TOKEN', newText: '$& $1 $2 $$' }],
    { 'tests/lit.js': 'before TOKEN after' },
    { allowedPrefixes: ['tests/'] }
  );
  assert.equal(res.ok, true);
  assert.equal(res.files['tests/lit.js'], 'before $& $1 $2 $$ after');
});

test('new file creation', () => {
  const res = validateAndApplyEdits(
    [{ path: 'docs/created.md', oldText: '', newText: 'hello new file' }],
    {},
    { allowedPrefixes: ['docs/'] }
  );
  assert.equal(res.ok, true);
  assert.equal(res.files['docs/created.md'], 'hello new file');
  assert.deepEqual(res.summary, [
    { path: 'docs/created.md', replacements: 1, bytes_before: 0, bytes_after: byteLen('hello new file') },
  ]);
});

test('unicode bytes counted not chars', () => {
  // '🚀' is 4 UTF-8 bytes (2 UTF-16 code units); 'é' is 2 UTF-8 bytes (1 UTF-16 code unit)
  const initial = '🚀-end';
  const res = validateAndApplyEdits(
    [{ path: 'docs/unicode.md', oldText: '🚀', newText: 'é' }],
    { 'docs/unicode.md': initial },
    { allowedPrefixes: ['docs/'] }
  );
  assert.equal(res.ok, true);
  assert.equal(res.files['docs/unicode.md'], 'é-end');
  assert.deepEqual(res.summary, [
    { path: 'docs/unicode.md', replacements: 1, bytes_before: byteLen(initial), bytes_after: byteLen('é-end') },
  ]);
});

test('fuzz of 100 random garbage edit arrays never throws', () => {
  const samples = [
    undefined,
    null,
    42,
    true,
    'not-array',
    {},
    [],
    [null, undefined, 0, false, 'str', [], () => {}],
    [{ path: 1, oldText: 2, newText: 3 }],
    [{ path: 'tests/a.js', oldText: 'a', newText: 'b', extra: 1 }],
  ];

  for (let i = 0; i < 100; i++) {
    const input = i < samples.length
      ? samples[i]
      : Array.from({ length: (i % 5) + 1 }, (_, j) => {
          const kind = (i * 3 + j) % 8;
          if (kind === 0) return null;
          if (kind === 1) return ['bad'];
          if (kind === 2) return { path: 'tests/a.js', oldText: 'a' };
          if (kind === 3) return { path: 'tests/a.js', oldText: 'a', newText: 'b', extra: true };
          if (kind === 4) return { path: '../bad', oldText: 'a', newText: 'b' };
          if (kind === 5) return { path: ' tests/a.js ', oldText: 'a', newText: 'b' };
          if (kind === 6) return { path: 'tests/a.js', oldText: 'a', newText: 'a' };
          return { path: 'tests/a.js', oldText: 'no-match', newText: 'c' };
        });

    const out = validateAndApplyEdits(input, { 'tests/a.js': 'a' }, { allowedPrefixes: ['tests/'] });
    assert.equal(typeof out, 'object');
    assert.notEqual(out, null);
    assert.equal(typeof out.ok, 'boolean');
    if (!out.ok) {
      assert.equal(typeof out.error, 'string');
    }
  }
});
