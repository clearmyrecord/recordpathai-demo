import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { randomUUID } from "node:crypto";

const server = await readFile(new URL("../server.js", import.meta.url), "utf8");
const match = server.match(/function ledgerId\(\)\s*\{([\s\S]*?)\n\}/);
assert.ok(match, "ledgerId generator exists");
const ledgerId = runInNewContext(`(() => { ${match[1]} })()`, { randomUUID });
assert.match(ledgerId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  "ledger IDs must satisfy the PostgreSQL UUID column contract");
