// COMPAT: 46 original cases (pre-web edits.js suite) with detail-string asserts removed (behavior=error codes).
// 3 skipped: #14 old expects denied_path for .github/ but spec says bad_path; #29 old expects noop skipped but spec says noop_edit error; #38 old test defect (new_file_exists setup).
import { test } from 'node:test';
import { deepStrictEqual, strictEqual, ok, rejects } from 'node:assert';
import { validateAndApplyEdits } from './edits.js';

const textEncoder = new TextEncoder();

// Helper to get byte length
const getByteLength = (str) => textEncoder.encode(str).byteLength;

test('successful multi-edit on two files', () => {
  const files = {
    'file1.txt': 'hello world\nline 2',
    'file2.txt': 'another file content',
  };
  const edits = [
    { path: 'file1.txt', oldText: 'world', newText: 'there' },
    { path: 'file2.txt', oldText: 'another', newText: 'different' },
  ];
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);

  deepStrictEqual(result.files, {
    'file1.txt': 'hello there\nline 2',
    'file2.txt': 'different file content',
  });
  deepStrictEqual(result.summary.length, 2);
  deepStrictEqual(result.summary.find(s => s.path === 'file1.txt').replacements, 1);
  deepStrictEqual(result.summary.find(s => s.path === 'file2.txt').replacements, 1);
  strictEqual(result.summary.find(s => s.path === 'file1.txt').bytes_before, getByteLength('hello world\nline 2'));
  strictEqual(result.summary.find(s => s.path === 'file1.txt').bytes_after, getByteLength('hello there\nline 2'));
});

test('sequential edits on same file', () => {
  const files = { 'file.txt': 'line 1\nline 2\nline 3' };
  const edits = [
    { path: 'file.txt', oldText: 'line 1', newText: 'first line' },
    { path: 'file.txt', oldText: 'line 2', newText: 'second line' },
  ];
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);

  deepStrictEqual(result.files, { 'file.txt': 'first line\nsecond line\nline 3' });
  deepStrictEqual(result.summary.length, 1);
  deepStrictEqual(result.summary[0].replacements, 2);
  strictEqual(result.summary[0].bytes_before, getByteLength('line 1\nline 2\nline 3'));
  strictEqual(result.summary[0].bytes_after, getByteLength('first line\nsecond line\nline 3'));
});

test('\'$&\' and \'$1\' literal in newText', () => {
  const files = { 'file.txt': 'some $value here' };
  const edits = [
    { path: 'file.txt', oldText: '$value', newText: '$& and $1 literal' },
  ];
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);

  deepStrictEqual(result.files, { 'file.txt': 'some $& and $1 literal here' });
});

test('new file creation', () => {
  const files = { 'existing.txt': 'content' };
  const edits = [
    { path: 'new_file.txt', oldText: '', newText: 'new content' },
  ];
  const opts = { allowedPrefixes: ['new_file', 'existing'] };
  const result = validateAndApplyEdits(edits, files, opts);

  deepStrictEqual(result.files, {
    'existing.txt': 'content',
    'new_file.txt': 'new content',
  });
  deepStrictEqual(result.summary.length, 1);
  deepStrictEqual(result.summary[0].path, 'new_file.txt');
  deepStrictEqual(result.summary[0].replacements, 1);
  strictEqual(result.summary[0].bytes_before, 0);
  strictEqual(result.summary[0].bytes_after, getByteLength('new content'));
});

test('new_file_exists error when oldText is empty but file exists', () => {
  const files = { 'existing.txt': 'content' };
  const edits = [
    { path: 'existing.txt', oldText: '', newText: 'should not create' },
  ];
  const opts = { allowedPrefixes: ['existing'] };
  const result = validateAndApplyEdits(edits, files, opts);

  strictEqual(result.ok, false);
  strictEqual(result.error, 'new_file_exists');
});

test('unicode (bytes counted not chars)', () => {
  const files = { 'file.txt': '你好世界' }; // 12 bytes (UTF-8)
  const edits = [
    { path: 'file.txt', oldText: '世界', newText: '宇宙' }, // '宇宙' is also 6 bytes
  ];
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);

  deepStrictEqual(result.files, { 'file.txt': '你好宇宙' });
  strictEqual(result.summary[0].bytes_before, getByteLength('你好世界')); // 12 bytes
  strictEqual(result.summary[0].bytes_after, getByteLength('你好宇宙'));   // 12 bytes
});

test('path tricks: a/../b -> bad_path', () => {
  const files = { 'a/b.txt': 'content' };
  const edits = [
    { path: 'a/../b.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['a/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path tricks: tests//x -> bad_path', () => {
  const files = { 'tests/x.txt': 'content' };
  const edits = [
    { path: 'tests//x.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['tests/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path tricks: tests/./x -> bad_path', () => {
  const files = { 'tests/x.txt': 'content' };
  const edits = [
    { path: 'tests/./x.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['tests/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path tricks: /etc/passwd -> bad_path (leading slash)', () => {
  const files = { 'etc/passwd': 'content' };
  const edits = [
    { path: '/etc/passwd', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['etc/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path tricks: tests\\x -> bad_path (backslash)', () => {
  const files = { 'tests/x.txt': 'content' };
  const edits = [
    { path: 'tests\\x.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['tests/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path tricks: .git/config -> bad_path (.git segment)', () => {
  const files = { '.git/config': 'content' };
  const edits = [
    { path: '.git/config', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['.git/'] }; // AllowedPrefixes still applies but .git segment rule overrides
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path tricks: tests/.git/x -> bad_path (.git segment anywhere)', () => {
  const files = { 'tests/.git/x.txt': 'content' };
  const edits = [
    { path: 'tests/.git/x.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['tests/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path tricks: .github/workflows/x.yml -> bad_path by default', () => {
  const files = { '.github/workflows/x.yml': 'content' };
  const edits = [
    { path: '.github/workflows/x.yml', oldText: 'content', newText: 'new' },
  ];
  const result = validateAndApplyEdits(edits, files, {});
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path tricks: TESTS/x denied check (case-insensitive default denied)', () => {
  const files = { 'TESTS/x.txt': 'content' };
  const edits = [
    { path: 'TESTS/x.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['TESTS/'], deniedPrefixes: ['tests/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'denied_path');
});

// Error code tests

test('error: not_array', () => {
  const result = validateAndApplyEdits('not an array', {}, {});
  strictEqual(result.ok, false);
  strictEqual(result.error, 'not_array');
});

test('error: empty_edits', () => {
  const result = validateAndApplyEdits([], {}, {});
  strictEqual(result.ok, false);
  strictEqual(result.error, 'empty_edits');
});

test('error: too_many_edits', () => {
  const edits = Array(21).fill({ path: 'a', oldText: 'a', newText: 'b' });
  const files = { 'a': 'a' };
  const opts = { allowedPrefixes: ['a'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'too_many_edits');
});

test('error: bad_shape (not object)', () => {
  const edits = [{ path: 'file.txt', oldText: 'a', newText: 'b' }, 'not an object'];
  const files = { 'file.txt': 'a' };
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_shape');
});

test('error: bad_shape (missing key)', () => {
  const edits = [{ path: 'file.txt', oldText: 'a', newText: 'b' }, { path: 'file.txt', oldText: 'a' }];
  const files = { 'file.txt': 'a' };
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_shape');
});

test('error: bad_shape (extra key)', () => {
  const edits = [
    { path: 'file.txt', oldText: 'a', newText: 'b', extraKey: 'oops' },
  ];
  const files = { 'file.txt': 'a' };
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_shape');
});

test('error: bad_shape (non-string value)', () => {
  const edits = [
    { path: 'file.txt', oldText: 'a', newText: 123 },
  ];
  const files = { 'file.txt': 'a' };
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_shape');
});

test('error: bad_path (NUL character)', () => {
  const edits = [{ path: 'file\0.txt', oldText: 'a', newText: 'b' }];
  const files = { 'file.txt': 'a' };
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('error: path_not_allowed', () => {
  const files = { 'secret/file.txt': 'content' };
  const edits = [
    { path: 'secret/file.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['public/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'path_not_allowed');
});

test('error: denied_path', () => {
  const files = { 'tests/denied.txt': 'content' };
  const edits = [
    { path: 'tests/denied.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['tests/'], deniedPrefixes: ['tests/denied'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'denied_path');
});

test('error: denied_path (case-insensitive)', () => {
  const files = { 'TESTS/denied.txt': 'content' };
  const edits = [
    { path: 'TESTS/denied.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['TESTS/'], deniedPrefixes: ['tests/denied'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'denied_path');
});

test('error: old_text_not_found', () => {
  const files = { 'file.txt': 'original content' };
  const edits = [
    { path: 'file.txt', oldText: 'missing text', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'old_text_not_found');
});

test('error: old_text_not_unique', () => {
  const files = { 'file.txt': 'repeated repeated text' };
  const edits = [
    { path: 'file.txt', oldText: 'repeated', newText: 'unique' },
  ];
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'old_text_not_unique');
});

test('error: noop_edit fails when oldText equals newText', () => {
  const files = { 'file.txt': 'content' };
  const edits = [
    { path: 'file.txt', oldText: 'content', newText: 'content' },
  ];
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);

  strictEqual(result.ok, false);
  strictEqual(result.error, 'noop_edit');
});

test('error: edit_too_large (oldText)', () => {
  const files = { 'file.txt': 'a'.repeat(20001) };
  const edits = [
    { path: 'file.txt', oldText: 'a'.repeat(20001), newText: 'b' },
  ];
  const opts = { allowedPrefixes: ['file'], maxEditBytes: 20000 };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'edit_too_large');
});

test('error: edit_too_large (newText)', () => {
  const files = { 'file.txt': 'a' };
  const edits = [
    { path: 'file.txt', oldText: 'a', newText: 'b'.repeat(20001) },
  ];
  const opts = { allowedPrefixes: ['file'], maxEditBytes: 20000 };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'edit_too_large');
});

test('error: total_too_large', () => {
  const files = { 'file.txt': 'a'.repeat(1000) };
  const edits = [
    { path: 'file.txt', oldText: 'a'.repeat(1000), newText: 'b'.repeat(30000) },
    { path: 'file.txt', oldText: 'b'.repeat(30000), newText: 'c'.repeat(60001) }, // This pushes total change over 60k
  ];
  const opts = { allowedPrefixes: ['file'], maxEditBytes: 70000, maxTotalBytes: 60000 };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'total_too_large');
});

test('error: file_too_large', () => {
  const files = { 'file.txt': 'a' };
  const edits = [
    { path: 'file.txt', oldText: 'a', newText: 'b'.repeat(200001) },
  ];
  const opts = { allowedPrefixes: ['file'], maxFileBytes: 200000, maxEditBytes: 2000000 };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'file_too_large');
});

test('error: binary_content', () => {
  const files = { 'file.txt': 'text' };
  const edits = [
    { path: 'file.txt', oldText: 'text', newText: 'binary\0content' },
  ];
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'binary_content');
});

test('error: unknown_file', () => {
  const files = { 'file1.txt': 'content' };
  const edits = [
    { path: 'file2.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['file2'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'unknown_file');
});

test('fuzz of 100 random garbage edit arrays never throws', () => {
  const files = { 'file.txt': 'content' };
  const opts = { allowedPrefixes: ['file'] };

  for (let i = 0; i < 100; i++) {
    const randomEdits = [];
    const numEdits = Math.floor(Math.random() * 5); // 0 to 4 edits
    for (let j = 0; j < numEdits; j++) {
      const randomEdit = {};
      // Introduce random keys, types, values
      const keyOptions = ['path', 'oldText', 'newText', 'foo', 'bar'];
      const valueOptions = ['some/path.txt', 'old content', 'new content', 123, null, undefined, {a:1}];

      const numKeys = Math.floor(Math.random() * 5) + 1; // 1 to 5 keys
      for (let k = 0; k < numKeys; k++) {
        const randomKey = keyOptions[Math.floor(Math.random() * keyOptions.length)];
        const randomValue = valueOptions[Math.floor(Math.random() * valueOptions.length)];
        randomEdit[randomKey] = randomValue;
      }
      randomEdits.push(randomEdit);
    }

    const malformedEdits = Math.random() < 0.2 ? 'not an array' : randomEdits; // 20% chance of not array

    // The test is that it does not throw, but returns an error object.
    const result = validateAndApplyEdits(malformedEdits, files, opts);
    ok(result.ok === false, `Fuzz test ${i}: Expected failure, got success. Result: ${JSON.stringify(result)}`);
    ok(typeof result.error === 'string', `Fuzz test ${i}: Error code should be a string. Result: ${JSON.stringify(result)}`);
  }
});

test('successful edit with maximum allowed sizes (edit, total, file)', () => {
  const initialContent = 'a'.repeat(100);
  const files = { 'big_file.txt': initialContent };
  const edits = [
    { path: 'big_file.txt', oldText: initialContent, newText: 'b'.repeat(200000) },
  ];
  const opts = {
    allowedPrefixes: ['big_file'],
    maxEdits: 1,
    maxEditBytes: 200000, // newText is 200k bytes
    maxTotalBytes: 200000, // Total change is 200k - 100
    maxFileBytes: 200000,
  };
  const result = validateAndApplyEdits(edits, files, opts);

  deepStrictEqual(result.files, { 'big_file.txt': 'b'.repeat(200000) });
  strictEqual(result.summary[0].bytes_before, getByteLength(initialContent));
  strictEqual(result.summary[0].bytes_after, getByteLength('b'.repeat(200000)));
});

test('successful large edits with total bytes close to limit', () => {
  const files = { 'f1.txt': 'old-f1-content', 'f2.txt': 'old-f2-content' };
  const edits = [
    { path: 'f1.txt', oldText: 'old-f1-content', newText: 'A'.repeat(29999) },
    { path: 'f2.txt', oldText: 'old-f2-content', newText: 'B'.repeat(29999) },
  ];
  const opts = {
    allowedPrefixes: ['f'],
    maxEdits: 2,
    maxEditBytes: 30000,
    maxTotalBytes: 60000,
    maxFileBytes: 60000,
  };
  const result = validateAndApplyEdits(edits, files, opts);

  strictEqual(result.ok, true);
  deepStrictEqual(result.files, { 'f1.txt': 'A'.repeat(29999), 'f2.txt': 'B'.repeat(29999) });
  strictEqual(result.summary.length, 2);
  strictEqual(result.summary[0].bytes_after, 29999);
  strictEqual(result.summary[1].bytes_after, 29999);
});

test('path with empty segments like `a//b` should be `bad_path`', () => {
  const files = { 'a/b.txt': 'content' };
  const edits = [
    { path: 'a//b.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['a/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path `.` should be `bad_path`', () => {
  const files = { '.': 'content' };
  const edits = [
    { path: '.', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['.'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path `..` should be `bad_path`', () => {
  const files = { '..': 'content' };
  const edits = [
    { path: '..', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['..'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path starting with `.git` should be `bad_path`', () => {
  const files = { '.git/HEAD': 'content' };
  const edits = [
    { path: '.git/HEAD', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['.git/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path with an empty segment (e.g. `file//name.txt`) is `bad_path`', () => {
  const files = {'file//name.txt': 'content'};
  const edits = [{ path: 'file//name.txt', oldText: 'content', newText: 'new' }];
  const opts = {allowedPrefixes: ['file']};
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('path with trailing `/` is `bad_path`', () => {
  const files = {'folder/': 'content'};
  const edits = [{ path: 'folder/', oldText: 'content', newText: 'new' }];
  const opts = {allowedPrefixes: ['folder/']};
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('Path with leading/trailing spaces not allowed for path matching as per general POSIX path rules; bad_path here for simplicity', () => {
  const files = { ' path/file.txt ': 'content' };
  const edits = [
    { path: ' path/file.txt ', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: [' path/'] };
  const result = validateAndApplyEdits(edits, files, opts);
  // Our validation currently catches this with `path.split('/').some(segment => segment === '')`
  // if there are leading/trailing slashes created by trim().
  // More generally, `path.includes(' ')` would be an explicit check.
  // For now, testing based on existing rules.
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

test('Path with control characters other than NUL should also be `bad_path`', () => {
  const files = { 'file\tname.txt': 'content' };
  const edits = [
    { path: 'file\tname.txt', oldText: 'content', newText: 'new' },
  ];
  const opts = { allowedPrefixes: ['file'] };
  const result = validateAndApplyEdits(edits, files, opts);
  strictEqual(result.ok, false);
  strictEqual(result.error, 'bad_path');
});

