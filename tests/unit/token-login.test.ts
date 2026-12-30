import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { FeedAuth } from "~/agencies/types";
import { createTokenLoginFetch } from "~/infrastructure/realtime/tokenLogin";
import { makeD1FeedLogins } from "~/infrastructure/storage/feedLogins";
import {
  createSyncSqliteBinding,
  type SqliteDatabaseLike,
} from "~/infrastructure/storage/RuntimeBindings";

const FEED = "https://feeds.example.test/api/trips";
const ALERTS = "https://feeds.example.test/api/alerts";
const LOGIN = "https://feeds.example.test/api/login";
const auth: FeedAuth = {
  type: "token_login",
  loginUrl: LOGIN,
  usernameSecretName: "FEED_EXAMPLE_USERNAME",
  secretName: "FEED_EXAMPLE_PASSWORD",
  responseTokenField: "UserToken",
  tokenField: "token",
  maxLoginsPerDay: 3,
};
const secrets: Record<string, string> = {
  FEED_EXAMPLE_USERNAME: "rider",
  FEED_EXAMPLE_PASSWORD: "hunter2",
};
const MINUTE = 60_000;
const DAY = 86_400_000;

/** One operator and one database, read by as many isolates as a test asks for. */
function setUp({ loginWorks = true, maxLoginsPerDay = 3 } = {}) {
  const login = { ...auth, maxLoginsPerDay };
  const db = new DatabaseSync(":memory:");
  const store = makeD1FeedLogins(createSyncSqliteBinding(db as unknown as SqliteDatabaseLike));
  const state = {
    now: 1_800_000_000_000,
    loginWorks,
    valid: "",
    logins: 0,
    urls: [] as string[],
    loginTimes: [] as number[],
    refusing: "",
    /** The host refuses everything, and forgets every token given out before it recovers. */
    refusesAll: false,
    /** While it does, it calls every token invalid. */
    callsInvalid: false,
  };
  const operator = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    state.urls.push(url);
    const form = init?.body as FormData;
    if (url === LOGIN) {
      state.logins += 1;
      state.loginTimes.push(state.now);
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!state.loginWorks || form.get("password") !== "hunter2")
        return Response.json({ UserToken: "" });
      const token = `token-${state.logins}`;
      if (!state.refusesAll) state.valid = token;
      return Response.json({ UserToken: token });
    }
    if (state.refusesAll)
      return state.callsInvalid
        ? Response.json({ errorMessage: "Invalid token." }, { status: 500 })
        : new Response(null, { status: 403 });
    if (url === state.refusing) return new Response(null, { status: 403 });
    return form.get("token") === state.valid
      ? new Response("trips", { headers: { "Set-Cookie": "visitor=1" } })
      : Response.json({ errorMessage: "Invalid token." }, { status: 500 });
  }) as typeof fetch;
  const isolate = () =>
    createTokenLoginFetch(
      [FEED, ALERTS].map((url) => ({ url, auth: login })),
      {
        fetch: operator,
        getSecret: (name) => secrets[name],
        logins: async () => store,
        now: () => state.now,
        wait: () => new Promise((resolve) => setTimeout(resolve, 1)),
      },
    );
  return { state, isolate, db };
}

describe("createTokenLoginFetch", () => {
  it("logs in once for every isolate and stores the token sealed", async () => {
    const { state, isolate, db } = setUp();
    const replies = await Promise.all(Array.from({ length: 5 }, () => isolate()(FEED)));
    expect(await Promise.all(replies.map((reply) => reply.text()))).toEqual(
      Array.from({ length: 5 }, () => "trips"),
    );
    expect(state.logins).toBe(1);
    // A shared poll can't keep a reply that sets a cookie.
    expect(replies.every((reply) => !reply.headers.has("Set-Cookie"))).toBe(true);
    expect(state.urls.filter((url) => url.includes(state.valid))).toEqual([]);
    expect(JSON.stringify(db.prepare("SELECT * FROM feed_logins").all())).not.toContain(
      state.valid,
    );
  });

  it("replaces a refused token once, then stops until a new one may be asked for", async () => {
    const { state, isolate } = setUp();
    const read = isolate();
    await read(FEED);
    state.now += 3_600_000;
    state.valid = "revoked";
    expect((await read(FEED)).status).toBe(200);
    expect(state.logins).toBe(2);
    // Refused again at once: another login would not help.
    state.valid = "revoked";
    expect((await read(FEED)).status).toBe(401);
    expect((await isolate()(FEED)).status).toBe(401);
    expect(state.logins).toBe(2);
  });

  it("never passes the daily limit, whatever is refused", async () => {
    const { state, isolate } = setUp();
    const start = state.now;
    for (; state.now < start + DAY - 1; state.now += 700_000) {
      state.valid = "revoked";
      await isolate()(FEED);
    }
    expect(state.logins).toBe(3);
    state.now = start + DAY + 700_000;
    expect((await isolate()(FEED)).status).toBe(200);
  });

  it("backs off after a failed login instead of trying on every read", async () => {
    const { state, isolate } = setUp({ loginWorks: false, maxLoginsPerDay: 8 });
    const read = isolate();
    for (let minute = 0; minute < 29; minute += 1, state.now += 60_000)
      expect((await read(FEED)).status).toBe(401);
    // At once and after 10 minutes; the third waits 20 more.
    expect(state.logins).toBe(2);
    state.now += 5 * 60_000;
    state.loginWorks = true;
    expect((await read(FEED)).status).toBe(200);
  });

  it("keeps the other feeds reading when one is refused", async () => {
    const { state, isolate } = setUp();
    const read = isolate();
    await read(FEED);
    state.now += 2 * MINUTE;
    state.refusing = ALERTS;
    for (let minute = 0; minute < 20; minute += 1, state.now += MINUTE) {
      expect((await read(FEED)).status).toBe(200);
      expect((await read(ALERTS)).status).toBe(401);
    }
    state.refusing = "";
    state.now += 5 * MINUTE;
    expect((await read(ALERTS)).status).toBe(200);
    expect(state.logins).toBe(1);
  });

  it.each([
    ["one isolate", 1, false],
    ["isolates replaced all day", 5, true],
  ])(
    "spares the logins from a feed that refuses every token, read by %s",
    async (_, size, cold) => {
      const { state, isolate } = setUp({ maxLoginsPerDay: 8 });
      const start = state.now;
      const isolates = Array.from({ length: size }, isolate);
      state.refusing = ALERTS;
      let missed = 0;
      for (let minute = 0; state.now < start + DAY; minute += 1, state.now += MINUTE) {
        // The operator ends the token early, twice.
        if (minute === 180 || minute === 700) state.valid = "expired";
        if (cold) isolates[minute % size] = isolate();
        const replies = await Promise.all(isolates.flatMap((read) => [read(ALERTS), read(FEED)]));
        if (replies.some(({ status }, index) => index % 2 === 1 && status !== 200)) missed += 1;
      }
      expect(missed).toBeLessThanOrEqual(4);
      expect(state.logins).toBeLessThanOrEqual(6);
      state.refusing = "";
      state.now += 31 * MINUTE;
      expect((await isolates[0]!(ALERTS)).status).toBe(200);
    },
  );

  it.each([
    ["1 minute", 1, 11, 1],
    ["5 minutes", 5, 11, 1],
    ["20 minutes", 20, 11, 1],
    ["3 hours", 180, 11, 1],
    ["20 minutes, read by isolates replaced all the time", 20, 11, 3],
  ])("reads trips again soon after a host refuses all for %s", async (_, outage, within, size) => {
    const { state, isolate } = setUp({ maxLoginsPerDay: 8 });
    const isolates = Array.from({ length: size }, isolate);
    const start = state.now;
    const end = start + (60 + outage) * MINUTE;
    let back = 0;
    for (let step = 0; state.now < start + DAY; step += 1, state.now += MINUTE / 2) {
      state.refusesAll = state.now >= start + 60 * MINUTE && state.now < end;
      if (state.refusesAll) state.valid = "forgotten";
      if (size > 1) isolates[step % size] = isolate();
      const read = isolates[step % size]!;
      if (step % 2 === 0) await read(ALERTS);
      const { status } = await read(FEED);
      if (status === 200 && state.now >= end) back ||= state.now;
    }
    expect((back - end) / MINUTE).toBeLessThanOrEqual(within);
    expect(state.logins).toBeLessThanOrEqual(8);
  });

  it.each([
    ["refuses every request", false, [60, 240, 420, 600, 780], 6],
    ["calls every token invalid", true, [60, 360, 660], 7],
  ])(
    "has a login left after each 20-minute outage of a day in which a host %s",
    async (_, callsInvalid, outages, logins) => {
      const { state, isolate } = setUp({ maxLoginsPerDay: 8 });
      state.callsInvalid = callsInvalid;
      const read = isolate();
      const start = state.now;
      let missed = 0;
      for (let minute = 0; minute < 1_400; minute += 1) {
        state.now = start + minute * MINUTE;
        state.refusesAll = outages.some((at) => minute >= at && minute < at + 20);
        if (state.refusesAll) state.valid = "forgotten";
        const replies = [await read(ALERTS), await read(FEED)];
        if (!state.refusesAll) missed += replies.filter(({ status }) => status !== 200).length;
      }
      expect(missed).toBe(0);
      expect(state.logins).toBe(logins);
    },
  );

  it("keeps trying through an outage longer than a day", async () => {
    const { state, isolate } = setUp({ maxLoginsPerDay: 8 });
    const start = state.now;
    const read = isolate();
    // Two ordinary logins earlier in the day.
    for (const hour of [0, 4]) {
      state.now = start + hour * 60 * MINUTE;
      state.valid = "expired";
      await read(FEED);
    }
    state.loginWorks = false;
    state.valid = "expired";
    for (state.now = start + DAY / 3; state.now < start + 3 * DAY; state.now += MINUTE)
      await read(FEED);
    const { loginTimes } = state;
    const waits = loginTimes.slice(2).map((at, index) => (at - loginTimes[index + 1]!) / MINUTE);
    expect(Math.max(...waits)).toBeLessThanOrEqual(5 * 60);
    for (const at of loginTimes)
      expect(loginTimes.filter((other) => other > at - DAY && other <= at).length).toBeLessThan(9);
  });

  it("asks nothing of the operator without both secrets", async () => {
    const { state } = setUp();
    const read = createTokenLoginFetch([{ url: FEED, auth }], {
      fetch: () => Promise.reject(new Error("must not be called")),
      getSecret: (name) => (name === "FEED_EXAMPLE_USERNAME" ? "rider" : undefined),
      logins: () => Promise.reject(new Error("must not be opened")),
    });
    expect((await read(FEED)).status).toBe(401);
    expect(state.logins).toBe(0);
  });
});
