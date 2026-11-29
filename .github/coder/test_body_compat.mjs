import test from "node:test";
import assert from "node:assert/strict";
import {
  parseFrontmatter,
  discoverBody,
  buildCatalog,
  renderCatalogPrompt,
  loadSkill,
  SKILL_ROOTS
} from "./body_compat.js";

function makeFs(map) {
  return {
    async list(dir) {
      const prefix = dir.endsWith("/") ? dir : dir + "/";
      const namesSet = new Set();
      const dirsSet = new Set();
      for (const k of Object.keys(map)) {
        if (k === dir) continue;
        if (k.startsWith(prefix)) {
          const rel = k.slice(prefix.length);
          const parts = rel.split("/");
          if (parts.length === 1) {
            namesSet.add(parts[0]);
          } else {
            dirsSet.add(parts[0]);
          }
        }
      }
      const result = [];
      for (const name of namesSet) {
        result.push({ name, type: "file" });
      }
      for (const d of dirsSet) {
        result.push({ name: d, type: "dir" });
      }
      return result;
    },
    async read(path) {
      if (Object.prototype.hasOwnProperty.call(map, path)) {
        return map[path];
      }
      return null;
    }
  };
}

test("frontmatter scalars, inline list, block list, folded scalar, CRLF", () => {
  const nl = String.fromCharCode(10);
  const cr = String.fromCharCode(13);
  const text = "---" + nl +
    'title: "My Title"' + nl +
    "active: true" + nl +
    "count: '10'" + nl +
    "tags: [foo, bar, 'baz']" + nl +
    "items:" + nl +
    "  - item1" + nl +
    "  - " + '"item2"' + nl +
    "folded: >" + nl +
    "  line one" + nl +
    "  line two" + nl +
    "---" + cr + nl +
    "Body text here";
  
  const res = parseFrontmatter(text);
  assert.equal(res.data.title, "My Title");
  assert.equal(res.data.active, true);
  assert.equal(res.data.count, "10");
  assert.deepEqual(res.data.tags, ["foo", "bar", "baz"]);
  assert.deepEqual(res.data.items, ["item1", "item2"]);
  assert.equal(res.data.folded, "line one line two");
  assert.equal(res.body, "Body text here");
});

test("no frontmatter", () => {
  const text = "Just plain text";
  const res = parseFrontmatter(text);
  assert.deepEqual(res.data, {});
  assert.equal(res.body, "Just plain text");
});

test("AGENTS.md wins over CLAUDE.md with alsoPresent", async () => {
  const fs = makeFs({
    "AGENTS.md": "Agents instructions",
    "CLAUDE.md": "Claude instructions"
  });
  const res = await discoverBody(fs);
  assert.equal(res.instructions.path, "AGENTS.md");
  assert.equal(res.instructions.via, "AGENTS.md");
  assert.deepEqual(res.instructions.alsoPresent, ["CLAUDE.md"]);
});

test("CLAUDE.md fallback when AGENTS.md missing", async () => {
  const fs = makeFs({
    "CLAUDE.md": "Claude fallback"
  });
  const res = await discoverBody(fs);
  assert.equal(res.instructions.path, "CLAUDE.md");
  assert.equal(res.instructions.via, "CLAUDE.md fallback");
  assert.equal(res.instructions.alsoPresent, undefined);
});

test("skills discovered from .claude/skills and .agents/skills with precedence (agents wins, warns)", async () => {
  const fs = makeFs({
    ".agents/skills/foo/SKILL.md": "---\nname: foo\ndescription: agents foo\n---\nAgents foo body",
    ".claude/skills/foo/SKILL.md": "---\nname: foo\ndescription: claude foo\n---\nClaude foo body"
  });
  const res = await discoverBody(fs);
  assert.equal(res.skills.length, 1);
  assert.equal(res.skills[0].source, ".agents/skills");
  assert.equal(res.skills[0].description, "agents foo");
  assert.equal(res.warnings.some(w => w.includes("collision")), true);
});

test("skill with no description warns", async () => {
  const fs = makeFs({
    ".claude/skills/nodesc/SKILL.md": "---\nname: nodesc\n---\nbody"
  });
  const res = await discoverBody(fs);
  assert.equal(res.skills[0].description, "");
  assert.equal(res.warnings.some(w => w.includes("missing description")), true);
});

test("allowed-tools string and list forms", async () => {
  const fs = makeFs({
    ".claude/skills/t1/SKILL.md": "---\nname: t1\ndescription: d\nallowed-tools: Bash, Grep\n---\nb",
    ".claude/skills/t2/SKILL.md": "---\nname: t2\ndescription: d\nallowed-tools: [Read, Write]\n---\nb"
  });
  const res = await discoverBody(fs);
  assert.deepEqual(res.skills[0].allowedTools, ["Bash", "Grep"]);
  assert.deepEqual(res.skills[1].allowedTools, ["Read", "Write"]);
});

test("disable-model-invocation skill excluded from catalog but present in discoverBody", async () => {
  const fs = makeFs({
    ".claude/skills/secret/SKILL.md": "---\nname: secret\ndescription: s\ndisable-model-invocation: true\n---\nb"
  });
  const res = await discoverBody(fs);
  assert.equal(res.skills.length, 1);
  const cat = buildCatalog(res);
  assert.equal(cat.skills.length, 0);
});

test("subagent frontmatter with tools as comma string", async () => {
  const fs = makeFs({
    ".claude/agents/helper.md": "---\nname: helper\ndescription: help agent\ntools: Bash, View\n---\nAgent prompt"
  });
  const res = await discoverBody(fs);
  assert.equal(res.agents.length, 1);
  assert.equal(res.agents[0].name, "helper");
  assert.deepEqual(res.agents[0].tools, ["Bash", "View"]);
  assert.equal(res.agents[0].prompt, "Agent prompt");
});

test("command dropped when a skill has the same name", async () => {
  const fs = makeFs({
    ".claude/skills/deploy/SKILL.md": "---\nname: deploy\ndescription: deploy skill\n---\nb",
    ".claude/commands/deploy.md": "Description from command"
  });
  const res = await discoverBody(fs);
  assert.equal(res.commands.length, 0);
  assert.equal(res.warnings.some(w => w.includes("Command dropped")), true);
});

test(".mcp.json never leaks env values, args or headers", async () => {
  const mcpData = JSON.stringify({
    mcpServers: {
      mySrv: {
        url: "http://localhost:3000",
        env: { SECRET_KEY: "SECRET-VALUE-123" },
        args: ["SECRET-VALUE-123"],
        headers: { Authorization: "SECRET-VALUE-123" }
      }
    }
  });
  const fs = makeFs({
    ".mcp.json": mcpData
  });
  const res = await discoverBody(fs);
  const catalog = buildCatalog(res);
  const prompt = renderCatalogPrompt(catalog);
  const serializedRes = JSON.stringify(res);

  assert.equal(serializedRes.includes("SECRET-VALUE-123"), false);
  assert.equal(prompt.includes("SECRET-VALUE-123"), false);
  assert.deepEqual(res.mcpServers[0].envKeys, ["SECRET_KEY"]);
});

test("invalid .mcp.json and settings.json produce warnings and no throw", async () => {
  const fs = makeFs({
    ".mcp.json": "invalid json",
    ".claude/settings.json": "invalid json"
  });
  const res = await discoverBody(fs);
  assert.equal(res.warnings.length, 2);
});

test("settings.json hooks report event, matcher and count, never command text", async () => {
  const settingsData = JSON.stringify({
    hooks: {
      preCommit: {
        "*.js": [
          "SECRET-HOOK-CMD --arg"
        ]
      }
    }
  });
  const fs = makeFs({
    ".claude/settings.json": settingsData
  });
  const res = await discoverBody(fs);
  assert.equal(res.hooks.length, 1);
  assert.equal(res.hooks[0].event, "preCommit");
  assert.equal(res.hooks[0].matcher, "*.js");
  assert.equal(res.hooks[0].count, 1);

  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes("SECRET-HOOK-CMD"), false);
});

test("loadSkill returns body without frontmatter and correct name", async () => {
  const fs = makeFs({
    ".claude/skills/mySK/SKILL.md": "---\nname: mySK\ndescription: d\n---\nSkill body content"
  });
  const res = await discoverBody(fs);
  const loaded = await loadSkill(fs, res.skills[0]);
  assert.equal(loaded.name, "mySK");
  assert.equal(loaded.body, "Skill body content");
});

test("async fsLike works", async () => {
  const fs = {
    async list(dir) {
      if (dir === ".claude/skills") return [{ name: "foo", type: "dir" }];
      if (dir === ".claude/skills/foo") return [{ name: "SKILL.md", type: "file" }];
      return [];
    },
    async read(path) {
      if (path === ".claude/skills/foo/SKILL.md") return "---\nname: foo\ndescription: async\n---\nbody";
      return null;
    }
  };
  const res = await discoverBody(fs);
  assert.equal(res.skills.length, 1);
  assert.equal(res.skills[0].name, "foo");
});

test("file larger than maxFileBytes skipped with warning", async () => {
  const fs = makeFs({
    "CLAUDE.md": "A".repeat(200)
  });
  const res = await discoverBody(fs, { maxFileBytes: 50 });
  assert.equal(res.instructions, null);
  assert.equal(res.warnings.some(w => w.includes("maxFileBytes")), true);
});

test("maxFiles budget stops reading and warns", async () => {
  const fs = makeFs({
    "CLAUDE.md": "claude",
    "AGENTS.md": "agents"
  });
  const res = await discoverBody(fs, { maxFiles: 0 });
  assert.equal(res.instructions, null);
  assert.equal(res.warnings.some(w => w.includes("Max files budget exceeded")), true);
});

test("symlink and unsafe path entries skipped with warnings", async () => {
  const fs = {
    async list(dir) {
      if (dir === ".claude/skills") {
        return [
          { name: "..", type: "dir" },
          { name: "link", type: "symlink" },
          { name: "valid_dir", type: "dir" }
        ];
      }
      if (dir === ".claude/skills/valid_dir") {
        return [{ name: "SKILL.md", type: "file" }];
      }
      return [];
    },
    async read(path) {
      if (path === ".claude/skills/valid_dir/SKILL.md") {
        return "---\nname: valid_dir\ndescription: d\n---\nb";
      }
      return null;
    }
  };
  const res = await discoverBody(fs);
  assert.equal(res.warnings.some(w => w.includes("Skipped symlink entry: link")), true);
  assert.equal(res.warnings.some(w => w.includes("Skipped unsafe path entry: ..")), true);
});

test("result.support and result.executionAllowed === false even when opts tries to pass executionAllowed true", async () => {
  const fs = makeFs({});
  const res = await discoverBody(fs, { executionAllowed: true });
  assert.equal(res.executionAllowed, false);
  assert.equal(typeof res.support.instructions, "string");
  assert.equal(typeof res.support.mcpServers, "string");
});
