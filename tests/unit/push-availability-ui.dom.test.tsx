// @vitest-environment happy-dom
import { describe, expect, it, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { PreferencesTab } from "~/components/settings/PreferencesTab";

const { triggerTestPushMock } = vi.hoisted(() => ({
  triggerTestPushMock: vi.fn(),
}));

vi.mock("~/services/notifications/NotificationClient", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/services/notifications/NotificationClient")>();
  return {
    ...actual,
    triggerTestPush: triggerTestPushMock,
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  triggerTestPushMock.mockReset();
});

function createTestQueryClient() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
  // FavouritesTab stays mounted while its tab is hidden; settings tests only
  // exercise push/preferences UI, so seed the unrelated catalog query instead
  // of leaving a browser request alive for happy-dom's window teardown.
  queryClient.setQueryData(["routes-catalog", "ttc"], []);
  return queryClient;
}

function mockBrowserPushSupported() {
  Object.defineProperty(window.navigator, "serviceWorker", {
    value: {
      getRegistration: vi.fn().mockResolvedValue(null),
      register: vi.fn().mockResolvedValue(undefined),
      ready: Promise.resolve({
        active: { postMessage: vi.fn() },
        pushManager: { getSubscription: vi.fn().mockResolvedValue(null) },
      }),
      controller: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
    configurable: true,
    writable: true,
  });
  (window as unknown as Record<string, unknown>).PushManager = class {};
  (window as unknown as Record<string, unknown>).Notification = {
    permission: "default",
    requestPermission: vi.fn().mockResolvedValue("granted"),
  };
}

function mockBrowserPushUnsupported() {
  delete (window.navigator as unknown as Record<string, unknown>).serviceWorker;
  delete (window as unknown as Record<string, unknown>).PushManager;
  delete (window as unknown as Record<string, unknown>).Notification;
}

const unavailabilityCauses = [
  {
    cause: "the browser does not support Web Push",
    browserSupported: false,
    vapid: { configured: true, publicKey: "BMOCK_PUBLIC_KEY" },
  },
  {
    cause: "server VAPID keys are unconfigured",
    browserSupported: true,
    vapid: { configured: false, publicKey: null, error: "VAPID keys not configured on server" },
  },
] as const;

describe("Push Availability Conditional UI Rendering", () => {
  it.each(unavailabilityCauses)(
    "hides the Commute Push Notifications card and Web Push callout in PreferencesTab when $cause",
    ({ browserSupported, vapid }) => {
      if (browserSupported) {
        mockBrowserPushSupported();
      } else {
        mockBrowserPushUnsupported();
      }
      const qc = createTestQueryClient();
      qc.setQueryData(["vapid-public-key"], vapid);

      render(() => (
        <QueryClientProvider client={qc}>
          <UserPreferencesProvider>
            <PreferencesTab />
          </UserPreferencesProvider>
        </QueryClientProvider>
      ));

      expect(screen.getByText("Reduce Motion")).toBeDefined();
      expect(screen.getByText("Reduced Speed Zones")).toBeDefined();
      expect(screen.queryByText("Commute Push Notifications")).toBeNull();
      expect(screen.queryByText(/System Web Push:/)).toBeNull();
    },
  );

  it("renders the Commute Push Notifications card and Web Push callout when push is fully available", () => {
    mockBrowserPushSupported();
    const qc = createTestQueryClient();
    qc.setQueryData(["vapid-public-key"], {
      configured: true,
      publicKey: "BMOCK_PUBLIC_KEY",
    });

    render(() => (
      <QueryClientProvider client={qc}>
        <UserPreferencesProvider>
          <PreferencesTab />
        </UserPreferencesProvider>
      </QueryClientProvider>
    ));

    expect(screen.getByText("Reduce Motion")).toBeDefined();
    expect(screen.getByText("Reduced Speed Zones")).toBeDefined();
    expect(screen.getByText("Commute Push Notifications")).toBeDefined();
    expect(screen.getByText(/System Web Push:/)).toBeDefined();
    expect(screen.getByRole("switch", { name: "Push notifications toggle" })).toBeDefined();
  });
});
