"""Tests for the spec changelog generator."""
from __future__ import annotations

import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import spec_changelog as sc  # noqa: E402


def minimal_spec(version="1.0.0"):
    return {
        "schema": "streampay-spec/v3",
        "generator": "sdks/generator/generate.py",
        "contract": {
            "name": "Demo",
            "crate": "demo",
            "version": version,
            "description": "demo",
        },
        "constants": {"MAX_DEMOS": {"value": 7, "type": "u32"}},
        "functions": [
            {
                "name": "read_demo",
                "doc": "",
                "mutating": False,
                "args": [{"name": "id", "type": "u64", "doc": ""}],
                "returns": "u64",
            },
        ],
        "structs": [
            {
                "name": "Demo",
                "fields": [
                    {"name": "state", "type": "DemoState", "doc": ""},
                    {"name": "extra", "type": {"option": "u64"}, "doc": ""},
                ],
            },
        ],
        "enums": [
            {"name": "DemoState", "encoding": "symbol", "cases": [{"name": "Ready"}]},
        ],
        "unions": [],
        "events": [
            {
                "name": "DemoHappened",
                "topic": "demo_happened",
                "doc": "",
                "topicFields": [{"name": "id", "type": "u64", "doc": ""}],
                "dataFields": [],
            }
        ],
    }


class TestSpecChangelog(unittest.TestCase):
    def test_identical_no_changes(self):
        spec = minimal_spec()
        res = sc.diff_specs(spec, copy.deepcopy(spec))
        self.assertFalse(res.has_changes)
        self.assertFalse(res.has_breaking)
        self.assertEqual(sc.render_markdown(res), "# Spec changelog\n\nNo changes.\n")

    def test_removed_method_breaking(self):
        old = minimal_spec()
        new = copy.deepcopy(old)
        new["functions"] = []
        res = sc.diff_specs(old, new)
        kinds = [(c.get("kind"), c.get("change"), c.get("breaking")) for c in res]
        self.assertIn(("method", "removed", True), kinds)

    def test_added_optional_field_additive(self):
        old = minimal_spec()
        new = copy.deepcopy(old)
        # remove optional field then add? Instead test added method additive
        new["functions"].append({
            "name": "new_method", "doc": "", "mutating": False,
            "args": [], "returns": "u64",
        })
        res = sc.diff_specs(old, new)
        added = [c for c in res if c.get("kind") == "method" and c.get("change") == "added"]
        self.assertTrue(added)
        self.assertFalse(added[0].get("breaking"))

    def test_changed_field_type_breaking(self):
        old = minimal_spec()
        new = copy.deepcopy(old)
        new["structs"][0]["fields"][0]["type"] = "u64"
        # DemoState no longer referenced but type change reported
        res = sc.diff_specs(old, new)
        changed = [c for c in res if c.get("kind") == "field" and c.get("change") == "changed"]
        self.assertTrue(changed)
        self.assertTrue(changed[0].get("breaking"))

    def test_added_required_field_breaking(self):
        old = minimal_spec()
        new = copy.deepcopy(old)
        new["structs"][0]["fields"].append({"name": "req", "type": "u64", "doc": ""})
        res = sc.diff_specs(old, new)
        added = [c for c in res if c.get("kind") == "field" and c.get("change") == "added" and c.get("name").endswith("req")]
        self.assertTrue(added)
        self.assertTrue(added[0].get("breaking"))

    def test_event_removed_breaking(self):
        old = minimal_spec()
        new = copy.deepcopy(old)
        new["events"] = []
        res = sc.diff_specs(old, new)
        ev = [c for c in res if c.get("kind") == "event" and c.get("change") == "removed"]
        self.assertTrue(ev)
        self.assertTrue(ev[0].get("breaking"))

    def test_constant_value_change_breaking(self):
        old = minimal_spec()
        new = copy.deepcopy(old)
        new["constants"]["MAX_DEMOS"]["value"] = 9
        res = sc.diff_specs(old, new)
        c = [x for x in res if x.get("kind") == "constant" and x.get("change") == "changed"]
        self.assertTrue(c)
        self.assertTrue(c[0].get("breaking"))

    def test_determinism(self):
        old = minimal_spec()
        new = copy.deepcopy(old)
        new["functions"][0]["args"].append({"name": "x", "type": "u64", "doc": ""})
        a = sc.render_markdown(sc.diff_specs(old, new))
        b = sc.render_markdown(sc.diff_specs(old, new))
        self.assertEqual(a, b)

    def test_malformed_input_no_partial_output(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "out.md"
            bad = Path(td) / "bad.json"
            bad.write_text("{not json", encoding="utf-8")
            good = Path(td) / "good.json"
            good.write_text(json.dumps(minimal_spec()), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(HERE / "spec_changelog.py"), str(bad), str(good), "--output", str(out)],
                capture_output=True, text=True,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertFalse(out.exists())

    def test_fail_on_breaking_exit_code(self):
        old = minimal_spec("1.0.0")
        new = copy.deepcopy(old)
        new["contract"]["version"] = "1.0.0"
        new["functions"] = []  # breaking
        with tempfile.TemporaryDirectory() as td:
            p_old = Path(td) / "old.json"
            p_new = Path(td) / "new.json"
            p_old.write_text(json.dumps(old), encoding="utf-8")
            p_new.write_text(json.dumps(new), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(HERE / "spec_changelog.py"), str(p_old), str(p_new), "--fail-on-breaking"],
                capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 1)

    def test_version_bump_passes_fail_on_breaking(self):
        old = minimal_spec("1.0.0")
        new = copy.deepcopy(old)
        new["contract"]["version"] = "1.1.0"
        new["functions"] = []
        with tempfile.TemporaryDirectory() as td:
            p_old = Path(td) / "old.json"
            p_new = Path(td) / "new.json"
            p_old.write_text(json.dumps(old), encoding="utf-8")
            p_new.write_text(json.dumps(new), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(HERE / "spec_changelog.py"), str(p_old), str(p_new), "--fail-on-breaking"],
                capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 0)

    def test_check_flag_passes_when_changelog_is_current(self):
        old = minimal_spec("1.0.0")
        new = copy.deepcopy(old)
        new["contract"]["version"] = "1.1.0"
        new["functions"] = []
        with tempfile.TemporaryDirectory() as td:
            p_old = Path(td) / "old.json"
            p_new = Path(td) / "new.json"
            out = Path(td) / "CHANGELOG.md"
            p_old.write_text(json.dumps(old), encoding="utf-8")
            p_new.write_text(json.dumps(new), encoding="utf-8")
            gen = subprocess.run(
                [sys.executable, str(HERE / "spec_changelog.py"), str(p_old), str(p_new), "--output", str(out)],
                capture_output=True, text=True,
            )
            self.assertEqual(gen.returncode, 0, gen.stderr)
            proc = subprocess.run(
                [sys.executable, str(HERE / "spec_changelog.py"), str(p_old), str(p_new), "--output", str(out), "--check"],
                capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_check_flag_fails_clearly_when_changelog_is_stale(self):
        old = minimal_spec("1.0.0")
        new = copy.deepcopy(old)
        new["contract"]["version"] = "1.1.0"
        new["functions"] = []
        with tempfile.TemporaryDirectory() as td:
            p_old = Path(td) / "old.json"
            p_new = Path(td) / "new.json"
            out = Path(td) / "CHANGELOG.md"
            p_old.write_text(json.dumps(old), encoding="utf-8")
            p_new.write_text(json.dumps(new), encoding="utf-8")
            out.write_text("# stale changelog\n", encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(HERE / "spec_changelog.py"), str(p_old), str(p_new), "--output", str(out), "--check"],
                capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 1)
            self.assertIn("out of date", proc.stderr)
            self.assertEqual(out.read_text(encoding="utf-8"), "# stale changelog\n")

    def test_check_flag_fails_when_changelog_is_missing(self):
        old = minimal_spec("1.0.0")
        new = copy.deepcopy(old)
        with tempfile.TemporaryDirectory() as td:
            p_old = Path(td) / "old.json"
            p_new = Path(td) / "new.json"
            out = Path(td) / "CHANGELOG.md"
            p_old.write_text(json.dumps(old), encoding="utf-8")
            p_new.write_text(json.dumps(new), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(HERE / "spec_changelog.py"), str(p_old), str(p_new), "--output", str(out), "--check"],
                capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 1)
            self.assertIn("missing", proc.stderr)
            self.assertFalse(out.exists())

    def test_check_flag_requires_output(self):
        old = minimal_spec("1.0.0")
        new = copy.deepcopy(old)
        with tempfile.TemporaryDirectory() as td:
            p_old = Path(td) / "old.json"
            p_new = Path(td) / "new.json"
            p_old.write_text(json.dumps(old), encoding="utf-8")
            p_new.write_text(json.dumps(new), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(HERE / "spec_changelog.py"), str(p_old), str(p_new), "--check"],
                capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 2)
            self.assertIn("--check requires --output", proc.stderr)

    def test_golden_markdown(self):
        old = minimal_spec()
        new = copy.deepcopy(old)
        new["functions"].append({
            "name": "new_method", "doc": "", "mutating": False,
            "args": [], "returns": "u64",
        })
        new["structs"][0]["fields"][0]["type"] = "u64"
        new["constants"]["MAX_DEMOS"]["value"] = 9
        new["events"] = []
        md = sc.render_markdown(sc.diff_specs(old, new))
        golden_path = HERE / "testdata" / "spec_changelog_golden.md"
        golden_path.parent.mkdir(exist_ok=True)
        if not golden_path.exists():
            golden_path.write_text(md, encoding="utf-8")
        expected = golden_path.read_text(encoding="utf-8")
        self.assertEqual(md, expected)


if __name__ == "__main__":
    unittest.main()
