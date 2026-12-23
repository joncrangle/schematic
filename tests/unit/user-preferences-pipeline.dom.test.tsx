// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@solidjs/web/server-functions", () => ({
  invoke: (fn: (...args: unknown[]) => unknown, _options: unknown, ...args: unknown[]) =>
    fn(...args),
}));
import { cleanup, render } from "@solidjs/testing-library";
import { DEFAULT_PREFERENCES } from "~/domain/preferences/UserPreferences";

vi.mock("~/services/notifications/NotificationClient", () => ({
  syncPushSubscription: vi.fn().mockResolvedValue({ success: true }),
  getVapidPublicKey: vi.fn().mockResolvedValue({ configured: true, publicKey: "AQID" }),
  deletePushSubscription: vi.fn().mockResolvedValue({ success: true }),
}));

import {
  syncPushSubscription,
  getVapidPublicKey,
} from "~/services/notifications/NotificationClient";
import * as PushNotificationService from "~/services/notifications/PushNotificationService";
import {
  UserPreferencesProvider,
  useUserPreferences,
  type UserPreferencesContextValue,
} from "~/context/UserPreferencesContext";
import type { PreferencesStorage } from "~/infrastructure/storage/PreferencesStorage";
import { MemoryLocalStorage } from "../helpers/fixtures";
import { PREFERENCES_STORAGE_KEY } from "~/infrastructure/storage/PreferencesStorage";
import type { UserPreferences } from "~/domain/preferences/UserPreferences";

const syncPushSubscriptionMock = vi.mocked(syncPushSubscription);

const FAKE_SUBSCRIPTION_JSON = {
  endpoint: "https://fcm.googleapis.com/fcm/send/test-endpoint",
  keys: { p256dh: "test-p256dh-key", auth: "test-auth-key" },
};

beforeEach(() => {
  const storage = new MemoryLocalStorage();
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
  vi.stubGlobal("localStorage", storage);
  document.documentElement.removeAttribute("data-reduced-motion");
});

function stubActivePushSubscription(
  ready: Promise<{
    pushManager: {
      getSubscription: () => Promise<{ toJSON: () => typeof FAKE_SUBSCRIPTION_JSON }>;
    };
  }> = Promise.resolve({
    pushManager: {
      getSubscription: async () => ({ toJSON: () => FAKE_SUBSCRIPTION_JSON }),
    },
  }),
) {
  vi.stubGlobal("PushManager", {});
  vi.stubGlobal("Notification", { permission: "default" });
  const serviceWorker = {
    getRegistration: async () => ({
      active: {},
      pushManager: { getSubscription: async () => null },
    }),
    ready,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: serviceWorker,
  });
  return serviceWorker;
}

interface CapturedContext {
  value?: UserPreferencesContextValue;
}

function renderPreferencesHarness(captured: CapturedContext, storage?: PreferencesStorage) {
  function Probe() {
    captured.value = useUserPreferences();
    return null;
  }
  render(() => (
    <UserPreferencesProvider storage={storage}>
      <Probe />
    </UserPreferencesProvider>
  ));
}

async function waitForLoaded(captured: CapturedContext) {
  expect(captured.value?.isLoaded()).toBe(false);
  for (let i = 0; i < 100 && !captured.value?.isLoaded(); i += 1) {
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(captured.value?.isLoaded()).toBe(true);
}

function flushPersistencePipeline() {
  return vi.advanceTimersByTimeAsync(50);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator as { serviceWorker?: unknown }, "serviceWorker");
  window.localStorage.clear();
  vi.clearAllMocks();
});

function readPersistedPreferences(): UserPreferences {
  const raw = window.localStorage.getItem(PREFERENCES_STORAGE_KEY);
  expect(raw).toBeTruthy();
  return JSON.parse(raw as string) as UserPreferences;
}

describe("UserPreferences hydration and optimistic mutations", () => {
  it("keeps optimistic state applied when persistence fails", async () => {
    vi.useFakeTimers();
    const save = vi.fn().mockRejectedValue(new Error("storage unavailable"));
    const captured: CapturedContext = {};
    renderPreferencesHarness(captured, {
      load: vi.fn().mockResolvedValue(DEFAULT_PREFERENCES),
      save,
    });
    await waitForLoaded(captured);

    captured.value?.setPreference("favouriteLines", [{ agencyId: "ttc", lineId: "1" }]);
    await flushPersistencePipeline();

    expect(captured.value?.preferences.favouriteLines).toEqual([{ agencyId: "ttc", lineId: "1" }]);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ favouriteLines: [{ agencyId: "ttc", lineId: "1" }] }),
    );
  });
});

describe("UserPreferences push and debounce policy", () => {
  it("serializes slow mirrors so the newest preferences reach the server last", async () => {
    vi.useFakeTimers();
    stubActivePushSubscription();
    const captured: CapturedContext = {};
    renderPreferencesHarness(captured);
    await waitForLoaded(captured);
    let completeFirst!: () => void;
    syncPushSubscriptionMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeFirst = () => resolve({ success: true });
        }),
    );
    captured.value!.toggleFavouriteLine("metro", "A");
    await vi.advanceTimersByTimeAsync(1000);
    captured.value!.toggleFavouriteLine("metro", "B");
    await vi.advanceTimersByTimeAsync(1000);
    expect(syncPushSubscriptionMock).toHaveBeenCalledTimes(1);
    completeFirst();
    await vi.advanceTimersByTimeAsync(1000);
    expect(syncPushSubscriptionMock).toHaveBeenCalledTimes(2);
    expect(syncPushSubscriptionMock.mock.calls[1]?.[0].favouriteLines).toEqual([
      { agencyId: "metro", lineId: "A" },
      { agencyId: "metro", lineId: "B" },
    ]);
  });

  it("retries a failed preference mirror without requiring another edit", async () => {
    vi.useFakeTimers();
    stubActivePushSubscription();
    syncPushSubscriptionMock.mockRejectedValueOnce(new Error("offline"));
    const captured: CapturedContext = {};
    renderPreferencesHarness(captured);
    await waitForLoaded(captured);
    captured.value!.toggleFavouriteLine("metro", "A");
    await vi.advanceTimersByTimeAsync(1000);
    expect(syncPushSubscriptionMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(syncPushSubscriptionMock).toHaveBeenCalledTimes(2);
    expect(syncPushSubscriptionMock.mock.calls[1]?.[0].favouriteLines).toEqual([
      { agencyId: "metro", lineId: "A" },
    ]);
  });

  it("coalesces rapid push-relevant mutations into the latest state", async () => {
    vi.useFakeTimers();
    stubActivePushSubscription();
    const captured: CapturedContext = {};
    renderPreferencesHarness(captured);
    await waitForLoaded(captured);

    captured.value?.toggleFavouriteLine("ttc", "1");
    await vi.advanceTimersByTimeAsync(600);
    captured.value?.toggleFavouriteLine("ttc", "2");
    await vi.advanceTimersByTimeAsync(600);
    captured.value?.toggleFavouriteLine("ttc", "2");
    await vi.advanceTimersByTimeAsync(1000);

    expect(syncPushSubscriptionMock).toHaveBeenCalledOnce();
    expect(syncPushSubscriptionMock.mock.calls[0]?.[0].favouriteLines).toEqual([
      { agencyId: "ttc", lineId: "1" },
    ]);
  });

  it("persists commute-schedule add, update, and removal transitions", async () => {
    vi.useFakeTimers();
    stubActivePushSubscription();
    const captured: CapturedContext = {};
    renderPreferencesHarness(captured);
    await waitForLoaded(captured);

    captured.value?.addCommuteSchedule({
      id: "cs-1",
      label: "Morning",
      enabled: true,
      days: [1, 2, 3, 4, 5],
      start: "07:30",
      end: "09:30",
    });
    captured.value?.updateCommuteSchedule("cs-1", { label: "Morning commute" });
    await flushPersistencePipeline();
    await vi.advanceTimersByTimeAsync(1000);

    expect(
      readPersistedPreferences().commuteSchedules.find((schedule) => schedule.id === "cs-1")?.label,
    ).toBe("Morning commute");
    expect(
      syncPushSubscriptionMock.mock.calls[0]?.[0].commuteSchedules.find(
        (schedule) => schedule.id === "cs-1",
      )?.label,
    ).toBe("Morning commute");

    captured.value?.removeCommuteSchedule("cs-1");
    await flushPersistencePipeline();
    await vi.advanceTimersByTimeAsync(1000);

    expect(
      readPersistedPreferences().commuteSchedules.some((schedule) => schedule.id === "cs-1"),
    ).toBe(false);
    expect(
      syncPushSubscriptionMock.mock.calls[1]?.[0].commuteSchedules.some(
        (schedule) => schedule.id === "cs-1",
      ),
    ).toBe(false);
  });
});

describe("push reconciliation review regressions", () => {
  it("mirrors the latest favourites after a reactive heal finishes", async () => {
    vi.useFakeTimers();
    const worker = stubActivePushSubscription();
    vi.spyOn(PushNotificationService, "checkAndHealPushSubscription").mockResolvedValue(
      "not-needed",
    );
    vi.stubGlobal("Notification", {
      permission: "granted",
      requestPermission: async () => "granted",
    });
    const subscription = { toJSON: () => FAKE_SUBSCRIPTION_JSON, unsubscribe: async () => true };
    Object.defineProperty(worker, "getRegistration", {
      value: async () => ({
        active: {},
        pushManager: {
          getSubscription: async () => subscription,
          subscribe: async () => subscription,
        },
      }),
    });
    const captured: CapturedContext = {};
    renderPreferencesHarness(captured);
    await waitForLoaded(captured);
    captured.value!.setPreference("favouriteLines", [{ agencyId: "metro", lineId: "A" }]);
    await vi.advanceTimersByTimeAsync(1000);
    syncPushSubscriptionMock.mockClear();
    let releaseHeal!: () => void;
    let serverLines: unknown;
    syncPushSubscriptionMock
      .mockImplementationOnce(
        (input) =>
          new Promise((resolve) => {
            releaseHeal = () => {
              serverLines = input.favouriteLines;
              resolve({ success: true });
            };
          }),
      )
      .mockImplementation(async (input) => {
        serverLines = input.favouriteLines;
        return { success: true };
      });
    const handler = worker.addEventListener.mock.calls.find(([type]) => type === "message")![1];
    handler({ data: { type: PushNotificationService.PUSH_UNREADABLE_MESSAGE_TYPE } });
    await vi.advanceTimersByTimeAsync(1000);
    captured.value!.setPreference("favouriteLines", [{ agencyId: "metro", lineId: "B" }]);
    await vi.advanceTimersByTimeAsync(1000);
    releaseHeal();
    await vi.advanceTimersByTimeAsync(1000);
    expect(serverLines).toEqual([{ agencyId: "metro", lineId: "B" }]);
  });

  it("recovers from a stalled startup mirror after an edit and reconnect", async () => {
    vi.useFakeTimers();
    stubActivePushSubscription();
    vi.spyOn(PushNotificationService, "checkAndHealPushSubscription").mockResolvedValue(
      "not-needed",
    );
    syncPushSubscriptionMock.mockImplementationOnce(() => new Promise(() => {}));
    const captured: CapturedContext = {};
    renderPreferencesHarness(captured);
    await waitForLoaded(captured);
    await vi.advanceTimersByTimeAsync(1000);
    captured.value!.setPreference("favouriteLines", [{ agencyId: "metro", lineId: "B" }]);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncPushSubscriptionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        favouriteLines: [{ agencyId: "metro", lineId: "B" }],
      }),
    );
  });
});

describe("push health recovery regressions", () => {
  it("retries failed VAPID health check when connectivity returns", async () => {
    vi.useFakeTimers();
    const sw = stubActivePushSubscription();
    vi.stubGlobal("Notification", {
      permission: "granted",
      requestPermission: async () => "granted",
    });
    const sub = {
      toJSON: () => FAKE_SUBSCRIPTION_JSON,
      options: { applicationServerKey: new Uint8Array([4, 5, 6]).buffer },
      unsubscribe: vi.fn(async () => true),
    };
    Object.defineProperty(sw, "getRegistration", {
      value: async () => ({
        active: {},
        pushManager: { getSubscription: async () => sub, subscribe: async () => sub },
      }),
    });
    vi.mocked(getVapidPublicKey).mockRejectedValueOnce(new Error("offline"));
    const captured: CapturedContext = {};
    renderPreferencesHarness(captured);
    await waitForLoaded(captured);
    await vi.advanceTimersByTimeAsync(1000);
    expect(getVapidPublicKey).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(30000);
    expect(vi.mocked(getVapidPublicKey).mock.calls.length).toBeGreaterThan(1);
    expect(sub.unsubscribe).toHaveBeenCalled();
  });
});
