#!/usr/bin/env bun
import { resolve } from "node:path";
import { migrateTopologyTables } from "./lib/migrate-topology-tables";

const USAGE =
  "Usage: bun scripts/migrate-topology-tables.ts --config=<path> [--to=without-rowid|rowid] [--max-writes=<n>] [--apply]";

const flags = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const [, name, value] = /^--(config|to|max-writes|apply)(?:=(.+))?$/.exec(arg) ?? [];
  if (!name || flags.has(name) || (name === "apply") !== (value === undefined))
    throw new Error(USAGE);
  flags.set(name, value ?? "");
}
const config = flags.get("config");
const to = flags.get("to") ?? "without-rowid";
const maxWrites = flags.get("max-writes");
if (
  !config ||
  (to !== "without-rowid" && to !== "rowid") ||
  (maxWrites !== undefined && !/^\d+$/.test(maxWrites))
)
  throw new Error(USAGE);

const result = await migrateTopologyTables({
  configPath: resolve(config),
  to,
  apply: flags.has("apply"),
  maxWrites: maxWrites === undefined ? undefined : Number(maxWrites),
  log: console.log,
});
console.log(
  result.outcome === "planned" ? "Nothing written; add --apply to migrate" : result.outcome,
);
