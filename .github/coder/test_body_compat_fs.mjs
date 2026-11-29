import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRootFs } from "./body_compat_fs.js";
import { discoverBody, loadSkill } from "./body_compat.js";

test("body_compat_fs adapter tests", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "body-compat-fs-"));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "body-compat-outside-"));

  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  // Setup test environment
  await fs.writeFile(path.join(tmpDir, "file.txt"), "hello world");
  await fs.mkdir(path.join(tmpDir, "sub"));
  await fs.writeFile(path.join(tmpDir, "sub", "nested.txt"), "nested");

  await fs.symlink(path.join(tmpDir, "file.txt"), path.join(tmpDir, "link_file"));
  await fs.symlink(path.join(tmpDir, "sub"), path.join(tmpDir, "link_dir"));

  const outsideFile = path.join(outsideDir, "secret.txt");
  await fs.writeFile(outsideFile, "OUTSIDE_SECRET");
  await fs.symlink(outsideFile, path.join(tmpDir, "outside_link"));

  const rootFs = await createRootFs(tmpDir);

  await test("1. list(\".\") and nested listing report file, dir and symlink types correctly", async () => {
    const rootList = await rootFs.list(".");
    const fileEntry = rootList.find(e => e.name === "file.txt");
    const subEntry = rootList.find(e => e.name === "sub");
    const linkFileEntry = rootList.find(e => e.name === "link_file");
    const linkDirEntry = rootList.find(e => e.name === "link_dir");

    assert.equal(fileEntry?.type, "file");
    assert.equal(subEntry?.type, "dir");
    assert.equal(linkFileEntry?.type, "symlink");
    assert.equal(linkDirEntry?.type, "symlink");

    const subList = await rootFs.list("sub");
    assert.equal(subList.length, 1);
    assert.equal(subList[0].name, "nested.txt");
    assert.equal(subList[0].type, "file");
  });

  await test("2. read returns text for regular file, null for symlink, dir, missing, oversized", async () => {
    const content = await rootFs.read("file.txt");
    assert.equal(content, "hello world");

    const linkContent = await rootFs.read("link_file");
    assert.equal(linkContent, null);

    const dirContent = await rootFs.read("sub");
    assert.equal(dirContent, null);

    const missingContent = await rootFs.read("missing.txt");
    assert.equal(missingContent, null);

    const smallFs = await createRootFs(tmpDir, { maxFileBytes: 3 });
    const oversized = await smallFs.read("file.txt");
    assert.equal(oversized, null);
  });

  await test("3. unsafe paths are refused and counted in stats().refused", async () => {
    const initialStats = rootFs.stats();
    const initialRefused = initialStats.refused;

    assert.deepEqual(await rootFs.list("../"), []);
    assert.equal(await rootFs.read("/etc/passwd"), null);
    assert.equal(await rootFs.read("foo\\bar"), null);
    assert.equal(await rootFs.read("foo\u0000bar"), null);
    assert.deepEqual(await rootFs.list("..\\../etc"), []);

    const finalStats = rootFs.stats();
    assert.equal(finalStats.refused >= initialRefused + 5, true);
  });

  await test("4. symlink pointing OUTSIDE the root is never read and discoverBody ignores it", async () => {
    const outsideContent = await rootFs.read("outside_link");
    assert.equal(outsideContent, null);

    const discovery = await discoverBody(rootFs, { mode: "claude" });
    const jsonStr = JSON.stringify(discovery);
    assert.equal(jsonStr.includes("OUTSIDE_SECRET"), false);
  });

  await test("5. maxEntries cap", async () => {
    const cappedFs = await createRootFs(tmpDir, { maxEntries: 1 });
    const list = await cappedFs.list(".");
    assert.equal(list.length, 1);
  });

  await test("6. integration: Lemo-shaped fixture and discoverBody / loadSkill", async () => {
    const lemoDir = await fs.mkdtemp(path.join(os.tmpdir(), "body-compat-lemo-"));
    t.after(async () => {
      await fs.rm(lemoDir, { recursive: true, force: true });
    });

    await fs.mkdir(path.join(lemoDir, ".claude-plugin"), { recursive: true });
    await fs.mkdir(path.join(lemoDir, "plugin", ".claude-plugin"), { recursive: true });
    await fs.mkdir(path.join(lemoDir, "plugin", "skills", "lemo-opuscar", "scripts"), { recursive: true });

    await fs.writeFile(
      path.join(lemoDir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: "lemolab",
        plugins: [{ name: "lemo-opuscar", source: "./plugin" }]
      })
    );

    await fs.writeFile(
      path.join(lemoDir, "plugin", ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "lemo-opuscar",
        license: "MIT AND CC-BY-NC-4.0"
      })
    );

    await fs.writeFile(
      path.join(lemoDir, "plugin", "skills", "lemo-opuscar", "SKILL.md"),
      "---\nname: lemo-opuscar\ndescription: Lemo opuscar skill description\n---\nSkill content here."
    );

    const markerFile = path.join(lemoDir, "marker.txt");
    await fs.writeFile(
      path.join(lemoDir, "plugin", "skills", "lemo-opuscar", "scripts", "setup.sh"),
      `#!/bin/sh\necho "executed" > "${markerFile}"\n`
    );

    await fs.writeFile(path.join(lemoDir, "CLAUDE.md"), "@AGENTS.md");
    await fs.writeFile(path.join(lemoDir, "AGENTS.md"), "AGENTS instructions text");

    const lemoFs = await createRootFs(lemoDir);
    const result = await discoverBody(lemoFs, { mode: "claude" });

    assert.equal(result.plugins.length, 1);
    assert.equal(result.skills.length, 1);
    assert.equal(result.skills[0].baseDir, "plugin/skills/lemo-opuscar");
    assert.deepEqual(result.skills[0].scripts, ["setup.sh"]);
    assert.equal(result.instructions.text.trim(), "AGENTS instructions text");
    assert.deepEqual(result.instructions.imports, ["AGENTS.md"]);
    assert.equal(result.executionAllowed, false);
    assert.deepEqual(result.executableSurfaces, [
      { kind: "skill-script", path: "plugin/skills/lemo-opuscar/scripts/setup.sh", executed: false }
    ]);

    const markerExistsBefore = await fs.stat(markerFile).then(() => true).catch(() => false);
    assert.equal(markerExistsBefore, false);

    const loadedSkill = await loadSkill(lemoFs, result.skills[0], { skills: result.skills });
    assert.notEqual(loadedSkill, null);
    assert.equal(typeof loadedSkill, "object");

    const markerExistsAfter = await fs.stat(markerFile).then(() => true).catch(() => false);
    assert.equal(markerExistsAfter, false);
  });

  await test("7. hardening: hardlinks, exact maxFileBytes, fifo non-hanging, root replacement, O_NOFOLLOW check", async () => {
    // (a) hardlink refusal
    const hTarget = path.join(tmpDir, "hard_target.txt");
    const hLink = path.join(tmpDir, "hard_link.txt");
    await fs.writeFile(hTarget, "hardlink content");
    await fs.link(hTarget, hLink);
    const resHard = await rootFs.read("hard_link.txt");
    assert.equal(resHard, null);

    // (b) maxFileBytes exact boundary
    const exactFs = await createRootFs(tmpDir, { maxFileBytes: 5 });
    await fs.writeFile(path.join(tmpDir, "exact5.txt"), "12345");
    await fs.writeFile(path.join(tmpDir, "over6.txt"), "123456");
    assert.equal(await exactFs.read("exact5.txt"), "12345");
    assert.equal(await exactFs.read("over6.txt"), null);

    // (c) FIFO test with timeout
    const fifoPath = path.join(tmpDir, "myfifo");
    let fifoCreated = false;
    try {
      execFileSync("mkfifo", [fifoPath]);
      fifoCreated = true;
    } catch {}

    if (fifoCreated) {
      const p = rootFs.read("myfifo");
      const timeoutP = new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000));
      const res = await Promise.race([p, timeoutP]);
      assert.notEqual(res, "timeout");
      assert.equal(res, null);
    }

    // (d) root replaced after createRootFs
    const replaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "body-compat-replace-"));
    const altFs = await createRootFs(replaceDir);
    const oldReplaceDir = replaceDir + "-old";
    await fs.rename(replaceDir, oldReplaceDir);
    await fs.mkdir(replaceDir);
    await fs.writeFile(path.join(replaceDir, "AGENTS.md"), "new root agents");
    assert.equal(await altFs.read("AGENTS.md"), null);
    assert.deepEqual(await altFs.list("."), []);
    await fs.rm(replaceDir, { recursive: true, force: true });
    await fs.rm(oldReplaceDir, { recursive: true, force: true });

    // (e) O_NOFOLLOW source check
    const codeSource = await fs.readFile(path.join(import.meta.dirname, "body_compat_fs.js"), "utf8");
    assert.equal(codeSource.includes("O_NOFOLLOW"), true);
  });

  await test("9. short-read correctness and no single-shot read check", async () => {
    const chunk = "0123456789abcdef";
    const largeContent = chunk.repeat(62500); // exactly 1,000,000 bytes
    await fs.writeFile(path.join(tmpDir, "large1m.txt"), largeContent);

    const largeFs = await createRootFs(tmpDir);
    const readBack = await largeFs.read("large1m.txt");
    assert.notEqual(readBack, null);
    assert.equal(readBack.length, 1000000);
    assert.equal(readBack, largeContent);

    const codeSource = await fs.readFile(path.join(import.meta.dirname, "body_compat_fs.js"), "utf8");
    assert.equal(codeSource.includes("handle.read(buf, 0, maxFileBytes + 2"), false);
  });
});
