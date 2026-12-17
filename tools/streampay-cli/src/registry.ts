/**
 * The CLI's command and flag registry. `parseArgs`, the command dispatch check, enum validation,
 * and the shell completion scripts all read from here, so completions cannot drift from the
 * commands the CLI actually accepts.
 */

export type OptionKind = "value" | "flag" | "enum" | "file";

export interface OptionSpec {
  /** Long name without the leading `--`. */
  readonly name: string;
  readonly kind: OptionKind;
  readonly description: string;
  /** Allowed values for `enum` options. */
  readonly values?: readonly string[];
}

export interface CommandSpec {
  readonly name: string;
  readonly description: string;
  readonly options: readonly OptionSpec[];
  /** Nested subcommands (`key encrypt`). */
  readonly subcommands?: readonly CommandSpec[];
  /** Allowed values for a single positional argument (`completion bash`). */
  readonly positional?: { readonly name: string; readonly values: readonly string[] };
  /** Hidden/deprecated commands are excluded from completions and man pages. */
  readonly hidden?: boolean;
}

export const NETWORKS = ["testnet", "mainnet"] as const;
export const SIGNER_MODES = ["env", "file", "ledger"] as const;
export const COMPLETION_SHELLS = ["bash", "zsh", "fish", "powershell"] as const;

export const GLOBAL_OPTIONS: readonly OptionSpec[] = [
  { name: "contract", kind: "value", description: "StreamPay contract id" },
  { name: "network", kind: "enum", values: NETWORKS, description: "Stellar network (default: testnet)" },
  { name: "rpc-url", kind: "value", description: "Soroban RPC endpoint" },
  { name: "passphrase", kind: "value", description: "Override the network passphrase" },
  { name: "signer", kind: "enum", values: SIGNER_MODES, description: "Signer mode" },
  { name: "source", kind: "value", description: "Source address for ledger handoff or dry-run" },
  { name: "key-file", kind: "file", description: "Encrypted signer file (file mode)" },
  { name: "secret-env", kind: "value", description: "Env var holding the signing secret" },
  { name: "password-env", kind: "value", description: "Env var holding the key file password" },
  { name: "dry-run", kind: "flag", description: "Simulate, report footprint and do not submit" },
  { name: "signed-xdr", kind: "file", description: "Submit a ledger-signed transaction XDR file" },
  { name: "profile", kind: "value", description: "Use a named profile from the config file" },
  { name: "config", kind: "file", description: "Config file path (default: platform config dir)" },
  { name: "json", kind: "flag", description: "Emit JSON schema v1" },
  { name: "help", kind: "flag", description: "Show usage" },
];

const STREAM_ID: OptionSpec = { name: "stream-id", kind: "value", description: "Stream id" };
const AMOUNT: OptionSpec = { name: "amount", kind: "value", description: "Amount in smallest token units" };
const WATCH: OptionSpec = { name: "watch", kind: "flag", description: "Poll and emit JSON Lines, one line per state change" };
const INTERVAL: OptionSpec = { name: "interval", kind: "value", description: "Watch poll interval in milliseconds (default 5000, minimum 1000)" };

export const COMMANDS: readonly CommandSpec[] = [
  {
    name: "create",
    description: "Create a stream",
    options: [
      { name: "token", kind: "value", description: "Token contract id" },
      { name: "recipient", kind: "value", description: "Recipient address" },
      { name: "deposit", kind: "value", description: "Deposit in smallest token units" },
      { name: "days", kind: "value", description: "Stream duration in days" },
      { name: "cancelable", kind: "flag", description: "Allow the sender to cancel" },
    ],
  },
  { name: "withdraw", description: "Withdraw from a stream", options: [STREAM_ID, AMOUNT] },
  { name: "cancel", description: "Cancel a stream", options: [STREAM_ID] },
  { name: "top-up", description: "Top up a stream", options: [STREAM_ID, AMOUNT] },
  { name: "claim-all", description: "Withdraw every claimable recipient stream", options: [] },
  { name: "status", description: "Read and print one decoded stream snapshot", options: [STREAM_ID, WATCH, INTERVAL] },
  { name: "get", description: "Alias for status", options: [STREAM_ID, WATCH, INTERVAL] },
  {
    name: "tui",
    description: "Interactive dashboard of a recipient's streams (JSON Lines when not a TTY)",
    options: [
      { name: "recipient", kind: "value", description: "Recipient address (default: --source or the signing key)" },
      INTERVAL,
    ],
  },
  {
    name: "key",
    description: "Manage encrypted signer keys",
    options: [],
    subcommands: [
      {
        name: "encrypt",
        description: "Write an encrypted signer key file",
        options: [
          { name: "out", kind: "file", description: "Output key file" },
          { name: "secret-env", kind: "value", description: "Env var holding the signing secret" },
          { name: "password-env", kind: "value", description: "Env var holding the key file password" },
          { name: "force", kind: "flag", description: "Overwrite an existing key file" },
        ],
      },
    ],
  },
  {
    name: "profile",
    description: "Manage named network profiles (secrets are never stored)",
    options: [],
    subcommands: [
      { name: "list", description: "List built-in and configured profiles", options: [] },
      { name: "show", description: "Show one profile: `profile show <name>`", options: [] },
      {
        name: "set",
        description: "Create or update a profile: `profile set <name> --network ... --contract ...`",
        options: [{ name: "unset", kind: "value", description: "Comma-separated settings to remove from the profile" }],
      },
      { name: "remove", description: "Delete a profile: `profile remove <name>`", options: [] },
      { name: "use", description: "Make a profile the default: `profile use <name>`", options: [] },
      { name: "resolve", description: "Show each effective setting and where it came from", options: [] },
    ],
  },
  {
    name: "completion",
    description: "Print a shell completion script",
    options: [],
    positional: { name: "shell", values: COMPLETION_SHELLS },
  },
  {
    name: "batch",
    description: "Execute a batch manifest offline (dry-run preview unless --confirm yes)",
    options: [
      { name: "manifest", kind: "file", description: "Batch manifest file (JSON)" },
      { name: "confirm", kind: "value", description: "Confirm execution: --confirm yes executes, otherwise prints a dry-run preview" },
      { name: "checkpoint", kind: "file", description: "Checkpoint file for resumable batch execution" },
    ],
  },
  {
    name: "abi",
    description: "Explore a contract spec offline",
    options: [
      { name: "spec", kind: "file", description: "Contract spec JSON file" },
      { name: "kind", kind: "enum", values: ["function", "error", "event"], description: "Surface kind to show" },
      { name: "name", kind: "value", description: "Filter surface entries by name" },
      { name: "diff", kind: "file", description: "Second contract spec JSON file to diff against" },
    ],
  },
  { name: "help", description: "Show usage", options: [] },
];

/** Commands that run a StreamPay contract transaction. */
export const TRANSACTION_COMMANDS: readonly string[] = ["create", "withdraw", "cancel", "top-up", "claim-all"];

/** Read-only commands: one decoded `get_stream` snapshot, optionally watched. */
export const READ_COMMANDS: readonly string[] = ["status", "get"];

/** The interactive dashboard: reads like a read command, may submit only after confirmation. */
export const TUI_COMMAND = "tui";

function allCommandSpecs(commands: readonly CommandSpec[] = COMMANDS): CommandSpec[] {
  return commands.flatMap((command) => [command, ...allCommandSpecs(command.subcommands ?? [])]);
}

/** Every option the parser knows, global and per-command, by long name (no duplicates). */
export function allOptions(): OptionSpec[] {
  const byName = new Map<string, OptionSpec>();
  for (const option of [...GLOBAL_OPTIONS, ...allCommandSpecs().flatMap((command) => command.options)]) {
    if (!byName.has(option.name)) byName.set(option.name, option);
  }
  return [...byName.values()];
}

/** `--name` for every option that takes no value. */
export function booleanFlags(): Set<string> {
  return new Set(allOptions().filter((option) => option.kind === "flag").map((option) => `--${option.name}`));
}

export function visibleCommands(commands: readonly CommandSpec[] = COMMANDS): CommandSpec[] {
  return commands.filter((command) => !command.hidden).map((command) => command.subcommands ? { ...command, subcommands: visibleCommands(command.subcommands) } : command);
}

export function commandNames(): string[] {
  return visibleCommands().map((command) => command.name);
}

export function findCommand(name: string): CommandSpec | undefined {
  return COMMANDS.find((command) => command.name === name);
}
