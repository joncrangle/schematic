import { createHash } from "node:crypto";

/**
 * A virtual clock for one worker thread. The code under test reads `Date.now()`,
 * sleeps on `setTimeout` and waits on `fetch`; all three run on simulated time, so a
 * ten-second push timeout or a 40-second lease wait costs no wall-clock time.
 */
const realSetImmediate = globalThis.setImmediate.bind(globalThis);
const realClearImmediate = globalThis.clearImmediate.bind(globalThis);
const RealDate = Date;

interface Timer {
  at: number;
  seq: number;
  fn: () => void;
  interval?: number;
  cancelled: boolean;
}

type FetchHandler = (url: string, init: RequestInit | undefined) => Promise<Response>;

export class VirtualRuntime {
  now = 0;
  /** Counts anything that does work, so a caller can tell activity from a stall. */
  private timers: Timer[] = [];
  private seq = 0;
  private immediates = new Set<object>();
  private uuid = 0;
  fetchHandler: FetchHandler = async () => {
    throw new Error("replay: unexpected network request");
  };

  /** Resolves after `ms` of simulated time. */
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.schedule(ms, resolve));
  }

  private schedule(ms: number, fn: () => void, interval?: number): Timer {
    const timer: Timer = {
      at: this.now + Math.max(0, Math.floor(ms) || 0),
      seq: this.seq++,
      fn,
      interval,
      cancelled: false,
    };
    // Few timers are ever pending, so a sorted insert beats a heap.
    let i = this.timers.length;
    while (i > 0 && this.after(this.timers[i - 1]!, timer)) i--;
    this.timers.splice(i, 0, timer);
    return timer;
  }

  private after(a: Timer, b: Timer): boolean {
    return a.at > b.at || (a.at === b.at && a.seq > b.seq);
  }

  /** Lets every promise and scheduled task run until nothing is waiting but timers. */
  async settle(): Promise<void> {
    let idle = 0;
    for (let turns = 0; turns < 1_000_000; turns++) {
      await new Promise<void>((resolve) => realSetImmediate(resolve));
      idle = this.immediates.size === 0 ? idle + 1 : 0;
      if (idle >= 2) return;
    }
    throw new Error("replay: the code under test never went idle");
  }

  /** Runs everything due up to `target`, then sets the clock to it. */
  async advanceTo(target: number): Promise<void> {
    for (;;) {
      await this.settle();
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      if (next.cancelled) continue;
      this.now = Math.max(this.now, next.at);
      if (next.interval !== undefined) {
        next.at = this.now + next.interval;
        next.seq = this.seq++;
        this.timers.push(next);
        this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      }
      next.fn();
    }
    this.now = Math.max(this.now, target);
  }

  /** Runs timers until none are pending. */
  async drain(limitMs: number): Promise<void> {
    const stop = this.now + limitMs;
    for (;;) {
      await this.settle();
      const next = this.timers.find((timer) => !timer.cancelled && timer.interval === undefined);
      if (!next || next.at > stop) return;
      await this.advanceTo(next.at);
    }
  }

  get pendingTimers(): number {
    return this.timers.filter((timer) => !timer.cancelled && timer.interval === undefined).length;
  }

  reset(start: number): void {
    this.now = start;
    this.timers = [];
    this.seq = 0;
    this.uuid = 0;
  }

  install(): void {
    this.bind(this);
  }

  /** Takes the clock as a parameter so the closures below can name it. */
  private bind(rt: VirtualRuntime): void {
    const handle = (timer: Timer) => ({
      timer,
      ref: () => undefined,
      unref: () => undefined,
      hasRef: () => true,
      refresh: () => undefined,
      [Symbol.toPrimitive]: () => timer.seq,
    });
    const g = globalThis as Record<string, unknown>;
    g.setTimeout = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      handle(rt.schedule(ms ?? 0, () => fn(...args)));
    g.setInterval = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      handle(rt.schedule(ms ?? 0, () => fn(...args), Math.max(1, ms ?? 1)));
    const clear = (value: unknown) => {
      const timer = (value as { timer?: Timer } | undefined)?.timer;
      if (timer) timer.cancelled = true;
    };
    g.clearTimeout = clear;
    g.clearInterval = clear;
    g.setImmediate = (fn: (...a: unknown[]) => void, ...args: unknown[]) => {
      const token = {};
      rt.immediates.add(token);
      const real = realSetImmediate(() => {
        rt.immediates.delete(token);
        fn(...args);
      });
      (token as { real?: unknown }).real = real;
      return token;
    };
    g.clearImmediate = (token: { real?: unknown }) => {
      if (rt.immediates.delete(token)) realClearImmediate(token.real as never);
    };
    class VirtualDate extends RealDate {
      constructor(...args: unknown[]) {
        super(...((args.length === 0 ? [rt.now] : args) as [number]));
      }
      static override now(): number {
        return rt.now;
      }
    }
    g.Date = VirtualDate;
    Object.defineProperty(globalThis.performance, "now", {
      configurable: true,
      value: () => rt.now,
    });
    // No Request object: reading its body would finish on a task this clock cannot see.
    g.fetch = (input: RequestInfo | URL, init?: RequestInit) =>
      rt.fetchHandler(input instanceof Request ? input.url : String(input), init);
    // Sends are never really encrypted, which also keeps the run synchronous and
    // repeatable. The body keeps the plaintext so the transport can read what was sent.
    const subtle = crypto.subtle as unknown as Record<string, unknown>;
    const done = <T>(value: T) => Promise.resolve(value);
    subtle.importKey = () => done({});
    subtle.sign = () => done(new ArrayBuffer(64));
    subtle.generateKey = () => done({ publicKey: {}, privateKey: {} });
    subtle.exportKey = () => done(new ArrayBuffer(65));
    subtle.deriveBits = (_a: unknown, _k: unknown, bits: number) => done(new ArrayBuffer(bits / 8));
    subtle.encrypt = (_a: unknown, _k: unknown, data: ArrayBuffer) => {
      const out = new Uint8Array(data.byteLength + 16);
      out.set(new Uint8Array(data));
      return done(out.buffer);
    };
    subtle.digest = (algorithm: string, data: ArrayBuffer) => {
      const name = algorithm.replace("-", "").toLowerCase();
      const hash = createHash(name).update(new Uint8Array(data)).digest();
      return done(hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength));
    };
    // Ledger row ids keep only the first block, so the count goes there.
    (crypto as unknown as Record<string, unknown>).randomUUID = () => {
      const n = (rt.uuid++).toString(16).padStart(8, "0");
      return `${n}-0000-4000-8000-000000000000`;
    };
    // A Workers isolate, for the hosting probe.
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: { userAgent: "Bun" },
    });
  }

  setUserAgent(userAgent: string): void {
    (globalThis as { navigator: { userAgent: string } }).navigator = { userAgent };
  }
}
