import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { completionScript } from "../src/completion.ts";
import { manPages } from "../src/man.ts";
import { COMPLETION_SHELLS, GLOBAL_OPTIONS, allOptions, visibleCommands } from "../src/registry.ts";

const manDir = new URL("../man/", import.meta.url);

test("checked-in man pages match the registry generator byte for byte (drift guard)", () => {
  for (const [file, content] of manPages()) {
    const url = new URL(file, manDir);
    assert.ok(existsSync(url), `missing man/${file}; run npm run man`);
    assert.equal(readFileSync(url, "utf8"), content, `man/${file} drifted; run npm run man`);
  }
  const main = manPages().get("streampay.1")!.replace(/\\-/g, "-");
  for (const command of visibleCommands()) assert.ok(main.includes(command.name), `man page missing ${command.name}`);
  for (const option of [...GLOBAL_OPTIONS, ...allOptions()]) assert.ok(main.includes(option.name), `man page missing --${option.name}`);
  assert.doesNotMatch(main, /\b20\d\d-\d\d-\d\d\b/, "man pages must not embed timestamps");
});

test("man pages render with groff without warnings where available", (t) => {
  if (spawnSync("groff", ["--version"], { encoding: "utf8" }).error) return t.skip("groff not installed");
  for (const [file, content] of manPages()) {
    const result = spawnSync("groff", ["-man", "-Tutf8", "-ww"], { input: content, encoding: "utf8" });
    assert.equal(result.status, 0, `${file}: ${result.stderr}`);
    assert.equal(result.stderr, "", `${file} groff warnings`);
  }
});

test("generated completion scripts pass shell syntax checks where available", (t) => {
  const checks: Record<string, [string, string[]]> = {
    bash: ["bash", ["-n"]],
    zsh: ["zsh", ["-n"]],
    fish: ["fish", ["--no-execute"]],
    powershell: ["pwsh", ["-NoProfile", "-Command", "-"]],
  };
  let ran = 0;
  for (const shell of COMPLETION_SHELLS) {
    const [bin, args] = checks[shell]!;
    if (spawnSync(bin, ["--version"], { encoding: "utf8" }).error) continue; // documented skip
    const result = spawnSync(bin, args, { input: completionScript(shell), encoding: "utf8" });
    assert.equal(result.status, 0, `${shell} syntax: ${result.stderr}`);
    ran += 1;
  }
  if (!ran) t.skip("no shells installed");
});
