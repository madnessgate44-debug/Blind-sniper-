export function validateAndApplyEdits(edits, files, opts) {
  const DEFAULT_OPTS = {
    allowedPrefixes: [],
    deniedPrefixes: ['.git/', '.github/'],
    maxEdits: 20,
    maxEditBytes: 20000,
    maxTotalBytes: 60000,
    maxFileBytes: 200000,
  };

  if (!Array.isArray(edits)) {
    return { ok: false, error: 'not_array', detail: 'edits must be an array' };
  }
  if (edits.length === 0) {
    return { ok: false, error: 'empty_edits', detail: 'edits array must not be empty' };
  }

  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const options = {
    allowedPrefixes: Array.isArray(safeOpts.allowedPrefixes) ? safeOpts.allowedPrefixes : DEFAULT_OPTS.allowedPrefixes,
    deniedPrefixes: Array.isArray(safeOpts.deniedPrefixes) ? safeOpts.deniedPrefixes : DEFAULT_OPTS.deniedPrefixes,
    maxEdits: typeof safeOpts.maxEdits === 'number' && Number.isFinite(safeOpts.maxEdits) ? safeOpts.maxEdits : DEFAULT_OPTS.maxEdits,
    maxEditBytes: typeof safeOpts.maxEditBytes === 'number' && Number.isFinite(safeOpts.maxEditBytes) ? safeOpts.maxEditBytes : DEFAULT_OPTS.maxEditBytes,
    maxTotalBytes: typeof safeOpts.maxTotalBytes === 'number' && Number.isFinite(safeOpts.maxTotalBytes) ? safeOpts.maxTotalBytes : DEFAULT_OPTS.maxTotalBytes,
    maxFileBytes: typeof safeOpts.maxFileBytes === 'number' && Number.isFinite(safeOpts.maxFileBytes) ? safeOpts.maxFileBytes : DEFAULT_OPTS.maxFileBytes,
  };

  if (edits.length > options.maxEdits) {
    return { ok: false, error: 'too_many_edits', detail: `Edits count ${edits.length} exceeds maxEdits ${options.maxEdits}` };
  }

  const safeFiles = files && typeof files === 'object' ? files : {};
  const encoder = new TextEncoder();
  const workingFiles = {};

  for (const [k, v] of Object.entries(safeFiles)) {
    if (typeof v === 'string') {
      workingFiles[k] = v;
    }
  }

  const summaryMap = new Map();
  let totalNewTextBytes = 0;

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];

    // Plain object check: non-null object, not array, prototype is Object.prototype or null
    if (typeof edit !== 'object' || edit === null || Array.isArray(edit)) {
      return { ok: false, error: 'bad_shape', detail: `Edit ${i} is not a plain object` };
    }
    const proto = Object.getPrototypeOf(edit);
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, error: 'bad_shape', detail: `Edit ${i} is not a plain object` };
    }

    const keys = Object.keys(edit);
    if (keys.length !== 3 || !Object.prototype.hasOwnProperty.call(edit, 'path') || !Object.prototype.hasOwnProperty.call(edit, 'oldText') || !Object.prototype.hasOwnProperty.call(edit, 'newText')) {
      return { ok: false, error: 'bad_shape', detail: `Edit ${i} must have exact keys path, oldText, newText` };
    }

    const { path, oldText, newText } = edit;
    if (typeof path !== 'string' || typeof oldText !== 'string' || typeof newText !== 'string') {
      return { ok: false, error: 'bad_shape', detail: `Edit ${i} values must be strings` };
    }

    // Path rules: relative POSIX path, no leading '/', no backslash, no leading/trailing whitespace, no control chars, no '.', '..', empty, '.git' segment, not starting with '.github/'
    if (path.length === 0 || path.startsWith('/') || path.includes('\\') || path.trim() !== path) {
      return { ok: false, error: 'bad_path', detail: `Edit ${i}: invalid path syntax '${path}'` };
    }

    for (let c = 0; c < path.length; c++) {
      const code = path.charCodeAt(c);
      if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) {
        return { ok: false, error: 'bad_path', detail: `Edit ${i}: path contains control or NUL character` };
      }
    }

    const segments = path.split('/');
    for (const seg of segments) {
      if (seg === '' || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
        return { ok: false, error: 'bad_path', detail: `Edit ${i}: forbidden path segment '${seg}' in '${path}'` };
      }
    }

    if (path === '.github' || path.startsWith('.github/')) {
      return { ok: false, error: 'bad_path', detail: `Edit ${i}: '.github/' path is forbidden` };
    }

    // allowedPrefixes check
    if (options.allowedPrefixes.length > 0) {
      const matchesAllowed = options.allowedPrefixes.some((prefix) => typeof prefix === 'string' && path.startsWith(prefix));
      if (!matchesAllowed) {
        return { ok: false, error: 'path_not_allowed', detail: `Edit ${i}: '${path}' does not match allowedPrefixes` };
      }
    }

    // deniedPrefixes check (case-sensitive and case-insensitive)
    const lowerPath = path.toLowerCase();
    const matchesDenied = options.deniedPrefixes.some((prefix) => {
      if (typeof prefix !== 'string' || prefix.length === 0) return false;
      return path.startsWith(prefix) || lowerPath.startsWith(prefix.toLowerCase());
    });
    if (matchesDenied) {
      return { ok: false, error: 'denied_path', detail: `Edit ${i}: '${path}' matches deniedPrefixes` };
    }

    // Edit size check (per oldText / newText via TextEncoder)
    const oldBytesLen = encoder.encode(oldText).byteLength;
    const newBytesLen = encoder.encode(newText).byteLength;
    if (oldBytesLen > options.maxEditBytes || newBytesLen > options.maxEditBytes) {
      return { ok: false, error: 'edit_too_large', detail: `Edit ${i}: oldText or newText exceeds maxEditBytes (${options.maxEditBytes})` };
    }

    // No-op check
    if (oldText === newText) {
      return { ok: false, error: 'noop_edit', detail: `Edit ${i}: oldText equals newText` };
    }

    const existsInWorking = Object.prototype.hasOwnProperty.call(workingFiles, path);

    // New file vs existing file
    if (oldText === '') {
      if (existsInWorking) {
        return { ok: false, error: 'new_file_exists', detail: `Edit ${i}: cannot create '${path}', file already exists` };
      }
    } else {
      if (!existsInWorking) {
        return { ok: false, error: 'unknown_file', detail: `Edit ${i}: file '${path}' not found` };
      }
    }

    let nextContent;
    let bytesBefore;

    if (oldText === '') {
      bytesBefore = 0;
      nextContent = newText;
    } else {
      const currentContent = workingFiles[path];
      bytesBefore = encoder.encode(currentContent).byteLength;

      const firstIdx = currentContent.indexOf(oldText);
      if (firstIdx === -1) {
        return { ok: false, error: 'old_text_not_found', detail: `Edit ${i}: oldText not found in '${path}'` };
      }
      const secondIdx = currentContent.indexOf(oldText, firstIdx + oldText.length);
      if (secondIdx !== -1) {
        return { ok: false, error: 'old_text_not_unique', detail: `Edit ${i}: oldText occurs multiple times in '${path}'` };
      }

      // Exact slice replacement (no RegExp, no '$' replacement patterns)
      nextContent = currentContent.slice(0, firstIdx) + newText + currentContent.slice(firstIdx + oldText.length);
    }

    // Binary / NUL check
    if (nextContent.includes('\0')) {
      return { ok: false, error: 'binary_content', detail: `Edit ${i}: resulting content for '${path}' contains NUL byte` };
    }

    const bytesAfter = encoder.encode(nextContent).byteLength;
    if (bytesAfter > options.maxFileBytes) {
      return { ok: false, error: 'file_too_large', detail: `Edit ${i}: '${path}' size ${bytesAfter} exceeds maxFileBytes (${options.maxFileBytes})` };
    }

    totalNewTextBytes += newBytesLen;
    if (totalNewTextBytes > options.maxTotalBytes) {
      return { ok: false, error: 'total_too_large', detail: `Edit ${i}: sum of newText bytes ${totalNewTextBytes} exceeds maxTotalBytes (${options.maxTotalBytes})` };
    }

    workingFiles[path] = nextContent;

    if (!summaryMap.has(path)) {
      summaryMap.set(path, {
        path,
        replacements: 0,
        bytes_before: bytesBefore,
        bytes_after: bytesAfter,
      });
    }
    const entry = summaryMap.get(path);
    entry.replacements += 1;
    entry.bytes_after = bytesAfter;
  }

  return {
    ok: true,
    files: workingFiles,
    summary: Array.from(summaryMap.values()),
  };
}
