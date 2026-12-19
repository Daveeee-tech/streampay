// @vitest-environment jsdom

import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeFormatter } from "./i18n/format.ts";
import {
  ADDRESS_BOOK_CHANGED_EVENT,
  MAX_IMPORT_ENTRIES,
  MAX_RECENT_RECIPIENTS,
  addSavedRecipient,
  addressBookStorageKey,
  deleteSavedRecipient,
  emptyAddressBook,
  exportAddressBookJson,
  importAddressBookJson,
  loadAddressBook,
  promoteRecentRecipient,
  recentRecipients,
  recordRecentRecipient,
  rememberRecentRecipient,
  saveAddressBook,
  searchAddressBook,
  updateSavedRecipient,
} from "./address-book.ts";

const t = makeFormatter("en");

function gAddress(seed: number): string {
  return Keypair.fromRawEd25519Seed(Buffer.alloc(32, seed)).publicKey();
}

function cAddress(seed: number): string {
  return StrKey.encodeContract(Buffer.alloc(32, seed));
}

const ADDR_A = gAddress(1);
const ADDR_B = gAddress(2);
const ADDR_C = gAddress(3);
const CONTRACT = cAddress(9);
const SENDER = gAddress(100);
const OTHER_SENDER = gAddress(101);

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
});

describe("address book store CRUD", () => {
  it("adds labelled G and C recipients and rejects invalid addresses and duplicates", () => {
    let book = emptyAddressBook();
    const addedA = addSavedRecipient(
      book,
      { address: ADDR_A, label: "Payroll", note: "Team salaries" },
      t,
      1000
    );
    expect(addedA.ok).toBe(true);
    if (!addedA.ok) return;
    book = addedA.book;
    expect(addedA.entry).toEqual({
      address: ADDR_A,
      label: "Payroll",
      note: "Team salaries",
      createdAt: 1000,
      lastUsedAt: 1000,
    });

    const addedContract = addSavedRecipient(
      book,
      { address: CONTRACT, label: "Multisig treasury" },
      t,
      2000
    );
    expect(addedContract.ok).toBe(true);
    if (!addedContract.ok) return;
    book = addedContract.book;
    expect(book.entries.map((entry) => entry.address)).toEqual([ADDR_A, CONTRACT]);

    const invalid = addSavedRecipient(book, { address: "GNOTVALID", label: "Bad" }, t);
    expect(invalid).toEqual({ ok: false, error: t("form.recipientInvalid") });

    const emptyAddress = addSavedRecipient(book, { address: "  ", label: "Bad" }, t);
    expect(emptyAddress).toEqual({ ok: false, error: t("form.recipientRequired") });

    const emptyLabel = addSavedRecipient(book, { address: ADDR_B, label: "   " }, t);
    expect(emptyLabel).toEqual({ ok: false, error: "Enter a label for this recipient." });

    const duplicate = addSavedRecipient(book, { address: ADDR_A, label: "Another label" }, t);
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) return;
    expect(duplicate.error).toContain(ADDR_A);
    expect(duplicate.error).toBe(`This address is already saved: ${ADDR_A}`);
  });

  it("treats address as identity: same label for two addresses is allowed, relabelling changes only one", () => {
    let book = emptyAddressBook();
    const first = addSavedRecipient(book, { address: ADDR_A, label: "Shared" }, t, 10);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    book = first.book;
    const second = addSavedRecipient(book, { address: ADDR_B, label: "Shared" }, t, 20);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    book = second.book;
    expect(book.entries).toHaveLength(2);
    expect(book.entries.map((entry) => entry.label)).toEqual(["Shared", "Shared"]);

    const relabelled = updateSavedRecipient(book, ADDR_A, { label: "Renamed", note: "Ops" }, t);
    expect(relabelled.ok).toBe(true);
    if (!relabelled.ok) return;
    book = relabelled.book;
    expect(book.entries.find((entry) => entry.address === ADDR_A)).toMatchObject({
      label: "Renamed",
      note: "Ops",
    });
    expect(book.entries.find((entry) => entry.address === ADDR_B)?.label).toBe("Shared");

    const blankLabel = updateSavedRecipient(book, ADDR_A, { label: " " }, t);
    expect(blankLabel.ok).toBe(false);

    const missing = updateSavedRecipient(book, ADDR_C, { label: "Nope" }, t);
    expect(missing).toEqual({ ok: false, error: "That saved recipient was not found." });
  });

  it("searches labels, addresses and notes case-insensitively and deletes by address", () => {
    let book = emptyAddressBook();
    for (const [address, label, note] of [
      [ADDR_A, "Payroll", "monthly salaries"],
      [ADDR_B, "Bob (Contractor)", "design"],
      [CONTRACT, "Treasury multisig", "approvals needed"],
    ] as const) {
      const result = addSavedRecipient(book, { address, label, note }, t);
      expect(result.ok).toBe(true);
      if (result.ok) book = result.book;
    }

    expect(searchAddressBook(book, "PAYROLL").saved.map((entry) => entry.address)).toEqual([ADDR_A]);
    expect(searchAddressBook(book, "design").saved.map((entry) => entry.address)).toEqual([ADDR_B]);
    expect(searchAddressBook(book, CONTRACT.slice(2, 10)).saved.map((entry) => entry.address)).toEqual([
      CONTRACT,
    ]);
    expect(searchAddressBook(book, "nothing").saved).toEqual([]);

    book = deleteSavedRecipient(book, ADDR_A);
    expect(book.entries.map((entry) => entry.address)).toEqual([ADDR_B, CONTRACT]);
  });

  it("keeps markup, emoji and long labels as plain data", () => {
    const label = `<img src=x onerror="alert(1)"> 🚀 ${" very-long-label".repeat(30)}`;
    const result = addSavedRecipient(emptyAddressBook(), { address: ADDR_A, label, note: "😀" }, t);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entry.label).toBe(label.trim());
    expect(result.entry.note).toBe("😀");
    expect(searchAddressBook(result.book, "onerror").saved[0]?.label).toBe(label.trim());
  });
});

describe("recent recipients", () => {
  it("caps recents, de-duplicates and orders most recent first without evicting saved entries", () => {
    const book = addSavedRecipient(emptyAddressBook(), { address: ADDR_A, label: "Saved" }, t, 1);
    expect(book.ok).toBe(true);
    if (!book.ok) return;
    let state = book.book;

    for (let i = 0; i < MAX_RECENT_RECIPIENTS + 3; i += 1) {
      state = recordRecentRecipient(state, gAddress(50 + i), t, 100 + i);
    }
    expect(state.recents).toHaveLength(MAX_RECENT_RECIPIENTS);
    expect(state.recents[0]?.address).toBe(gAddress(50 + MAX_RECENT_RECIPIENTS + 2));
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0]?.address).toBe(ADDR_A);

    const repeated = recordRecentRecipient(state, gAddress(50 + MAX_RECENT_RECIPIENTS + 2), t, 999);
    expect(repeated.recents).toHaveLength(MAX_RECENT_RECIPIENTS);
    expect(repeated.recents[0]).toEqual({
      address: gAddress(50 + MAX_RECENT_RECIPIENTS + 2),
      lastUsedAt: 999,
    });
    expect(repeated.recents.filter((r) => r.address === repeated.recents[0]?.address)).toHaveLength(1);

    const invalid = recordRecentRecipient(state, "not-an-address", t, 1000);
    expect(invalid).toBe(state);
  });

  it("updates lastUsedAt for a saved recipient and hides saved addresses from recentRecipients", () => {
    const result = addSavedRecipient(emptyAddressBook(), { address: ADDR_A, label: "Saved" }, t, 1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    let book = recordRecentRecipient(result.book, ADDR_A, t, 500);
    expect(book.entries[0]?.lastUsedAt).toBe(500);
    book = recordRecentRecipient(book, ADDR_B, t, 600);
    expect(book.recents.map((recent) => recent.address)).toEqual([ADDR_B, ADDR_A]);
    expect(recentRecipients(book).map((recent) => recent.address)).toEqual([ADDR_B]);
  });

  it("promotes a recent recipient to a saved labelled entry and removes it from recents", () => {
    let book = recordRecentRecipient(emptyAddressBook(), ADDR_B, t, 100);
    book = recordRecentRecipient(book, ADDR_C, t, 200);
    const promoted = promoteRecentRecipient(book, ADDR_B, { label: "Bob", note: "Design" }, t, 300);
    expect(promoted.ok).toBe(true);
    if (!promoted.ok) return;
    expect(promoted.entry).toMatchObject({
      address: ADDR_B,
      label: "Bob",
      note: "Design",
      createdAt: 300,
    });
    expect(promoted.book.entries.map((entry) => entry.address)).toEqual([ADDR_B]);
    expect(promoted.book.recents.map((recent) => recent.address)).toEqual([ADDR_C]);
  });
});

describe("scoping and persistence", () => {
  it("scopes the book by network and connected sender and survives a reload", () => {
    const added = addSavedRecipient(emptyAddressBook(), { address: ADDR_A, label: "Payroll" }, t, 10);
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    expect(saveAddressBook(SENDER, added.book, "testnet")).toBe(true);
    expect(addressBookStorageKey(SENDER, "testnet")).toBe(
      `streampay:testnet:${SENDER}:addressBook`
    );
    expect(loadAddressBook(SENDER, "testnet").entries).toEqual(added.book.entries);
    expect(loadAddressBook(OTHER_SENDER, "testnet").entries).toEqual([]);
    expect(loadAddressBook(SENDER, "public").entries).toEqual([]);

    const publicBook = addSavedRecipient(emptyAddressBook(), { address: ADDR_B, label: "Mainnet" }, t);
    expect(publicBook.ok).toBe(true);
    if (!publicBook.ok) return;
    saveAddressBook(SENDER, publicBook.book, "public");
    expect(loadAddressBook(SENDER, "testnet").entries[0]?.address).toBe(ADDR_A);
    expect(loadAddressBook(SENDER, "public").entries[0]?.address).toBe(ADDR_B);
  });

  it("recovers from corrupt storage without throwing", () => {
    window.localStorage.setItem(addressBookStorageKey(SENDER, "testnet"), "{not json");
    expect(loadAddressBook(SENDER, "testnet")).toEqual(emptyAddressBook());

    window.localStorage.setItem(
      addressBookStorageKey(SENDER, "testnet"),
      JSON.stringify({
        entries: [
          { address: ADDR_A, label: "Good", createdAt: 1, lastUsedAt: 2 },
          { address: "bad", label: "Bad" },
          { address: ADDR_B, label: "" },
          null,
        ],
        recents: [{ address: ADDR_C, lastUsedAt: 3 }, { address: "bad", lastUsedAt: 4 }],
      })
    );
    const loaded = loadAddressBook(SENDER, "testnet");
    expect(loaded.entries.map((entry) => entry.address)).toEqual([ADDR_A]);
    expect(loaded.recents.map((recent) => recent.address)).toEqual([ADDR_C]);
  });

  it("remembers recents in the sender+network scoped storage and notifies listeners", () => {
    const events: string[] = [];
    const listener = (event: Event) => {
      events.push((event as CustomEvent<{ key: string }>).detail.key);
    };
    window.addEventListener(ADDRESS_BOOK_CHANGED_EVENT, listener);
    rememberRecentRecipient(SENDER, ADDR_A, t, 123, "testnet");
    window.removeEventListener(ADDRESS_BOOK_CHANGED_EVENT, listener);

    expect(events).toEqual([`streampay:testnet:${SENDER}:addressBook`]);
    expect(loadAddressBook(SENDER, "testnet").recents).toEqual([
      { address: ADDR_A, lastUsedAt: 123 },
    ]);
    expect(loadAddressBook(OTHER_SENDER, "testnet").recents).toEqual([]);
  });
});

describe("export and import", () => {
  function bookWithTwo() {
    let book = emptyAddressBook();
    for (const [address, label, note] of [
      [ADDR_A, "Payroll", "salaries"],
      [CONTRACT, "Treasury"],
    ] as const) {
      const result = addSavedRecipient(book, { address, label, note }, t, 500);
      expect(result.ok).toBe(true);
      if (result.ok) book = result.book;
    }
    return book;
  }

  it("round-trips the saved entries through JSON", () => {
    const original = bookWithTwo();
    const json = exportAddressBookJson(original, "testnet");
    const exported = JSON.parse(json) as {
      format: string;
      version: number;
      network: string;
      entries: unknown[];
      recents?: unknown;
    };
    expect(exported.format).toBe("streampay-address-book");
    expect(exported.version).toBe(1);
    expect(exported.network).toBe("testnet");
    expect(exported.entries).toHaveLength(2);
    expect(exported.recents).toBeUndefined();

    const imported = importAddressBookJson(json, emptyAddressBook(), { t, network: "testnet" });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.report).toMatchObject({ added: 2, skipped: 0, invalid: 0 });
    expect(imported.book.entries).toEqual(original.entries);
  });

  it("merges into an existing book and reports added, skipped and invalid entries", () => {
    let current = emptyAddressBook();
    const existing = addSavedRecipient(current, { address: ADDR_A, label: "Existing" }, t, 1);
    expect(existing.ok).toBe(true);
    if (!existing.ok) return;
    current = existing.book;

    const importJson = JSON.stringify({
      format: "streampay-address-book",
      version: 1,
      network: "testnet",
      entries: [
        { address: ADDR_A, label: "Duplicate" },
        { address: ADDR_B, label: "Bob", note: "Design" },
        { address: "GINVALID", label: "Broken" },
        { address: ADDR_C, label: "   " },
        null,
        { address: CONTRACT, label: "Multisig" },
        { address: ADDR_B, label: "Duplicate in file" },
      ],
    });
    const result = importAddressBookJson(importJson, current, { t, network: "testnet", now: 900 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.added).toBe(2);
    expect(result.report.skipped).toBe(2);
    expect(result.report.invalid).toBe(3);
    expect(result.report.addedEntries.map((entry) => entry.address)).toEqual([ADDR_B, CONTRACT]);
    expect(result.report.skippedItems.map((item) => item.line)).toEqual([1, 7]);
    expect(result.report.skippedItems.every((item) => item.reason === "duplicate")).toBe(true);
    expect(result.report.invalidItems.map((item) => item.reason)).toEqual([
      "invalid-address",
      "invalid-label",
      "malformed-entry",
    ]);
    expect(result.report.invalidItems.every((item) => item.message.length > 0)).toBe(true);
    expect(result.book.entries.map((entry) => entry.address)).toEqual([ADDR_A, ADDR_B, CONTRACT]);
    expect(result.book.entries.find((entry) => entry.address === ADDR_A)?.label).toBe("Existing");
    expect(result.book.entries.find((entry) => entry.address === ADDR_B)).toMatchObject({
      label: "Bob",
      note: "Design",
      createdAt: 900,
      lastUsedAt: 900,
    });
  });

  it("reports entries from the wrong network per entry instead of merging them", () => {
    const original = bookWithTwo();
    const json = exportAddressBookJson(original, "public");
    const result = importAddressBookJson(json, emptyAddressBook(), { t, network: "testnet" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report).toMatchObject({ added: 0, skipped: 0, invalid: 2 });
    expect(result.report.invalidItems.every((item) => item.reason === "wrong-network")).toBe(true);
    expect(result.book.entries).toEqual([]);
  });

  it("rejects malformed files and oversized imports without crashing", () => {
    const malformed = importAddressBookJson("{oops", emptyAddressBook(), { t, network: "testnet" });
    expect(malformed).toEqual({ ok: false, error: "That file is not valid JSON." });

    const wrongShape = importAddressBookJson('{"hello":1}', emptyAddressBook(), {
      t,
      network: "testnet",
    });
    expect(wrongShape).toEqual({ ok: false, error: "That file is not an address book export." });

    const huge = JSON.stringify({
      entries: Array.from({ length: MAX_IMPORT_ENTRIES + 1 }, (_, index) => ({
        address: gAddress(200 + (index % 200)),
        label: `Entry ${index}`,
      })),
    });
    const oversized = importAddressBookJson(huge, emptyAddressBook(), { t, network: "testnet" });
    expect(oversized.ok).toBe(false);
    if (oversized.ok) return;
    expect(oversized.error).toBe(
      `The address book is limited to ${MAX_IMPORT_ENTRIES} saved recipients.`
    );
  });
});
