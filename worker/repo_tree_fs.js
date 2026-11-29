export async function createGithubTreeFs({ owner, repo, sha, token, fetchImpl, signal: treeSignal, maxEntries = 5000, maxFileBytes = 100000, maxReads = 10, maxTotalBytes = 500000, maxTreeBytes = 1000000 }) {
  if (
    typeof owner !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(owner) ||
    typeof repo !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(repo) ||
    typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha) ||
    typeof token !== 'string' || token.length === 0 ||
    typeof fetchImpl !== 'function'
  ) {
    return { ok: false, error: 'bad_input' };
  }

  let statsData = { entries: 0, reads: 0, refused: 0, failed: 0, totalBytes: 0, capped: false };

  function isSafePath(p) {
    if (typeof p !== 'string' || p.length === 0 || p.length > 300) return false;
    if (p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
    const segments = p.split('/');
    for (const seg of segments) {
      if (seg === '' || seg === '.' || seg === '..') return false;
    }
    return true;
  }

  async function readBounded(res, maxBytes) {
    if (res && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              try {
                await reader.cancel();
              } catch {}
              return { tooLarge: true };
            }
          }
        }
      } catch {
        return { error: true };
      }

      const full = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        full.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const text = new TextDecoder().decode(full);
      return { text };
    } else {
      let text;
      try {
        text = await res.text();
      } catch {
        return { error: true };
      }
      const byteLen = new TextEncoder().encode(text).length;
      if (byteLen > maxBytes) {
        return { tooLarge: true };
      }
      return { text };
    }
  }

  const treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/${sha}?recursive=1`;
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'blind-sniper-coder'
  };

  let res;
  try {
<<<<<<< madnessgate44-debug-patch-34
    res = await fetchImpl(treeUrl, treeSignal ? { headers, redirect: 'manual', signal: treeSignal } : { headers, redirect: 'manual' });
=======
    res = await fetchImpl(treeUrl, { headers, redirect: 'manual' });
>>>>>>> madnessgate44-debug-patch-33
  } catch {
    return { ok: false, error: 'tree_unavailable' };
  }

  if (!res || res.status !== 200) {
    return { ok: false, error: 'tree_unavailable' };
  }

  if (res.headers && typeof res.headers.get === 'function') {
    const cl = res.headers.get('content-length');
    if (cl) {
      const len = Number(cl);
      if (!Number.isNaN(len) && len > maxTreeBytes) {
        return { ok: false, error: 'tree_truncated' };
      }
    }
  }

  const boundedTree = await readBounded(res, maxTreeBytes);
  if (boundedTree.tooLarge || boundedTree.error) {
    return { ok: false, error: 'tree_truncated' };
  }

  let treeData;
  try {
    treeData = JSON.parse(boundedTree.text);
  } catch {
    return { ok: false, error: 'tree_unavailable' };
  }

  if (!treeData || treeData.truncated === true || !Array.isArray(treeData.tree)) {
    return { ok: false, error: 'tree_truncated' };
  }

  if (treeData.tree.length > maxEntries) {
    return { ok: false, error: 'tree_truncated' };
  }

  const dirs = new Set();
  const files = new Map();
  const symlinks = new Map();

  for (const item of treeData.tree) {
    const p = item && item.path;
    if (!isSafePath(p)) continue;

    const type = item.type;
    const mode = item.mode;
    const size = typeof item.size === 'number' ? item.size : 0;

    if (type === 'blob') {
      if (mode === '120000') {
        symlinks.set(p, 'symlink');
      } else {
        files.set(p, size);
        statsData.entries++;
        let parts = p.split('/');
        parts.pop();
        let cur = '';
        for (const part of parts) {
          cur = cur ? cur + '/' + part : part;
          dirs.add(cur);
        }
      }
    } else if (type === 'tree') {
      if (mode === '160000') {
        symlinks.set(p, 'symlink');
      } else {
        dirs.add(p);
        statsData.entries++;
        let parts = p.split('/');
        parts.pop();
        let cur = '';
        for (const part of parts) {
          cur = cur ? cur + '/' + part : part;
          dirs.add(cur);
        }
      }
    } else if (type === 'commit' || mode === '160000' || mode === '120000') {
      symlinks.set(p, 'symlink');
    }
  }

  dirs.add('.');

  const childrenByDir = new Map();

  for (const d of dirs) {
    if (!childrenByDir.has(d)) {
      childrenByDir.set(d, new Map());
    }
  }

  for (const d of dirs) {
    if (d === '.') continue;
    const lastSlash = d.lastIndexOf('/');
    const parent = lastSlash === -1 ? '.' : d.slice(0, lastSlash);
    const name = lastSlash === -1 ? d : d.slice(lastSlash + 1);
    if (childrenByDir.has(parent)) {
      childrenByDir.get(parent).set(name, 'dir');
    }
  }

  for (const [f] of files) {
    const lastSlash = f.lastIndexOf('/');
    const parent = lastSlash === -1 ? '.' : f.slice(0, lastSlash);
    const name = lastSlash === -1 ? f : f.slice(lastSlash + 1);
    if (childrenByDir.has(parent)) {
      childrenByDir.get(parent).set(name, 'file');
    }
  }

  for (const [s] of symlinks) {
    const lastSlash = s.lastIndexOf('/');
    const parent = lastSlash === -1 ? '.' : s.slice(0, lastSlash);
    const name = lastSlash === -1 ? s : s.slice(lastSlash + 1);
    if (childrenByDir.has(parent)) {
      childrenByDir.get(parent).set(name, 'symlink');
    }
  }

  const cachedLists = new Map();
  for (const [d, map] of childrenByDir.entries()) {
    const arr = [];
    for (const [name, type] of map.entries()) {
      arr.push({ name, type });
    }
    arr.sort((a, b) => a.name.localeCompare(b.name));
    cachedLists.set(d, arr);
  }

  const fs = {
    list(dir) {
      if (dir !== '.') {
        if (!isSafePath(dir)) {
          throw new Error('ENOENT');
        }
        if (files.has(dir) || symlinks.has(dir)) {
          throw new Error('ENOTDIR');
        }
        if (!cachedLists.has(dir)) {
          throw new Error('ENOENT');
        }
      }
      return cachedLists.get(dir) || [];
    },

    async read(path, signal) {
      if (!isSafePath(path) || !files.has(path)) {
        statsData.refused++;
        throw new Error('refused');
      }
      const treeSize = files.get(path);
      if (treeSize > maxFileBytes) {
        statsData.refused++;
        statsData.capped = true;
        throw new Error('refused');
      }
      if (statsData.reads >= maxReads) {
        statsData.refused++;
        statsData.capped = true;
        throw new Error('refused');
      }

      statsData.reads++;

      const encodedSegments = path.split('/').map(seg => encodeURIComponent(seg)).join('/');
      const contentsUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedSegments}?ref=${sha}`;
      const contentHeaders = {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github.raw+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'blind-sniper-coder'
      };

      let resContent;
      try {
<<<<<<< madnessgate44-debug-patch-34
        resContent = await fetchImpl(contentsUrl, signal ? { headers: contentHeaders, redirect: 'manual', signal } : { headers: contentHeaders, redirect: 'manual' });
=======
        resContent = await fetchImpl(contentsUrl, { headers: contentHeaders, redirect: 'manual' });
>>>>>>> madnessgate44-debug-patch-33
      } catch {
        statsData.failed++;
        throw new Error('read_failed');
      }

      if (!resContent || resContent.status !== 200) {
        statsData.failed++;
        throw new Error('read_failed');
      }

      const bounded = await readBounded(resContent, maxFileBytes);
      if (bounded.error) {
        statsData.failed++;
        throw new Error('read_failed');
      }
      if (bounded.tooLarge) {
        statsData.refused++;
        statsData.capped = true;
        throw new Error('refused');
      }

      const contentText = bounded.text;
      const byteLength = new TextEncoder().encode(contentText).length;
      if (byteLength > maxFileBytes) {
        statsData.refused++;
        statsData.capped = true;
        throw new Error('refused');
      }
      if (statsData.totalBytes + byteLength > maxTotalBytes) {
        statsData.refused++;
        statsData.capped = true;
        throw new Error('refused');
      }

      statsData.totalBytes += byteLength;

      return contentText;
    }
  };

  return {
    ok: true,
    fs,
    stats() {
      return { ...statsData };
    }
  };
}
