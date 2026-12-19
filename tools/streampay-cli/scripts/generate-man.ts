import { mkdirSync, writeFileSync } from "node:fs";
import { manPages } from "../src/man.ts";

const dir = new URL("../man/", import.meta.url);
mkdirSync(dir, { recursive: true });
for (const [file, content] of manPages()) writeFileSync(new URL(file, dir), content);
console.log(`wrote ${manPages().size} man pages`);
