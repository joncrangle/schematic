// @vitest-environment happy-dom
vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return {
    agencyCatalog: testAgencyCatalog.map((entry) =>
      entry.manifest.id === "regional"
        ? {
            ...entry,
            manifest: {
              ...entry.manifest,
              attribution: {
                name: "Regional Open Data",
                url: "https://regional.example.test/data",
                license: "Example Regional Licence",
              },
            },
          }
        : entry,
    ),
  };
});
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { createMemoryPreferencesStorage } from "~/infrastructure/storage/PreferencesStorage";
import { DEFAULT_PREFERENCES } from "~/domain/preferences/UserPreferences";
import { AgencySessionProvider } from "~/context/AgencySessionContext";
import { createMockAgencySession } from "../helpers/mockAgencySession";
import { SettingsPopover } from "~/components/settings/SettingsPopover";
import { installMemoryLocalStorage } from "../helpers/local-storage";

function enableMockPush(qc: QueryClient) {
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
  qc.setQueryData(["vapid-public-key"], {
    configured: true,
    publicKey: "BMOCK_PUBLIC_KEY",
  });
}

// Preferences hydrate asynchronously from localStorage (UserPreferencesContext
// onMount → Effect.runPromise). Without a per-test storage reset, a rename
// persisted by an earlier test re-enters mid-test through that hydration and
// swaps schedule labels under the running assertions — a race that only fires
// when the event loop interleaves differently (CI). A fresh stub per test
// keeps hydrated data identical to the initial store, so reconcile() can
// never churn mounted cards.
beforeEach(() => {
  installMemoryLocalStorage();
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-CA"]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createTestQueryClient() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
  enableMockPush(qc);
  // FavouritesTab is mounted even when its panel is hidden. Catalog contents
  // are outside these lifecycle tests, so avoid an unrelated live browser
  // request that would be aborted when happy-dom tears down the window.
  qc.setQueryData(["routes-catalog", "sample"], []);
  return qc;
}

describe("SettingsPopover Component Stability", () => {
  it("invokes onClose when Escape key is pressed", () => {
    const testQueryClient = createTestQueryClient();
    let closed = false;

    render(() => (
      <QueryClientProvider client={testQueryClient}>
        <UserPreferencesProvider>
          <AgencySessionProvider session={createMockAgencySession({ agencyId: "sample" })}>
            <SettingsPopover
              isOpen={true}
              onClose={() => {
                closed = true;
              }}
            />
          </AgencySessionProvider>
        </UserPreferencesProvider>
      </QueryClientProvider>
    ));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(closed).toBe(true);
  });

  it("keeps the time field in place while a rider types and never stores an empty time", async () => {
    const storage = createMemoryPreferencesStorage(DEFAULT_PREFERENCES);
    render(() => (
      <QueryClientProvider client={createTestQueryClient()}>
        <UserPreferencesProvider storage={storage}>
          <AgencySessionProvider session={createMockAgencySession({ agencyId: "sample" })}>
            <SettingsPopover isOpen={true} onClose={() => {}} />
          </AgencySessionProvider>
        </UserPreferencesProvider>
      </QueryClientProvider>
    ));
    await fireEvent.click(screen.getByRole("tab", { name: /Commute/i }));
    const field = () => screen.getByLabelText<HTMLInputElement>("Morning Commute start time");
    const input = field();
    const savedStart = async () => (await storage.load()).commuteSchedules[0]?.start;

    // Typing 08 on the hour reports 00:30 after the first digit.
    await fireEvent.change(input, { target: { value: "00:30" } });
    expect(field()).toBe(input);
    await fireEvent.change(input, { target: { value: "08:30" } });
    expect(field()).toBe(input);
    expect(await savedStart()).toBe("08:30");

    await fireEvent.change(input, { target: { value: "" } });
    expect(await savedStart()).toBe("08:30");
    await fireEvent.blur(input);
    expect(input.value).toBe("08:30");
  });
});

// ---------------------------------------------------------------------------
// Regression guards for the settings-open page flash: the old full-viewport
// backdrop (`fixed inset-0 ... bg-black/40`) forced a whole-page composite on
// first open. These pin its removal and the outside-pointerdown replacement.
// ---------------------------------------------------------------------------
