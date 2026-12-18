"use client";

import {
  useCallback,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import {
  EMPTY_ADDRESS_BOOK,
  addSavedRecipient,
  addressBookNetwork,
  deleteSavedRecipient,
  exportAddressBookJson,
  importAddressBookJson,
  readAddressBookSnapshot,
  recentRecipients,
  saveAddressBook,
  searchAddressBook,
  subscribeAddressBook,
  updateSavedRecipient,
  type AddressBookData,
  type AddressBookImportReport,
  type SavedRecipient,
} from "@/lib/address-book";

/** Panel copy. Kept local so the panel ships without catalog changes. */
const COPY = {
  toggle: "Address book",
  heading: "Address book",
  localOnly: "Saved only in this browser.",
  searchPlaceholder: "Search saved recipients and recents",
  savedHeading: "Saved recipients",
  recentsHeading: "Recent recipients",
  empty:
    "No saved recipients yet. Save a label for a recipient, or type any Stellar address directly.",
  emptySearch: "No recipient matches your search.",
  saveCurrent: "Save current recipient",
  addTitle: "Save recipient",
  editTitle: "Edit recipient",
  label: "Label",
  note: "Note (optional)",
  save: "Save",
  update: "Update",
  cancel: "Cancel",
  edit: "Edit",
  delete: "Delete",
  exportJson: "Export JSON",
  importJson: "Import JSON",
  importReadFailed: "Could not read the selected file.",
  exportFailed: "Could not export the address book.",
  reportSummary: (added: number, skipped: number, invalid: number) =>
    `Import complete: ${added} added, ${skipped} skipped, ${invalid} invalid.`,
  reportLine: (line: number, message: string) => `Entry ${line}: ${message}`,
  editAria: (label: string) => `Edit ${label}`,
  deleteAria: (label: string) => `Delete ${label}`,
  saveRecent: (address: string) => `Save ${address} with a label`,
  recentAria: (address: string) => `Use recent recipient ${address}`,
};

const truncateLabel: CSSProperties = {
  display: "inline-block",
  maxWidth: "14rem",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "bottom",
};

const listReset: CSSProperties = {
  listStyle: "none",
  margin: "0 0 10px",
  padding: 0,
};

const rowStyle: CSSProperties = {
  display: "flex",
  gap: "8px",
  alignItems: "center",
  flexWrap: "wrap",
  marginBottom: "6px",
};

function shortAddress(address: string): string {
  return address.length > 14 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/**
 * Local-only recipient picker for the create form. It loads the sender's
 * address book from browser storage, lets the user pick a saved or recent
 * recipient (which only fills the form field), and manages labels, recents
 * and JSON export/import. No address-book data leaves the browser.
 */
export default function RecipientBookPicker({
  sender,
  currentAddress,
  onSelect,
}: {
  /** Connected wallet address that scopes the book. */
  sender?: string | null;
  /** Current recipient field text, used to seed "save current recipient". */
  currentAddress: string;
  /** Fills the recipient field; validation and submit stay in the form. */
  onSelect: (address: string) => void;
}) {
  const network = addressBookNetwork();
  const scope = sender?.trim() || "anonymous";
  const panelId = useId();
  const labelInputId = useId();
  const noteInputId = useId();

  const subscribe = useCallback(
    (listener: () => void) => subscribeAddressBook(scope, network, listener),
    [scope, network]
  );
  const getSnapshot = useCallback(
    () => readAddressBookSnapshot(scope, network),
    [scope, network]
  );
  const book = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_ADDRESS_BOOK);
  const [open, setOpen] = useState(true);
  const [query, setQuery] = useState("");
  const [form, setForm] = useState<{ mode: "add" | "edit"; address: string } | null>(null);
  const [label, setLabel] = useState("");
  const [note, setNote] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [report, setReport] = useState<AddressBookImportReport | null>(null);

  const results = useMemo(() => searchAddressBook(book, query), [book, query]);
  const hasAnyRecipient = book.entries.length > 0 || recentRecipients(book).length > 0;

  function commit(next: AddressBookData): void {
    saveAddressBook(scope, next, network);
  }

  function startAdd(address: string): void {
    setForm({ mode: "add", address: address.trim() });
    setLabel("");
    setNote("");
    setFormError(null);
  }

  function startEdit(entry: SavedRecipient): void {
    setForm({ mode: "edit", address: entry.address });
    setLabel(entry.label);
    setNote(entry.note ?? "");
    setFormError(null);
  }

  function closeForm(): void {
    setForm(null);
    setLabel("");
    setNote("");
    setFormError(null);
  }

  function handleSave(): void {
    if (!form) return;
    const result =
      form.mode === "add"
        ? addSavedRecipient(book, { address: form.address, label, note })
        : updateSavedRecipient(book, form.address, { label, note });
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    commit(result.book);
    closeForm();
  }

  function handleDelete(address: string): void {
    commit(deleteSavedRecipient(book, address));
    if (form?.address === address) closeForm();
  }

  function handleFormKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter") {
      event.preventDefault();
      handleSave();
    } else if (event.key === "Escape") {
      closeForm();
    }
  }

  function handleExport(): void {
    const json = exportAddressBookJson(book, network);
    try {
      if (typeof URL.createObjectURL !== "function") return;
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `streampay-address-book-${network}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      setImportError(COPY.exportFailed);
    }
  }

  async function handleImportFile(event: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setReport(null);
    setImportError(null);
    let text: string;
    try {
      text =
        typeof file.text === "function"
          ? await file.text()
          : await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result ?? ""));
              reader.onerror = () => reject(reader.error);
              reader.readAsText(file);
            });
    } catch {
      setImportError(COPY.importReadFailed);
      return;
    }
    const result = importAddressBookJson(text, book, { network });
    if (!result.ok) {
      setImportError(result.error);
      return;
    }
    commit(result.book);
    setReport(result.report);
  }

  return (
    <section
      aria-label={COPY.heading}
      data-testid="address-book"
      style={{
        border: "1px solid var(--line)",
        borderRadius: "8px",
        padding: "10px 12px",
        marginTop: "12px",
        marginBottom: "12px",
      }}
    >
      <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls={panelId}
        >
          {COPY.toggle}
        </button>
        <span className="muted" style={{ fontSize: "0.8rem" }}>
          {COPY.localOnly}
        </span>
      </div>

      {open && (
        <div id={panelId} style={{ marginTop: "10px" }}>
          <label htmlFor={`${panelId}-search`} className="sr-only">
            {COPY.searchPlaceholder}
          </label>
          <input
            id={`${panelId}-search`}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={COPY.searchPlaceholder}
            autoComplete="off"
            style={{ width: "100%" }}
          />

          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "8px" }}>
            <button type="button" onClick={() => startAdd(currentAddress)}>
              {COPY.saveCurrent}
            </button>
          </div>

          {!hasAnyRecipient && (
            <p className="muted" style={{ margin: "10px 0", fontSize: "0.85rem" }}>
              {COPY.empty}
            </p>
          )}

          {hasAnyRecipient && results.saved.length === 0 && results.recents.length === 0 && (
            <p className="muted" role="status" style={{ margin: "10px 0", fontSize: "0.85rem" }}>
              {COPY.emptySearch}
            </p>
          )}

          {results.saved.length > 0 && (
            <div style={{ marginTop: "10px" }}>
              <h3 style={{ fontSize: "0.85rem", margin: "0 0 6px" }}>{COPY.savedHeading}</h3>
              <ul style={listReset}>
                {results.saved.map((entry) => (
                  <li key={entry.address} style={rowStyle}>
                    <button
                      type="button"
                      onClick={() => onSelect(entry.address)}
                      title={`${entry.label} — ${entry.address}${entry.note ? ` — ${entry.note}` : ""}`}
                      style={{
                        flex: "1 1 auto",
                        minWidth: 0,
                        textAlign: "left",
                        display: "inline-flex",
                        gap: "8px",
                        alignItems: "baseline",
                      }}
                    >
                      <span style={truncateLabel}>{entry.label}</span>
                      <span className="mono muted" style={{ fontSize: "0.8rem" }}>
                        {shortAddress(entry.address)}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => startEdit(entry)}
                      aria-label={COPY.editAria(entry.label)}
                    >
                      {COPY.edit}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(entry.address)}
                      aria-label={COPY.deleteAria(entry.label)}
                    >
                      {COPY.delete}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {results.recents.length > 0 && (
            <div style={{ marginTop: "10px" }}>
              <h3 style={{ fontSize: "0.85rem", margin: "0 0 6px" }}>{COPY.recentsHeading}</h3>
              <ul style={listReset}>
                {results.recents.map((recent) => (
                  <li key={recent.address} style={rowStyle}>
                    <button
                      type="button"
                      onClick={() => onSelect(recent.address)}
                      aria-label={COPY.recentAria(recent.address)}
                      title={recent.address}
                      style={{ flex: "1 1 auto", minWidth: 0, textAlign: "left" }}
                    >
                      <span className="mono">{shortAddress(recent.address)}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => startAdd(recent.address)}
                      aria-label={COPY.saveRecent(recent.address)}
                    >
                      {COPY.save}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {form && (
            <div
              role="group"
              aria-label={form.mode === "add" ? COPY.addTitle : COPY.editTitle}
              style={{
                border: "1px solid var(--line)",
                borderRadius: "8px",
                padding: "10px",
                marginTop: "10px",
              }}
            >
              <p style={{ margin: "0 0 8px", fontWeight: 600 }}>
                {form.mode === "add" ? COPY.addTitle : COPY.editTitle}
              </p>
              <p
                className="mono muted"
                style={{ margin: "0 0 8px", wordBreak: "break-all", fontSize: "0.8rem" }}
              >
                {form.address || "—"}
              </p>
              <label htmlFor={labelInputId}>{COPY.label}</label>
              <input
                id={labelInputId}
                type="text"
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                onKeyDown={handleFormKeyDown}
                autoComplete="off"
                style={{ width: "100%" }}
              />
              <label htmlFor={noteInputId}>{COPY.note}</label>
              <input
                id={noteInputId}
                type="text"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                onKeyDown={handleFormKeyDown}
                autoComplete="off"
                style={{ width: "100%" }}
              />
              {formError && (
                <p className="err" role="alert" style={{ margin: "6px 0" }}>
                  {formError}
                </p>
              )}
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "8px" }}>
                <button type="button" onClick={handleSave}>
                  {form.mode === "add" ? COPY.save : COPY.update}
                </button>
                <button type="button" onClick={closeForm}>
                  {COPY.cancel}
                </button>
              </div>
            </div>
          )}

          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "10px" }}>
            <button type="button" onClick={handleExport}>
              {COPY.exportJson}
            </button>
            <label style={{ cursor: "pointer" }}>
              <span>{COPY.importJson}</span>
              <input
                type="file"
                accept="application/json,.json"
                onChange={handleImportFile}
                data-testid="address-book-import"
                style={{ display: "none" }}
              />
            </label>
          </div>

          {importError && (
            <p className="err" role="alert" style={{ margin: "6px 0" }}>
              {importError}
            </p>
          )}
          {report && (
            <div role="status" style={{ marginTop: "8px", fontSize: "0.85rem" }}>
              <p style={{ margin: "0 0 4px" }}>
                {COPY.reportSummary(report.added, report.skipped, report.invalid)}
              </p>
              {(report.skippedItems.length > 0 || report.invalidItems.length > 0) && (
                <ul style={{ margin: 0, paddingLeft: "18px" }}>
                  {[...report.skippedItems, ...report.invalidItems].map((issue) => (
                    <li key={`${issue.reason}-${issue.line}`}>
                      {COPY.reportLine(issue.line, issue.message)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
