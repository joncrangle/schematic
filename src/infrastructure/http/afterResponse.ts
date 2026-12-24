/** Lets work finish after its response is sent. */
export type KeepAlive = (work: Promise<unknown>) => void;

let resolved: Promise<KeepAlive | undefined> | undefined;

/**
 * Workers drop work still running when the response ends unless it is handed over; other hosts
 * run it to the end. Undefined when the runtime offers no handover, so the caller must wait.
 */
export function resolveKeepAlive(): Promise<KeepAlive | undefined> {
  resolved ??= (async () => {
    try {
      // Assembled at runtime so bundlers do not resolve this workerd-only module.
      const specifier = "cloudflare" + ":workers";
      const { waitUntil } = (await import(/* @vite-ignore */ specifier)) as {
        readonly waitUntil?: KeepAlive;
      };
      return waitUntil && ((work) => waitUntil(work));
    } catch {
      return () => {};
    }
  })();
  return resolved;
}
