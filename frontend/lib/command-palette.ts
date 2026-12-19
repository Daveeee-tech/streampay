/**
 * Command palette + keyboard shortcut core (issue #902).
 *
 * The action registry and the shortcut guard live here, separate from
 * rendering, so both can be unit-tested without a DOM. Actions only
 * navigate and focus — nothing in this module signs or submits; a
 * fund-moving action lands the user in its existing confirmation flow.
 */

export interface PaletteAction {
  id: string;
  label: string;
  /** Extra search terms that are not part of the visible label. */
  keywords?: string[];
  /** Human-readable binding shown in the palette and help overlay. */
  shortcut?: string;
  /** When set, the action is shown disabled with this reason. */
  disabledReason?: string;
  run: () => void;
}

/** Subsequence ("fuzzy") match: every query char appears in order. */
export function fuzzyMatch(query: string, text: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = text.toLowerCase();
  let i = 0;
  for (const ch of haystack) {
    if (ch === q[i]) i += 1;
    if (i === q.length) return true;
  }
  return false;
}

/**
 * Rank actions for a query: exact-prefix label matches first, then label
 * substring, then keyword/fuzzy matches. Original order breaks ties, so
 * the registry order stays meaningful when the query is empty.
 */
export function filterActions(
  actions: PaletteAction[],
  query: string
): PaletteAction[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...actions];
  const scored: { action: PaletteAction; score: number; index: number }[] = [];
  actions.forEach((action, index) => {
    const label = action.label.toLowerCase();
    const keywords = (action.keywords ?? []).join(" ").toLowerCase();
    let score: number | null = null;
    if (label.startsWith(q)) score = 0;
    else if (label.includes(q)) score = 1;
    else if (keywords.includes(q)) score = 2;
    else if (fuzzyMatch(q, label) || fuzzyMatch(q, keywords)) score = 3;
    if (score !== null) scored.push({ action, score, index });
  });
  return scored
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.action);
}

export interface ShortcutEventLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  /** IME composition in progress — never hijack those keystrokes. */
  isComposing?: boolean;
}

export interface ShortcutContext {
  /** The event target is an input/textarea/select/contenteditable. */
  isTyping: boolean;
  /** A modal dialog (other than the palette itself) is open. */
  modalOpen: boolean;
  /** macOS uses Cmd where other platforms use Ctrl. */
  isMac: boolean;
}

export type ShortcutCommand = "palette" | "help" | "create" | "lookup" | "streams";

/**
 * Decide whether a keydown is one of our shortcuts. Returns null for
 * anything we must not touch:
 * - typing in a form field (except Cmd/Ctrl+K, which must open the palette
 *   without losing unsaved form state, and Escape, handled by the modal),
 * - a modal already open (except Escape, handled by the modal),
 * - IME composition, Alt-modified combos, and browser/OS reserved combos
 *   (we only claim Cmd/Ctrl+K plus unmodified `?`, `c`, `l`, `s` outside
 *   form fields — `event.key` is layout-aware, so non-QWERTY users get the
 *   character they actually typed).
 */
export function matchShortcut(
  event: ShortcutEventLike,
  context: ShortcutContext
): ShortcutCommand | null {
  if (event.isComposing || event.altKey) return null;
  const primary = context.isMac ? event.metaKey : event.ctrlKey;
  const other = context.isMac ? event.ctrlKey : event.metaKey;
  const key = event.key.toLowerCase();

  if (primary && !other && key === "k") {
    // Palette opens from anywhere in the dashboard, including inside the
    // create form; opening it does not unmount the form, so unsaved input
    // survives and Escape returns focus to the field.
    return context.modalOpen ? null : "palette";
  }
  if (primary || other || context.isTyping || context.modalOpen) return null;
  if (event.key === "?") return "help";
  if (event.shiftKey) return null;
  if (key === "c") return "create";
  if (key === "l") return "lookup";
  if (key === "s") return "streams";
  return null;
}

/** True when the event target is a field the user is typing into. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** True when a native <dialog> or aria-modal element is currently open. */
export function isModalOpen(doc: Document): boolean {
  return Boolean(
    doc.querySelector("dialog[open], [aria-modal='true']")
  );
}

export function isMacPlatform(nav: { platform?: string; userAgent?: string }): boolean {
  return /mac|iphone|ipad/i.test(`${nav.platform ?? ""} ${nav.userAgent ?? ""}`);
}

/** Display label for the palette binding on this platform. */
export function paletteShortcutLabel(isMac: boolean): string {
  return isMac ? "⌘K" : "Ctrl+K";
}
