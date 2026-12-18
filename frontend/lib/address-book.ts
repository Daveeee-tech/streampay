/**
 * Local address book and recent recipients for the stream creation form.
 *
 * Everything here lives in `localStorage`, scoped by network and connected
 * sender in the same shape as `lib/storage.ts` (`streampay:<network>:<sender>:…`).
 * Nothing is sent to a server or analytics: the address the user confirms in
 * the form stays the source of truth, and picking a saved entry only fills the
 * field.
 *
 * Saved entries are keyed by address (an address is the identity); labels are
 * display names, so two addresses may share a label and an address may be
 * relabelled. Recents are a separate, capped list and never evict saved
 * entries.
 */

import { makeFormatter, type Formatter } from "./i18n/format.ts";
import { validateRecipientAddress } from "./stream-validation.ts";

export const ADDRESS_BOOK_VERSION = 1 as const;
export const MAX_RECENT_RECIPIENTS = 10;
export const MAX_SAVED_RECIPIENTS = 500;
export const MAX_IMPORT_ENTRIES = 500;
export const ADDRESS_BOOK_CHANGED_EVENT = "streampay:address-book-changed";

const EXPORT_FORMAT = "streampay-address-book";
const enFormatter = makeFormatter("en");

/** Localized (English) messages for address-book-only errors. */
const messages = {
  labelRequired: "Enter a label for this recipient.",
  duplicate: (address: string) => `This address is already saved: ${address}`,
  notFound: "That saved recipient was not found.",
  tooManyEntries: (max: number) =>
    `The address book is limited to ${max} saved recipients.`,
  malformedJson: "That file is not valid JSON.",
  malformedFile: "That file is not an address book export.",
  malformedEntry: "This entry is not a valid recipient record.",
  wrongNetwork: (network: string, current: string) =>
    `This entry is for the ${network} network, not ${current}.`,
};

export type AddressBookNetwork = "public" | "testnet";

/** Saved recipient. Address is the identity; label and note are editable. */
export interface SavedRecipient {
  label: string;
  address: string;
  note?: string;
  createdAt: number;
  lastUsedAt: number;
}

/** Recently used recipient, remembered after a successful stream creation. */
export interface RecentRecipient {
  address: string;
  lastUsedAt: number;
}

export interface AddressBookData {
  entries: SavedRecipient[];
  recents: RecentRecipient[];
}

export interface AddressBookEntryInput {
  label: string;
  address: string;
  note?: string;
}

export type AddressBookMutation =
  | { ok: true; book: AddressBookData; entry: SavedRecipient }
  | { ok: false; error: string };

export type AddressBookImportReason =
  | "duplicate"
  | "invalid-address"
  | "invalid-label"
  | "wrong-network"
  | "malformed-entry";

export interface AddressBookImportIssue {
  /** 1-based position in the imported entries list. */
  line: number;
  address: string;
  label: string;
  reason: AddressBookImportReason;
  message: string;
}

export interface AddressBookImportReport {
  added: number;
  skipped: number;
  invalid: number;
  addedEntries: SavedRecipient[];
  skippedItems: AddressBookImportIssue[];
  invalidItems: AddressBookImportIssue[];
}

export type AddressBookImportResult =
  | { ok: true; book: AddressBookData; report: AddressBookImportReport }
  | { ok: false; error: string };

export function emptyAddressBook(): AddressBookData {
  return { entries: [], recents: [] };
}

/** Stable empty snapshot for SSR (`useSyncExternalStore` needs one object). */
export const EMPTY_ADDRESS_BOOK: AddressBookData = { entries: [], recents: [] };

/** Network label used to scope storage, matching `lib/storage.ts`. */
export function addressBookNetwork(): AddressBookNetwork {
  return process.env.NEXT_PUBLIC_NETWORK === "PUBLIC" ? "public" : "testnet";
}

export function addressBookStorageKey(
  sender: string,
  network: AddressBookNetwork | string = addressBookNetwork()
): string {
  return `streampay:${network}:${sender.trim()}:addressBook`;
}

function isValidAddress(address: string, t: Formatter): boolean {
  return validateRecipientAddress(address, t) === null;
}

function finiteTimestamp(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function normalizeEntry(raw: unknown, fallbackNow: number): SavedRecipient | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.address !== "string" || typeof record.label !== "string") return null;
  const address = record.address.trim();
  const label = record.label.trim();
  if (!label || !isValidAddress(address, enFormatter)) return null;
  const createdAt = finiteTimestamp(record.createdAt, fallbackNow);
  const lastUsedAt = finiteTimestamp(record.lastUsedAt, createdAt);
  const note = typeof record.note === "string" && record.note.trim() ? record.note.trim() : undefined;
  return { label, address, ...(note ? { note } : {}), createdAt, lastUsedAt };
}

function normalizeRecent(raw: unknown, fallbackNow: number): RecentRecipient | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.address !== "string") return null;
  const address = record.address.trim();
  if (!isValidAddress(address, enFormatter)) return null;
  return { address, lastUsedAt: finiteTimestamp(record.lastUsedAt, fallbackNow) };
}

/**
 * Recovers a usable book from whatever storage or an import file contains.
 * Corrupt or invalid rows are dropped; this never throws.
 */
export function normalizeAddressBook(raw: unknown, now: number = Date.now()): AddressBookData {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyAddressBook();
  const record = raw as Record<string, unknown>;
  const entries: SavedRecipient[] = [];
  const seenAddresses = new Set<string>();
  if (Array.isArray(record.entries)) {
    for (const item of record.entries) {
      const entry = normalizeEntry(item, now);
      if (!entry || seenAddresses.has(entry.address)) continue;
      seenAddresses.add(entry.address);
      entries.push(entry);
    }
  }
  const recents: RecentRecipient[] = [];
  const seenRecent = new Set<string>();
  if (Array.isArray(record.recents)) {
    for (const item of record.recents) {
      const recent = normalizeRecent(item, now);
      if (!recent || seenRecent.has(recent.address)) continue;
      seenRecent.add(recent.address);
      if (recents.length < MAX_RECENT_RECIPIENTS) recents.push(recent);
    }
  }
  return { entries, recents };
}

/** Saved book for this sender on this network; empty when absent or corrupt. */
export function loadAddressBook(
  sender: string,
  network: AddressBookNetwork | string = addressBookNetwork()
): AddressBookData {
  if (typeof window === "undefined") return emptyAddressBook();
  try {
    const raw = window.localStorage.getItem(addressBookStorageKey(sender, network));
    if (!raw) return emptyAddressBook();
    return normalizeAddressBook(JSON.parse(raw));
  } catch {
    return emptyAddressBook();
  }
}

let snapshotCache: { key: string; raw: string | null; book: AddressBookData } | null = null;

/**
 * Stable snapshot for `useSyncExternalStore`: the same stored text returns the
 * same object so React does not re-render in a loop.
 */
export function readAddressBookSnapshot(
  sender: string,
  network: AddressBookNetwork | string = addressBookNetwork()
): AddressBookData {
  if (typeof window === "undefined") return EMPTY_ADDRESS_BOOK;
  const key = addressBookStorageKey(sender, network);
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    raw = null;
  }
  if (snapshotCache && snapshotCache.key === key && snapshotCache.raw === raw) {
    return snapshotCache.book;
  }
  let book: AddressBookData;
  if (!raw) {
    book = emptyAddressBook();
  } else {
    try {
      book = normalizeAddressBook(JSON.parse(raw));
    } catch {
      book = emptyAddressBook();
    }
  }
  snapshotCache = { key, raw, book };
  return book;
}

/**
 * Subscribes to local changes for one sender+network scope: writes from this
 * tab (`ADDRESS_BOOK_CHANGED_EVENT`) and other tabs (`storage`).
 */
export function subscribeAddressBook(
  sender: string,
  network: AddressBookNetwork | string = addressBookNetwork(),
  listener: () => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const key = addressBookStorageKey(sender, network);
  const onChange = (event: Event) => {
    if (event.type === ADDRESS_BOOK_CHANGED_EVENT) {
      const detail = (event as CustomEvent<{ key?: string } | undefined>).detail;
      if (!detail || detail.key === key) listener();
      return;
    }
    if (event.type === "storage") {
      const storageEvent = event as StorageEvent;
      if (storageEvent.key === null || storageEvent.key === key) listener();
    }
  };
  window.addEventListener(ADDRESS_BOOK_CHANGED_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(ADDRESS_BOOK_CHANGED_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

function notifyChanged(key: string): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    if (typeof CustomEvent !== "function") return;
    window.dispatchEvent(new CustomEvent(ADDRESS_BOOK_CHANGED_EVENT, { detail: { key } }));
  } catch {
    // Notifications are best-effort; storage already holds the new book.
  }
}

/** Persists the book for this sender + network. Returns false if storage fails. */
export function saveAddressBook(
  sender: string,
  book: AddressBookData,
  network: AddressBookNetwork | string = addressBookNetwork()
): boolean {
  if (typeof window === "undefined") return false;
  const key = addressBookStorageKey(sender, network);
  try {
    window.localStorage.setItem(key, JSON.stringify(book));
    notifyChanged(key);
    return true;
  } catch {
    return false;
  }
}

/** Adds a labelled saved recipient. Address duplicates are rejected explicitly. */
export function addSavedRecipient(
  book: AddressBookData,
  input: AddressBookEntryInput,
  t: Formatter = enFormatter,
  now: number = Date.now()
): AddressBookMutation {
  const address = input.address.trim();
  const label = input.label.trim();
  const addressError = validateRecipientAddress(address, t);
  if (addressError) return { ok: false, error: addressError };
  if (!label) return { ok: false, error: messages.labelRequired };
  if (book.entries.some((entry) => entry.address === address)) {
    return { ok: false, error: messages.duplicate(address) };
  }
  if (book.entries.length >= MAX_SAVED_RECIPIENTS) {
    return { ok: false, error: messages.tooManyEntries(MAX_SAVED_RECIPIENTS) };
  }
  const note = input.note?.trim();
  const entry: SavedRecipient = {
    label,
    address,
    ...(note ? { note } : {}),
    createdAt: now,
    lastUsedAt: now,
  };
  return {
    ok: true,
    entry,
    book: {
      entries: [...book.entries, entry],
      recents: book.recents.filter((recent) => recent.address !== address),
    },
  };
}

/** Relabels an existing saved entry (address is the identity, never changed). */
export function updateSavedRecipient(
  book: AddressBookData,
  address: string,
  patch: { label?: string; note?: string },
  _t: Formatter = enFormatter
): AddressBookMutation {
  void _t;
  const trimmed = address.trim();
  const existing = book.entries.find((entry) => entry.address === trimmed);
  if (!existing) return { ok: false, error: messages.notFound };
  const label = patch.label === undefined ? existing.label : patch.label.trim();
  if (!label) return { ok: false, error: messages.labelRequired };
  const note =
    patch.note === undefined ? existing.note : patch.note.trim() || undefined;
  const entry: SavedRecipient = {
    ...existing,
    label,
    ...(note ? { note } : {}),
  };
  if (!note) delete (entry as { note?: string }).note;
  return {
    ok: true,
    entry,
    book: {
      ...book,
      entries: book.entries.map((item) => (item.address === trimmed ? entry : item)),
    },
  };
}

/** Removes a saved entry by address. */
export function deleteSavedRecipient(book: AddressBookData, address: string): AddressBookData {
  const trimmed = address.trim();
  return {
    ...book,
    entries: book.entries.filter((entry) => entry.address !== trimmed),
  };
}

/**
 * Records a recipient after a successful stream creation: de-duplicated,
 * most-recent first, capped at `MAX_RECENT_RECIPIENTS`. A matching saved entry
 * also gets its `lastUsedAt` refreshed; saved entries are never evicted.
 */
export function recordRecentRecipient(
  book: AddressBookData,
  address: string,
  t: Formatter = enFormatter,
  now: number = Date.now()
): AddressBookData {
  const trimmed = address.trim();
  if (!isValidAddress(trimmed, t)) return book;
  const recents = [
    { address: trimmed, lastUsedAt: now },
    ...book.recents.filter((recent) => recent.address !== trimmed),
  ].slice(0, MAX_RECENT_RECIPIENTS);
  const entries = book.entries.some((entry) => entry.address === trimmed)
    ? book.entries.map((entry) =>
        entry.address === trimmed ? { ...entry, lastUsedAt: now } : entry
      )
    : book.entries;
  return { entries, recents };
}

/** Recents that are not already saved, most recent first. */
export function recentRecipients(book: AddressBookData): RecentRecipient[] {
  const savedAddresses = new Set(book.entries.map((entry) => entry.address));
  return book.recents.filter((recent) => !savedAddresses.has(recent.address));
}

/** Promotes a recent recipient to a saved labelled entry (removes it from recents). */
export function promoteRecentRecipient(
  book: AddressBookData,
  address: string,
  input: { label: string; note?: string },
  t: Formatter = enFormatter,
  now: number = Date.now()
): AddressBookMutation {
  return addSavedRecipient(book, { ...input, address }, t, now);
}

/** Case-insensitive search over label, address and note; recents stay unsaved-only. */
export function searchAddressBook(
  book: AddressBookData,
  query: string
): { saved: SavedRecipient[]; recents: RecentRecipient[] } {
  const needle = query.trim().toLowerCase();
  const matches = (...values: Array<string | undefined>): boolean =>
    !needle || values.some((value) => (value ?? "").toLowerCase().includes(needle));
  const saved = book.entries.filter((entry) =>
    matches(entry.label, entry.address, entry.note)
  );
  const savedAddresses = new Set(book.entries.map((entry) => entry.address));
  const recents = book.recents.filter(
    (recent) => !savedAddresses.has(recent.address) && matches(recent.address)
  );
  return { saved, recents };
}

/** Serializes the saved book for local backup; recents are not exported. */
export function exportAddressBookJson(
  book: AddressBookData,
  network: AddressBookNetwork | string = addressBookNetwork(),
  now: Date = new Date()
): string {
  return JSON.stringify(
    {
      format: EXPORT_FORMAT,
      version: ADDRESS_BOOK_VERSION,
      network,
      exportedAt: now.toISOString(),
      entries: book.entries.map((entry) => ({
        label: entry.label,
        address: entry.address,
        ...(entry.note ? { note: entry.note } : {}),
        createdAt: entry.createdAt,
        lastUsedAt: entry.lastUsedAt,
      })),
    },
    null,
    2
  );
}

/**
 * Merges an exported JSON file into the current book.
 *
 * The file itself is rejected (without touching the book) when it is not JSON,
 * is not an address book, or has more entries than the limit. Individual
 * entries are never dropped silently: duplicates are `skipped`, and malformed
 * entries, invalid addresses/labels and entries from another network are
 * `invalid`, each with a message for the merge report.
 */
export function importAddressBookJson(
  json: string,
  current: AddressBookData,
  options: { t?: Formatter; network?: AddressBookNetwork | string; now?: number }
): AddressBookImportResult {
  const { t = enFormatter, network = addressBookNetwork(), now = Date.now() } = options;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, error: messages.malformedJson };
  }

  let rawEntries: unknown[];
  let fileNetwork: string | undefined;
  if (Array.isArray(parsed)) {
    rawEntries = parsed;
  } else if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.entries)) {
      return { ok: false, error: messages.malformedFile };
    }
    rawEntries = record.entries;
    fileNetwork = typeof record.network === "string" ? record.network.trim() : undefined;
  } else {
    return { ok: false, error: messages.malformedFile };
  }

  if (rawEntries.length > MAX_IMPORT_ENTRIES) {
    return { ok: false, error: messages.tooManyEntries(MAX_IMPORT_ENTRIES) };
  }
  if (current.entries.length + rawEntries.length > MAX_SAVED_RECIPIENTS) {
    return { ok: false, error: messages.tooManyEntries(MAX_SAVED_RECIPIENTS) };
  }

  const entries: SavedRecipient[] = [...current.entries];
  const knownAddresses = new Set(entries.map((entry) => entry.address));
  const report: AddressBookImportReport = {
    added: 0,
    skipped: 0,
    invalid: 0,
    addedEntries: [],
    skippedItems: [],
    invalidItems: [],
  };
  const wrongNetwork = fileNetwork !== undefined && fileNetwork !== network;
  const wrongNetworkMessage = messages.wrongNetwork(fileNetwork ?? "", String(network));

  rawEntries.forEach((raw, index) => {
    const line = index + 1;
    const record =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null;
    const address = record && typeof record.address === "string" ? record.address.trim() : "";
    const label = record && typeof record.label === "string" ? record.label.trim() : "";

    const invalid = (reason: AddressBookImportReason, message: string) => {
      report.invalid += 1;
      report.invalidItems.push({ line, address, label, reason, message });
    };
    const skip = (message: string) => {
      report.skipped += 1;
      report.skippedItems.push({ line, address, label, reason: "duplicate", message });
    };

    if (!record) {
      invalid("malformed-entry", messages.malformedEntry);
      return;
    }
    if (wrongNetwork) {
      invalid("wrong-network", wrongNetworkMessage);
      return;
    }
    if (!label) {
      invalid("invalid-label", messages.labelRequired);
      return;
    }
    const addressError = validateRecipientAddress(address, t);
    if (addressError) {
      invalid("invalid-address", addressError);
      return;
    }
    if (knownAddresses.has(address)) {
      skip(messages.duplicate(address));
      return;
    }
    const createdAt = finiteTimestamp(record.createdAt, now);
    const lastUsedAt = finiteTimestamp(record.lastUsedAt, createdAt);
    const note =
      typeof record.note === "string" && record.note.trim() ? record.note.trim() : undefined;
    const entry: SavedRecipient = {
      label,
      address,
      ...(note ? { note } : {}),
      createdAt,
      lastUsedAt,
    };
    knownAddresses.add(address);
    entries.push(entry);
    report.added += 1;
    report.addedEntries.push(entry);
  });

  return { ok: true, book: { entries, recents: [...current.recents] }, report };
}

/**
 * Loads, records and saves a recent recipient for the connected sender on this
 * network. Call only after the stream creation has succeeded.
 */
export function rememberRecentRecipient(
  sender: string,
  address: string,
  t: Formatter = enFormatter,
  now: number = Date.now(),
  network: AddressBookNetwork | string = addressBookNetwork()
): AddressBookData {
  const book = loadAddressBook(sender, network);
  const next = recordRecentRecipient(book, address, t, now);
  saveAddressBook(sender, next, network);
  return next;
}
