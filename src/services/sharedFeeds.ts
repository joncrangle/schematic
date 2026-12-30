import type { AgencyProvider } from "~/agencies/types";
import { createSharedFeedFetch } from "~/infrastructure/realtime/sharedFeedCopies";
import { makeD1FeedCopies } from "~/infrastructure/storage/feedCopies";
import { accountRequestQueries } from "~/infrastructure/storage/requestQueryBudget";
import {
  resolveRuntimeBinding,
  TRANSIT_BINDING_NAME,
} from "~/infrastructure/storage/RuntimeBindings";

/** A provider's upstream fetch, sharing one read between instances for the feeds that ask for it. */
export function withSharedFeeds(
  provider: Pick<AgencyProvider, "realtime" | "manifest">,
  fetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  return createSharedFeedFetch(provider.realtime?.feeds ?? [], {
    fetch,
    copies: async () =>
      makeD1FeedCopies(
        accountRequestQueries(await resolveRuntimeBinding(TRANSIT_BINDING_NAME)),
        provider.manifest.id,
      ),
  });
}
