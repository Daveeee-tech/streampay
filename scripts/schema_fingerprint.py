#!/usr/bin/env python3
"""
Schema fingerprint gate — source-derived wire surface of both contracts.

Why this script exists
----------------------
The pre-split `schema_guard_test.rs` (1,469 lines) hashed the contract's
storage keys, event shapes, and error codes into `schema/fingerprint.json`
and failed CI on any drift that was not deliberately re-blessed. The split
(#441 / #767) deleted that test because it did not fit either crate as-is,
which left three things behind:

  * `schema/fingerprint.json` stale — pre-split, single-contract;
  * `scripts/schema_bless.sh` matching zero tests — it ran a cargo test
    filter for a test that no longer exists, so blessing was a silent
    no-op and *looked* like coverage;
  * nothing gating storage/event/error drift across core + stream-admin,
    even though a renamed storage key, a reordered enum variant (XDR
    discriminant), an added event field, or a renumbered error code is a
    wire-visible break for indexers, clients, and stored state.

`storage_golden` is complementary, not a substitute: it pins committed XDR
fixtures and upgrade replay, but it is not a source-derived fingerprint
over both contracts' storage.

What it fingerprints
--------------------
Every `#[contracttype]`, `#[contractevent]`, and `#[contracterror]` item in
the three crates that make up the deployed surface, owner-labelled so a
reviewer can see which contract's wire surface moved:

  core    contracts/streaming-payments
  admin   contracts/stream-admin
  shared  contracts/stream-types

Entries are grouped for readability — `storage_keys` (enums whose name ends
in `Key`), `types` (other contracttype enums/structs: stored values and
shared shapes), `events`, `error_codes` — but coverage does not depend on
the grouping: every such item lands in the fingerprint whatever it is
called, so a new key enum with an unconventional name is still gated.

Order is recorded where order is wire-visible: enum variants carry their
declaration index (the XDR discriminant), so reordering variants without
renaming anything still fails the gate; event topics keep declaration
order (topic position). Struct fields and event data fields are sorted by
name, because contracttype structs encode as symbol-keyed maps — field
declaration order is not wire-visible and recording it would churn the
fingerprint on cosmetic edits. Error codes record the explicit
discriminant and the retired flag (from the variant's doc comment).

Test-only code never leaks in: `*_test.rs` / `test.rs` / fixture files,
`storage_golden/`, files with `#![cfg(test)]`, and items inside
`#[cfg(test)]` modules are excluded. Same-named items in different
contracts (core and admin both have a `PolicyDataKey`) are distinguished
by owner — no false collisions, no blind spots.

Like `scripts/check_error_codes.sh`, this parses source instead of driving
cargo: the verdict arrives in milliseconds, with an entry-level diff a
reviewer can act on, instead of minutes of build log. What source parsing
cannot see — a type alias retargeted under an unchanged name, storage
class (instance/persistent/temporary) changes at call sites — stays with
`storage_golden` replay and review; the fingerprint owns names, shapes,
order, and codes.

Zero-match silence is impossible: derivation asserts every required
owner/category bucket is non-empty (core + admin storage keys and events,
shared types and error codes) and fails loudly otherwise, in both check
and bless mode. A parser break or a moved crate can never again report
"fresh" over an empty surface.

Usage
-----
  python3 scripts/schema_fingerprint.py            # check (default)
  python3 scripts/schema_fingerprint.py --check    # same, explicit
  python3 scripts/schema_fingerprint.py --bless    # rewrite fingerprint
  python3 scripts/schema_fingerprint.py --self-test
  bash scripts/schema_bless.sh                     # bless (npm run schema:bless)
  bash scripts/check_generated.sh schema           # check, as a generated area

Exit codes: 0 = fingerprint matches / blessed / self-test passed;
1 = drift (diff printed) or self-test failure; 2 = derivation failed
(zero-match bucket, unparseable item, missing crate) — never a silent pass.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
import tempfile
from pathlib import Path

SCHEMA_VERSION = 2
FINGERPRINT_REL = Path("schema/fingerprint.json")

# (owner label, crate dir relative to repo root)
CRATES = [
    ("core", Path("contracts/streaming-payments")),
    ("admin", Path("contracts/stream-admin")),
    ("shared", Path("contracts/stream-types")),
]

# Buckets that must be non-empty or derivation has silently matched nothing
# (the exact failure mode of the deleted guard's bless script).
REQUIRED_BUCKETS = [
    ("storage_keys", "core"),
    ("storage_keys", "admin"),
    ("events", "core"),
    ("events", "admin"),
    ("types", "shared"),
    ("error_codes", "shared"),
]

CATEGORIES = ("storage_keys", "types", "events", "error_codes")


class DerivationError(Exception):
    """The surface could not be derived; the gate must fail loudly."""


# --------------------------------------------------------------------------
# Source blanking: comments and string literals become spaces (newlines and
# offsets preserved), so structural parsing never trips over braces or
# attribute-looking prose inside docs. The original text is kept alongside
# for the one thing blanking would erase: the "Retired" doc marker on
# error variants, read back at the same offsets.
# --------------------------------------------------------------------------

def blank_comments_and_strings(src: str) -> str:
    out = list(src)
    i, n = 0, len(src)

    def blank(start: int, end: int) -> None:
        for j in range(start, min(end, n)):
            if out[j] != "\n":
                out[j] = " "

    while i < n:
        two = src[i : i + 2]
        if two == "//":
            j = src.find("\n", i)
            j = n if j == -1 else j
            blank(i, j)
            i = j
        elif two == "/*":
            depth, j = 1, i + 2
            while j < n and depth:
                if src[j : j + 2] == "/*":
                    depth += 1
                    j += 2
                elif src[j : j + 2] == "*/":
                    depth -= 1
                    j += 2
                else:
                    j += 1
            blank(i, j)
            i = j
        elif src[i] == '"' or (src[i] == "r" and re.match(r'r#*"', src[i:])):
            if src[i] == "r":
                hashes = re.match(r"r(#*)\"", src[i:]).group(1)
                close = '"' + hashes
                j = src.find(close, i + 2 + len(hashes))
                j = n if j == -1 else j + len(close)
            else:
                j = i + 1
                while j < n:
                    if src[j] == "\\":
                        j += 2
                        continue
                    if src[j] == '"':
                        j += 1
                        break
                    j += 1
            blank(i, j)
            i = j
        elif src[i] == "'" and re.match(r"'(\\.|[^\\'])'", src[i:]):
            # Char literal (not a lifetime): blank it so a brace inside
            # cannot unbalance the structural scan.
            j = i + len(re.match(r"'(\\.|[^\\'])'", src[i:]).group(0))
            blank(i, j)
            i = j
        else:
            i += 1
    return "".join(out)


def match_delim(src: str, start: int, open_ch: str, close_ch: str) -> int:
    """Index just past the delimiter matching src[start] (== open_ch)."""
    depth = 0
    for i in range(start, len(src)):
        if src[i] == open_ch:
            depth += 1
        elif src[i] == close_ch:
            depth -= 1
            if depth == 0:
                return i + 1
    raise DerivationError(f"unbalanced {open_ch}{close_ch} from offset {start}")


def split_top_level(body: str) -> list[str]:
    """Split on commas that are not nested in (), {}, [], or <>."""
    parts, depth, start = [], 0, 0
    pairs = {"(": ")", "{": "}", "[": "]", "<": ">"}
    closers = set(pairs.values())
    for i, ch in enumerate(body):
        if ch in pairs:
            depth += 1
        elif ch in closers:
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append(body[start:i])
            start = i + 1
    tail = body[start:].strip()
    if tail:
        parts.append(body[start:])
    return [p for p in (p.strip() for p in parts) if p]


ATTR_RE = re.compile(r"#\s*\[")
IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def strip_attributes(text: str) -> tuple[str, list[str]]:
    """Remove leading #[...] attributes; return (rest, attribute bodies)."""
    attrs = []
    rest = text.lstrip()
    while rest.startswith("#"):
        m = ATTR_RE.match(rest)
        if not m:
            break
        end = match_delim(rest, m.end() - 1, "[", "]")
        attrs.append(rest[m.end() : end - 1].strip())
        rest = rest[end:].lstrip()
    return rest, attrs


def normalize_type(text: str) -> str:
    """Canonical type spelling: Vec < Address > and Vec<Address> agree.

    `crate::governance::GovernanceAction` and `GovernanceAction` also agree,
    as do `soroban_sdk::Symbol` and `Symbol`: path spelling is not wire
    surface, and recording it would churn the fingerprint on refactors that
    move a type between modules. Other crate paths (`stream_types::Foo`)
    are kept — which contract a type comes from *is* surface. A same-named
    swap inside one crate cannot hide behind this: duplicate item names in
    one owner already fail derivation.
    """
    t = re.sub(r"\s+", " ", text.strip())
    t = re.sub(r"\s*::\s*", "::", t)
    t = re.sub(r"\b(?:crate|soroban_sdk)::(?:[A-Za-z_][A-Za-z0-9_]*::)*(?=[A-Za-z_])", "", t)
    t = re.sub(r"\s*<\s*", "<", t)
    t = re.sub(r"\s*>\s*", ">", t)
    t = re.sub(r"\s*,\s*", ",", t)
    t = re.sub(r"\s*;\s*", ";", t)
    t = re.sub(r"\[\s+", "[", t)
    t = re.sub(r"\s+\]", "]", t)
    t = re.sub(r"\(\s+", "(", t)
    t = re.sub(r"\s+\)", ")", t)
    t = re.sub(r"&\s+", "&", t)
    return t


def parse_fields(body: str, where: str) -> list[dict]:
    fields = []
    for chunk in split_top_level(body):
        rest, attrs = strip_attributes(chunk)
        m = re.match(
            r"(?:pub(?:\s*\([^)]*\))?\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$",
            rest,
            re.DOTALL,
        )
        if not m:
            raise DerivationError(f"{where}: cannot parse field {chunk!r}")
        field = {"name": m.group(1), "type": normalize_type(m.group(2))}
        if any(a == "topic" for a in attrs):
            field["topic"] = True
        fields.append(field)
    return fields


def parse_enum_body(body: str, original: str, body_offset: int, where: str) -> list[dict]:
    variants = []
    # split_top_level loses offsets; retired-doc detection needs the raw
    # text preceding each variant, so walk chunks with a cursor instead.
    cursor = 0
    for chunk in split_top_level(body):
        at = body.find(chunk, cursor)
        cursor = at + len(chunk)
        rest, _attrs = strip_attributes(chunk)
        m = IDENT_RE.match(rest)
        if not m:
            raise DerivationError(f"{where}: cannot parse variant {chunk!r}")
        name = m.group(0)
        tail = rest[m.end() :].strip()
        variant: dict = {"name": name, "index": len(variants)}
        # Doc attributes were blanked with the strings inside them; the
        # retired marker lives in that blanked text, so read the original
        # at the same offsets (blanking preserves positions).
        raw_chunk = original[body_offset + at : body_offset + at + len(chunk)]
        if "Retired" in raw_chunk:
            variant["retired"] = True
        if tail.startswith("("):
            end = match_delim(tail, 0, "(", ")")
            payload = tail[1 : end - 1]
            variant["payload"] = [
                normalize_type(p) for p in split_top_level(payload)
            ]
            tail = tail[end:].strip()
        elif tail.startswith("{"):
            end = match_delim(tail, 0, "{", "}")
            variant["fields"] = sorted(
                parse_fields(tail[1 : end - 1], where),
                key=lambda f: f["name"],
            )
            tail = tail[end:].strip()
        if tail.startswith("="):
            disc = tail[1:].strip()
            if not re.fullmatch(r"-?\d+", disc):
                raise DerivationError(
                    f"{where}: non-literal discriminant {disc!r} on {name}; "
                    "the fingerprint needs the numeric code — write it literally"
                )
            variant["discriminant"] = int(disc)
            tail = ""
        if tail:
            raise DerivationError(f"{where}: trailing text on variant {name}: {tail!r}")
        variants.append(variant)
    return variants


def cfg_test_spans(blanked: str) -> list[tuple[int, int]]:
    """Spans of #[cfg(test)] modules, whose items are test-only."""
    spans = []
    for m in re.finditer(r"#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]", blanked):
        rest = blanked[m.end() :]
        mod = re.match(r"\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*\{", rest)
        if mod:
            brace = m.end() + mod.end() - 1
            spans.append((m.start(), match_delim(blanked, brace, "{", "}")))
    return spans


ITEM_ATTR_RE = re.compile(r"#\s*\[\s*(contracttype|contractevent|contracterror)\b[^\]]*\]")


def parse_file(path: Path, owner: str) -> list[tuple[str, dict]]:
    """(category, entry) pairs for every wire-surface item in one file."""
    original = path.read_text(encoding="utf-8")
    if "#![cfg(test)]" in original:
        return []
    blanked = blank_comments_and_strings(original)
    test_spans = cfg_test_spans(blanked)
    results: list[tuple[str, dict]] = []

    for m in ITEM_ATTR_RE.finditer(blanked):
        if any(start <= m.start() < end for start, end in test_spans):
            continue
        kind = m.group(1)
        # Walk the rest of the attribute stack + visibility to the item.
        pos = m.end()
        item_attrs = [kind]
        while True:
            ws = re.match(r"\s+", blanked[pos:])
            if ws:
                pos += ws.end()
            if blanked.startswith("#", pos):
                am = ATTR_RE.match(blanked, pos)
                if not am:
                    break
                end = match_delim(blanked, am.end() - 1, "[", "]")
                item_attrs.append(blanked[am.end() : end - 1].strip())
                pos = end
                continue
            break
        if any(re.fullmatch(r"cfg\s*\(\s*test\s*\)", a) for a in item_attrs):
            continue
        head = re.match(
            r"(?:pub(?:\s*\([^)]*\))?\s+)?(enum|struct)\s+([A-Za-z_][A-Za-z0-9_]*)",
            blanked[pos:],
        )
        if not head:
            raise DerivationError(
                f"{path}: #[{kind}] not followed by an enum/struct item"
            )
        item_kind, name = head.group(1), head.group(2)
        pos += head.end()
        where = f"{path}::{name}"
        # Skip a possible where-clause / tuple-struct body up to '{' or ';'.
        brace = blanked.find("{", pos)
        semi = blanked.find(";", pos)
        if brace == -1 or (semi != -1 and semi < brace):
            raise DerivationError(f"{where}: unit/tuple items are not fingerprinted; "
                                  "give the item a braced body or extend the gate")
        body_end = match_delim(blanked, brace, "{", "}")
        body = blanked[brace + 1 : body_end - 1]

        if kind == "contracterror":
            if item_kind != "enum":
                raise DerivationError(f"{where}: #[contracterror] on a non-enum")
            for variant in parse_enum_body(body, original, brace + 1, where):
                if "discriminant" not in variant:
                    raise DerivationError(
                        f"{where}::{variant['name']}: error variant without an "
                        "explicit code; codes are wire-visible and must be literal"
                    )
                entry = {
                    "owner": owner,
                    "enum": name,
                    "name": variant["name"],
                    "code": variant["discriminant"],
                    "retired": bool(variant.get("retired")),
                }
                results.append(("error_codes", entry))
        elif kind == "contractevent":
            if item_kind != "struct":
                raise DerivationError(f"{where}: #[contractevent] on a non-struct")
            fields = parse_fields(body, where)
            topics = [
                {"name": f["name"], "type": f["type"]}
                for f in fields
                if f.get("topic")
            ]
            data = sorted(
                (
                    {"name": f["name"], "type": f["type"]}
                    for f in fields
                    if not f.get("topic")
                ),
                key=lambda f: f["name"],
            )
            results.append(
                ("events", {"owner": owner, "name": name, "topics": topics, "data": data})
            )
        else:  # contracttype
            if item_kind == "enum":
                entry = {
                    "owner": owner,
                    "name": name,
                    "kind": "enum",
                    "variants": parse_enum_body(body, original, brace + 1, where),
                }
                category = "storage_keys" if name.endswith("Key") else "types"
            else:
                entry = {
                    "owner": owner,
                    "name": name,
                    "kind": "struct",
                    "fields": sorted(
                        parse_fields(body, where), key=lambda f: f["name"]
                    ),
                }
                category = "types"
            results.append((category, entry))
    return results


def is_test_file(path: Path) -> bool:
    name = path.name
    return (
        name.endswith("_test.rs")
        or name in {"test.rs", "test_client.rs", "fixture.rs", "refusing_fixture.rs"}
        or "storage_golden" in path.parts
    )


def derive(root: Path) -> dict:
    """Derive the fingerprint document from source under `root`."""
    grouped: dict[str, list[dict]] = {c: [] for c in CATEGORIES}
    seen: set[tuple[str, str, str]] = set()
    for owner, crate_rel in CRATES:
        src = root / crate_rel / "src"
        if not src.is_dir():
            raise DerivationError(f"crate source not found: {src}")
        for path in sorted(src.rglob("*.rs")):
            if is_test_file(path):
                continue
            for category, entry in parse_file(path, owner):
                key = (category, owner, entry["name"])
                if category == "error_codes":
                    key = (category, owner, f"{entry['enum']}::{entry['name']}")
                if key in seen:
                    raise DerivationError(
                        f"duplicate {category} entry {key}; same-named items in "
                        "one contract make the fingerprint ambiguous"
                    )
                seen.add(key)
                grouped[category].append(entry)

    for category, owner in REQUIRED_BUCKETS:
        if not any(e["owner"] == owner for e in grouped[category]):
            raise DerivationError(
                f"derivation matched zero {category} entries for owner "
                f"'{owner}' — refusing to report on an empty surface "
                "(parser break or moved crate?)"
            )

    for category in CATEGORIES:
        grouped[category].sort(key=lambda e: (e["owner"], e.get("enum", ""), e["name"]))

    doc: dict = {"$schema_version": SCHEMA_VERSION}
    doc.update(grouped)
    canonical = json.dumps(doc, sort_keys=True, separators=(",", ":")).encode()
    doc["fingerprint"] = hashlib.sha256(canonical).hexdigest()
    return doc


def render(doc: dict) -> str:
    return json.dumps(doc, indent=2, sort_keys=True) + "\n"


def counts(doc: dict) -> str:
    parts = []
    for category in CATEGORIES:
        by_owner: dict[str, int] = {}
        for e in doc[category]:
            by_owner[e["owner"]] = by_owner.get(e["owner"], 0) + 1
        inner = ", ".join(f"{o} {n}" for o, n in sorted(by_owner.items()))
        parts.append(f"{category} {len(doc[category])} ({inner})")
    return "; ".join(parts)


def entry_key(category: str, entry: dict) -> str:
    # .get with defaults: the pre-split v1 fingerprint has no owner/enum
    # fields, and diffing against it (the one-time re-bless) must explain
    # the move, not crash on it.
    owner = entry.get("owner", "pre-split")
    if category == "error_codes":
        return f"{owner}/{entry.get('enum', 'StreamError')}::{entry['name']}"
    if "enum" in entry:  # v1 storage_keys were per-variant, v2 per-enum
        return f"{owner}/{entry['enum']}::{entry['name']}"
    return f"{owner}/{entry['name']}"


def diff_docs(old: dict, new: dict) -> list[str]:
    """Entry-level diff lines, grouped by category, reviewer-readable."""
    lines: list[str] = []
    for category in CATEGORIES:
        old_map = {entry_key(category, e): e for e in old.get(category, [])}
        new_map = {entry_key(category, e): e for e in new.get(category, [])}
        for key in sorted(old_map.keys() | new_map.keys()):
            if key not in old_map:
                lines.append(f"  + {category} {key} (added)")
            elif key not in new_map:
                lines.append(f"  - {category} {key} (removed)")
            elif old_map[key] != new_map[key]:
                lines.append(f"  ~ {category} {key} (changed)")
                lines.extend(detail_diff(old_map[key], new_map[key]))
    return lines


def detail_diff(old: dict, new: dict) -> list[str]:
    lines = []
    singular = {"variants": "variant", "fields": "field",
                "topics": "topic", "data": "data field"}
    for field in ("variants", "fields", "topics", "data"):
        if field not in old and field not in new:
            continue
        old_items = {i["name"]: i for i in old.get(field, [])}
        new_items = {i["name"]: i for i in new.get(field, [])}
        for name in sorted(old_items.keys() | new_items.keys()):
            if name not in old_items:
                lines.append(f"      + {singular[field]} {name}: {summarize(new_items[name])}")
            elif name not in new_items:
                lines.append(f"      - {singular[field]} {name}: {summarize(old_items[name])}")
            elif old_items[name] != new_items[name]:
                lines.append(
                    f"      ~ {singular[field]} {name}: "
                    f"{summarize(old_items[name])} -> {summarize(new_items[name])}"
                )
    for field in ("code", "retired", "kind"):
        if old.get(field) != new.get(field):
            lines.append(f"      ~ {field}: {old.get(field)} -> {new.get(field)}")
    return lines


def summarize(item: dict) -> str:
    bits = []
    if "index" in item:
        bits.append(f"#{item['index']}")
    if "payload" in item:
        bits.append(f"({', '.join(item['payload'])})")
    if "fields" in item:
        bits.append(
            "{" + ", ".join(f"{f['name']}: {f['type']}" for f in item["fields"]) + "}"
        )
    if "type" in item:
        bits.append(item["type"])
    if "discriminant" in item:
        bits.append(f"= {item['discriminant']}")
    return " ".join(bits) or json.dumps(item, sort_keys=True)


def load_committed(root: Path) -> dict | None:
    path = root / FINGERPRINT_REL
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise DerivationError(f"{path} is not valid JSON: {exc}") from exc


def do_check(root: Path) -> int:
    derived = derive(root)
    committed = load_committed(root)
    if committed is None:
        print(f"schema fingerprint: {FINGERPRINT_REL} is missing", file=sys.stderr)
        print("  run: npm run schema:bless", file=sys.stderr)
        return 1
    if committed == derived:
        print(f"schema fingerprint: fresh ({counts(derived)})")
        print(f"  fingerprint {derived['fingerprint']}")
        return 0
    print("schema fingerprint: DRIFT — source surface no longer matches "
          f"{FINGERPRINT_REL}", file=sys.stderr)
    if committed.get("$schema_version") != SCHEMA_VERSION:
        print(f"  committed $schema_version is {committed.get('$schema_version')}, "
              f"derivation writes {SCHEMA_VERSION} (pre-split fingerprint?)",
              file=sys.stderr)
    for line in diff_docs(committed, derived):
        print(line, file=sys.stderr)
    print("  If this wire-visible change is intended, re-bless and explain "
          "the diff in the PR:", file=sys.stderr)
    print("      npm run schema:bless", file=sys.stderr)
    return 1


def do_bless(root: Path) -> int:
    derived = derive(root)  # zero-match buckets raise before anything writes
    path = root / FINGERPRINT_REL
    committed = load_committed(root)
    rendered = render(derived)
    if committed is not None and path.read_text(encoding="utf-8") == rendered:
        print(f"schema fingerprint: already blessed, no diff ({counts(derived)})")
        print(f"  fingerprint {derived['fingerprint']}")
        return 0
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(rendered, encoding="utf-8")
    print(f"schema fingerprint: blessed {FINGERPRINT_REL} ({counts(derived)})")
    print(f"  fingerprint {derived['fingerprint']}")
    if committed is not None:
        for line in diff_docs(committed, derived):
            print(line)
        print("  Explain every line above in the PR — this is a wire-visible change.")
    return 0


# --------------------------------------------------------------------------
# Self-test: seeded violations on a temp copy of the real sources. A gate
# that cannot fail is worse than no gate, so each mutation the issue names
# (rename a storage key variant, add an event field, renumber an error,
# reorder variants) must turn check red, bless must be idempotent, and a
# zero-match derivation must fail loudly instead of blessing nothing.
# --------------------------------------------------------------------------

def copy_tree(root: Path, dest: Path) -> None:
    for _owner, crate_rel in CRATES:
        shutil.copytree(
            root / crate_rel / "src",
            dest / crate_rel / "src",
            ignore=shutil.ignore_patterns("target"),
        )
    (dest / FINGERPRINT_REL).parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(root / FINGERPRINT_REL, dest / FINGERPRINT_REL)


def mutate(path: Path, old: str, new: str) -> None:
    text = path.read_text(encoding="utf-8")
    if text.count(old) != 1:
        raise DerivationError(
            f"self-test anchor {old!r} occurs {text.count(old)} times in "
            f"{path} (expected exactly 1) — update the self-test"
        )
    path.write_text(text.replace(old, new), encoding="utf-8")


def do_self_test(root: Path) -> int:
    # Inner check/bless runs are silenced; only the case verdicts print,
    # the way check_generated.sh's openapi self-test reports.
    import contextlib
    import io

    def quiet(fn, *a):
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()):
            return fn(*a)

    cases: list[tuple[str, bool, str]] = []

    def fresh_copy(tmp: Path, name: str) -> Path:
        dest = tmp / name
        dest.mkdir(parents=True)
        copy_tree(root, dest)
        return dest

    def check_fails(tree: Path) -> bool:
        try:
            return quiet(do_check, tree) != 0
        except DerivationError:
            return False  # drift must be a diff verdict, not a crash

    with tempfile.TemporaryDirectory(prefix="schema-fingerprint-selftest-") as td:
        tmp = Path(td)

        # Baseline: the committed fingerprint matches a clean copy, and
        # blessing it is a no-op twice over.
        tree = fresh_copy(tmp, "clean")
        before = (tree / FINGERPRINT_REL).read_bytes()
        ok = quiet(do_check, tree) == 0
        ok = ok and quiet(do_bless, tree) == 0 and (tree / FINGERPRINT_REL).read_bytes() == before
        ok = ok and quiet(do_bless, tree) == 0 and (tree / FINGERPRINT_REL).read_bytes() == before
        cases.append(("clean tree checks fresh; bless idempotent", ok, ""))

        mutations = [
            (
                "renamed storage key variant fails the gate",
                Path("contracts/streaming-payments/src/stream.rs"),
                "    NextStreamId,",
                "    NextStreamIdentifier,",
            ),
            (
                "added event field fails the gate",
                Path("contracts/stream-admin/src/events.rs"),
                "pub struct GovernanceSignersSet {\n    #[topic]\n    pub set_by: Address,",
                "pub struct GovernanceSignersSet {\n    #[topic]\n    pub set_by: Address,\n    pub seeded_field: u64,",
            ),
            (
                "renumbered error code fails the gate",
                Path("contracts/stream-types/src/errors.rs"),
                "StreamNotFound = 1,",
                "StreamNotFound = 900,",
            ),
            (
                "reordered key variants fail the gate (discriminant move)",
                Path("contracts/stream-admin/src/ownership.rs"),
                "    PendingOwnership(u64),\n    PendingSenderTransfer(u64),",
                "    PendingSenderTransfer(u64),\n    PendingOwnership(u64),",
            ),
        ]
        for i, (label, rel, old, new) in enumerate(mutations):
            tree = fresh_copy(tmp, f"mutant-{i}")
            mutate(tree / rel, old, new)
            cases.append((label, check_fails(tree), ""))
            # And blessing the mutant must actually rewrite, then check green:
            # proves bless is a real derivation, not a silent no-op.
            blessed = quiet(do_bless, tree) == 0 and quiet(do_check, tree) == 0
            cases.append((f"{label.split(' fails')[0]}: bless rewrites, check passes",
                          blessed, ""))

        # Zero-match: an empty tree must fail loudly in both modes.
        empty = tmp / "empty"
        (empty / FINGERPRINT_REL).parent.mkdir(parents=True)
        shutil.copyfile(root / FINGERPRINT_REL, empty / FINGERPRINT_REL)
        for mode, fn in (("check", do_check), ("bless", do_bless)):
            try:
                rc = quiet(fn, empty)
                loud = rc != 0
            except DerivationError:
                loud = True
            cases.append((f"zero-match derivation fails loudly ({mode})", loud, ""))

    failed = 0
    for label, ok, _ in cases:
        print(f"    {'ok  ' if ok else 'FAIL'} {label}")
        failed += 0 if ok else 1
    if failed:
        print(f"schema fingerprint self-test: {failed}/{len(cases)} cases FAILED",
              file=sys.stderr)
        return 1
    print(f"schema fingerprint self-test: {len(cases)}/{len(cases)} cases behaved "
          "as specified.")
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="fail on drift (default)")
    mode.add_argument("--bless", action="store_true", help="rewrite the fingerprint")
    mode.add_argument("--self-test", action="store_true",
                      help="seeded-violation proof that the gate bites")
    parser.add_argument("--root", type=Path,
                        default=Path(__file__).resolve().parent.parent,
                        help="repo root (default: parent of scripts/)")
    args = parser.parse_args(argv)
    try:
        if args.bless:
            return do_bless(args.root)
        if args.self_test:
            return do_self_test(args.root)
        return do_check(args.root)
    except DerivationError as exc:
        print(f"schema fingerprint: ERROR: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
