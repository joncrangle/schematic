import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

const accountId = "0123456789abcdef0123456789abcdef";
const token = "fictional-token";

const run = (CLOUDFLARE_ACCOUNT_ID: string, CLOUDFLARE_API_TOKEN: string) =>
  spawnSync(
    "bash",
    [
      "--norc",
      "-c",
      'set -euo pipefail; . scripts/clean-cloudflare-secrets.sh; bash --norc -c \'printf "%s|%s" "$CLOUDFLARE_ACCOUNT_ID" "$CLOUDFLARE_API_TOKEN"\'',
    ],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN },
    },
  );

it.each([
  ["a malformed account ID", "not-an-account", token, "length 14 after trimming"],
  ["a blank token", accountId, " \n", "Missing CLOUDFLARE_API_TOKEN"],
])("fails on %s without printing it", (_, id, key, message) => {
  const result = run(id, key);
  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(message);
  expect(result.stderr).not.toContain(id);
});
