import { describe, expect, it } from "vitest";
import {
  filterActions,
  fuzzyMatch,
  isTypingTarget,
  matchShortcut,
  type PaletteAction,
  type ShortcutContext,
} from "./command-palette";

const noop = () => {};
const actions: PaletteAction[] = [
  { id: "create", label: "Create a stream", keywords: ["payroll"], run: noop },
  { id: "lookup", label: "Look up a stream by ID", keywords: ["find"], run: noop },
  { id: "claim", label: "Claim all accrued funds", run: noop },
  { id: "theme", label: "Toggle theme", keywords: ["dark"], run: noop },
];

describe("filterActions", () => {
  it("returns registry order for an empty query", () => {
    expect(filterActions(actions, "").map((a) => a.id)).toEqual([
      "create",
      "lookup",
      "claim",
      "theme",
    ]);
  });

  it("ranks prefix, substring, keyword, then fuzzy matches", () => {
    expect(filterActions(actions, "cl").map((a) => a.id)).toEqual(["claim"]);
    expect(filterActions(actions, "stream").map((a) => a.id)).toEqual([
      "create",
      "lookup",
    ]);
    expect(filterActions(actions, "dark").map((a) => a.id)).toEqual(["theme"]);
    expect(filterActions(actions, "payroll").map((a) => a.id)).toEqual(["create"]);
    expect(filterActions(actions, "ctas").map((a) => a.id)).toContain("create");
    expect(filterActions(actions, "zzzz")).toEqual([]);
  });

  it("fuzzyMatch is a case-insensitive subsequence test", () => {
    expect(fuzzyMatch("CAS", "Create a stream")).toBe(true);
    expect(fuzzyMatch("sac", "Create a stream")).toBe(false);
  });
});

describe("matchShortcut guard", () => {
  const base: ShortcutContext = { isTyping: false, modalOpen: false, isMac: false };

  it("opens the palette with Ctrl+K off macOS and Cmd+K on macOS", () => {
    expect(matchShortcut({ key: "k", ctrlKey: true }, base)).toBe("palette");
    expect(matchShortcut({ key: "k", metaKey: true }, { ...base, isMac: true })).toBe(
      "palette"
    );
    expect(matchShortcut({ key: "k", metaKey: true }, base)).toBeNull();
    expect(matchShortcut({ key: "k", ctrlKey: true }, { ...base, isMac: true })).toBeNull();
  });

  it("opens the palette from inside a form field without losing state", () => {
    expect(
      matchShortcut({ key: "k", ctrlKey: true }, { ...base, isTyping: true })
    ).toBe("palette");
  });

  it("single-key shortcuts never fire while typing or with a modal open", () => {
    for (const key of ["c", "l", "s", "?"]) {
      expect(matchShortcut({ key }, { ...base, isTyping: true })).toBeNull();
      expect(matchShortcut({ key }, { ...base, modalOpen: true })).toBeNull();
    }
    expect(
      matchShortcut({ key: "k", ctrlKey: true }, { ...base, modalOpen: true })
    ).toBeNull();
  });

  it("maps the documented single-key bindings", () => {
    expect(matchShortcut({ key: "c" }, base)).toBe("create");
    expect(matchShortcut({ key: "l" }, base)).toBe("lookup");
    expect(matchShortcut({ key: "s" }, base)).toBe("streams");
    expect(matchShortcut({ key: "?", shiftKey: true }, base)).toBe("help");
  });

  it("never claims reserved, modified, or composing keystrokes", () => {
    expect(matchShortcut({ key: "k", ctrlKey: true, altKey: true }, base)).toBeNull();
    expect(matchShortcut({ key: "c", ctrlKey: true }, base)).toBeNull();
    expect(matchShortcut({ key: "c", metaKey: true }, base)).toBeNull();
    expect(matchShortcut({ key: "C", shiftKey: true }, base)).toBeNull();
    expect(matchShortcut({ key: "c", isComposing: true }, base)).toBeNull();
    expect(matchShortcut({ key: "F5" }, base)).toBeNull();
  });
});

describe("isTypingTarget", () => {
  it("detects form fields and contenteditable", () => {
    expect(isTypingTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isTypingTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(isTypingTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(
      isTypingTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)
    ).toBe(true);
    expect(isTypingTarget({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});
