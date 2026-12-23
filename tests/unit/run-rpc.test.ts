import { afterEach, describe, expect, it, vi } from "vitest";
import { Context, Effect, Layer } from "effect";
import { runRpc } from "~/services/runRpc";
import { logger } from "~/infrastructure/logging/logger";

/**
 * Canonical home for the shared RPC runtime contract: fetch the
 * singleton context once, provide it to the caller's program, time the
 * invocation under the given label, and never catch on behalf of the client
 * — downstream failures reject.
 */

class Probe extends Context.Service<Probe, { readonly marker: string }>()("test/RpcProbe") {}

const makeCtx = async (marker: string): Promise<Context.Context<Probe>> =>
  Effect.runPromise(Effect.scoped(Layer.build(Layer.succeed(Probe, Probe.of({ marker })))));

describe("runRpc helper contract", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const failWith = async (failure: unknown) => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const ctx = await makeCtx("failing");
    await expect(
      runRpc(
        { label: "probe", agencyId: "sample", getContext: () => Promise.resolve(ctx) },
        () => Effect.fail(failure) as unknown as Effect.Effect<never>,
      ),
    ).rejects.toBe(failure);
    return errorSpy.mock.calls[0]?.[1] as { error: string; cause?: string; agencyId: string };
  };

  it("keeps credentials out of the log for /gtfs?sig=SECRET", async () => {
    const message = "/gtfs?sig=SECRET";

    const logged = await failWith(new Error(`failed ${message}`, { cause: message }));

    expect(JSON.stringify(logged)).not.toContain("SECRET");
  });

  it("removes opaque tokens and invalid failure names", async () => {
    const failure = Object.assign(new Error(`rejected ${"a1b2c3d4e5f6a7b8c9d0e1f2a3b4"}`), {
      name: "key: SECRET",
    });

    expect((await failWith(failure)).error).toBe("rejected [redacted]");
  });

  it("keeps diagnostic text in HTTP 503 fetching https://api.feed.test/gtfs/rt", async () => {
    const message = "HTTP 503 fetching https://api.feed.test/gtfs/rt";

    expect((await failWith(new Error(message))).error).toBe(
      `Error: ${"HTTP 503 fetching https://api.feed.test"}`,
    );
  });

  it("describes a string and still rejects with it", async () => {
    expect((await failWith("offline")).error).toBe("offline");
  });

  it.each([
    ["repeated query markers", "?".repeat(5_000)],
    ["repeated separators", "&a".repeat(2_500)],
    ["repeated host labels", "a.".repeat(2_500)],
    ["repeated scheme characters", "a+".repeat(2_500)],
    ["repeated token characters", "a/".repeat(2_500)],
    ["repeated credential prefixes", "key-".repeat(1_250)],
  ])("redacts %s without stalling the failed request", async (_name, message) => {
    const startedAt = performance.now();

    await failWith(new Error(message, { cause: new Error(message) }));

    expect(performance.now() - startedAt).toBeLessThan(250);
  });

  it("logs when the context cannot be built", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const failure = new Error("binding unavailable");

    await expect(
      runRpc({ label: "probe", getContext: () => Promise.reject(failure) }, () =>
        Effect.succeed(null),
      ),
    ).rejects.toBe(failure);

    expect(errorSpy).toHaveBeenCalledWith("probe: RPC failed", {
      error: "Error: binding unavailable",
    });
  });

  it.each(["https%3A%2F%2Ffeed.test%2F%3Fkey%3DSECRET"])(
    "keeps credentials out of the log for %s",
    async (message) => {
      const logged = await failWith(new Error(`failed ${message}`, { cause: message }));

      expect(JSON.stringify(logged)).not.toContain("SECRET");
    },
  );
});
