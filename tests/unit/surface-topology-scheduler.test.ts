import { afterEach, expect, it, vi } from "vitest";
import {
  createSurfaceTopologyScheduler,
  nextTopologyRunAt,
} from "~/services/surface/SurfaceTopologyScheduler";

afterEach(() => vi.useRealTimers());

it("starts idempotently without a startup refresh and shares the in-flight cycle", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-29T03:59:00Z"));
  let release!: () => void;
  const run = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const scheduler = createSurfaceTopologyScheduler({ run });
  expect(scheduler.start()).toBe(true);
  expect(scheduler.start()).toBe(false);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(1);
  const one = scheduler.tick(Date.now()),
    two = scheduler.tick(Date.now());
  expect(one).toBe(two);
  scheduler.stop();
  release();
  await one;
  await vi.advanceTimersByTimeAsync(8 * 86400_000);
  expect(run).toHaveBeenCalledTimes(1);
});

it("uses the next daily 04:00 UTC opportunity, even after that time today", () => {
  expect(new Date(nextTopologyRunAt(Date.parse("2026-09-29T04:00:00Z"))).toISOString()).toBe(
    "2026-09-30T04:00:00.000Z",
  );
});
