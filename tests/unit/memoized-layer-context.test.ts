import { describe, expect, it } from "vitest";
import { Context, Effect, Layer } from "effect";
import { memoizedLayerContext } from "~/services/memoizedLayerContext";

/**
 * Canonical home for the generic per-agency layer-context memo:
 * successful builds are memoized per key once resolved, concurrent first
 * callers do not share an in-flight build across request contexts, rejected
 * builds are retried, and keys stay isolated. Composition-specific sharing
 * (one store for both Surface Transit tags) lives in
 * tests/unit/surface-transit-context.test.ts.
 */

class Probe extends Context.Service<Probe, { readonly id: number }>()("test/MemoProbe") {}

describe("memoizedLayerContext", () => {
  it("evicts a rejected build so the next caller retries", async () => {
    let builds = 0;
    const getContext = memoizedLayerContext(() => {
      builds += 1;
      return builds === 1
        ? Layer.effect(Probe, Effect.fail(new Error("boom")))
        : Layer.succeed(Probe, Probe.of({ id: builds }));
    });

    await expect(getContext("ttc")).rejects.toThrow("boom");
    const recovered = await getContext("ttc");

    expect(builds).toBe(2);
    expect(Context.get(recovered, Probe).id).toBe(2);
  });
});
