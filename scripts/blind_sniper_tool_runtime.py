#!/usr/bin/env python3
"""Blind Sniper's task-scoped native tool registry and executor.

Tools are static, allowlisted operations. No shell string, dynamic import, plugin
handoff or external agent is accepted. Every side effect is reserved against the
current durable task lease before execution and receives a correlated ledger event.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any

from blind_sniper_redact import redact, redact_text
from blind_sniper_browser import BrowserAdapter
from blind_sniper_memory_handoff import HandoffError, build_handoff, list_handoffs, write_handoff

ROOT = Path(__file__).resolve().parents[1]
MAX_READ_BYTES = 256_000
MAX_WRITE_BYTES = 128_000
MAX_TOOL_OUTPUT_CHARS = 8_000
MAX_COMMAND_TIMEOUT = 600
MAX_SHELL_COMMAND_CHARS = 4_000
MAX_SKILL_MANIFEST_BYTES = 64_000
DEFAULT_SHELL_ALLOWLIST = (
    "python", "python3", "pytest", "ls", "cat", "head", "tail", "grep", "find",
    "echo", "pwd", "wc", "sed", "sort", "uniq", "diff", "git", "node", "npm",
    "make", "true", "false", "env",
)
SHELL_DENY_PATTERNS = (
    "rm -rf /", "mkfs", ":(){", "dd if=", "chmod -r 777 /", "> /dev/sd",
    "shutdown", "reboot", "halt", "poweroff",
)

TOOL_DEFINITIONS = {
    "repo.read_file": {
        "type": "function",
        "function": {
            "name": "repo.read_file",
            "description": "Read one UTF-8 text file inside the authorized workspace and allowed paths.",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 512}},
                "required": ["path"],
                "additionalProperties": False,
            },
        },
    },
    "repo.write_file": {
        "type": "function",
        "function": {
            "name": "repo.write_file",
            "description": "Replace one explicitly allowlisted workspace file. Requires workspace_write permission.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "minLength": 1, "maxLength": 512},
                    "content": {"type": "string", "maxLength": MAX_WRITE_BYTES},
                },
                "required": ["path", "content"],
                "additionalProperties": False,
            },
        },
    },
    "verification.run": {
        "type": "function",
        "function": {
            "name": "verification.run",
            "description": "Run one fixed, read-only verification command from the native command allowlist.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command_id": {"type": "string", "enum": ["runtime-validator", "unit-tests"]},
                },
                "required": ["command_id"],
                "additionalProperties": False,
            },
        },
    },
    "shell.run": {
        "type": "function",
        "function": {
            "name": "shell.run",
            "description": "Run one bounded shell command in the workspace root. Requires workspace_write permission, host BLIND_SNIPER_SHELL_ALLOWED=1, a first token on the host shell allowlist, and no destructive-command match. Use it for inspection and for running project tests.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "minLength": 1, "maxLength": MAX_SHELL_COMMAND_CHARS},
                    "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": MAX_COMMAND_TIMEOUT},
                },
                "required": ["command"],
                "additionalProperties": False,
            },
        },
    },
    "skill.run": {
        "type": "function",
        "function": {
            "name": "skill.run",
            "description": "Execute one host-enabled, predeclared native skill workflow. The skill manifest may invoke only explicitly allowlisted native verification tools; it cannot run arbitrary code, shell, network, or writes.",
            "parameters": {
                "type": "object",
                "properties": {
                    "skill_id": {"type": "string", "minLength": 1, "maxLength": 64},
                },
                "required": ["skill_id"],
                "additionalProperties": False,
            },
        },
    },
    "agent.handoff": {
        "type": "function",
        "function": {
            "name": "agent.handoff",
            "description": "Create one durable private handoff to another registered Blind Sniper agent. Use only when another agent must continue this task; the native daemon will claim and dispatch the continuation after the current task completes.",
            "parameters": {
                "type": "object",
                "properties": {
                    "to_agent": {"type": "string", "minLength": 1, "maxLength": 64},
                    "objective": {"type": "string", "minLength": 1, "maxLength": 1000},
                    "verified_state": {
                        "type": "object",
                        "properties": {
                            "status": {"type": "string", "maxLength": 64},
                            "attempt": {"type": "integer", "minimum": 0},
                            "receipt_digest": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
                            "last_event": {"type": "string", "maxLength": 128}
                        },
                        "required": ["status"],
                        "additionalProperties": False
                    },
                    "open_questions": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 500}, "maxItems": 10},
                    "files_touched": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 240}, "maxItems": 50},
                    "evidence_refs": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 512}, "maxItems": 20},
                    "next_action": {"type": "string", "minLength": 1, "maxLength": 1000}
                },
                "required": ["to_agent", "objective", "verified_state", "open_questions", "files_touched", "evidence_refs", "next_action"],
                "additionalProperties": False
            }
        }
    },
    "browser.navigate": {
        "type": "function",
        "function": {
            "name": "browser.navigate",
            "description": "Navigate the task-scoped native Chromium session to a host-allowlisted HTTP(S) URL.",
            "parameters": {"type": "object", "properties": {"url": {"type": "string", "minLength": 8, "maxLength": 2048}}, "required": ["url"], "additionalProperties": False},
        },
    },
    "browser.snapshot": {
        "type": "function",
        "function": {
            "name": "browser.snapshot",
            "description": "Read an accessibility snapshot from the current task-scoped browser page.",
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    },
    "browser.get_url": {
        "type": "function",
        "function": {
            "name": "browser.get_url",
            "description": "Read the current URL of the task-scoped browser session.",
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    },
    "browser.tabs": {
        "type": "function",
        "function": {
            "name": "browser.tabs",
            "description": "List tabs in the current task-scoped browser session.",
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    },
    "browser.click": {
        "type": "function",
        "function": {
            "name": "browser.click",
            "description": "Click one selector in the task browser; requires host-approved browser write permission.",
            "parameters": {"type": "object", "properties": {"selector": {"type": "string", "minLength": 1, "maxLength": 256}}, "required": ["selector"], "additionalProperties": False},
        },
    },
    "browser.fill": {
        "type": "function",
        "function": {
            "name": "browser.fill",
            "description": "Fill one non-sensitive selector in the task browser; requires host-approved browser write permission.",
            "parameters": {"type": "object", "properties": {"selector": {"type": "string", "minLength": 1, "maxLength": 256}, "value": {"type": "string", "maxLength": 4000}}, "required": ["selector", "value"], "additionalProperties": False},
        },
    },
    "browser.press": {
        "type": "function",
        "function": {
            "name": "browser.press",
            "description": "Press one supported navigation key in the task browser; requires host-approved browser write permission.",
            "parameters": {"type": "object", "properties": {"key": {"type": "string", "enum": ["ENTER", "TAB", "ESC", "ESCAPE", "ARROWDOWN", "ARROWUP", "ARROWLEFT", "ARROWRIGHT"]}}, "required": ["key"], "additionalProperties": False},
        },
    },
    "browser.screenshot": {
        "type": "function",
        "function": {
            "name": "browser.screenshot",
            "description": "Capture a screenshot to the private task browser artifact directory.",
            "parameters": {"type": "object", "properties": {"filename": {"type": "string", "minLength": 1, "maxLength": 128}}, "required": ["filename"], "additionalProperties": False},
        },
    },
}

COMMANDS = {
    "runtime-validator": [sys.executable, "scripts/validate_blind_sniper_runtime.py"],
    "unit-tests": [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py", "-v"],
}
FORBIDDEN_WRITE_PATHS = {
    "AGENTS.md",
    "ENGINEERING_EXECUTION_OS.md",
    "chatgpt-home/AUTHORITY_DELEGATION.md",
    "chatgpt-home/BLIND_SNIPER.md",
    "chatgpt-home/BLIND_SNIPER_OS.md",
    "chatgpt-home/runtime/authority.json",
}
FORBIDDEN_WRITE_PREFIXES = (".github/", "chatgpt-home/runtime/")


class NativeToolError(RuntimeError):
    """Task-scoped native tool policy or execution failure."""


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _digest(value: Any) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()


class NativeToolRuntime:
    """Execute only registered tools under a live task lease and explicit scope."""

    def __init__(
        self,
        queue: Any,
        *,
        workspace_root: Path = ROOT,
        command_timeout: int = MAX_COMMAND_TIMEOUT,
        browser_state_dir: Path | None = None,
        browser_adapter_factory: Any = BrowserAdapter,
        handoff_state_dir: Path | None = None,
        allowed_agent_ids: frozenset[str] | None = None,
    ) -> None:
        if not hasattr(queue, "reserve_tool_call") or not hasattr(queue, "complete_tool_call"):
            raise NativeToolError("Native tool runtime requires durable lease-bound tool receipts")
        if not 1 <= command_timeout <= MAX_COMMAND_TIMEOUT:
            raise NativeToolError("command_timeout must be between 1 and 600 seconds")
        self.queue = queue
        self.workspace_root = workspace_root.resolve()
        self.command_timeout = command_timeout
        configured_browser_state = os.environ.get("BLIND_SNIPER_BROWSER_STATE_DIR", "").strip()
        default_browser_state = Path(configured_browser_state) if configured_browser_state else Path(tempfile.gettempdir()) / "blind-sniper-browser-state"
        self.browser_state_dir = (browser_state_dir or default_browser_state).resolve()
        try:
            self.browser_state_dir.relative_to(self.workspace_root)
        except ValueError:
            pass
        else:
            raise NativeToolError("Browser state/artifacts must remain outside the public repository workspace")
        self.browser_adapter_factory = browser_adapter_factory
        self.handoff_state_dir = handoff_state_dir
        self.allowed_agent_ids = allowed_agent_ids or frozenset()

    @staticmethod
    def definitions(allowlist: tuple[str, ...] | list[str]) -> list[dict[str, Any]]:
        unknown = set(allowlist) - set(TOOL_DEFINITIONS)
        if unknown:
            raise NativeToolError(f"Tool allowlist contains unregistered tools: {sorted(unknown)}")
        return [TOOL_DEFINITIONS[name] for name in allowlist]

    @staticmethod
    def validate_spec(spec: Any) -> None:
        NativeToolRuntime.definitions(spec.tool_allowlist)
        if "repo.write_file" in spec.tool_allowlist:
            if spec.permission_profile != "workspace_write":
                raise NativeToolError("repo.write_file requires workspace_write permission")
            if not spec.allowed_paths:
                raise NativeToolError("repo.write_file requires explicit exact allowed_paths")
        if any(name.startswith("repo.") for name in spec.tool_allowlist) and not spec.allowed_paths:
            raise NativeToolError("Repository tools require explicit allowed_paths")
        if "skill.run" in spec.tool_allowlist and "verification.run" not in spec.tool_allowlist:
            raise NativeToolError("skill.run requires verification.run in the same agent allowlist")
        if "shell.run" in spec.tool_allowlist and spec.permission_profile != "workspace_write":
            raise NativeToolError("shell.run requires workspace_write permission")
        browser_write_tools = {"browser.click", "browser.fill", "browser.press"} & set(spec.tool_allowlist)
        if browser_write_tools:
            if spec.permission_profile != "workspace_write":
                raise NativeToolError("Mutating browser tools require workspace_write permission")
            if not spec.browser_approval_reference.strip():
                raise NativeToolError("Mutating browser tools require a host approval reference")
            if os.environ.get("BLIND_SNIPER_BROWSER_WRITE_APPROVED") != "1":
                raise NativeToolError("Mutating browser tools require host BLIND_SNIPER_BROWSER_WRITE_APPROVED=1")

    def _workspace_path(self, raw: str, spec: Any, *, write: bool) -> tuple[Path, str]:
        if not isinstance(raw, str) or not raw.strip() or "\\" in raw:
            raise NativeToolError("Tool path must be a non-empty repository-relative POSIX path")
        relative = PurePosixPath(raw)
        if relative.is_absolute() or any(part in {"", ".", ".."} for part in relative.parts):
            raise NativeToolError("Absolute, dot and parent traversal paths are forbidden")
        normalized = relative.as_posix()
        if not any(
            normalized == allowed or (not write and allowed.endswith("/") and normalized.startswith(allowed))
            for allowed in spec.allowed_paths
        ):
            raise NativeToolError("Path is outside the task's allowed_paths")
        if any(part == ".git" or part.startswith(".env") or part in {"secrets", ".ssh"} for part in relative.parts):
            raise NativeToolError("Sensitive or repository-internal paths are forbidden")
        if write and (
            normalized in FORBIDDEN_WRITE_PATHS
            or any(normalized.startswith(prefix) for prefix in FORBIDDEN_WRITE_PREFIXES)
        ):
            raise NativeToolError("Policy/authority and workflow configuration files are not writable by model tools")
        candidate = self.workspace_root.joinpath(*relative.parts)
        cursor = self.workspace_root
        for part in relative.parts:
            cursor = cursor / part
            if cursor.is_symlink():
                raise NativeToolError("Symlink traversal is forbidden")
        resolved = candidate.resolve(strict=False)
        try:
            resolved.relative_to(self.workspace_root)
        except ValueError as exc:
            raise NativeToolError("Tool path escapes the workspace root") from exc
        return resolved, normalized

    def _read_file(self, arguments: dict[str, Any], spec: Any) -> dict[str, Any]:
        path, normalized = self._workspace_path(arguments.get("path"), spec, write=False)
        if not path.is_file():
            raise NativeToolError("Requested path is not a regular file")
        raw = path.read_bytes()
        if len(raw) > MAX_READ_BYTES:
            raise NativeToolError(f"File exceeds the {MAX_READ_BYTES}-byte read limit")
        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise NativeToolError("Only UTF-8 text files are readable through this tool") from exc
        return {
            "path": normalized,
            "content": redact_text(content)[:MAX_TOOL_OUTPUT_CHARS],
            "sha256": hashlib.sha256(raw).hexdigest(),
            "truncated": len(content) > MAX_TOOL_OUTPUT_CHARS,
        }

    def _write_file(self, arguments: dict[str, Any], spec: Any) -> dict[str, Any]:
        if spec.permission_profile != "workspace_write":
            raise NativeToolError("Workspace writes require workspace_write permission")
        path, normalized = self._workspace_path(arguments.get("path"), spec, write=True)
        content = arguments.get("content")
        if not isinstance(content, str):
            raise NativeToolError("File content must be a string")
        raw = content.encode("utf-8")
        if len(raw) > MAX_WRITE_BYTES:
            raise NativeToolError(f"File exceeds the {MAX_WRITE_BYTES}-byte write limit")
        if not path.parent.is_dir():
            raise NativeToolError("Parent directory must already exist")
        if path.exists() and not path.is_file():
            raise NativeToolError("Write target must be a regular file")
        fd, temporary = tempfile.mkstemp(prefix=".blind-sniper-write-", dir=str(path.parent))
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
            if path.is_symlink():
                raise NativeToolError("Symlink write targets are forbidden")
            os.replace(temporary, path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        return {"path": normalized, "sha256": hashlib.sha256(raw).hexdigest(), "bytes_written": len(raw)}

    def _run_verification(self, arguments: dict[str, Any]) -> dict[str, Any]:
        command_id = arguments.get("command_id")
        command = COMMANDS.get(command_id)
        if command is None:
            raise NativeToolError("Verification command is not in the fixed allowlist")
        try:
            result = subprocess.run(
                command,
                cwd=self.workspace_root,
                env={"PATH": os.environ.get("PATH", ""), "PYTHONUNBUFFERED": "1"},
                capture_output=True,
                text=True,
                timeout=self.command_timeout,
                check=False,
            )
            stdout = redact(result.stdout or "")[-MAX_TOOL_OUTPUT_CHARS:]
            stderr = redact(result.stderr or "")[-MAX_TOOL_OUTPUT_CHARS:]
            return {
                "command_id": command_id,
                "status": "PASS" if result.returncode == 0 else "FAIL",
                "exit_code": result.returncode,
                "stdout_excerpt": stdout,
                "stderr_excerpt": stderr,
            }
        except subprocess.TimeoutExpired as exc:
            stdout = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
            stderr = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
            return {
                "command_id": command_id,
                "status": "TIMED_OUT",
                "exit_code": None,
                "stdout_excerpt": redact(stdout)[-MAX_TOOL_OUTPUT_CHARS:],
                "stderr_excerpt": redact(stderr)[-MAX_TOOL_OUTPUT_CHARS:],
                "timeout_seconds": self.command_timeout,
            }

    def _run_shell(self, arguments: dict[str, Any], spec: Any) -> dict[str, Any]:
        if spec.permission_profile != "workspace_write":
            raise NativeToolError("shell.run requires workspace_write permission")
        if os.environ.get("BLIND_SNIPER_SHELL_ALLOWED") != "1":
            raise NativeToolError("Bounded shell is not enabled; the host must set BLIND_SNIPER_SHELL_ALLOWED=1")
        command = arguments.get("command")
        if not isinstance(command, str) or not command.strip():
            raise NativeToolError("Shell command must be a non-empty string")
        if len(command) > MAX_SHELL_COMMAND_CHARS:
            raise NativeToolError(f"Shell command exceeds the {MAX_SHELL_COMMAND_CHARS}-character limit")
        lowered = command.lower()
        for pattern in SHELL_DENY_PATTERNS:
            if pattern in lowered:
                raise NativeToolError(f"Shell command matches a destructive-command denylist pattern: {pattern!r}")
        tokens = command.strip().split()
        index = 0
        while index < len(tokens) and "=" in tokens[index] and tokens[index].split("=", 1)[0].isidentifier():
            index += 1
        if index >= len(tokens):
            raise NativeToolError("Shell command has no executable token")
        executable = os.path.basename(tokens[index])
        configured = tuple(
            item.strip() for item in os.environ.get("BLIND_SNIPER_SHELL_ALLOWLIST", "").split(",") if item.strip()
        )
        allowlist = configured or DEFAULT_SHELL_ALLOWLIST
        if executable not in allowlist:
            raise NativeToolError(f"Shell executable {executable!r} is not on the host shell allowlist")
        timeout_seconds = arguments.get("timeout_seconds", min(30, self.command_timeout))
        if isinstance(timeout_seconds, bool) or not isinstance(timeout_seconds, int):
            raise NativeToolError("timeout_seconds must be an integer")
        if not 1 <= timeout_seconds <= self.command_timeout:
            raise NativeToolError(f"timeout_seconds must be between 1 and {self.command_timeout}")
        with tempfile.TemporaryDirectory(prefix="blind-sniper-shell-home-") as home:
            env = {
                "PATH": os.environ.get("PATH", ""),
                "PYTHONUNBUFFERED": "1",
                "LANG": "C.UTF-8",
                "LC_ALL": "C.UTF-8",
                "HOME": home,
                "TMPDIR": tempfile.gettempdir(),
                "GIT_TERMINAL_PROMPT": "0",
            }
            try:
                result = subprocess.run(
                    ["/bin/sh", "-c", command],
                    cwd=self.workspace_root,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=timeout_seconds,
                    check=False,
                )
                return {
                    "command": command,
                    "status": "PASS" if result.returncode == 0 else "FAIL",
                    "exit_code": result.returncode,
                    "stdout_excerpt": redact(result.stdout or "")[-MAX_TOOL_OUTPUT_CHARS:],
                    "stderr_excerpt": redact(result.stderr or "")[-MAX_TOOL_OUTPUT_CHARS:],
                }
            except subprocess.TimeoutExpired as exc:
                stdout = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
                stderr = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
                return {
                    "command": command,
                    "status": "TIMED_OUT",
                    "exit_code": None,
                    "stdout_excerpt": redact(stdout)[-MAX_TOOL_OUTPUT_CHARS:],
                    "stderr_excerpt": redact(stderr)[-MAX_TOOL_OUTPUT_CHARS:],
                    "timeout_seconds": timeout_seconds,
                }

    def _load_skill_definition(self, skill_id: str) -> dict[str, Any]:
        if not isinstance(skill_id, str) or not skill_id.strip():
            raise NativeToolError("skill_id must be a non-empty string")
        manifest_path = self.workspace_root / "chatgpt-home" / "runtime" / "skills.execution.json"
        cursor = self.workspace_root
        for part in ("chatgpt-home", "runtime", "skills.execution.json"):
            cursor = cursor / part
            if cursor.is_symlink():
                raise NativeToolError("Native skill execution manifest cannot traverse symlinks")
        try:
            resolved_manifest = manifest_path.resolve(strict=True)
            resolved_manifest.relative_to(self.workspace_root)
            if not resolved_manifest.is_file():
                raise NativeToolError("Native skill execution manifest must be a regular file")
            raw_manifest = resolved_manifest.read_bytes()
            if len(raw_manifest) > MAX_SKILL_MANIFEST_BYTES:
                raise NativeToolError("Native skill execution manifest exceeds the size limit")
            manifest = json.loads(raw_manifest.decode("utf-8"))
        except NativeToolError:
            raise
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
            raise NativeToolError("Native skill execution manifest is missing or invalid") from exc
        if (
            not isinstance(manifest, dict)
            or set(manifest) != {"schema_version", "execution_policy", "skills"}
            or manifest.get("schema_version") != "1.0.0"
            or manifest.get("execution_policy") != "declarative_native_tools_only"
            or not isinstance(manifest.get("skills"), list)
            or len(manifest["skills"]) > 50
        ):
            raise NativeToolError("Native skill execution manifest has an unsupported shape or policy")
        matches = []
        seen_ids: set[str] = set()
        for row in manifest["skills"]:
            if not isinstance(row, dict) or set(row) != {"id", "description", "steps"}:
                raise NativeToolError("Native skill manifest entries must contain only id, description and steps")
            identifier = row.get("id")
            description = row.get("description")
            steps = row.get("steps")
            if (
                not isinstance(identifier, str)
                or not identifier
                or len(identifier) > 64
                or identifier in seen_ids
                or not isinstance(description, str)
                or not description.strip()
                or len(description) > 512
                or not isinstance(steps, list)
                or not 1 <= len(steps) <= 8
            ):
                raise NativeToolError("Native skill manifest contains an invalid or duplicate skill")
            seen_ids.add(identifier)
            checked_steps = []
            seen_step_ids: set[str] = set()
            for step in steps:
                if not isinstance(step, dict) or set(step) != {"id", "tool", "arguments"}:
                    raise NativeToolError("Native skill steps must contain only id, tool and arguments")
                step_id, tool_name, arguments = step.get("id"), step.get("tool"), step.get("arguments")
                if (
                    not isinstance(step_id, str)
                    or not step_id
                    or len(step_id) > 64
                    or step_id in seen_step_ids
                    or tool_name != "verification.run"
                    or not isinstance(arguments, dict)
                    or set(arguments) != {"command_id"}
                    or not isinstance(arguments.get("command_id"), str)
                    or arguments.get("command_id") not in COMMANDS
                ):
                    raise NativeToolError("Native skill step is not permitted or has invalid arguments")
                seen_step_ids.add(step_id)
                checked_steps.append({"id": step_id, "tool": tool_name, "arguments": dict(arguments)})
            if identifier == skill_id:
                matches.append({"id": identifier, "description": description, "steps": checked_steps})
        if len(matches) != 1:
            raise NativeToolError(f"Native skill {skill_id!r} is not registered")
        return matches[0]

    def _run_skill(
        self, arguments: dict[str, Any], *, spec: Any, task: Any,
        run_id: str, tool_call_id: str,
    ) -> dict[str, Any]:
        if os.environ.get("BLIND_SNIPER_SKILLS_ALLOWED") != "1":
            raise NativeToolError("Native skill execution is disabled; host must set BLIND_SNIPER_SKILLS_ALLOWED=1")
        skill_id = arguments.get("skill_id")
        skill = self._load_skill_definition(skill_id)
        configured = os.environ.get("BLIND_SNIPER_SKILL_ALLOWLIST", "").strip()
        if configured:
            allowed_skills = {item.strip() for item in configured.split(",") if item.strip()}
            if skill_id not in allowed_skills:
                raise NativeToolError("Native skill is not on the host skill allowlist")
        steps = []
        for index, step in enumerate(skill["steps"], start=1):
            tool_name = step["tool"]
            if tool_name not in spec.tool_allowlist:
                raise NativeToolError(f"Skill step tool {tool_name!r} is not in this agent's allowlist")
            nested_id = "skill-" + hashlib.sha256(
                f"{task.task_id}:{run_id}:{tool_call_id}:{step['id']}:{index}".encode("utf-8")
            ).hexdigest()[:24]
            result = self.execute(
                name=tool_name,
                arguments=step["arguments"],
                spec=spec,
                task=task,
                run_id=run_id,
                tool_call_id=nested_id,
            )
            step_result = {
                "step_id": step["id"],
                "tool_name": tool_name,
                "status": "PASS" if result.get("ok") else "FAIL",
                "result": result.get("result", {}),
                "receipt": result.get("receipt", {}),
            }
            steps.append(step_result)
            if not result.get("ok"):
                return {"skill_id": skill_id, "status": "FAIL", "steps": steps}
        return {"skill_id": skill_id, "status": "PASS", "steps": steps}

    def _run_browser(self, name: str, arguments: dict[str, Any], *, spec: Any, task: Any, run_id: str, tool_call_id: str) -> dict[str, Any]:
        if not os.environ.get("BLIND_SNIPER_BROWSER_ALLOWED_DOMAINS", "").strip():
            raise NativeToolError("Native browser host must configure BLIND_SNIPER_BROWSER_ALLOWED_DOMAINS")
        if task.lease_seconds <= 10:
            raise NativeToolError("Native browser action requires more than ten seconds of remaining lease budget")
        actions = {
            "browser.navigate": ("open", [arguments.get("url", "")]),
            "browser.snapshot": ("snapshot", []),
            "browser.get_url": ("get-url", []),
            "browser.tabs": ("tabs", []),
            "browser.screenshot": ("screenshot", [arguments.get("filename", "")]),
            "browser.click": ("click", [arguments.get("selector", "")]),
            "browser.fill": ("fill", [arguments.get("selector", ""), arguments.get("value", "")]),
            "browser.press": ("press", [arguments.get("key", "")]),
        }
        action, action_args = actions[name]
        session_id = "s" + hashlib.sha256(f"{task.task_id}:{run_id}".encode()).hexdigest()[:20]
        step_id = "tool-" + hashlib.sha256(f"{run_id}:{tool_call_id}".encode()).hexdigest()[:24]
        adapter = self.browser_adapter_factory(
            task_id=task.task_id,
            run_id=run_id,
            session_id=session_id,
            state_dir=self.browser_state_dir / task.task_id,
            timeout=min(45, task.lease_seconds - 10),
            approval_reference=spec.browser_approval_reference or None,
        )
        result = adapter.execute(action, step_id, *action_args)
        receipt = result.get("receipt", {})
        output = redact_text(str(result.get("output", "")))[:MAX_TOOL_OUTPUT_CHARS]
        error = redact(str(result.get("error", "")))[:2000]
        artifact_paths = receipt.get("artifact_paths", []) if isinstance(receipt, dict) else []
        return {
            "action": action,
            "status": "PASS" if receipt.get("exit_code") == 0 else "FAIL",
            "output_excerpt": output,
            "error": error,
            "artifact_paths": artifact_paths,
            "browser_receipt_digest": _digest(receipt),
        }

    def _create_agent_handoff(self, arguments: dict[str, Any], *, spec: Any, task: Any, run_id: str, tool_call_id: str) -> dict[str, Any]:
        if self.handoff_state_dir is None:
            raise NativeToolError("Native private handoff storage is not configured")
        recipient = arguments.get("to_agent")
        if not isinstance(recipient, str) or recipient not in self.allowed_agent_ids:
            raise NativeToolError("Handoff recipient is not in the native registered agent roster")
        if recipient == spec.agent_id:
            raise NativeToolError("An agent cannot hand a task off to itself")
        depth = task.payload.get("handoff_depth", 0) if isinstance(task.payload, dict) else 0
        if isinstance(depth, bool) or not isinstance(depth, int) or not 0 <= depth < 4:
            raise NativeToolError("Handoff chain reached the configured depth limit")
        identity = f"{task.task_id}:{spec.agent_id}:{recipient}:{_digest(arguments)}"
        handoff_id = "handoff:" + hashlib.sha256(identity.encode("utf-8")).hexdigest()[:32]
        try:
            existing_packets = list_handoffs(self.handoff_state_dir)
            existing = next((
                item for item in existing_packets
                if item["task_id"] == task.task_id and item["from_agent"] == spec.agent_id
            ), None)
            if existing is not None:
                if existing["handoff_id"] != handoff_id:
                    raise NativeToolError("Only one distinct handoff is allowed per source task and agent")
                return {
                    "handoff_id": handoff_id, "status": "DUPLICATE",
                    "from_agent": spec.agent_id, "to_agent": recipient,
                    "task_id": task.task_id, "handoff_depth": depth,
                }
            packet = build_handoff(
                handoff_id=handoff_id,
                task_id=task.task_id,
                from_agent=spec.agent_id,
                to_agent=recipient,
                created_at=datetime.now(timezone.utc).isoformat(),
                objective=arguments.get("objective"),
                verified_state=arguments.get("verified_state"),
                open_questions=arguments.get("open_questions"),
                files_touched=arguments.get("files_touched"),
                evidence_refs=arguments.get("evidence_refs"),
                next_action=arguments.get("next_action"),
                handoff_depth=depth,
            )
            outcome = write_handoff(self.handoff_state_dir, packet)
        except (HandoffError, TypeError, ValueError) as exc:
            raise NativeToolError(f"Native handoff rejected ({type(exc).__name__})") from exc
        return {
            "handoff_id": handoff_id,
            "status": outcome,
            "from_agent": spec.agent_id,
            "to_agent": recipient,
            "task_id": task.task_id,
            "handoff_depth": depth,
        }

    def execute(
        self, *, name: str, arguments: dict[str, Any], spec: Any, task: Any,
        run_id: str, tool_call_id: str,
    ) -> dict[str, Any]:
        if name not in spec.tool_allowlist:
            raise NativeToolError(f"Tool {name!r} is not in this agent's allowlist")
        self.validate_spec(spec)
        if not isinstance(arguments, dict):
            raise NativeToolError("Tool arguments must be a JSON object")
        owner_id = str(getattr(task, "lease_owner_id", "")).strip()
        if not owner_id:
            raise NativeToolError("Tool execution requires the durable task lease owner")
        arguments_digest = _digest(arguments)
        self.queue.heartbeat(task_id=task.task_id, owner_id=owner_id, lease_seconds=task.lease_seconds)
        self.queue.reserve_tool_call(
            task_id=task.task_id, owner_id=owner_id, run_id=run_id,
            tool_call_id=tool_call_id, tool_name=name, arguments_digest=arguments_digest,
        )
        caught_exception = False
        try:
            if name == "repo.read_file":
                result = self._read_file(arguments, spec)
                status = "PASS"
            elif name == "repo.write_file":
                result = self._write_file(arguments, spec)
                status = "PASS"
            elif name == "verification.run":
                result = self._run_verification(arguments)
                status = "PASS" if result.get("status") == "PASS" else "FAIL"
            elif name == "skill.run":
                result = self._run_skill(arguments, spec=spec, task=task, run_id=run_id, tool_call_id=tool_call_id)
                status = "PASS" if result.get("status") == "PASS" else "FAIL"
            elif name == "shell.run":
                result = self._run_shell(arguments, spec)
                status = "PASS" if result.get("status") == "PASS" else "FAIL"
            elif name == "agent.handoff":
                result = self._create_agent_handoff(arguments, spec=spec, task=task, run_id=run_id, tool_call_id=tool_call_id)
                status = "PASS"
            elif name.startswith("browser."):
                result = self._run_browser(name, arguments, spec=spec, task=task, run_id=run_id, tool_call_id=tool_call_id)
                status = "PASS" if result.get("status") == "PASS" else "FAIL"
            else:
                raise NativeToolError(f"Tool {name!r} is not implemented")
        except Exception as exc:
            caught_exception = True
            result = {"error": redact(f"{type(exc).__name__}: {exc}")}
            status = "FAIL"
        result_digest = _digest(result)
        self.queue.complete_tool_call(
            task_id=task.task_id, owner_id=owner_id, run_id=run_id,
            tool_call_id=tool_call_id, result_digest=result_digest, status=status,
        )
        self.queue.heartbeat(task_id=task.task_id, owner_id=owner_id, lease_seconds=task.lease_seconds)
        receipt = {
            "task_id": task.task_id,
            "run_id": run_id,
            "tool_call_id": tool_call_id,
            "tool_name": name,
            "status": status,
            "result_digest": result_digest,
            "completed_at": datetime.now(timezone.utc).isoformat(),
        }
        if status != "PASS":
            if caught_exception:
                receipt["failure_kind"] = "tool_error"
            elif name == "verification.run" and isinstance(result, dict) and result.get("status") == "FAIL":
                receipt["failure_kind"] = "verification_failed"
            else:
                receipt["failure_kind"] = "tool_failed"
        return {
            "ok": status == "PASS",
            "result": result,
            "receipt": receipt,
        }
