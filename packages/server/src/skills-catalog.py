"""Read Hermes' OWN merged skill catalog for the Studio skills page.

This is a thin adapter, not a second implementation of the merge rules.  It runs in a
fresh Hermes process with HERMES_HOME pinned to the scope the browser asked for, then
asks Hermes' own ``tools.skills_tool._skill_catalog`` for the merged result (project →
local → create_dir → external_dirs, with shadow/ambiguous resolution).  The TS side
only decorates that result with usage counts and renders it.

Read-only: this script never writes to the Hermes home.  Prints one JSON object on
stdout; diagnostics go to stderr so a warning cannot corrupt the payload.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

# Keep the explicit HERMES_HOME the caller pinned.  The shim sets this before importing
# hermes_bootstrap; setting it here too makes direct invocation behave the same way.
sys.dont_write_bytecode = True
setattr(sys, "_hermes_pin_default_home", False)
os.environ.pop("PYTHONHOME", None)

import hermes_bootstrap  # noqa: F401  -- installs the runtime's site-packages on sys.path

from agent import skill_utils
from tools.skills_tool import _skill_catalog

TIER_NAMES = {0: "project", 1: "local", 2: "create_dir", 3: "external"}


def _lines(path: Path) -> set[str]:
    try:
        return {line.split(":", 1)[0].strip() for line in path.read_text(encoding="utf-8").splitlines() if ":" in line}
    except OSError:
        return set()


def _json_names(path: Path) -> set[str]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return {str(k) for k in (data if isinstance(data, dict) else {})}
    except (OSError, ValueError):
        return set()


def _hub_names(skills_dir: Path) -> set[str]:
    """Names installed from a registry live under ``skills/.hub``."""
    hub = skills_dir / ".hub"
    names: set[str] = set()
    if not hub.is_dir():
        return names
    try:
        for child in hub.iterdir():
            if child.is_dir():
                names.add(child.name)
    except OSError:
        pass
    return names


def build() -> dict:
    home = Path(os.environ["HERMES_HOME"]).expanduser()
    skills_dir = home / "skills"
    rows = _skill_catalog(skip_disabled=True, include_hidden=True)
    disabled = {str(n) for n in skill_utils.get_disabled_skill_names()}
    try:
        usage = json.loads((skills_dir / ".usage.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        usage = {}
    if not isinstance(usage, dict):
        usage = {}
    bundled = _lines(skills_dir / ".bundled_manifest")
    webui = _json_names(skills_dir / ".webui-managed-skills.json")
    hub = _hub_names(skills_dir)
    create_dir = None
    try:
        getter = getattr(skill_utils, "get_create_dir", None)
        create_dir = str(getter()) if callable(getter) else None
    except Exception:
        create_dir = None
    external = []
    try:
        external = [str(p) for p in skill_utils.get_external_skills_dirs()]
    except Exception as exc:
        print(f"skills-catalog: external dirs unavailable: {exc}", file=sys.stderr)

    out = []
    for entry in rows:
        name = str(entry.get("load_name") or entry.get("name") or "")
        tier = int(entry.get("tier", 1))
        declared = str(entry.get("name") or name)
        meta = usage.get(declared) if isinstance(usage, dict) else None
        meta = meta if isinstance(meta, dict) else {}
        tier_name = TIER_NAMES.get(tier, "local")
        source = tier_name
        if source == "local":
            if declared in bundled:
                source = "bundled"
            elif declared in hub or declared in webui:
                source = "hub"
            elif str(meta.get("created_by") or "") == "agent":
                source = "agent"
        elif source == "project":
            source = "agent"  # agent-created project-local skill; raw tier is kept below
        path = entry.get("path")
        root = entry.get("root")
        out.append({
            "name": name,
            "declaredName": declared,
            "description": str(entry.get("description") or ""),
            "category": entry.get("category"),
            "source": source,
            "tier": tier_name,
            "status": str(entry.get("status") or ""),
            "disabled": declared in disabled or name in disabled,
            "locked": bool(meta.get("locked")),
            "pinned": bool(meta.get("pinned")),
            "path": str(path) if path else None,
            "root": str(root) if root else None,
            "sourcePath": str(root) if tier == 3 and root else None,
        })

    return {
        "ok": True,
        "home": str(home),
        "skillsDir": str(skills_dir),
        "skills": out,
        "externalDirs": external,
        "createDir": create_dir,
        "counts": {"total": len(out), "disabled": sum(1 for s in out if s["disabled"]),
                   "locked": sum(1 for s in out if s["locked"])},
    }


if __name__ == "__main__":
    try:
        print(json.dumps(build(), ensure_ascii=False))
    except Exception as exc:  # explicit failure, never a silent empty list
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))
        sys.exit(1)
