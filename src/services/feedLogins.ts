import type { AgencyProvider } from "~/agencies/types";
import { getFeedSecret } from "~/infrastructure/env/ServerEnv";
import { createTokenLoginFetch } from "~/infrastructure/realtime/tokenLogin";
import { makeD1FeedLogins, type FeedLoginStore } from "~/infrastructure/storage/feedLogins";
import { accountRequestQueries } from "~/infrastructure/storage/requestQueryBudget";
import {
  resolveRuntimeBinding,
  TRANSIT_BINDING_NAME,
} from "~/infrastructure/storage/RuntimeBindings";

const runtimeLogins = async (): Promise<FeedLoginStore> =>
  makeD1FeedLogins(accountRequestQueries(await resolveRuntimeBinding(TRANSIT_BINDING_NAME)));

/** A provider's upstream fetch, logging in for the feeds that need a temporary token. */
export function withFeedLogins(
  provider: Pick<AgencyProvider, "realtime" | "alerts" | "staticTopology">,
  fetch: typeof globalThis.fetch,
  logins: () => Promise<FeedLoginStore> = runtimeLogins,
): typeof globalThis.fetch {
  return createTokenLoginFetch(
    [
      ...(provider.realtime?.feeds ?? []),
      ...(provider.alerts ?? []),
      ...(provider.staticTopology.feeds ?? []),
    ],
    { fetch, getSecret: getFeedSecret, logins },
  );
}
