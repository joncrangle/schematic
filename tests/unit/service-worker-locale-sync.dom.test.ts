// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServiceWorkerLocaleSync,
  SERVICE_WORKER_LOCALE_SELECTION_KEY,
} from "~/lib/serviceWorkerLocaleSync";
import { frWorkerMessages } from "~/domain/workerMessages/fr";
import { enWorkerMessages } from "~/domain/workerMessages/en";
import type { WorkerMessages } from "~/domain/localeWorkerMessage";

afterEach(() => {
  delete (navigator as unknown as Record<string, unknown>).serviceWorker;
});

function memorySelectionStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

describe("service worker locale synchronization", () => {
  it("orders selections across tabs and ignores stale hydration and catalogs", async () => {
    const postMessage = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: { postMessage },
        ready: new Promise(() => {}),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    const sharedStorage = memorySelectionStorage();
    let resolveFirstFrench!: (messages: WorkerMessages) => void;
    let frenchLoads = 0;
    const loadMessages = (locale: string) => {
      if (locale === "fr-CA") {
        frenchLoads += 1;
        if (frenchLoads === 1) {
          return new Promise<WorkerMessages>((resolve) => {
            resolveFirstFrench = resolve;
          });
        }
        return Promise.resolve(frWorkerMessages);
      }
      return Promise.resolve(enWorkerMessages);
    };
    const firstTab = createServiceWorkerLocaleSync(loadMessages, sharedStorage);
    const secondTab = createServiceWorkerLocaleSync(loadMessages, sharedStorage);
    const staleHydration = createServiceWorkerLocaleSync(loadMessages, sharedStorage);

    firstTab.sync("fr-CA");
    await vi.waitFor(() => expect(frenchLoads).toBe(1));
    secondTab.sync("fr-CA");
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
    secondTab.sync("en-CA");
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
    const englishMessage = postMessage.mock.calls[1]![0];
    expect(englishMessage).toMatchObject({ locale: "en-CA", revision: expect.any(Number) });

    staleHydration.hydrate("fr-CA");
    resolveFirstFrench(frWorkerMessages);
    await Promise.resolve();
    await Promise.resolve();

    expect(frenchLoads).toBe(2);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenLastCalledWith(englishMessage);
    const selection = JSON.parse(sharedStorage.getItem(SERVICE_WORKER_LOCALE_SELECTION_KEY)!) as {
      locale: string;
      revision: number;
    };
    expect(selection).toEqual({ locale: "en-CA", revision: englishMessage.revision });

    firstTab.dispose();
    secondTab.dispose();
    staleHydration.dispose();
  });

  it("increments same-millisecond selections through the shared revision", async () => {
    const postMessage = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: { postMessage },
        ready: new Promise(() => {}),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    const sharedStorage = memorySelectionStorage();
    const localeSync = createServiceWorkerLocaleSync(
      async (locale) => (locale === "fr-CA" ? frWorkerMessages : enWorkerMessages),
      sharedStorage,
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);

    localeSync.sync("fr-CA");
    localeSync.sync("en-CA");
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());

    const message = postMessage.mock.calls[0]![0] as { revision: number };
    expect(message.revision).toBe(1_800_000_000_001);
    now.mockRestore();
    localeSync.dispose();
  });
});
