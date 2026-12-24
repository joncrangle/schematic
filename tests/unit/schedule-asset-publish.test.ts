import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deployMessage } from "../../scripts/deploy-message";
import {
  COMMIT_SUBJECT,
  publishScheduleRefresh,
  type CommandRunner,
} from "../../scripts/publish-schedule-refresh";

const CONFIG = `{
  // comments are allowed
  "ratelimits": [{ "name": "LIMITER" }],
  "triggers": { "crons": ["* * * * *"] },
}`;
const CATALOG = "src/generated/gtfs-schedules.json";
const STATION_DATA = "src/agencies/xx/region/feed-applied/schematic.json";

let dir: string;
let checkout: string;
let env: NodeJS.ProcessEnv;

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
};
const write = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const main = (remote: string) => git(join(dir, remote), "rev-parse", "main");

const isolatedEnv = (home: string) => ({
  PATH: process.env.PATH,
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
});

// Built once and copied, since every case needs the same three repositories.
let template: string;
beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "schedule-publish-template-"));
  env = isolatedEnv(template);
  const seed = join(template, "seed");
  mkdirSync(seed);
  git(seed, "init", "--quiet", "--initial-branch=main");
  write(seed, CATALOG, "{}\n");
  write(seed, ".gitignore", "wrangler.jsonc\n");
  write(seed, "wrangler.sample.jsonc", CONFIG);
  write(seed, "src/app.ts", "export {};\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "initial");
  git(template, "clone", "--quiet", "--bare", "seed", "github.git");
  git(template, "clone", "--quiet", "--bare", "seed", "forgejo.git");
  // Shallow, as the workflow checks out.
  const origin = pathToFileURL(join(template, "forgejo.git")).href;
  git(template, "clone", "--quiet", "--depth=1", origin, "work");
});
afterAll(() => rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "schedule-publish-test-"));
  env = isolatedEnv(dir);
  cpSync(template, dir, { recursive: true });
  checkout = join(dir, "work");
  write(checkout, "wrangler.jsonc", CONFIG);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function publish(
  options: {
    live?: (parent: string) => string;
    failing?: string;
    extraEnv?: NodeJS.ProcessEnv;
    liveMarker?: string;
    etags?: Readonly<Record<string, string>>;
  } = {},
) {
  const parent = git(checkout, "rev-parse", "HEAD");
  const commands: { line: string; env: NodeJS.ProcessEnv }[] = [];
  const messages: string[] = [];
  const run: CommandRunner = (command, { env: commandEnv }) => {
    const line = command.join(" ");
    commands.push({ line, env: commandEnv });
    return {
      status: line === options.failing ? 1 : 0,
      stdout: line.includes("deployments list")
        ? (options.live?.(parent) ?? deployments(parent))
        : line.includes("versions view")
          ? JSON.stringify({ resources: { script: { etag: options.etags?.[command[4]!] } } })
          : "",
    };
  };
  const record = (message: string) => void messages.push(message);
  const status = publishScheduleRefresh({
    root: checkout,
    github: join(dir, "github.git"),
    forgejo: join(dir, "forgejo.git"),
    env: { ...env, ...options.extraEnv },
    stationDataPaths: [STATION_DATA],
    ...(options.liveMarker ? { liveMarker: options.liveMarker } : {}),
    run,
    log: { log: record, warn: record, error: record },
  });
  const deployed = commands.some(({ line }) => line === "bun run deploy");
  return { status, parent, commands, deployed, output: messages.join("\n") };
}

const deployments = (message: string, versions = 1) =>
  JSON.stringify([
    { created_on: "2026-01-01T00:00:00Z", versions: [{}], annotations: {} },
    {
      created_on: "2026-02-01T00:00:00Z",
      versions: Array.from({ length: versions }, () => ({})),
      annotations: { "workers/message": message },
    },
  ]);
const regenerate = (value = true) => write(checkout, CATALOG, `{"new":${value}}\n`);

it("ships the assets to both mains and deploys on top of the live commit", () => {
  regenerate();
  write(checkout, "public/generated/gtfs-schedules/sample/pack.json", "{}");
  const result = publish({
    extraEnv: { CLOUDFLARE_API_TOKEN: "cf", GIT_SSH_COMMAND: "ssh", GITHUB_TOKEN: "job" },
  });

  expect(result.status).toBe(0);
  const commit = git(checkout, "rev-parse", "HEAD");
  expect([main("github.git"), main("forgejo.git")]).toEqual([commit, commit]);
  expect(git(checkout, "log", "-1", "--format=%s")).toBe(COMMIT_SUBJECT);
  expect(git(checkout, "status", "--porcelain")).toBe("");
  expect(result.deployed).toBe(true);
  for (const { line, env: seen } of result.commands) {
    const cloudflare = line.includes("wrangler deployments") || line === "bun run deploy";
    expect(seen.CLOUDFLARE_API_TOKEN, line).toBe(cloudflare ? "cf" : undefined);
    expect([seen.GIT_SSH_COMMAND, seen.GITHUB_TOKEN], line).toEqual([undefined, undefined]);
  }
});

it("looks past a secret change only while the live script is the deployed one", () => {
  const live = (trigger: string) => (parent: string) =>
    JSON.stringify([
      {
        created_on: "2026-01-01T00:00:00Z",
        versions: [{ version_id: "deployed" }],
        annotations: { "workers/message": parent, "workers/triggered_by": "deployment" },
      },
      {
        created_on: "2026-02-01T00:00:00Z",
        versions: [{ version_id: "live" }],
        annotations: { "workers/triggered_by": trigger },
      },
    ]);
  const etags = (deployed: string) => ({ live: "same", deployed });

  regenerate();
  expect(publish({ live: live("secret"), etags: etags("same") })).toMatchObject({
    status: 0,
    deployed: true,
  });
  regenerate(false);
  expect(publish({ live: live("secret"), etags: etags("other") }).deployed).toBe(false);
  regenerate();
  expect(publish({ live: live("rollback"), etags: etags("same") }).deployed).toBe(false);
});

it("pushes without deploying, and fails, when the live deployment records another commit", () => {
  const live = () => deployments("0123abc");

  regenerate();
  const result = publish({ live });

  expect(result.status).toBe(1);
  expect(main("github.git")).toBe(git(checkout, "rev-parse", "HEAD"));
  expect(result.deployed).toBe(false);
  expect(result.output).toContain(result.parent);
});

describe("marks production as running HEAD only when it does", () => {
  const marker = () => join(dir, "live-commit");
  const marked = () => (existsSync(marker()) ? readFileSync(marker(), "utf8").trim() : undefined);

  it("with nothing to publish, when production runs HEAD", () => {
    const live = (head: string) => deployments(head);

    const result = publish({ liveMarker: marker(), live });

    expect(result.status).toBe(0);
    expect(marked()).toBe(result.parent);
  });

  it.each([["runs a commit main does not hold", () => deployments("0123abc"), false]])(
    "with nothing to publish, when production %s",
    (_case, live, expected) => {
      const result = publish({ liveMarker: marker(), live });

      expect(result.status).toBe(expected ? 0 : 1);
      expect(marked()).toBe(expected ? result.parent : undefined);
    },
  );
});

it("does nothing when no asset changed", () => {
  const result = publish();

  expect(result).toMatchObject({ status: 0, commands: [] });
  expect(main("github.git")).toBe(result.parent);
});

describe("refuses to publish", () => {
  it.each([
    ["an untracked file", () => write(checkout, "notes.txt", "scratch"), {}],
    ["a failing deploy check", () => {}, { failing: "bun run deploy:check" }],
  ])("after %s", (_case, arrange, options) => {
    regenerate();
    arrange();
    const before = [main("github.git"), main("forgejo.git")];
    const result = publish(options);

    expect(result.status).toBe(1);
    expect([main("github.git"), main("forgejo.git")]).toEqual(before);
    expect(result.deployed).toBe(false);
  });
});

it("does not deploy when github.git rejects the push", () => {
  const hook = join(dir, "github.git", "hooks/pre-receive");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  regenerate();
  const result = publish();

  expect(result.status).toBe(1);
  expect(main("github.git") !== result.parent).toBe(false);
  expect(main("forgejo.git")).toBe(result.parent);
  expect(result.deployed).toBe(false);
});

it("marks a deploy that can hold uncommitted code", () => {
  const head = git(checkout, "rev-parse", "HEAD");
  write(checkout, "notes.txt", "never bundled");
  expect(deployMessage(checkout)).toBe(head);
  write(checkout, "src/new.ts", "export {};\n");
  expect(deployMessage(checkout)).toBe(`${head}-dirty`);
});
