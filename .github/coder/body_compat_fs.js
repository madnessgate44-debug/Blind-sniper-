import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";

export async function createRootFs(rootPath, opts = {}) {
  const maxEntries = typeof opts.maxEntries === "number" ? opts.maxEntries : 2000;
  const maxFileBytes = typeof opts.maxFileBytes === "number" ? opts.maxFileBytes : 2000000;

  let realRoot;
  try {
    realRoot = await fs.realpath(rootPath);
  } catch {
    realRoot = path.resolve(rootPath);
  }

  let rootDev, rootIno;
  try {
    const rStat = await fs.lstat(realRoot);
    rootDev = rStat.dev;
    rootIno = rStat.ino;
  } catch {
    rootDev = null;
    rootIno = null;
  }

  let reads = 0;
  let lists = 0;
  let refused = 0;

  async function verifyRoot() {
    if (rootDev === null || rootIno === null) return false;
    try {
      const rStat = await fs.lstat(realRoot);
      if (!rStat.isDirectory()) return false;
      if (rStat.dev !== rootDev || rStat.ino !== rootIno) return false;
      return true;
    } catch {
      return false;
    }
  }

  function isUnsafePath(p) {
    if (typeof p !== "string") return true;
    if (p.includes("\0")) return true;
    if (p.includes("\\")) return true;
    if (path.isAbsolute(p)) return true;
    const segments = p.split("/");
    if (segments.includes("..")) return true;
    return false;
  }

  async function resolveSafePath(p) {
    if (isUnsafePath(p)) {
      return null;
    }
    const normalized = p === "." ? "" : p;
    const joined = path.join(realRoot, normalized);
    const resolved = path.resolve(joined);
    const rel = path.relative(realRoot, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return null;
    }
    return resolved;
  }

  async function hasNoSymlinkAncestors(targetPath) {
    const rel = path.relative(realRoot, targetPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
    if (rel === "" || rel === ".") return true;
    const segments = rel.split(path.sep);
    let current = realRoot;
    for (const segment of segments) {
      if (!segment || segment === ".") continue;
      current = path.join(current, segment);
      try {
        const stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) {
          return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  return {
    async list(dir) {
      if (!(await verifyRoot())) {
        refused++;
        return [];
      }
      if (isUnsafePath(dir)) {
        refused++;
        return [];
      }
      lists++;
      const safePath = await resolveSafePath(dir);
      if (!safePath) {
        refused++;
        return [];
      }
      try {
        const okAncestors = await hasNoSymlinkAncestors(safePath);
        if (!okAncestors) {
          return [];
        }
        const stat = await fs.lstat(safePath);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          return [];
        }
        const entries = await fs.readdir(safePath, { withFileTypes: true });
        const results = [];
        for (const entry of entries) {
          if (results.length >= maxEntries) break;
          let type = "other";
          if (entry.isSymbolicLink()) {
            type = "symlink";
          } else if (entry.isFile()) {
            type = "file";
          } else if (entry.isDirectory()) {
            type = "dir";
          }
          results.push({
            name: entry.name,
            type
          });
        }
        return results;
      } catch {
        return [];
      }
    },

    async read(filePath) {
      if (!(await verifyRoot())) {
        refused++;
        return null;
      }
      if (isUnsafePath(filePath)) {
        refused++;
        return null;
      }
      reads++;
      const safePath = await resolveSafePath(filePath);
      if (!safePath) {
        refused++;
        return null;
      }
      let handle = null;
      try {
        const okAncestors = await hasNoSymlinkAncestors(safePath);
        if (!okAncestors) {
          return null;
        }
        const stat = await fs.lstat(safePath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          return null;
        }
        if (stat.size > maxFileBytes) {
          return null;
        }

        handle = await fs.open(
          safePath,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
        );
        const hStat = await handle.stat();
        if (!hStat.isFile() || hStat.nlink !== 1 || hStat.size > maxFileBytes) {
          return null;
        }
        if (hStat.dev !== stat.dev || hStat.ino !== stat.ino) {
          return null;
        }

        const chunkSize = 65536;
        const buf = Buffer.alloc(maxFileBytes + 1);
        let totalRead = 0;
        let position = 0;

        while (totalRead <= maxFileBytes) {
          const toRead = Math.min(chunkSize, maxFileBytes + 1 - totalRead);
          const { bytesRead } = await handle.read(buf, totalRead, toRead, position);
          if (bytesRead === 0) {
            break;
          }
          totalRead += bytesRead;
          position += bytesRead;
        }

        if (totalRead > maxFileBytes || totalRead !== hStat.size) {
          return null;
        }

        return buf.toString("utf8", 0, totalRead);
      } catch {
        return null;
      } finally {
        if (handle) {
          try {
            await handle.close();
          } catch {}
        }
      }
    },

    stats() {
      return { reads, lists, refused };
    }
  };
}
