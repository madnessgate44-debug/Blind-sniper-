#!/usr/bin/env python3
"""Validate Blind Sniper's versioned runtime registries without third-party dependencies."""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOME = ROOT / "chatgpt-home"
RUNTIME = HOME / "runtime"
FAILURES: list[str] = []


def fail(message: str) -> None:
    FAILURES.append(message)


def load_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            fail(f"{path.relative_to(ROOT)}: root must be an object")
            return {}
        return data
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"{path.relative_to(ROOT)}: {exc}")
        return {}


def check_unique(items: list[dict], key: str, label: str) -> None:
    values = [item.get(key) for item in items]
    if len(values) != len(set(values)):
        fail(f"{label}: duplicate {key} values")


def main() -> int:
    caps = load_json(RUNTIME / "capabilities.json")
    profiles = load_json(RUNTIME / "profiles.json")
    agents = load_json(RUNTIME / "agents.json")
    workflows = load_json(RUNTIME / "workflows.json")
    skills = load_json(RUNTIME / "skills.index.json")
    executable_skills = load_json(RUNTIME / "skills.execution.json")
    task = load_json(RUNTIME / "templates" / "TASK_ENVELOPE.json")
    receipt = load_json(RUNTIME / "templates" / "RUN_RECEIPT.json")
    authority = load_json(RUNTIME / "authority.json")

    delegations = authority.get("delegations", [])
    if not isinstance(delegations, list):
        fail("authority.json: delegations must be a list")
        delegations = []
    if not all(isinstance(row, dict) for row in delegations):
        fail("authority.json: every delegation entry must be an object")
        delegations = [row for row in delegations if isinstance(row, dict)]
    check_unique(delegations, "id", "authority delegations")
    active_delegations = [row for row in delegations if row.get("status") == "active"]
    if authority.get("schema_version") != "1.0.0":
        fail("authority.json: unsupported schema_version")
    if len(active_delegations) > 1:
        fail("authority.json: more than one active standing delegation")
    if active_delegations:
        grant = active_delegations[0]
        if grant.get("repository") != "madnessgate44-debug/Blind-sniper-" or grant.get("id") != "owner-standing-delegation-2026-11-09":
            fail("authority.json: active delegation identity or repository scope is incorrect")
        if grant.get("grantor") != "repository-owner" or grant.get("delegate") != "blind-sniper":
            fail("authority.json: active delegation grantor/delegate identity is incorrect")
        actions_raw = grant.get("actions", [])
        forbidden_raw = grant.get("forbidden_actions", [])
        if not isinstance(actions_raw, list) or not all(isinstance(x, str) for x in actions_raw):
            fail("authority.json: actions must be a list of strings")
            actions_raw = []
        if not isinstance(forbidden_raw, list) or not all(isinstance(x, str) for x in forbidden_raw):
            fail("authority.json: forbidden_actions must be a list of strings")
            forbidden_raw = []
        actions = set(actions_raw)
        forbidden = set(forbidden_raw)
        required_actions = {"merge", "merge_to_main", "default_branch_push", "ci_cd_edit", "workflow_edit", "deploy", "production_deploy", "release", "delete"}
        required_exclusions = {"secret_mutation", "permission_change", "paid_provisioning", "production_data_mutation", "force_push", "delete_branch", "credential_export", "secret_export", "disable_branch_protection", "unbounded_shell"}
        if actions != required_actions:
            fail("authority.json: active delegation action allowlist does not match the reviewed code policy")
        if not required_exclusions.issubset(forbidden):
            fail(f"authority.json: required exclusions are missing {sorted(required_exclusions - forbidden)}")
        if actions & forbidden:
            fail("authority.json: delegated actions overlap forbidden actions")
    elif not delegations or not all(row.get("status") == "revoked" for row in delegations):
        fail("authority.json: no active grant is valid only when every recorded delegation is revoked")
    adapters = caps.get("adapters", [])
    profile_rows = profiles.get("profiles", [])
    agent_rows = agents.get("agents", [])
    workflow_rows = workflows.get("workflows", [])
    skill_names = skills.get("skills", [])
    native_skill_names = skills.get("native_skills", [])
    all_skill_names = set(skill_names) | set(native_skill_names)

    check_unique(adapters, "id", "adapters")
    check_unique(profile_rows, "id", "profiles")
    check_unique(agent_rows, "id", "agents")
    check_unique(workflow_rows, "id", "workflows")
    if len(skill_names) != len(set(skill_names)):
        fail("skills.index.json: duplicate skill names")

    execution_rows = executable_skills.get("skills", [])
    if (
        executable_skills.get("schema_version") != "1.0.0"
        or executable_skills.get("execution_policy") != "declarative_native_tools_only"
        or not isinstance(execution_rows, list)
        or len(execution_rows) > 50
    ):
        fail("skills.execution.json: unsupported schema, policy or skills list")
        execution_rows = []
    execution_skill_ids: set[str] = set()
    for skill in execution_rows:
        if not isinstance(skill, dict) or set(skill) != {"id", "description", "steps"}:
            fail("skills.execution.json: each skill must contain only id, description and steps")
            continue
        skill_id = skill.get("id")
        description = skill.get("description")
        steps = skill.get("steps")
        if (
            not isinstance(skill_id, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", skill_id)
            or skill_id in execution_skill_ids
            or not isinstance(description, str) or not description.strip() or len(description) > 512
            or not isinstance(steps, list) or not 1 <= len(steps) <= 8
        ):
            fail("skills.execution.json: invalid or duplicate skill metadata/steps")
            continue
        execution_skill_ids.add(skill_id)
        step_ids: set[str] = set()
        for step in steps:
            if not isinstance(step, dict) or set(step) != {"id", "tool", "arguments"}:
                fail(f"skill {skill_id}: each step must contain only id, tool and arguments")
                continue
            step_id = step.get("id")
            arguments = step.get("arguments")
            if (
                not isinstance(step_id, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", step_id)
                or step_id in step_ids
                or step.get("tool") != "verification.run"
                or not isinstance(arguments, dict)
                or set(arguments) != {"command_id"}
                or not isinstance(arguments.get("command_id"), str)
                or arguments.get("command_id") not in {"runtime-validator", "unit-tests"}
            ):
                fail(f"skill {skill_id}: step is outside the native verification-only execution policy")
                continue
            step_ids.add(step_id)


    adapter_ids = {row.get("id") for row in adapters}
    profile_ids = {row.get("id") for row in profile_rows}
    agent_ids = {row.get("id") for row in agent_rows}
    skill_set = set(skill_names)
    workflow_ids = {row.get("id") for row in workflow_rows}

    if profiles.get("default_profile") not in profile_ids:
        fail("profiles.json: default_profile does not exist")
    if agents.get("controller") not in agent_ids:
        fail("agents.json: controller does not exist")
    default_profile = next((row for row in profile_rows if row.get("id") == profiles.get("default_profile")), None)
    default_agents = set(workflows.get("default_agent_selection", []))
    if default_agents - agent_ids:
        fail(f"workflows.json: unknown default agents {sorted(default_agents - agent_ids)}")
    if default_profile and not default_agents.issubset(set(default_profile.get("agents", []))):
        fail("workflows.json: default agent selection exceeds default profile allowlist")

    for row in profile_rows:
        unknown = set(row.get("skills", [])) - all_skill_names
        if unknown:
            fail(f"profile {row.get('id')}: unknown skills {sorted(unknown)}")
        unknown_agents = set(row.get("agents", [])) - agent_ids
        if unknown_agents:
            fail(f"profile {row.get('id')}: unknown agents {sorted(unknown_agents)}")
        if row.get("workflow") not in workflow_ids:
            fail(f"profile {row.get('id')}: unknown workflow {row.get('workflow')}")

    profile_workflows = {}
    for profile in profile_rows:
        profile_workflows.setdefault(profile.get("workflow"), []).append(profile)

    for row in workflow_rows:
        unknown_adapters = set(row.get("adapters", [])) - adapter_ids
        if unknown_adapters:
            fail(f"workflow {row.get('id')}: unknown adapters {sorted(unknown_adapters)}")
        unknown_agents = set(row.get("agents", [])) - agent_ids
        if unknown_agents:
            fail(f"workflow {row.get('id')}: unknown agents {sorted(unknown_agents)}")
        if row.get("agents"):
            matches = profile_workflows.get(row.get("id"), [])
            if len(matches) != 1:
                fail(f"workflow {row.get('id')}: expected exactly one profile binding, found {len(matches)}")
            elif not set(row.get("agents", [])).issubset(set(matches[0].get("agents", []))):
                fail(f"workflow {row.get('id')}: workflow agents exceed profile agent allowlist")
        routing = row.get("routing")
        if routing is not None:
            if not isinstance(routing.get("priority"), int) or not routing.get("keywords"):
                fail(f"workflow {row.get('id')}: routing requires integer priority and non-empty keywords")
            if len(routing.get("keywords", [])) != len(set(routing.get("keywords", []))):
                fail(f"workflow {row.get('id')}: duplicate routing keywords")

    mirror = HOME / "openhands-library" / ".agents"
    for skill in skill_names:
        if skill in skills.get("path_rules", {}):
            path = HOME / "openhands-library" / ".agents" / "skills" / f"{skill}.md"
        else:
            path = mirror / "skills" / skill / "SKILL.md"
        if not path.is_file():
            fail(f"missing mirrored skill: {path.relative_to(ROOT)}")

    for skill, path_text in skills.get("native_skill_paths", {}).items():
        path = ROOT / path_text
        if skill not in native_skill_names or not path.is_file():
            fail(f"missing native skill path or index mismatch: {path_text}")

    canonical_agent_paths = set()
    for row in agent_rows:
        native_path = row.get("path") or row.get("native_contract_path")
        if native_path:
            canonical_agent_paths.add(native_path)
            if not (ROOT / native_path).is_file():
                fail(f"agent {row.get('id')}: missing native contract {native_path}")

    reference_rows = agents.get("reference_profiles", [])
    check_unique(reference_rows, "id", "reference_profiles")
    reference_paths = set()
    for row in reference_rows:
        profile_id = row.get("id")
        path_text = row.get("path")
        if profile_id in agent_ids:
            fail(f"reference profile {profile_id}: must not also be a canonical native agent")
        if row.get("status") != "reference_only_not_in_native_roster":
            fail(f"reference profile {profile_id}: invalid or missing reference-only status")
        if not path_text or not (ROOT / path_text).is_file():
            fail(f"reference profile {profile_id}: missing path {path_text}")
        elif path_text:
            reference_paths.add(path_text)

    for path in (HOME / "agents").glob("*.md"):
        if path.name == "README.md":
            continue
        rel = path.relative_to(ROOT).as_posix()
        if rel not in canonical_agent_paths and rel not in reference_paths:
            fail(f"unclassified agent contract file: {rel}")

    registered_workflow_contracts = set()
    for row in workflow_rows:
        mode = row.get("contract_mode")
        contract = row.get("native_contract_path")
        if mode == "native_contract":
            if not contract:
                fail(f"workflow {row.get('id')}: native_contract mode requires native_contract_path")
            elif not (ROOT / contract).is_file():
                fail(f"workflow {row.get('id')}: missing native contract {contract}")
            else:
                registered_workflow_contracts.add(contract)
        elif mode == "registry_only":
            if contract:
                fail(f"workflow {row.get('id')}: registry_only mode must not declare native_contract_path")
            if not row.get("registry_only_reason"):
                fail(f"workflow {row.get('id')}: registry_only mode requires a reason")
        else:
            fail(f"workflow {row.get('id')}: contract_mode must be native_contract or registry_only")

    for path in (HOME / "workflows").glob("*.md"):
        if path.name == "README.md":
            continue
        rel = path.relative_to(ROOT).as_posix()
        if rel not in registered_workflow_contracts:
            fail(f"orphaned workflow contract file: {rel}")

    expected_skill_count = skills.get("source", {}).get("declared_skill_files")
    if expected_skill_count != len(skill_names):
        fail(f"skills.index.json: declared OpenHands count {expected_skill_count} != indexed {len(skill_names)}")
    native_expected = skills.get("native_source", {}).get("declared_skill_files")
    if native_expected != len(native_skill_names):
        fail(f"skills.index.json: declared native count {native_expected} != indexed {len(native_skill_names)}")

    for required in ("task_id", "objective", "repository", "acceptance_criteria", "verification_commands"):
        if required not in task:
            fail(f"TASK_ENVELOPE.json: missing {required}")
    for required in ("task_id", "run_id", "executor", "commands", "verification", "blockers"):
        if required not in receipt:
            fail(f"RUN_RECEIPT.json: missing {required}")

    # Safety invariants: no profile may silently default to unrestricted access.
    serialized_profiles = json.dumps(profiles).lower()
    if "danger-full-access" in serialized_profiles or "bypass-approvals" in serialized_profiles:
        fail("profiles.json: unsafe full-access/bypass default detected")
    if any(row.get("status") == "available_in_current_session" and not row.get("tools") for row in adapters):
        fail("capabilities.json: available adapter has no declared tools")

    if FAILURES:
        print(f"FAIL: {len(FAILURES)} runtime registry error(s)")
        for item in FAILURES:
            print(f"- {item}")
        return 1

    print("PASS: runtime registries parse and cross-reference cleanly")
    print(f"profiles={len(profile_rows)} agents={len(agent_rows)} adapters={len(adapters)} workflows={len(workflow_rows)} native_skills={len(native_skill_names)} openhands_skills={len(skill_names)}")
    print("PASS: all mirrored skill paths exist")
    print("PASS: safety invariants hold")
    return 0


if __name__ == "__main__":
    sys.exit(main())
