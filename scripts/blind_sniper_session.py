#!/usr/bin/env python3
"""Durable multi-turn session layer over the native model worker.

A session is an ordered, host-private transcript of user/assistant turns kept
outside the repository. Each turn is still one isolated native model call: the
prior turns are supplied explicitly as untrusted messages, never as hidden
server-side memory. Tool receipts and the queue ledger remain the source of
truth for what actually ran.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from blind_sniper_agent_runtime import dispatch_task
from blind_sniper_model_worker import AgentSpec, ModelTask
from blind_sniper_redact import redact

SESSION_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$")
MAX_TURNS = 200
MAX_PRIOR_CHARS = 16000


class SessionError(RuntimeError):
    """Session state or turn contract violation."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class SessionStore:
    """Atomic, host-private JSON transcript for one session ID."""

    def __init__(self, state_dir: Path | str, session_id: str, *, max_turns: int = MAX_TURNS) -> None:
        if not isinstance(session_id, str) or not SESSION_ID.match(session_id):
            raise SessionError(f"Invalid session_id: {session_id!r}")
        if max_turns < 2:
            raise SessionError("max_turns must be at least 2")
        self.state_dir = Path(state_dir).resolve()
        self.session_id = session_id
        self.path = self.state_dir / f"{session_id}.json"
        self.max_turns = max_turns
        self._data = self._load()

    def _load(self) -> dict[str, Any]:
        if not self.path.exists():
            return {"session_id": self.session_id, "created_at": _now(), "turns": []}
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise SessionError(f"Session transcript is unreadable: {type(exc).__name__}") from exc
        if not isinstance(data, dict) or data.get("session_id") != self.session_id or not isinstance(data.get("turns"), list):
            raise SessionError("Session transcript does not match its session ID or shape")
        return data

    @property
    def turns(self) -> list[dict[str, Any]]:
        return list(self._data["turns"])

    @property
    def turn_count(self) -> int:
        return sum(1 for turn in self._data["turns"] if turn.get("role") == "user")

    def prior_messages(self, max_chars: int = MAX_PRIOR_CHARS) -> list[dict[str, str]]:
        messages = [
            {"role": turn["role"], "content": turn["content"]}
            for turn in self._data["turns"]
            if turn.get("role") in {"user", "assistant"} and isinstance(turn.get("content"), str)
        ]
        while messages and sum(len(item["content"]) for item in messages) > max_chars:
            messages.pop(0)
        return messages

    def append(self, role: str, content: str, *, task_id: str, status: str) -> None:
        if role not in {"user", "assistant"}:
            raise SessionError("Session turns must be user or assistant")
        if not isinstance(content, str):
            raise SessionError("Session turn content must be a string")
        self._data["turns"].append({
            "role": role,
            "content": redact(content),
            "task_id": task_id,
            "status": status,
            "at": _now(),
        })
        if len(self._data["turns"]) > self.max_turns * 2:
            self._data["turns"] = self._data["turns"][-(self.max_turns * 2):]
        self._persist()

    def _persist(self) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(self._data, indent=2, ensure_ascii=False) + "\n"
        fd, temporary = tempfile.mkstemp(prefix=".session-", suffix=".json", dir=str(self.state_dir))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, self.path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)


def run_session_turn(
    queue: Any,
    worker: Any,
    spec: AgentSpec,
    store: SessionStore,
    instruction: str,
    *,
    owner_id: str,
    lease_seconds: int = 900,
    object_store: Any = None,
    max_prior_chars: int = MAX_PRIOR_CHARS,
) -> dict[str, Any]:
    """Run one session turn, threading prior turns into the model call."""
    if not isinstance(instruction, str) or not instruction.strip():
        raise SessionError("Session instruction must be a non-empty string")
    turn_number = store.turn_count + 1
    task_id = f"{store.session_id}:t{turn_number}"
    prior = store.prior_messages(max_prior_chars)
    task = ModelTask(
        task_id=task_id,
        agent_id=spec.agent_id,
        objective=instruction,
        payload={"session_id": store.session_id, "turn": turn_number},
    )
    store.append("user", instruction, task_id=task_id, status="PENDING")
    try:
        receipt = dispatch_task(
            queue, worker, spec, task,
            owner_id=owner_id,
            lease_seconds=lease_seconds,
            object_store=object_store,
            prior_messages=prior,
        )
    except Exception as exc:
        store.append("assistant", f"[error] {type(exc).__name__}: {exc}", task_id=task_id, status="ERROR")
        raise
    store.append("assistant", str(receipt.get("output_text", "")), task_id=task_id, status=str(receipt.get("status", "UNKNOWN")))
    return receipt
