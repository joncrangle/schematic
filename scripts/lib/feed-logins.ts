import { resolve } from "node:path";
import type { FeedAuth } from "~/agencies/types";
import { getFeedSecret } from "~/infrastructure/env/ServerEnv";
import { createTokenLoginFetch } from "~/infrastructure/realtime/tokenLogin";
import { makeD1FeedLogins, type FeedLoginStore } from "~/infrastructure/storage/feedLogins";
import {
  createBunSqliteBinding,
  TRANSIT_BINDING_NAME,
  type D1DatabaseBinding,
  type D1PreparedStatement,
} from "~/infrastructure/storage/RuntimeBindings";
import {
  renderSeedStatement,
  runWrangler,
  type RemoteSeedCommandRunner,
} from "./remote-seed-store";

/** The deployed database, so refresh jobs use the app's own login instead of spending another. */
export function remoteFeedLogins(
  configPath: string | undefined,
  run: RemoteSeedCommandRunner = runWrangler,
): () => Promise<FeedLoginStore> {
  const query = async (sql: string): Promise<Record<string, unknown>[]> => {
    const output = JSON.parse(
      await run([
        "bunx",
        "wrangler",
        "d1",
        "execute",
        TRANSIT_BINDING_NAME,
        "--remote",
        "--yes",
        ...(configPath ? ["--config", configPath] : []),
        "--json",
        "--command",
        sql,
      ]),
    ) as { success: boolean; results: Record<string, unknown>[] }[];
    if (!Array.isArray(output) || output.some(({ success }) => !success))
      throw new Error("Feed login query failed");
    return output.flatMap(({ results }) => results);
  };
  const prepare = (sql: string, values: readonly unknown[] = []): D1PreparedStatement => {
    const rows = () => query(renderSeedStatement({ sql, values: values as (string | number)[] }));
    return {
      bind: (...bound) => prepare(sql, bound),
      first: async <T>() => ((await rows())[0] ?? null) as T | null,
      all: async <T>() => ({ results: (await rows()) as T[], success: true }),
      run: async () => {
        await rows();
        return { success: true };
      },
    };
  };
  const store = makeD1FeedLogins({
    prepare: (sql) => prepare(sql),
    exec: query,
    batch: () => Promise.reject(new Error("Feed logins write one statement at a time")),
  } satisfies D1DatabaseBinding);
  return async () => store;
}

let elected: (() => Promise<FeedLoginStore>) | undefined;

/** Every later download logs in through this store instead of the local database. */
export function useFeedLogins(logins: () => Promise<FeedLoginStore>): void {
  elected = logins;
}

let local: Promise<FeedLoginStore> | undefined;
const chosen = () =>
  elected?.() ??
  (local ??= createBunSqliteBinding(resolve(process.env.DATA_DIR ?? "data", "transit.db")).then(
    makeD1FeedLogins,
  ));

/** `fetch` for a script's feeds, logging in for those that need a temporary token. */
export function feedLoginFetch(
  feeds: readonly { readonly url: string; readonly auth?: FeedAuth | undefined }[],
  fetch: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  return createTokenLoginFetch(feeds, { fetch, getSecret: getFeedSecret, logins: chosen });
}
