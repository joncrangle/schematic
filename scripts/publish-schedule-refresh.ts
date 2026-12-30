#!/usr/bin/env bun
/**
 * Commits regenerated schedule assets to `main` on both remotes and deploys them,
 * only when doing so ships nothing but those assets on top of what is live.
 *
 * Usage:
 *   bun scripts/publish-schedule-refresh.ts --github=<push url> --forgejo=<push url> [--live-marker=<path>]
 *
 * Git reaches GitHub through GIT_SSH_COMMAND, and Forgejo with PUSH_TOKEN_FORGEJO.
 * The production wrangler.jsonc must be at the repository root.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { allProviders } from "~/agencies";
import { agencyStoragePath } from "~/domain/agencyStoragePath";
import { parseWranglerConfig } from "./check-deploy-readiness";
import { writesManifestIndexes } from "./lib/manifest-indexes";
import { appliesStationDataOnRefresh, STATION_DATA_CATALOG } from "./lib/station-data-refresh";

export const COMMIT_SUBJECT = "chore(schedules): refresh generated schedule assets";

/** Everything the job may change; directories end in a slash. */
const GENERATED_PATHS = [
  "src/generated/gtfs-schedules.json",
  "src/generated/alert-identities.json",
  "src/generated/route-ids.json",
  "src/generated/line-names.json",
  "src/generated/route-names.json",
  STATION_DATA_CATALOG,
  "public/generated/gtfs-schedules/",
  "public/generated/alert-identities/",
];

/** Agency files the job regenerates: every station index, and manifests holding seed-written indexes. */
export function stationDataPaths(providers = allProviders()): string[] {
  return providers.filter(appliesStationDataOnRefresh).flatMap((provider) => {
    const directory = `src/agencies/${agencyStoragePath(provider.manifest)}`;
    return [
      `${directory}/schematic.json`,
      ...(writesManifestIndexes(provider) ? [`${directory}/manifest.json`] : []),
    ];
  });
}

const isInterchangeArtifact = (path: string) =>
  path.startsWith("src/agencies/") && path.endsWith("/interchanges.jsonc");

const VERIFICATION = [
  "deploy:check",
  "test",
  "build",
  "check:worker-functions",
  "check:worker-startup",
];

const CLOUDFLARE_CREDENTIALS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];
/** Forgejo also puts its job token into every step's environment. */
const PUSH_CREDENTIALS = [
  "GIT_SSH_COMMAND",
  "PUSH_TOKEN_FORGEJO",
  "FORGEJO_TOKEN",
  "GITHUB_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
];

export type CommandRunner = (
  command: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; capture: boolean },
) => { status: number | null; stdout: string };

export interface PublishOptions {
  readonly root: string;
  readonly github: string;
  readonly forgejo: string;
  readonly env: NodeJS.ProcessEnv;
  /** Runs everything but git; injected in tests. */
  readonly run?: CommandRunner;
  readonly log?: Pick<Console, "log" | "warn" | "error">;
  /** Station data files the job may commit; defaults to the registered agencies'. */
  readonly stationDataPaths?: readonly string[];
  /** Receives HEAD once production is known to run it, so D1 may follow. */
  readonly liveMarker?: string;
}

const spawn: CommandRunner = ([command, ...args], { cwd, env, capture }) => {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });
  return { status: result.status, stdout: result.stdout ?? "" };
};

const without = (env: NodeJS.ProcessEnv, names: readonly string[]) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));

/** Names the sample config declares that the deploy config lacks, which a deploy would drop. */
export function missingWorkerSettings(deploy: string, sample: string): string[] {
  const settings = (source: string) => {
    const config = parseWranglerConfig(source) as {
      d1_databases?: { binding?: string }[];
      ratelimits?: { name?: string }[];
      assets?: { binding?: string };
      triggers?: { crons?: string[] };
      compatibility_flags?: string[];
    };
    return [
      ...(config.d1_databases ?? []).map((entry) => `D1 binding ${entry.binding}`),
      ...(config.ratelimits ?? []).map((entry) => `rate limit ${entry.name}`),
      ...(config.assets?.binding ? [`assets binding ${config.assets.binding}`] : []),
      ...(config.triggers?.crons ?? []).map((cron) => `cron "${cron}"`),
      ...(config.compatibility_flags ?? []).map((flag) => `compatibility flag ${flag}`),
    ];
  };
  const present = new Set(settings(deploy));
  return settings(sample).filter((setting) => !present.has(setting));
}

export interface LiveDeployment {
  /** Commit the newest `bun run deploy` recorded. */
  readonly message: string;
  /** The version serving traffic, when secret changes followed that deploy, and the deployed one. */
  readonly secretChange?: { readonly live: string; readonly deployed: string };
}

/**
 * The live deployment and its message, unless traffic is split or the list is unreadable.
 * Changing a secret deploys a new version with no message, so those are looked past; any
 * other deployment without one is unknown code.
 */
export function liveDeployment(json: string): LiveDeployment | undefined {
  try {
    const deployments = JSON.parse(json) as {
      created_on: string;
      versions: { version_id: string }[];
      annotations?: Record<string, string>;
    }[];
    const newestFirst = [...deployments].sort(
      (a, b) => Date.parse(b.created_on) - Date.parse(a.created_on),
    );
    for (const { versions, annotations } of newestFirst) {
      if (versions.length !== 1) return undefined;
      const message = annotations?.["workers/message"];
      const live = newestFirst[0]!.versions[0]!.version_id;
      const deployed = versions[0]!.version_id;
      if (message)
        return { message, ...(live === deployed ? {} : { secretChange: { live, deployed } }) };
      if (annotations?.["workers/triggered_by"] !== "secret") return undefined;
    }
  } catch {
    // Reported by the caller as no readable commit.
  }
  return undefined;
}

/** The fingerprint of a version's script, which a secret change leaves as it was. */
export function versionScriptEtag(json: string): string | undefined {
  try {
    const etag = (JSON.parse(json) as { resources?: { script?: { etag?: unknown } } }).resources
      ?.script?.etag;
    return typeof etag === "string" && etag ? etag : undefined;
  } catch {
    return undefined;
  }
}

/** Returns the exit code. Every refusal leaves both remotes and production as they were. */
export function publishScheduleRefresh(options: PublishOptions): number {
  const { root, github, forgejo, env } = options;
  const run = options.run ?? spawn;
  const log = options.log ?? console;
  const token = env.PUSH_TOKEN_FORGEJO;
  const gitEnv: NodeJS.ProcessEnv = {
    ...without(env, ["GIT_TRACE", "GIT_TRACE_CURL", "GIT_CURL_VERBOSE"]),
    GIT_TERMINAL_PROMPT: "0",
    // Passed through the environment so the token never reaches argv or a config file.
    ...(token
      ? {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `http.${forgejo}.extraheader`,
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        }
      : {}),
  };
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8" });
    if (result.stderr) process.stderr.write(result.stderr);
    return { ok: result.status === 0, stdout: result.stdout ?? "" };
  };
  const changes = (): string[] | undefined => {
    const status = git("status", "--porcelain", "-z", "--no-renames", "--untracked-files=all");
    return status.ok
      ? status.stdout
          .split("\0")
          .filter(Boolean)
          .map((entry) => entry.slice(3))
      : undefined;
  };
  const allowed = [...GENERATED_PATHS, ...(options.stationDataPaths ?? stationDataPaths())];
  const generated = (path: string) =>
    isInterchangeArtifact(path) ||
    allowed.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
  /** True when the tree holds changes, all of them generated assets. */
  const onlyGeneratedChanges = (): boolean | undefined => {
    const paths = changes();
    if (!paths) return (log.error("Cannot read git status"), undefined);
    const outside = paths.filter((path) => !generated(path));
    if (outside.length) {
      log.error(`Refusing to publish; files outside the generated assets changed: ${outside}`);
      return undefined;
    }
    return paths.length > 0;
  };

  const cloudflare = without(env, PUSH_CREDENTIALS);
  const liveCommit = () => {
    const list = run(["bunx", "wrangler", "deployments", "list", "--json"], {
      cwd: root,
      env: cloudflare,
      capture: true,
    });
    const live = list.status === 0 ? liveDeployment(list.stdout) : undefined;
    if (!live?.secretChange) return live?.message;
    const [current, deployed] = [live.secretChange.live, live.secretChange.deployed].map((id) => {
      const view = run(["bunx", "wrangler", "versions", "view", id, "--json"], {
        cwd: root,
        env: cloudflare,
        capture: true,
      });
      return view.status === 0 ? versionScriptEtag(view.stdout) : undefined;
    });
    if (!current || current !== deployed) {
      log.error("A secret changed after the last deploy, and the live code can't be confirmed.");
      return undefined;
    }
    log.log(`A secret changed after ${live.message} was deployed; the live code is the same.`);
    return live.message;
  };
  /** Subjects of the commits production lacks; the checkout is shallow, so it deepens first. */
  const undeployedSubjects = (live: string, head: string) => {
    if (!/^[0-9a-f]{7,40}$/.test(live)) return undefined;
    if (!git("cat-file", "-e", `${live}^{commit}`).ok)
      git("fetch", "--quiet", "--deepen=200", forgejo, "refs/heads/main");
    const log = git("log", "--format=%s", `${live}..${head}`);
    return log.ok ? log.stdout.split("\n").filter(Boolean) : undefined;
  };
  const markLive = (commit: string) => {
    if (options.liveMarker) writeFileSync(options.liveMarker, `${commit}\n`);
  };

  const changed = onlyGeneratedChanges();
  if (changed === undefined) return 1;
  if (!changed) {
    log.log("Generated schedule assets are current; nothing to publish.");
    if (options.liveMarker) {
      const head = git("rev-parse", "HEAD").stdout.trim();
      const live = liveCommit();
      if (live === head) markLive(head);
      else {
        // Fails while generated assets this job committed wait for a deploy;
        // an ordinary merge not yet deployed only warns, so idle runs stay green.
        const undeployed = live ? undeployedSubjects(live, head) : undefined;
        const message = `PRODUCTION BEHIND MAIN. Production does not run ${head}; deploy it by hand with \`bun run deploy\`. D1 waits for that deploy.`;
        if (!undeployed || undeployed.includes(COMMIT_SUBJECT)) {
          log.error(message);
          return 1;
        }
        log.warn(message);
      }
    }
    return 0;
  }

  const missing = missingWorkerSettings(
    readFileSync(join(root, "wrangler.jsonc"), "utf8"),
    readFileSync(join(root, "wrangler.sample.jsonc"), "utf8"),
  );
  if (missing.length) {
    log.error(
      `Refusing to publish; DEPLOY_WRANGLER_CONFIG lacks what wrangler.sample.jsonc declares: ${missing.join(", ")}`,
    );
    return 1;
  }

  // Tests and the build get no credentials. A slow runner must not fail a test by its clock.
  const bare = {
    ...without(env, [...PUSH_CREDENTIALS, ...CLOUDFLARE_CREDENTIALS]),
    TEST_TIMEOUT_MS: "60000",
  };
  for (const script of VERIFICATION)
    if (run(["bun", "run", script], { cwd: root, env: bare, capture: false }).status !== 0) {
      log.error(`Refusing to publish; \`bun run ${script}\` failed.`);
      return 1;
    }
  if (onlyGeneratedChanges() !== true) return 1;

  const parent = git("rev-parse", "HEAD").stdout.trim();
  const heads = [github, forgejo].map(
    (url) => git("ls-remote", "--exit-code", url, "refs/heads/main").stdout.split("\t")[0],
  );
  if (heads.some((head) => head !== parent)) {
    log.error(
      `Not publishing; main moved or a remote cannot be read. Checked out ${parent}, GitHub main ${heads[0] || "unreadable"}, Forgejo main ${heads[1] || "unreadable"}. The next run retries.`,
    );
    return 1;
  }

  const committed =
    git("add", "--all", "--", ...(changes() ?? []).filter(generated)).ok &&
    git(
      "-c",
      "user.name=schematic-schedule-refresh",
      "-c",
      "user.email=schedule-refresh@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      COMMIT_SUBJECT,
    ).ok;
  if (!committed) return (log.error("Cannot commit the generated assets"), 1);
  const commit = git("rev-parse", "HEAD").stdout.trim();

  // Never forced: a rejected push means main moved.
  if (!git("push", github, "HEAD:refs/heads/main").ok) {
    log.error("GitHub rejected the push; nothing was published or deployed. The next run retries.");
    return 1;
  }
  if (!git("push", forgejo, "HEAD:refs/heads/main").ok) {
    log.error(
      `FORGEJO PUSH FAILED. GitHub main is at ${commit}, Forgejo main is not. Push that commit to Forgejo by hand; later runs publish nothing until both match. Nothing was deployed.`,
    );
    return 1;
  }
  log.log(`Pushed ${commit} to main on GitHub and Forgejo.`);

  const live = liveCommit();
  if (live !== parent) {
    log.error(
      `DEPLOY SKIPPED. ${commit} is on main but not deployed: the live deployment records ${live || "no readable commit"}, not its parent ${parent}. Deploy by hand with \`bun run deploy\`.`,
    );
    return 1;
  }
  if (run(["bun", "run", "deploy"], { cwd: root, env: cloudflare, capture: false }).status !== 0) {
    log.error(
      `DEPLOY FAILED. ${commit} is on main but may not be deployed; check it and run \`bun run deploy\` by hand.`,
    );
    return 1;
  }
  log.log(`Deployed ${commit}.`);
  markLive(commit);
  return 0;
}

if (import.meta.main) {
  const flags = new Map(
    process.argv.slice(2).map((arg) => {
      const [name, ...value] = arg.split("=");
      return [name, value.join("=")];
    }),
  );
  const github = flags.get("--github");
  const forgejo = flags.get("--forgejo");
  const liveMarker = flags.get("--live-marker");
  if (!github || !forgejo || flags.size !== (liveMarker ? 3 : 2)) {
    console.error(
      "Usage: bun scripts/publish-schedule-refresh.ts --github=<push url> --forgejo=<push url> [--live-marker=<path>]",
    );
    process.exitCode = 1;
  } else
    process.exitCode = publishScheduleRefresh({
      root: resolve(import.meta.dirname, ".."),
      github,
      forgejo,
      env: process.env,
      ...(liveMarker ? { liveMarker: resolve(liveMarker) } : {}),
    });
}
