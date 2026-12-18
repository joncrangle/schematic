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

it("exports clean secrets unchanged and silently", () => {
  expect(run(accountId, token)).toMatchObject({
    status: 0,
    stdout: `${accountId}|${token}`,
    stderr: "",
  });
});

it("strips whitespace and quotes and names the secrets it trimmed", () => {
  const result = run(` "${accountId}"\r\n`, `'${token}'\n`);
  expect(result).toMatchObject({ status: 0, stdout: `${accountId}|${token}` });
  expect(result.stderr).toContain("CLOUDFLARE_ACCOUNT_ID had");
  expect(result.stderr).toContain("CLOUDFLARE_API_TOKEN had");
  expect(result.stderr).not.toContain(accountId);
  expect(result.stderr).not.toContain(token);
});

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
