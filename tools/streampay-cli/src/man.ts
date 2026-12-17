/**
 * Man pages generated from the command registry, so docs cannot drift from the binary.
 * Output is reproducible: stable registry order, no timestamps.
 */
import { GLOBAL_OPTIONS, visibleCommands, type CommandSpec, type OptionSpec } from "./registry.ts";

const PROGRAM = "streampay";

function esc(text: string): string {
  return text.replace(/\\/g, "\\e").replace(/-/g, "\\-").replace(/^\./gm, "\\&.");
}

function optionLine(option: OptionSpec): string {
  const arg = option.kind === "flag" ? "" : option.kind === "enum" ? ` <${(option.values ?? []).join("|")}>` : option.kind === "file" ? " <file>" : " <value>";
  return `.TP\n.B \\-\\-${esc(option.name)}${esc(arg)}\n${esc(option.description)}`;
}

function commandSection(command: CommandSpec, prefix = ""): string {
  const name = prefix ? `${prefix} ${command.name}` : command.name;
  const lines = [`.SS ${esc(name)}`, esc(command.description)];
  if (command.positional) {
    lines.push(".TP", `.B ${esc(command.positional.name)}`, `One of: ${esc(command.positional.values.join(", "))}.`);
  }
  for (const option of command.options) lines.push(optionLine(option));
  for (const sub of command.subcommands ?? []) lines.push(commandSection(sub, name));
  return lines.join("\n");
}

function page(title: string, nameLine: string, synopsis: string, body: string): string {
  return `.TH ${title} 1 "" "StreamPay" "User Commands"\n.SH NAME\n${nameLine}\n.SH SYNOPSIS\n${synopsis}\n.SH DESCRIPTION\n${body}\n.SH GLOBAL OPTIONS\n${GLOBAL_OPTIONS.map(optionLine).join("\n")}\n`;
}

export function manPages(): Map<string, string> {
  const commands = visibleCommands();
  const pages = new Map<string, string>();
  const overview = [
    "Headless StreamPay Soroban CLI.",
    ".SH COMMANDS",
    ...commands.map((command) => commandSection(command)),
  ].join("\n");
  pages.set(`${PROGRAM}.1`, page("STREAMPAY", `${PROGRAM} \\- headless StreamPay Soroban CLI`, `.B ${PROGRAM}\n[global options] <command> [options]`, overview));
  for (const command of commands) {
    const file = `${PROGRAM}-${command.name}.1`;
    const synopsis = `.B ${PROGRAM} ${esc(command.name)}${command.positional ? ` <${esc(command.positional.name)}>` : ""} [options]`;
    pages.set(file, page(`STREAMPAY-${command.name.toUpperCase()}`, `${PROGRAM} ${esc(command.name)} \\- ${esc(command.description)}`, synopsis, commandSection(command)));
  }
  return pages;
}
