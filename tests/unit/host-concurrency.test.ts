import { describe, expect, it } from "vitest";
import { createHostConcurrencyLimiter } from "~/infrastructure/http/hostConcurrency";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("host concurrency limiter", () => {
  it("admits waiting tasks in arrival order as slots free", async () => {
    const limiter = createHostConcurrencyLimiter(1);
    const gates = Array.from({ length: 3 }, deferred);
    const started: string[] = [];
    const runs = ["a", "b", "c"].map((label, index) =>
      limiter.run("https://boards.example.test/feed", async () => {
        started.push(label);
        await gates[index]!.promise;
      }),
    );
    await flush();
    expect(started).toEqual(["a"]);

    gates[0]!.resolve();
    await flush();
    expect(started).toEqual(["a", "b"]);

    gates[1]!.resolve();
    gates[2]!.resolve();
    await Promise.all(runs);
    expect(started).toEqual(["a", "b", "c"]);
  });

  it("releases a slot when its task rejects", async () => {
    const limiter = createHostConcurrencyLimiter(1);
    await expect(
      limiter.run("https://boards.example.test/a", () => Promise.reject(new Error("upstream"))),
    ).rejects.toThrow("upstream");
    await expect(limiter.run("https://boards.example.test/b", async () => "next")).resolves.toBe(
      "next",
    );
  });

  it("rejects a limit that could never admit a request", () => {
    expect(() => createHostConcurrencyLimiter(0)).toThrow(RangeError);
    expect(() => createHostConcurrencyLimiter(1.5)).toThrow(RangeError);
  });
});
