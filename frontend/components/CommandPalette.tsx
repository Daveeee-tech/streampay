"use client";

/**
 * Command palette + shortcut help overlay (issue #902).
 *
 * Keyboard-first: the search input keeps focus, arrows move the active
 * option (aria-activedescendant over a listbox), Enter runs it, Escape
 * closes and the shared modal-focus controller restores focus to the
 * invoking element. Disabled actions stay visible with their reason and
 * cannot be run. Animation is skipped under prefers-reduced-motion.
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocale } from "@/lib/i18n/provider";
import { useModalFocus } from "@/lib/use-modal-focus";
import { usePrefersReducedMotion } from "@/lib/use-prefers-reduced-motion";
import {
  filterActions,
  paletteShortcutLabel,
  type PaletteAction,
} from "@/lib/command-palette";

export function CommandPalette({
  open,
  actions,
  onClose,
}: {
  open: boolean;
  actions: PaletteAction[];
  onClose: () => void;
}) {
  const { t } = useLocale();
  const reducedMotion = usePrefersReducedMotion();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [announcement, setAnnouncement] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number) => `${baseId}-option-${index}`;

  const results = useMemo(() => filterActions(actions, query), [actions, query]);
  const clampedIndex = Math.min(activeIndex, Math.max(results.length - 1, 0));
  const active = results[clampedIndex];

  useModalFocus(containerRef, open, onClose);

  // Reset search state when the palette (re)opens, during render, so the
  // first painted frame is already clean (no effect-driven cascade).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
    setAnnouncement(open ? t("palette.opened") : t("palette.closed"));
  }

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  if (!open) {
    return (
      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
    );
  }

  function run(action: PaletteAction | undefined) {
    if (!action || action.disabledReason) return;
    onClose();
    action.run();
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, results.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(active);
    }
    // Escape is handled by the modal-focus controller (capture phase),
    // which also restores focus to the invoking element.
  }

  return (
    <div
      className="command-palette-backdrop"
      style={{
        position: "fixed",
        inset: 0,
        background: "var(--surface-scrim)",
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        paddingTop: "12vh",
        zIndex: 60,
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("palette.title")}
        style={{
          width: "min(560px, 92vw)",
          background: "var(--panel)",
          color: "var(--foreground)",
          border: "1px solid var(--line)",
          borderRadius: 12,
          boxShadow: "0 18px 50px var(--shadow-modal)",
          overflow: "hidden",
          transition: reducedMotion ? "none" : "opacity 120ms ease",
        }}
      >
        <input
          ref={inputRef}
          data-autofocus
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={active ? optionId(clampedIndex) : undefined}
          aria-label={t("palette.title")}
          placeholder={t("palette.placeholder")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={onKeyDown}
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: "14px 16px",
            border: "none",
            borderBottom: "1px solid var(--line)",
            background: "transparent",
            color: "inherit",
            fontSize: 16,
            outlineOffset: -2,
          }}
        />
        <ul
          id={listboxId}
          role="listbox"
          aria-label={t("palette.title")}
          style={{ listStyle: "none", margin: 0, padding: 6, maxHeight: "50vh", overflowY: "auto" }}
        >
          {results.length === 0 && (
            <li className="muted" style={{ padding: "10px 12px" }}>
              {t("palette.noResults")}
            </li>
          )}
          {results.map((action, index) => {
            const disabled = Boolean(action.disabledReason);
            const selected = index === clampedIndex;
            return (
              <li
                key={action.id}
                id={optionId(index)}
                role="option"
                aria-selected={selected}
                aria-disabled={disabled || undefined}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => run(action)}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 12,
                  padding: "10px 12px",
                  borderRadius: 8,
                  cursor: disabled ? "not-allowed" : "pointer",
                  opacity: disabled ? 0.55 : 1,
                  background: selected ? "var(--surface-subtle)" : "transparent",
                  outline: selected ? "2px solid var(--accent)" : "none",
                  outlineOffset: -2,
                }}
              >
                <span>
                  {action.label}
                  {disabled && (
                    <span className="muted"> — {action.disabledReason}</span>
                  )}
                </span>
                {action.shortcut && (
                  <kbd className="muted" style={{ fontFamily: "inherit" }}>
                    {action.shortcut}
                  </kbd>
                )}
              </li>
            );
          })}
        </ul>
        <span className="sr-only" role="status" aria-live="polite">
          {active ? active.label : announcement}
        </span>
      </div>
    </div>
  );
}

export function ShortcutHelp({
  open,
  isMac,
  onClose,
}: {
  open: boolean;
  isMac: boolean;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const reducedMotion = usePrefersReducedMotion();
  const containerRef = useRef<HTMLDivElement>(null);
  useModalFocus(containerRef, open, onClose);
  if (!open) return null;

  const rows: { keys: string; label: string }[] = [
    { keys: paletteShortcutLabel(isMac), label: t("help.palette") },
    { keys: "C", label: t("help.create") },
    { keys: "L", label: t("help.lookup") },
    { keys: "S", label: t("help.streams") },
    { keys: "?", label: t("help.help") },
    { keys: "Esc", label: t("help.close") },
  ];

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "var(--surface-scrim)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 60,
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("help.title")}
        style={{
          width: "min(480px, 92vw)",
          background: "var(--panel)",
          color: "var(--foreground)",
          border: "1px solid var(--line)",
          borderRadius: 12,
          padding: 20,
          transition: reducedMotion ? "none" : "opacity 120ms ease",
        }}
      >
        <h2 data-autofocus tabIndex={-1} style={{ marginTop: 0 }}>
          {t("help.title")}
        </h2>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <tbody>
            {rows.map((row) => (
              <tr key={row.keys}>
                <td style={{ padding: "6px 12px 6px 0", whiteSpace: "nowrap" }}>
                  <kbd>{row.keys}</kbd>
                </td>
                <td style={{ padding: "6px 0" }}>{row.label}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted">{t("help.note")}</p>
        <button type="button" onClick={onClose}>
          {t("help.dismiss")}
        </button>
      </div>
    </div>
  );
}
