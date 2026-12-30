import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFeedPollingFetch } from "~/infrastructure/realtime/feedPolling";
import { polledObservedAt } from "~/infrastructure/realtime/polledResponse";
import { createSharedFeedFetch } from "~/infrastructure/realtime/sharedFeedCopies";
import { makeD1FeedCopies } from "~/infrastructure/storage/feedCopies";
import { createMemoryD1 } from "../helpers/memoryD1";

const feeds = ["trains", "buses"].map((name) => ({
  url: `https://sectors.test/${name}`,
  pollIntervalSeconds: 30,
  sharedCopies: true as const,
}));
const [trains] = feeds;

beforeEach(() => void vi.useFakeTimers({ now: Date.parse("2027-01-11T10:00:00Z") }));
afterEach(() => void vi.useRealTimers());

/** Worker instances with one database, and a host that answers each document once in five seconds. */
async function network() {
  const db = await createMemoryD1();
  const answeredAt = new Map<string, number>();
  const host = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (Date.now() - (answeredAt.get(url) ?? -Infinity) < 5_000)
      return new Response(null, { status: 429, headers: { "Retry-After": "5" } });
    answeredAt.set(url, Date.now());
    return new Response(`${url} at ${Date.now()}`);
  });
  const instance = () =>
    createFeedPollingFetch(feeds, {
      fetch: createSharedFeedFetch(feeds, {
        fetch: host as typeof globalThis.fetch,
        copies: async () => makeD1FeedCopies(db, "sectors"),
      }),
      memory: new Map(),
      edgeCache: null,
    });
  return { host, instance, answeredAt };
}

/** Steps the clock until a read ends, since hashing and the database take real time. */
async function settled<T>(read: Promise<T>): Promise<T> {
  let done: { readonly value: T } | undefined;
  void read.then((value) => (done = { value }));
  await vi.waitFor(() => expect(done).toBeDefined(), { interval: 20, timeout: 4_000 });
  return done!.value;
}

it("gives instances that read at the same moment every document, from one answer each", async () => {
  const { host, instance, answeredAt } = await network();
  const readAll = (fetch: typeof globalThis.fetch) =>
    Promise.all(feeds.map(async ({ url }) => (await fetch(url)).text()));
  const boards = await settled(Promise.all([instance(), instance(), instance()].map(readAll)));
  const answers = feeds.map(({ url }) => `${url} at ${answeredAt.get(url)}`);
  expect(boards).toEqual([answers, answers, answers]);

  // A later instance uses the copy, at its true age, until the feed is due again.
  const [readAt, asked] = [answeredAt.get(trains!.url)!, host.mock.calls.length];
  vi.advanceTimersByTime(20_000);
  const copy = await settled(instance()(trains!.url));
  expect(polledObservedAt(copy)! - readAt).toBeLessThan(1_000);
  expect(host).toHaveBeenCalledTimes(asked);
  vi.advanceTimersByTime(12_000);
  await settled(instance()(trains!.url));
  expect(answeredAt.get(trains!.url)).toBeGreaterThan(readAt);
});

it("passes on a refusal no other instance explains, with the wait that is left", async () => {
  const { host, instance } = await network();
  await host(trains!.url);
  const refusal = await settled(instance()(trains!.url));
  expect([refusal.status, refusal.headers.get("Retry-After")]).toEqual([429, "3"]);
});
