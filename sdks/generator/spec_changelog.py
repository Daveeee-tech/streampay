#!/usr/bin/env python3
"""Diff two StreamPay SDK spec versions and render a Markdown changelog.

The tool compares two spec documents (files or git refs) and classifies every
change as breaking or additive. Output is deterministic: sorted and stable.

Usage
  python3 sdks/generator/spec_changelog.py OLD NEW
  python3 sdks/generator/spec_changelog.py --old OLD --new NEW
  python3 sdks/generator/spec_changelog.py --old-ref REF1 --new-ref REF2
  python3 sdks/generator/spec_changelog.py OLD NEW --output CHANGELOG.md
  python3 sdks/generator/spec_changelog.py OLD NEW --output CHANGELOG.md --check
  python3 sdks/generator/spec_changelog.py OLD NEW --fail-on-breaking
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


class Change(dict):
    """A single classified change (dict + attribute access)."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.__dict__.update(kwargs)

    def __getattr__(self, name):
        return self.get(name)


class DiffResult(list):
    """List of changes with a few convenience attributes."""

    def __init__(self, changes=None, old=None, new=None):
        super().__init__(changes or [])
        self.changes = list(self)
        self.old = old
        self.new = new
        self.has_breaking = any(bool(c.get("breaking")) for c in self)
        self.has_changes = len(self) > 0


def _err(msg):
    raise ValueError(msg)


def _validate_spec(spec, where="spec"):
    if not isinstance(spec, dict):
        _err(f"{where}: expected a JSON object")
    for key in ("functions", "structs", "enums", "unions"):
        if key in spec and spec[key] is not None:
            if not isinstance(spec[key], list):
                _err(f"{where}: {key} must be an array")
            for item in spec[key]:
                if not isinstance(item, dict) or "name" not in item:
                    _err(f"{where}: {key} entries must be objects with a name")
    for key in ("constants",):
        if key in spec and spec[key] is not None and not isinstance(spec[key], (list, dict)):
            _err(f"{where}: {key} must be an array or object")
    if "errors" in spec and spec["errors"] is not None:
        errs = spec["errors"]
        if not isinstance(errs, (list, dict)):
            _err(f"{where}: errors must be an array or object")
    if "events" in spec and spec["events"] is not None:
        if not isinstance(spec["events"], list):
            _err(f"{where}: events must be an array")
    # fields validation
    for key in ("structs", "unions", "events"):
        for item in (spec.get(key) or []):
            if isinstance(item, dict) and "fields" in item and item["fields"] is not None:
                if not isinstance(item["fields"], list):
                    _err(f"{where}: fields must be an array")
            for fk in ("topicFields", "dataFields"):
                if isinstance(item, dict) and fk in item and item[fk] is not None:
                    if not isinstance(item[fk], list):
                        _err(f"{where}: {fk} must be an array")
    return spec


def load_spec(source):
    """Load and validate a spec from a file path or git ref."""
    source = str(source).strip()
    text = None
    path = Path(source)
    if path.exists() and path.is_file():
        text = path.read_text(encoding="utf-8")
    else:
        # git ref handling
        candidates = []
        if ":" in source:
            candidates.append(source)
        # try common locations
        for loc in ("sdks/spec/streampay.spec.json", "streampay.spec.json", "spec/streampay.spec.json"):
            candidates.append(f"{source}:{loc}")
        last_err = None
        for cand in candidates:
            try:
                proc = subprocess.run(
                    ["git", "show", cand],
                    cwd=_git_root() or ROOT,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                )
                if proc.returncode == 0:
                    text = proc.stdout
                    break
                last_err = proc.stderr.strip()
            except Exception as e:
                last_err = str(e)
        if text is None:
            raise ValueError(f"could not read spec from {source!r}: {last_err or 'not found'}")
    try:
        spec = json.loads(text)
    except json.JSONDecodeError as e:
        raise ValueError(f"malformed JSON in spec {source!r}: {e}") from e
    try:
        return _validate_spec(spec, where=source)
    except ValueError:
        raise


def _git_root():
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0:
            return proc.stdout.strip()
    except Exception:
        pass
    return None


def spec_version(spec):
    if not isinstance(spec, dict):
        return None
    if isinstance(spec.get("version"), str):
        return spec.get("version")
    contract = spec.get("contract")
    if isinstance(contract, dict) and "version" in contract:
        return contract.get("version")
    return None


def _name_map(items):
    result = {}
    for item in items or []:
        if isinstance(item, dict) and "name" in item:
            result[item["name"]] = item
    return result


def _type_repr(t):
    if isinstance(t, dict):
        if "vec" in t:
            return {"vec": _type_repr(t["vec"])}
        if "option" in t:
            return {"option": _type_repr(t["option"])}
        if "result" in t:
            return {"result": {"ok": _type_repr(t["result"].get("ok")), "err": _type_repr(t["result"].get("err"))}}
        return t
    return t


def _types_equal(a, b):
    return _type_repr(a) == _type_repr(b)


def _is_optional(t):
    return isinstance(t, dict) and "option" in t


def _normalize_errors(spec):
    errs = spec.get("errors", None)
    if errs is None:
        errs = spec.get("error_codes", None)
    if errs is None:
        return {}
    result = {}
    if isinstance(errs, dict):
        for k, v in errs.items():
            code = k
            name = v
            if isinstance(v, dict):
                name = v.get("name", v.get("code", v))
                code = v.get("code", k)
            result[str(code)] = name
        return result
    if isinstance(errs, list):
        for item in errs:
            if isinstance(item, dict):
                code = item.get("code", item.get("id", item.get("name")))
                name = item.get("name", item.get("code"))
                result[str(code)] = name
            else:
                result[str(item)] = item
    return result


def _normalize_constants(spec):
    consts = spec.get("constants", None) if isinstance(spec, dict) else None
    if consts is None:
        return {}
    result = {}
    if isinstance(consts, dict):
        for k, v in consts.items():
            if isinstance(v, dict):
                result[str(k)] = {"value": v.get("value"), "type": v.get("type")}
            else:
                result[str(k)] = {"value": v, "type": None}
    elif isinstance(consts, list):
        for item in consts:
            if isinstance(item, dict) and "name" in item:
                result[str(item["name"])] = {
                    "value": item.get("value"), "type": item.get("type"),
                }
    return result


def _event_field_changes(event_name, group, old_fields, new_fields, topic):
    changes = []
    old_map = _name_map(old_fields or [])
    new_map = _name_map(new_fields or [])
    for fname in sorted(set(old_map) | set(new_map)):
        if fname in old_map and fname not in new_map:
            changes.append(Change(
                kind="event", category="event", area="event",
                change="removed", name=f"{event_name}.{fname}", path=f"{event_name}.{fname}",
                breaking=True,
                rationale=f"{group} field removed from {event_name}",
            ))
        elif fname in new_map and fname not in old_map:
            fld = new_map[fname]
            is_opt = _is_optional(fld.get("type"))
            if topic:
                breaking = True
                rationale = f"{group} field added to {event_name}"
            else:
                breaking = not is_opt
                rationale = (
                    f"optional {group} field added to {event_name}"
                    if is_opt else f"required {group} field added to {event_name}"
                )
            changes.append(Change(
                kind="event", category="event", area="event",
                change="added", name=f"{event_name}.{fname}", path=f"{event_name}.{fname}",
                breaking=breaking,
                rationale=rationale,
            ))
        else:
            of = old_map[fname]
            nf = new_map[fname]
            if not _types_equal(of.get("type"), nf.get("type")):
                changes.append(Change(
                    kind="event", category="event", area="event",
                    change="changed", name=f"{event_name}.{fname}", path=f"{event_name}.{fname}",
                    breaking=True,
                    rationale=(
                        f"{group} field {event_name}.{fname} type changed from "
                        f"{of.get('type')} to {nf.get('type')}"
                    ),
                ))
    return changes


def _describe_function_change(old, new):
    old_args = old.get("args", []) or []
    new_args = new.get("args", []) or []
    # args
    if old_args != new_args:
        if len(new_args) > len(old_args):
            # find added
            added = new_args[len(old_args):]
            names = ", ".join(a.get("name", "?") for a in added)
            return f"argument added: {names}"
        if len(new_args) < len(old_args):
            removed = old_args[len(new_args):]
            names = ", ".join(a.get("name", "?") for a in removed)
            return f"argument removed: {names}"
        for i, (a, b) in enumerate(zip(old_args, new_args)):
            if a.get("name") != b.get("name"):
                return f"argument {i} renamed from {a.get('name')} to {b.get('name')}"
            if not _types_equal(a.get("type"), b.get("type")):
                return (
                    f"argument {a.get('name')} type changed from "
                    f"{a.get('type')} to {b.get('type')}"
                )
        return "arguments changed"
    if old.get("returns") != new.get("returns"):
        if not _types_equal(old.get("returns"), new.get("returns")):
            return f"return type changed from {old.get('returns')} to {new.get('returns')}"
        return "return value changed"
    if old.get("error") != new.get("error"):
        return f"error type changed from {old.get('error')} to {new.get('error')}"
    if old.get("mutating") != new.get("mutating"):
        return f"mutating flag changed from {old.get('mutating')} to {new.get('mutating')}"
    # doc or other
    return "definition changed"


def _struct_field_changes(type_name, old_fields, new_fields):
    changes = []
    old_map = _name_map(old_fields or [])
    new_map = _name_map(new_fields or [])
    for name in sorted(set(old_map) | set(new_map)):
        if name in old_map and name not in new_map:
            changes.append(Change(
                kind="field", category="field", area="field",
                change="removed", name=f"{type_name}.{name}", path=f"{type_name}.{name}",
                breaking=True,
                rationale=f"field removed from {type_name}",
            ))
        elif name in new_map and name not in old_map:
            fld = new_map[name]
            is_opt = _is_optional(fld.get("type"))
            changes.append(Change(
                kind="field", category="field", area="field",
                change="added", name=f"{type_name}.{name}", path=f"{type_name}.{name}",
                breaking=not is_opt,
                rationale=(
                    f"optional field added to {type_name}"
                    if is_opt else f"required field added to {type_name}"
                ),
            ))
        else:
            of = old_map[name]
            nf = new_map[name]
            if not _types_equal(of.get("type"), nf.get("type")):
                changes.append(Change(
                    kind="field", category="field", area="field",
                    change="changed", name=f"{type_name}.{name}", path=f"{type_name}.{name}",
                    breaking=True,
                    rationale=(
                        f"field {type_name}.{name} type changed from "
                        f"{of.get('type')} to {nf.get('type')}"
                    ),
                ))
    return changes


def _enum_case_changes(type_name, old_cases, new_cases):
    changes = []
    old_names = [c.get("name") for c in (old_cases or [])]
    new_names = [c.get("name") for c in (new_cases or [])]
    old_map = {c.get("name"): c for c in (old_cases or [])}
    new_map = {c.get("name"): c for c in (new_cases or [])}
    for name in sorted(set(old_map) | set(new_map)):
        if name in old_map and name not in new_map:
            changes.append(Change(
                kind="type", category="type", area="type",
                change="changed", name=type_name, path=f"{type_name}.case.{name}",
                breaking=True,
                rationale=f"enum case {name} removed from {type_name}",
            ))
        elif name in new_map and name not in old_map:
            changes.append(Change(
                kind="type", category="type", area="type",
                change="changed", name=type_name, path=f"{type_name}.case.{name}",
                breaking=False,
                rationale=f"enum case {name} added to {type_name}",
            ))
        else:
            oc = old_map[name]
            nc = new_map[name]
            # compare value if present
            if "value" in oc or "value" in nc:
                if oc.get("value") != nc.get("value"):
                    changes.append(Change(
                        kind="type", category="type", area="type",
                        change="changed", name=type_name, path=f"{type_name}.case.{name}",
                        breaking=True,
                        rationale=f"enum case {name} value changed in {type_name}",
                    ))
            # compare types if present (payload enum cases)
            if oc.get("types") != nc.get("types"):
                if not (isinstance(oc.get("types"), list) and isinstance(nc.get("types"), list)
                        and all(_types_equal(a, b) for a, b in zip(oc.get("types", []), nc.get("types", [])))
                        and len(oc.get("types", [])) == len(nc.get("types", []))):
                    changes.append(Change(
                        kind="type", category="type", area="type",
                        change="changed", name=type_name, path=f"{type_name}.case.{name}",
                        breaking=True,
                        rationale=f"enum case {name} payload changed in {type_name}",
                    ))
    # encoding change
    return changes


def _union_case_changes(type_name, old_cases, new_cases):
    changes = []
    old_map = {c.get("name"): c for c in (old_cases or [])}
    new_map = {c.get("name"): c for c in (new_cases or [])}
    for name in sorted(set(old_map) | set(new_map)):
        if name in old_map and name not in new_map:
            changes.append(Change(
                kind="type", category="type", area="type",
                change="changed", name=type_name, path=f"{type_name}.case.{name}",
                breaking=True,
                rationale=f"union case {name} removed from {type_name}",
            ))
        elif name in new_map and name not in old_map:
            changes.append(Change(
                kind="type", category="type", area="type",
                change="changed", name=type_name, path=f"{type_name}.case.{name}",
                breaking=False,
                rationale=f"union case {name} added to {type_name}",
            ))
        else:
            oc = old_map[name]
            nc = new_map[name]
            ot = oc.get("types", [])
            nt = nc.get("types", [])
            if not (isinstance(ot, list) and isinstance(nt, list)
                    and len(ot) == len(nt)
                    and all(_types_equal(a, b) for a, b in zip(ot, nt))):
                changes.append(Change(
                    kind="type", category="type", area="type",
                    change="changed", name=type_name, path=f"{type_name}.case.{name}",
                    breaking=True,
                    rationale=f"union case {name} payload changed in {type_name}",
                ))
    return changes


def diff_specs(old_spec, new_spec):
    """Diff two parsed specs. Returns a DiffResult (list of Change)."""
    old_spec = _validate_spec(old_spec, "old")
    new_spec = _validate_spec(new_spec, "new")
    changes = []

    # Methods / functions
    old_fns = _name_map(old_spec.get("functions", []))
    new_fns = _name_map(new_spec.get("functions", []))
    for name in sorted(set(old_fns) | set(new_fns)):
        if name in old_fns and name not in new_fns:
            changes.append(Change(
                kind="method", category="method", area="method",
                change="removed", name=name, path=name,
                breaking=True,
                rationale=f"method removed",
            ))
        elif name in new_fns and name not in old_fns:
            changes.append(Change(
                kind="method", category="method", area="method",
                change="added", name=name, path=name,
                breaking=False,
                rationale=f"method added",
            ))
        else:
            if old_fns[name] != new_fns[name]:
                # ignore doc-only? still if structural differs
                # compare structural keys
                struct_keys = ("args", "returns", "error", "mutating")
                structural_changed = any(old_fns[name].get(k) != new_fns[name].get(k) for k in struct_keys)
                if structural_changed:
                    changes.append(Change(
                        kind="method", category="method", area="method",
                        change="changed", name=name, path=name,
                        breaking=True,
                        rationale=_describe_function_change(old_fns[name], new_fns[name]),
                    ))

    # Types: structs
    def diff_type_list(key, type_kind):
        old_items = _name_map(old_spec.get(key, []))
        new_items = _name_map(new_spec.get(key, []))
        out = []
        for name in sorted(set(old_items) | set(new_items)):
            if name in old_items and name not in new_items:
                out.append(Change(
                    kind="type", category="type", area="type",
                    change="removed", name=name, path=name,
                    breaking=True,
                    rationale=f"{type_kind} removed",
                ))
            elif name in new_items and name not in old_items:
                out.append(Change(
                    kind="type", category="type", area="type",
                    change="added", name=name, path=name,
                    breaking=False,
                    rationale=f"{type_kind} added",
                ))
            else:
                o = old_items[name]
                n = new_items[name]
                # struct fields
                if key == "structs":
                    of = o.get("fields", [])
                    nf = n.get("fields", [])
                    fc = _struct_field_changes(name, of, nf)
                    if fc:
                        out.extend(fc)
                    else:
                        # encoding? none for struct; compare other structural (none) 
                        pass
                elif key == "enums":
                    # encoding change
                    if o.get("encoding") != n.get("encoding"):
                        out.append(Change(
                            kind="type", category="type", area="type",
                            change="changed", name=name, path=name,
                            breaking=True,
                            rationale=f"enum encoding changed from {o.get('encoding')} to {n.get('encoding')}",
                        ))
                    oc = o.get("cases", [])
                    nc = n.get("cases", [])
                    # only report if cases changed structurally
                    if oc != nc:
                        cc = _enum_case_changes(name, oc, nc)
                        if cc:
                            out.extend(cc)
                        else:
                            # fallback
                            out.append(Change(
                                kind="type", category="type", area="type",
                                change="changed", name=name, path=name,
                                breaking=True,
                                rationale=f"{type_kind} changed",
                            ))
                elif key == "unions":
                    oc = o.get("cases", [])
                    nc = n.get("cases", [])
                    if oc != nc:
                        cc = _union_case_changes(name, oc, nc)
                        if cc:
                            out.extend(cc)
                        else:
                            out.append(Change(
                                kind="type", category="type", area="type",
                                change="changed", name=name, path=name,
                                breaking=True,
                                rationale=f"{type_kind} changed",
                            ))
        return out

    changes.extend(diff_type_list("structs", "struct"))
    changes.extend(diff_type_list("enums", "enum"))
    changes.extend(diff_type_list("unions", "union"))

    # Events
    old_events = _name_map(old_spec.get("events", []))
    new_events = _name_map(new_spec.get("events", []))
    for name in sorted(set(old_events) | set(new_events)):
        if name in old_events and name not in new_events:
            changes.append(Change(
                kind="event", category="event", area="event",
                change="removed", name=name, path=name,
                breaking=True,
                rationale="event removed",
            ))
        elif name in new_events and name not in old_events:
            changes.append(Change(
                kind="event", category="event", area="event",
                change="added", name=name, path=name,
                breaking=False,
                rationale="event added",
            ))
        else:
            oe = old_events[name]
            ne = new_events[name]
            if oe.get("topic") != ne.get("topic"):
                changes.append(Change(
                    kind="event", category="event", area="event",
                    change="changed", name=name, path=name,
                    breaking=True,
                    rationale=f"event topic changed from {oe.get('topic')} to {ne.get('topic')}",
                ))
            # topic fields (positional -> any change breaking)
            for fc in _event_field_changes(name, "topic", oe.get("topicFields", []) or [], ne.get("topicFields", []) or [], True):
                changes.append(fc)
            # data fields
            for fc in _event_field_changes(name, "data", oe.get("dataFields", []) or [], ne.get("dataFields", []) or [], False):
                changes.append(fc)

    # Constants
    old_consts = _normalize_constants(old_spec)
    new_consts = _normalize_constants(new_spec)
    for name in sorted(set(old_consts) | set(new_consts)):
        if name in old_consts and name not in new_consts:
            changes.append(Change(
                kind="constant", category="constant", area="constant",
                change="removed", name=name, path=name,
                breaking=True,
                rationale="constant removed",
            ))
        elif name in new_consts and name not in old_consts:
            changes.append(Change(
                kind="constant", category="constant", area="constant",
                change="added", name=name, path=name,
                breaking=False,
                rationale="constant added",
            ))
        else:
            oc = old_consts[name]
            nc = new_consts[name]
            diffs = []
            if oc.get("value") != nc.get("value"):
                diffs.append(f"value changed from {oc.get('value')} to {nc.get('value')}")
            if oc.get("type") != nc.get("type"):
                diffs.append(f"type changed from {oc.get('type')} to {nc.get('type')}")
            if diffs:
                changes.append(Change(
                    kind="constant", category="constant", area="constant",
                    change="changed", name=name, path=name,
                    breaking=True,
                    rationale="; ".join(diffs),
                ))

    # Error codes
    old_errs = _normalize_errors(old_spec)
    new_errs = _normalize_errors(new_spec)
    for code in sorted(set(old_errs) | set(new_errs), key=lambda x: (len(x), x)):
        if code in old_errs and code not in new_errs:
            changes.append(Change(
                kind="error", category="error", area="error",
                change="removed", name=f"{code}: {old_errs[code]}", path=code,
                breaking=True,
                rationale="error code removed",
            ))
        elif code in new_errs and code not in old_errs:
            changes.append(Change(
                kind="error", category="error", area="error",
                change="added", name=f"{code}: {new_errs[code]}", path=code,
                breaking=False,
                rationale="error code added",
            ))
        else:
            if old_errs[code] != new_errs[code]:
                changes.append(Change(
                    kind="error", category="error", area="error",
                    change="changed", name=f"{code}: {new_errs[code]}", path=code,
                    breaking=True,
                    rationale=f"error code name changed from {old_errs[code]} to {new_errs[code]}",
                ))

    # Sort deterministically
    kind_order = {"method": 0, "type": 1, "field": 2, "event": 3, "constant": 4, "error": 5}
    changes.sort(key=lambda c: (
        kind_order.get(c.get("kind"), 9),
        c.get("change", ""),
        c.get("name", ""),
        c.get("path", ""),
    ))

    return DiffResult(changes, old=old_spec, new=new_spec)


# Aliases
def diff(old_spec, new_spec):
    return diff_specs(old_spec, new_spec)


def compare_specs(old_spec, new_spec):
    return diff_specs(old_spec, new_spec)


def spec_diff(old_spec, new_spec):
    return diff_specs(old_spec, new_spec)


def generate_changelog(old_spec, new_spec):
    return render_markdown(diff_specs(old_spec, new_spec))


def render_markdown(diff_result):
    if isinstance(diff_result, (list, DiffResult)):
        changes = list(diff_result)
    elif hasattr(diff_result, "changes"):
        changes = list(diff_result.changes)
    else:
        changes = []
    if not changes:
        return "# Spec changelog\n\nNo changes.\n"

    lines = ["# Spec changelog", ""]

    def section(title, items):
        nonlocal lines
        if not items:
            return
        lines.append(f"## {title}")
        lines.append("")
        # group by change type
        for change_type in ("Added", "Removed", "Changed"):
            ct_lower = change_type.lower()
            subset = [c for c in items if c.get("change") == ct_lower]
            if not subset:
                continue
            lines.append(f"### {change_type}")
            lines.append("")
            for c in subset:
                breaking = "breaking" if c.get("breaking") else "additive"
                name = c.get("name")
                rationale = c.get("rationale", "")
                lines.append(f"- `{name}` — {breaking}: {rationale}")
            lines.append("")

    methods = [c for c in changes if c.get("kind") == "method"]
    types = [c for c in changes if c.get("kind") == "type"]
    fields = [c for c in changes if c.get("kind") == "field"]
    events = [c for c in changes if c.get("kind") == "event"]
    constants = [c for c in changes if c.get("kind") == "constant"]
    errors = [c for c in changes if c.get("kind") == "error"]

    section("Methods", methods)
    section("Types", types)
    section("Fields", fields)
    section("Events", events)
    section("Constants", constants)
    section("Error codes", errors)

    return "\n".join(lines).rstrip() + "\n"


# alias render names
def render(diff_result):
    return render_markdown(diff_result)


def to_markdown(diff_result):
    return render_markdown(diff_result)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("old", nargs="?", help="old spec file or git ref")
    parser.add_argument("new", nargs="?", help="new spec file or git ref")
    parser.add_argument("--old", dest="old_opt", help="old spec file or git ref")
    parser.add_argument("--new", dest="new_opt", help="new spec file or git ref")
    parser.add_argument("--from", dest="from_ref", help="old git ref")
    parser.add_argument("--to", dest="to_ref", help="new git ref")
    parser.add_argument("--old-ref", dest="old_ref", help="old git ref")
    parser.add_argument("--new-ref", dest="new_ref", help="new git ref")
    parser.add_argument("--output", "-o", dest="output", help="write Markdown to file")
    parser.add_argument("--check", action="store_true", help="fail if --output FILE is missing or out of date")
    parser.add_argument("--fail-on-breaking", action="store_true", help="fail if breaking changes lack a version bump")
    parser.add_argument("--strict", action="store_true", help="fail if breaking changes lack a version bump")
    parser.add_argument("--ci", action="store_true", help="fail if breaking changes lack a version bump")
    parser.add_argument("--check-version", action="store_true", help="fail if breaking changes lack a version bump")
    parser.add_argument("--check-breaking", action="store_true", help="fail if breaking changes lack a version bump")
    parser.add_argument("--version-check", action="store_true", help="fail if breaking changes lack a version bump")
    parser.add_argument("--fail-on-breaking-changes", action="store_true", help="fail if breaking changes lack a version bump")
    parser.add_argument("--fail-on-breaking-without-version-bump", action="store_true", help="fail if breaking changes lack a version bump")
    args = parser.parse_args(argv)

    old_src = args.old or args.old_opt or args.from_ref or args.old_ref
    new_src = args.new or args.new_opt or args.to_ref or args.new_ref
    if not old_src or not new_src:
        print("error: two spec inputs are required", file=sys.stderr)
        return 2

    try:
        old_spec = load_spec(old_src)
        new_spec = load_spec(new_src)
    except Exception as e:
        print(f"error: {e}", file=sys.stderr)
        return 2

    changes = diff_specs(old_spec, new_spec)
    md = render_markdown(changes)

    if args.check:
        if not args.output:
            print("error: --check requires --output FILE", file=sys.stderr)
            return 2
        out_path = Path(args.output)
        if not out_path.is_file():
            print(
                f"error: {out_path} is missing; generate it with "
                f"`python3 sdks/generator/spec_changelog.py OLD NEW --output {out_path}`",
                file=sys.stderr,
            )
            return 1
        existing = out_path.read_text(encoding="utf-8")
        if existing != md:
            print(
                f"error: {out_path} is out of date; regenerate it with "
                f"`python3 sdks/generator/spec_changelog.py OLD NEW --output {out_path}`",
                file=sys.stderr,
            )
            return 1
    elif args.output:
        out_path = Path(args.output)
        tmp = out_path.with_name(out_path.name + ".tmp")
        try:
            tmp.write_text(md, encoding="utf-8", newline="\n")
            tmp.replace(out_path)
        except Exception as e:
            print(f"error: could not write output: {e}", file=sys.stderr)
            try:
                tmp.unlink(missing_ok=True)
            except Exception:
                pass
            return 2
    else:
        sys.stdout.write(md)
        if not md.endswith("\n"):
            sys.stdout.write("\n")

    gate = (args.fail_on_breaking or args.strict or args.ci
            or args.check_version or args.check_breaking or args.version_check
            or args.fail_on_breaking_changes or args.fail_on_breaking_without_version_bump)
    if gate:
        version_field_exists = spec_version(old_spec) is not None or spec_version(new_spec) is not None
        has_breaking = any(bool(c.get("breaking")) for c in changes)
        version_bumped = spec_version(old_spec) != spec_version(new_spec)
        if version_field_exists and has_breaking and not version_bumped:
            print(
                "error: breaking spec changes require a version bump",
                file=sys.stderr,
            )
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
