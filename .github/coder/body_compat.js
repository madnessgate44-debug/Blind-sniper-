export const SKILL_ROOTS = [".agents/skills", ".claude/skills", ".opencode/skills", "chatgpt-home/skills"];
export const EXECUTION_ALLOWED = false;

export function parseFrontmatter(text) {
  if (!text) return { data: {}, body: "" };
  const nl = String.fromCharCode(10);
  const cr = String.fromCharCode(13);
  const lines = text.split(nl);
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return { data: {}, body: text };
  }
  let idx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      idx = i;
      break;
    }
  }
  if (idx === -1) {
    return { data: {}, body: text };
  }
  const fmLines = lines.slice(1, idx);
  const bodyLines = lines.slice(idx + 1);
  const data = {};
  let currentKey = null;
  let currentMode = null;
  let blockLines = [];

  const flushBlock = () => {
    if (currentKey && currentMode) {
      if (currentMode === ">") {
        data[currentKey] = blockLines.join(" ");
      } else if (currentMode === "|") {
        data[currentKey] = blockLines.join(nl);
      } else if (currentMode === "block-list") {
        data[currentKey] = blockLines;
      }
    }
    currentKey = null;
    currentMode = null;
    blockLines = [];
  };

  for (let i = 0; i < fmLines.length; i++) {
    const rawLine = fmLines[i];
    const line = rawLine.replace(cr, "");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (currentMode === "block-list" && trimmed.startsWith("-")) {
      let item = trimmed.slice(1).trim();
      if ((item.startsWith('"') && item.endsWith('"')) || (item.startsWith("'") && item.endsWith("'"))) {
        item = item.slice(1, -1);
      }
      if (item === "true") item = true;
      else if (item === "false") item = false;
      blockLines.push(item);
      continue;
    } else if (currentMode && (currentMode === ">" || currentMode === "|")) {
      if (rawLine.startsWith("  ") || rawLine === "") {
        blockLines.push(trimmed);
        continue;
      } else {
        flushBlock();
      }
    } else if (currentMode) {
      flushBlock();
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const rest = line.slice(colonIdx + 1).trim();

    if (!rest) {
      currentKey = key;
      if (i + 1 < fmLines.length && fmLines[i + 1].trim().startsWith("-")) {
        currentMode = "block-list";
      } else {
        currentMode = "|";
      }
      blockLines = [];
    } else if (rest === ">" || rest === "|") {
      currentKey = key;
      currentMode = rest;
      blockLines = [];
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      const inner = rest.slice(1, -1).trim();
      const parts = inner ? inner.split(",") : [];
      const list = [];
      for (let p of parts) {
        let val = p.trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (val === "true") val = true;
        else if (val === "false") val = false;
        if (val !== "") list.push(val);
      }
      data[key] = list;
    } else {
      let val = rest;
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (val === "true") val = true;
      else if (val === "false") val = false;
      data[key] = val;
    }
  }
  flushBlock();

  let bodyText = bodyLines.join(nl);
  if (bodyText.startsWith(cr)) bodyText = bodyText.slice(1);
  return { data, body: bodyText };
}

function isUnsafeName(name) {
  if (!name || name === "" || name === "." || name === "..") return true;
  if (name.indexOf("..") !== -1) return true;
  if (name.indexOf("/") !== -1) return true;
  if (name.indexOf("\\") !== -1) return true;
  if (name.indexOf(String.fromCharCode(0)) !== -1) return true;
  return false;
}

export async function discoverBody(fsLike, opts = {}) {
  const maxFiles = opts.maxFiles ?? 400;
  const maxFileBytes = opts.maxFileBytes ?? 100000;
  const maxTotalBytes = opts.maxTotalBytes ?? 2000000;

  const warnings = [];
  let filesReadCount = 0;
  let totalBytesRead = 0;

  async function safeRead(path) {
    if (filesReadCount >= maxFiles) {
      warnings.push("Max files budget exceeded at path: " + path);
      return null;
    }
    if (totalBytesRead >= maxTotalBytes) {
      warnings.push("Max total bytes budget exceeded at path: " + path);
      return null;
    }
    filesReadCount++;
    let content;
    try {
      content = await fsLike.read(path);
    } catch (e) {
      content = null;
    }
    if (content === null || content === undefined) return null;
    const byteLen = Buffer.byteLength(content, "utf8");
    if (byteLen > maxFileBytes) {
      warnings.push("File exceeds maxFileBytes limit: " + path);
      return null;
    }
    totalBytesRead += byteLen;
    return content;
  }

  async function safeList(dirPath) {
    let entries;
    try {
      entries = await fsLike.list(dirPath);
    } catch (e) {
      entries = null;
    }
    if (!Array.isArray(entries)) return [];
    const valid = [];
    for (const entry of entries) {
      if (!entry || !entry.name) {
        warnings.push("Skipped entry with missing name in " + dirPath);
        continue;
      }
      if (entry.type === "symlink") {
        warnings.push("Skipped symlink entry: " + entry.name);
        continue;
      }
      if (isUnsafeName(entry.name)) {
        warnings.push("Skipped unsafe path entry: " + entry.name);
        continue;
      }
      valid.push(entry);
    }
    return valid;
  }

  let instructions = null;
  let alsoPresent = [];
  const agentsMd = await safeRead("AGENTS.md");
  const claudeMd = await safeRead("CLAUDE.md");

  if (agentsMd !== null) {
    instructions = { path: "AGENTS.md", text: agentsMd, via: "AGENTS.md" };
    if (claudeMd !== null) {
      alsoPresent.push("CLAUDE.md");
    }
  } else if (claudeMd !== null) {
    instructions = { path: "CLAUDE.md", text: claudeMd, via: "CLAUDE.md fallback" };
  }
  if (instructions && alsoPresent.length > 0) {
    instructions.alsoPresent = alsoPresent;
  }

  const rules = [];
  const ruleEntries = await safeList(".claude/rules");
  for (const entry of ruleEntries) {
    if (entry.type === "file" && entry.name.endsWith(".md")) {
      const p = ".claude/rules/" + entry.name;
      const text = await safeRead(p);
      if (text !== null) {
        const parsed = parseFrontmatter(text);
        let paths = parsed.data.paths;
        if (typeof paths === "string") {
          paths = [paths];
        } else if (!Array.isArray(paths)) {
          paths = [];
        }
        rules.push({
          path: p,
          paths: paths,
          alwaysLoaded: paths.length === 0,
          text: parsed.body
        });
      }
    }
  }

  const skillsMap = new Map();
  for (const root of SKILL_ROOTS) {
    const rootEntries = await safeList(root);
    for (const entry of rootEntries) {
      if (entry.type === "dir") {
        const subPath = root + "/" + entry.name;
        const subEntries = await safeList(subPath);
        for (const sub of subEntries) {
          if (sub.name === "SKILL.md" && sub.type === "file") {
            const skillFilePath = subPath + "/SKILL.md";
            const text = await safeRead(skillFilePath);
            if (text !== null) {
              const parsed = parseFrontmatter(text);
              const name = parsed.data.name || entry.name;
              let description = parsed.data.description;
              if (!description) {
                description = "";
                warnings.push("Skill missing description: " + skillFilePath);
              }
              let allowedTools = parsed.data["allowed-tools"] || parsed.data.allowedTools;
              if (typeof allowedTools === "string") {
                allowedTools = allowedTools.split(",").map(s => s.trim()).filter(Boolean);
              } else if (!Array.isArray(allowedTools)) {
                allowedTools = [];
              }
              const disableModelInv = Boolean(parsed.data["disable-model-invocation"]);
              let userInv = parsed.data["user-invocable"];
              if (userInv === undefined) userInv = true;
              else userInv = Boolean(userInv);

              const siblingFiles = subEntries.filter(s => s.name !== "SKILL.md").map(s => s.name);

              const skillObj = {
                name,
                description,
                license: parsed.data.license,
                compatibility: parsed.data.compatibility,
                allowedTools,
                disableModelInvocation: disableModelInv,
                userInvocable: userInv,
                path: skillFilePath,
                source: root,
                files: siblingFiles
              };

              if (skillsMap.has(name)) {
                const existing = skillsMap.get(name);
                warnings.push("Skill name collision on '" + name + "' between " + existing.path + " and " + skillFilePath);
              } else {
                skillsMap.set(name, skillObj);
              }
            }
          }
        }

        for (const sub of subEntries) {
          if (sub.type === "dir") {
            const groupPath = subPath + "/" + sub.name;
            const groupEntries = await safeList(groupPath);
            for (const gSub of groupEntries) {
              if (gSub.name === "SKILL.md" && gSub.type === "file") {
                const skillFilePath = groupPath + "/SKILL.md";
                const text = await safeRead(skillFilePath);
                if (text !== null) {
                  const parsed = parseFrontmatter(text);
                  const name = parsed.data.name || sub.name;
                  let description = parsed.data.description;
                  if (!description) {
                    description = "";
                    warnings.push("Skill missing description: " + skillFilePath);
                  }
                  let allowedTools = parsed.data["allowed-tools"] || parsed.data.allowedTools;
                  if (typeof allowedTools === "string") {
                    allowedTools = allowedTools.split(",").map(s => s.trim()).filter(Boolean);
                  } else if (!Array.isArray(allowedTools)) {
                    allowedTools = [];
                  }
                  const disableModelInv = Boolean(parsed.data["disable-model-invocation"]);
                  let userInv = parsed.data["user-invocable"];
                  if (userInv === undefined) userInv = true;
                  else userInv = Boolean(userInv);

                  const siblingFiles = groupEntries.filter(s => s.name !== "SKILL.md").map(s => s.name);

                  const skillObj = {
                    name,
                    description,
                    license: parsed.data.license,
                    compatibility: parsed.data.compatibility,
                    allowedTools,
                    disableModelInvocation: disableModelInv,
                    userInvocable: userInv,
                    path: skillFilePath,
                    source: root,
                    files: siblingFiles
                  };

                  if (skillsMap.has(name)) {
                    const existing = skillsMap.get(name);
                    warnings.push("Skill name collision on '" + name + "' between " + existing.path + " and " + skillFilePath);
                  } else {
                    skillsMap.set(name, skillObj);
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  const skills = Array.from(skillsMap.values());

  const agentsMap = new Map();
  const agentEntries = await safeList(".claude/agents");
  for (const entry of agentEntries) {
    if (entry.type === "file" && entry.name.endsWith(".md")) {
      const p = ".claude/agents/" + entry.name;
      const text = await safeRead(p);
      if (text !== null) {
        const parsed = parseFrontmatter(text);
        const baseName = entry.name.slice(0, -3);
        const name = parsed.data.name || baseName;
        const description = parsed.data.description || "";
        let tools = parsed.data.tools;
        if (typeof tools === "string") {
          tools = tools.split(",").map(s => s.trim()).filter(Boolean);
        } else if (!Array.isArray(tools)) {
          tools = [];
        }
        const model = parsed.data.model;
        const agentObj = {
          name,
          description,
          tools,
          model,
          path: p,
          prompt: parsed.body
        };
        if (agentsMap.has(name)) {
          warnings.push("Agent name collision on '" + name + "', first wins");
        } else {
          agentsMap.set(name, agentObj);
        }
      }
    }
  }
  const agents = Array.from(agentsMap.values());

  const skillNames = new Set(skills.map(s => s.name));
  const commands = [];
  const commandEntries = await safeList(".claude/commands");
  for (const entry of commandEntries) {
    if (entry.type === "file" && entry.name.endsWith(".md")) {
      const name = entry.name.slice(0, -3);
      if (skillNames.has(name)) {
        warnings.push("Command dropped because skill exists with name: " + name);
        continue;
      }
      const p = ".claude/commands/" + entry.name;
      const text = await safeRead(p);
      if (text !== null) {
        const parsed = parseFrontmatter(text);
        let description = parsed.data.description;
        if (!description) {
          const nonBlank = parsed.body.split(String.fromCharCode(10)).map(s => s.trim()).filter(Boolean);
          description = nonBlank.length > 0 ? nonBlank[0] : "";
        }
        const disableModelInv = Boolean(parsed.data["disable-model-invocation"]);
        commands.push({
          name,
          description,
          path: p,
          disableModelInvocation: disableModelInv
        });
      }
    }
  }

  let mcpServers = [];
  const mcpText = await safeRead(".mcp.json");
  if (mcpText !== null) {
    try {
      const mcpJson = JSON.parse(mcpText);
      const rawServers = mcpJson.mcpServers || {};
      for (const key of Object.keys(rawServers)) {
        const srv = rawServers[key] || {};
        let type = srv.type;
        if (!type) {
          if (srv.url) type = "http";
          else type = "stdio";
        }
        let envKeys = [];
        if (srv.env && typeof srv.env === "object") {
          envKeys = Object.keys(srv.env);
        }
        mcpServers.push({
          name: key,
          type,
          url: srv.url,
          command: srv.command,
          envKeys
        });
      }
    } catch (e) {
      warnings.push("Invalid JSON in .mcp.json");
    }
  }

  const permissions = { allow: [], deny: [], ask: [] };
  let hooks = [];
  const settingsText = await safeRead(".claude/settings.json");
  if (settingsText !== null) {
    try {
      const settings = JSON.parse(settingsText);
      if (settings.permissions && typeof settings.permissions === "object") {
        if (Array.isArray(settings.permissions.allow)) {
          permissions.allow = settings.permissions.allow.filter(x => typeof x === "string");
        }
        if (Array.isArray(settings.permissions.deny)) {
          permissions.deny = settings.permissions.deny.filter(x => typeof x === "string");
        }
        if (Array.isArray(settings.permissions.ask)) {
          permissions.ask = settings.permissions.ask.filter(x => typeof x === "string");
        }
      }
      if (settings.hooks && typeof settings.hooks === "object") {
        for (const eventName of Object.keys(settings.hooks)) {
          const hookGroup = settings.hooks[eventName];
          if (Array.isArray(hookGroup)) {
            let count = 0;
            for (const h of hookGroup) {
              if (typeof h === "string") count++;
              else if (Array.isArray(h)) count += h.length;
              else if (h && typeof h === "object") count++;
            }
            hooks.push({ event: eventName, matcher: null, count });
          } else if (hookGroup && typeof hookGroup === "object") {
            for (const matcherKey of Object.keys(hookGroup)) {
              const matcherVal = hookGroup[matcherKey];
              let count = 0;
              if (Array.isArray(matcherVal)) {
                count = matcherVal.length;
              } else if (matcherVal) {
                count = 1;
              }
              hooks.push({ event: eventName, matcher: matcherKey, count });
            }
          }
        }
      }
    } catch (e) {
      warnings.push("Invalid JSON in .claude/settings.json");
    }
  }

  return {
    instructions,
    rules,
    skills,
    agents,
    commands,
    mcpServers,
    permissions,
    hooks,
    warnings,
    support: {
      instructions: "loaded",
      rules: "loaded",
      skills: "catalog_only_body_on_demand",
      agents: "listed_not_executed",
      commands: "listed_not_executed",
      mcpServers: "listed_not_connected",
      permissions: "listed_not_enforced",
      hooks: "listed_not_executed_not_enforced"
    },
    executionAllowed: false
  };
}

export function buildCatalog(body, opts = {}) {
  const maxDesc = opts.maxDescription ?? 300;
  const instructionsPath = body.instructions ? body.instructions.path : null;

  const activeSkills = body.skills
    .filter(s => !s.disableModelInvocation)
    .map(s => ({
      name: s.name,
      description: s.description.length > maxDesc ? s.description.slice(0, maxDesc) + "..." : s.description,
      source: s.source
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const commandNames = body.commands
    .map(c => c.name)
    .sort((a, b) => a.localeCompare(b));

  const agents = body.agents
    .map(a => ({
      name: a.name,
      description: a.description.length > maxDesc ? a.description.slice(0, maxDesc) + "..." : a.description
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const mcpServers = body.mcpServers
    .map(m => ({
      name: m.name,
      type: m.type
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const counts = {
    rules: body.rules.length,
    skills: activeSkills.length,
    agents: agents.length,
    commands: commandNames.length,
    mcpServers: mcpServers.length,
    warnings: body.warnings.length
  };

  return {
    instructions: instructionsPath,
    skills: activeSkills,
    commands: commandNames,
    agents,
    mcpServers,
    counts,
    warnings: body.warnings
  };
}

export function renderCatalogPrompt(catalog) {
  const nl = String.fromCharCode(10);
  const lines = [];
  lines.push("# Repository Agent Catalog");
  if (catalog.instructions) {
    lines.push("- Instructions: " + catalog.instructions);
  }
  lines.push("## Skills");
  for (const s of catalog.skills) {
    lines.push("- " + s.name + ": " + s.description);
  }
  lines.push("Note: A skill's full instructions load on demand from its path.");
  
  lines.push("## Agents");
  for (const a of catalog.agents) {
    lines.push("- " + a.name + ": " + a.description);
  }

  lines.push("## MCP Servers");
  for (const m of catalog.mcpServers) {
    lines.push("- " + m.name + " (" + m.type + ")");
  }

  lines.push("Note: Hooks, permissions, subagents, commands and MCP servers found in the repository are not executed, connected or enforced by this layer.");

  return lines.join(nl);
}

export async function loadSkill(fsLike, skillEntry) {
  const text = await fsLike.read(skillEntry.path);
  if (text === null || text === undefined) {
    return { name: skillEntry.name, body: "", files: skillEntry.files };
  }
  const parsed = parseFrontmatter(text);
  return {
    name: skillEntry.name,
    body: parsed.body,
    files: skillEntry.files
  };
      }
