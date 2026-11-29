import fs from "node:fs/promises";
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

  let reads = 0;
  let lists = 0;
  let refused = 0;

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
        const content = await fs.readFile(safePath, "utf8");
        return content;
      } catch {
        return null;
      }
    },

    stats() {
      return { reads, lists, refused };
    }
  };
}
