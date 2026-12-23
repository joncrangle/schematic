// @vitest-environment happy-dom
/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@solidjs/web/server-functions", () => ({
  invoke: (fn: (...args: unknown[]) => unknown, _options: unknown, ...args: unknown[]) =>
    fn(...args),
}));
import { MemoryLocalStorage } from "../helpers/fixtures";
import {
  checkAndHealPushSubscription,
  getStoredVapidKey,
  registerPushHealListener,
  unsubscribeFromPush,
  urlBase64ToUint8Array,
  HEAL_TIMESTAMP_STORAGE_KEY,
  STORED_VAPID_KEY_STORAGE_KEY,
} from "~/services/notifications/PushNotificationService";
import { DEFAULT_PREFERENCES, type UserPreferences } from "~/domain/preferences/UserPreferences";
import { buildSyncPushSubscriptionPayload } from "~/services/notifications/PushSyncPayload";

const { getVapidKeyMock, syncMock, deleteMock } = vi.hoisted(() => ({
  getVapidKeyMock: vi.fn(),
  syncMock: vi.fn(),
  deleteMock: vi.fn(),
}));

// The three network-touching server fns are replaced file-wide; every other
// export (urlBase64ToUint8Array etc.) stays real. Defaults are re-seeded in
// beforeEach so the pre-existing cases below keep their original semantics.
vi.mock("~/services/notifications/NotificationClient", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/services/notifications/NotificationClient")>();
  return {
    ...actual,
    getVapidPublicKey: getVapidKeyMock,
    syncPushSubscription: syncMock,
    deletePushSubscription: deleteMock,
  };
});

const SERVER_KEY_A =
  "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-TsZAbjTkPIUUKNdARYnnEWhqqU";
const SERVER_KEY_B =
  "AABBCCDDEEFF00112233445566778899aabbccddeeff00112233445566778899aabbcCddeEff0011223344556677889";
const originalWindowFetch = Object.getOwnPropertyDescriptor(window, "fetch");
let browserFetch: ReturnType<typeof vi.fn>;

function makePrefs(): UserPreferences {
  return {
    version: 1,
    dateOrder: "locale",
    timeFormat: "locale",
    unitSystem: "locale",
    spelling: "locale",
    locale: "en-CA",
    reducedMotion: "system",
    showReducedSpeedZones: true,
    interchangeBadgeVisibility: "compact",
    favouriteLines: [{ agencyId: "ttc", lineId: "1" }],
    favouriteStations: [],
    favouriteSurfaceRoutes: [],
    favouriteAgencies: [],
    commuteSchedules: [],
    agency: "auto",
  };
}

interface FakeSubscription {
  endpoint: string;
  toJSON: () => {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  };
  unsubscribe: ReturnType<typeof vi.fn>;
  options?: { applicationServerKey: ArrayBuffer };
}

function makeFakeSubscription(): FakeSubscription {
  return {
    endpoint: "https://fcm.googleapis.com/fcm/send/fake-endpoint",
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/fcm/send/fake-endpoint",
      keys: { p256dh: "fake-p256dh", auth: "fake-auth" },
    }),
    unsubscribe: vi.fn(async () => {}),
  };
}

/**
 * Installs a navigator.serviceWorker stub whose registration exposes a
 * pushManager with the given live subscription; `subscribe` yields fresh
 * subscriptions (as a browser would with the new applicationServerKey).
 */
function setupServiceWorkerWorld(options: {
  subscription?: FakeSubscription | null;
  onSubscribe?: () => FakeSubscription;
}) {
  const subscribe = vi.fn(options.onSubscribe ?? ((): FakeSubscription => makeFakeSubscription()));
  const registration = {
    active: {} as unknown,
    pushManager: {
      getSubscription: vi.fn(async () => options.subscription ?? null),
      subscribe,
    },
  };
  Object.defineProperty(navigator, "serviceWorker", {
    value: {
      getRegistration: vi.fn(async () => registration),
      ready: Promise.resolve(registration),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
    configurable: true,
  });
  return { registration, subscribe };
}

function stubPushGlobalsGranted() {
  vi.stubGlobal("Notification", {
    permission: "granted",
    requestPermission: vi.fn().mockResolvedValue("granted"),
  });
  vi.stubGlobal("PushManager", {});
}

describe("Client Push Subscription Helpers & Lifecycle", () => {
  beforeEach(() => {
    // All notification server functions are mocked above. A browser request
    // here would be an accidental dependency and otherwise remains active
    // until happy-dom aborts it while tearing down the test window.
    browserFetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", browserFetch);
    Object.defineProperty(window, "fetch", {
      configurable: true,
      writable: true,
      value: browserFetch,
    });

    const storage = new MemoryLocalStorage();
    Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
    vi.stubGlobal("localStorage", storage);

    getVapidKeyMock.mockReset();
    syncMock.mockReset();
    deleteMock.mockReset();
    // Mirror the unconfigured-server default the real RPC produces in tests.
    getVapidKeyMock.mockResolvedValue({
      configured: false,
      publicKey: null,
      error: "VAPID keys not configured",
    });
    syncMock.mockResolvedValue({ success: true });
    deleteMock.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    expect(browserFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    if (originalWindowFetch) Object.defineProperty(window, "fetch", originalWindowFetch);
  });

  describe("push subscription healing", () => {
    it("heals a browser key mismatch even when local bookkeeping matches the server", async () => {
      stubPushGlobalsGranted();
      localStorage.setItem(STORED_VAPID_KEY_STORAGE_KEY, SERVER_KEY_A);
      getVapidKeyMock.mockResolvedValue({ configured: true, publicKey: SERVER_KEY_A });
      const sub = makeFakeSubscription();
      sub.options = {
        applicationServerKey: new Uint8Array(urlBase64ToUint8Array(SERVER_KEY_B)).buffer,
      };
      setupServiceWorkerWorld({ subscription: sub });
      expect(await checkAndHealPushSubscription(makePrefs())).toBe("healed");
      expect(sub.unsubscribe).toHaveBeenCalledOnce();
    });

    it("is a no-op when the stored VAPID key matches the server key", async () => {
      stubPushGlobalsGranted();
      localStorage.setItem(STORED_VAPID_KEY_STORAGE_KEY, SERVER_KEY_A);
      getVapidKeyMock.mockResolvedValue({ configured: true, publicKey: SERVER_KEY_A });
      const sub = makeFakeSubscription();
      setupServiceWorkerWorld({ subscription: sub });

      const status = await checkAndHealPushSubscription(makePrefs());

      expect(status).toBe("not-needed");
      expect(sub.unsubscribe).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
      expect(syncMock).not.toHaveBeenCalled();
      expect(localStorage.getItem(HEAL_TIMESTAMP_STORAGE_KEY)).toBeNull();
      vi.unstubAllGlobals();
    });

    it("subscribes again after a repair lost the subscription, unless the rider turned push off", async () => {
      stubPushGlobalsGranted();
      localStorage.setItem(STORED_VAPID_KEY_STORAGE_KEY, SERVER_KEY_A);
      getVapidKeyMock.mockResolvedValue({ configured: true, publicKey: SERVER_KEY_B });
      const { registration, subscribe } = setupServiceWorkerWorld({
        subscription: makeFakeSubscription(),
      });
      subscribe.mockImplementationOnce(() => {
        throw new Error("push service unreachable");
      });

      expect(await checkAndHealPushSubscription(makePrefs())).toBe("failed");
      registration.pushManager.getSubscription.mockResolvedValue(null);
      expect(await checkAndHealPushSubscription(makePrefs())).toBe("healed");
      expect(syncMock).toHaveBeenCalledTimes(1);

      await unsubscribeFromPush();
      subscribe.mockClear();
      expect(await checkAndHealPushSubscription(makePrefs())).toBe("not-needed");
      expect(subscribe).not.toHaveBeenCalled();
    });

    it("does not subscribe a rider who turns push off during a repair", async () => {
      stubPushGlobalsGranted();
      localStorage.setItem(STORED_VAPID_KEY_STORAGE_KEY, SERVER_KEY_A);
      getVapidKeyMock.mockResolvedValue({ configured: true, publicKey: SERVER_KEY_B });
      const stale = makeFakeSubscription();
      stale.unsubscribe.mockImplementationOnce(async () => {
        await unsubscribeFromPush();
      });
      const { subscribe } = setupServiceWorkerWorld({ subscription: stale });

      await checkAndHealPushSubscription(makePrefs());

      expect(subscribe).not.toHaveBeenCalled();
      expect(getStoredVapidKey()).toBeNull();
    });

    it("heals when the service worker reports an undecryptable push via postMessage", async () => {
      stubPushGlobalsGranted();
      localStorage.setItem(STORED_VAPID_KEY_STORAGE_KEY, SERVER_KEY_A);
      getVapidKeyMock.mockResolvedValue({ configured: true, publicKey: SERVER_KEY_B });
      const staleSub = makeFakeSubscription();
      setupServiceWorkerWorld({ subscription: staleSub });

      const serviceWorker = (
        navigator as unknown as {
          serviceWorker: {
            addEventListener: ReturnType<typeof vi.fn>;
            removeEventListener: ReturnType<typeof vi.fn>;
          };
        }
      ).serviceWorker;

      const dispose = registerPushHealListener(() => makePrefs());

      // Wrong message type must be ignored.
      const registeredHandler = serviceWorker.addEventListener.mock.calls.find(
        ([type]) => type === "message",
      )?.[1] as (event: { data?: unknown }) => void;
      expect(registeredHandler).toBeTypeOf("function");

      registeredHandler({ data: { type: "something-else" } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(staleSub.unsubscribe).not.toHaveBeenCalled();

      // The SW's unreadable-push signal triggers the heal path.
      registeredHandler({ data: { type: "push-unreadable" } });
      await vi.waitFor(() => expect(staleSub.unsubscribe).toHaveBeenCalled());
      await vi.waitFor(() => expect(syncMock).toHaveBeenCalledTimes(1));
      expect(localStorage.getItem(STORED_VAPID_KEY_STORAGE_KEY)).toBe(SERVER_KEY_B);

      dispose();
      expect(serviceWorker.removeEventListener).toHaveBeenCalledWith("message", registeredHandler);
      vi.unstubAllGlobals();
    });

    it("skips healing when the last attempt was less than six hours ago", async () => {
      stubPushGlobalsGranted();
      const oneHourAgo = String(Date.now() - 60 * 60 * 1000);
      localStorage.setItem(HEAL_TIMESTAMP_STORAGE_KEY, oneHourAgo);
      localStorage.setItem(STORED_VAPID_KEY_STORAGE_KEY, SERVER_KEY_A);
      getVapidKeyMock.mockResolvedValue({ configured: true, publicKey: SERVER_KEY_B });
      const sub = makeFakeSubscription();
      setupServiceWorkerWorld({ subscription: sub });

      const status = await checkAndHealPushSubscription(makePrefs());

      expect(status).toBe("rate-limited");
      expect(sub.unsubscribe).not.toHaveBeenCalled();
      expect(syncMock).not.toHaveBeenCalled();
      // A skipped check does not refresh the stamp.
      expect(localStorage.getItem(HEAL_TIMESTAMP_STORAGE_KEY)).toBe(oneHourAgo);
      vi.unstubAllGlobals();
    });
  });
});

describe("Push sync subscription payload builder", () => {
  const credentials = {
    endpoint: "https://fcm.googleapis.com/fcm/send/sample_endpoint",
    p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA",
    auth: "5K0e3mYQ4v9a",
  };

  const slices = {
    locale: "fr-CA" as const,
    favouriteLines: [
      { agencyId: "ttc", lineId: "1" },
      { agencyId: "ttc", lineId: "2" },
    ],
    favouriteStations: [{ agencyId: "ttc", stationName: "Bloor-Yonge" }],
    favouriteSurfaceRoutes: [{ agencyId: "ttc", routeId: "504" }],
    commuteSchedules: DEFAULT_PREFERENCES.commuteSchedules,
  };

  it("builds the exact SyncPushSubscriptionInput shape from credentials and preference slices", () => {
    const payload = buildSyncPushSubscriptionPayload(credentials, slices, "America/Toronto");

    expect(payload).toEqual({
      endpoint: "https://fcm.googleapis.com/fcm/send/sample_endpoint",
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA",
      auth: "5K0e3mYQ4v9a",
      favouriteLines: [
        { agencyId: "ttc", lineId: "1" },
        { agencyId: "ttc", lineId: "2" },
      ],
      favouriteStations: [{ agencyId: "ttc", stationName: "Bloor-Yonge" }],
      favouriteSurfaceRoutes: [{ agencyId: "ttc", routeId: "504" }],
      commuteSchedules: DEFAULT_PREFERENCES.commuteSchedules,
      locale: "fr-CA",
      timezone: "America/Toronto",
    });
  });
});
