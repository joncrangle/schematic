vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// @vitest-environment happy-dom
import { describe, expect, it, afterEach, beforeEach, onTestFinished, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { FavouritesTab } from "~/components/settings/FavouritesTab";
import { UserPreferencesProvider, useUserPreferences } from "~/context/UserPreferencesContext";
import { AgencySessionProvider } from "~/context/AgencySessionContext";
import { createMockAgencySession } from "../helpers/mockAgencySession";
import { getAgencyById } from "~/agencies/browserRegistry";

/**
 * The catalog RPC is mocked so rejection semantics are observable in
 * unit tests without network access.
 */
const fetchAllRoutesCatalog = vi.hoisted(() => vi.fn());
const fetchRoutesMetadata = vi.hoisted(() => vi.fn());
vi.mock("~/services/surface/SurfaceClient", () => ({
  fetchAllRoutesCatalogViaHttp: fetchAllRoutesCatalog,
  fetchRoutesMetadata,
}));

beforeEach(() => {
  if (typeof window !== "undefined" && window.localStorage) {
    window.localStorage.clear();
  }
  fetchAllRoutesCatalog.mockReset();
  fetchAllRoutesCatalog.mockResolvedValue([]);
  fetchRoutesMetadata.mockReset();
  fetchRoutesMetadata.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  if (typeof window !== "undefined" && window.localStorage) {
    window.localStorage.clear();
  }
});

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
}

function renderWithProviders(ui: () => any, client = createTestQueryClient(), agencyId = "sample") {
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.clear();
    } catch {}
  }
  const session = createMockAgencySession({ agencyId });
  return render(() => (
    <QueryClientProvider client={client}>
      <UserPreferencesProvider>
        <AgencySessionProvider session={session}>{ui()}</AgencySessionProvider>
      </UserPreferencesProvider>
    </QueryClientProvider>
  ));
}

describe("FavouritesTab Management Component", () => {
  it("renders favourite stations list and removes station on click", async () => {
    function TestWrapper() {
      const { toggleFavouriteStation } = useUserPreferences();

      return (
        <div>
          <button
            type="button"
            data-testid="add-station"
            onClick={() => toggleFavouriteStation("sample", "Hub")}
          >
            Add
          </button>
          <FavouritesTab />
        </div>
      );
    }

    renderWithProviders(() => <TestWrapper />);

    // Add station
    const addBtn = screen.getByTestId("add-station");
    await fireEvent.click(addBtn);

    // Verify station is rendered
    expect(screen.getByText("Hub")).toBeDefined();

    // Find and click remove button
    const removeBtn = screen.getByLabelText("Remove Hub from favourites");
    expect(removeBtn).toBeDefined();

    await fireEvent.click(removeBtn);

    // Verify empty state returns
    expect(
      screen.getByText("No favourite stations yet — star one from its station popover on the map."),
    ).toBeDefined();
  });

  it("shows a saved route by its short name, not the ID it was saved under", async () => {
    fetchRoutesMetadata.mockResolvedValue([
      { id: "16413", shortName: "A", longName: "", routeType: "bus" },
    ]);
    function TestWrapper() {
      const { toggleFavouriteSurfaceRoute } = useUserPreferences();

      return (
        <div>
          <button type="button" onClick={() => toggleFavouriteSurfaceRoute("sample", "16413")}>
            Add route
          </button>
          <FavouritesTab />
        </div>
      );
    }
    fetchAllRoutesCatalog.mockResolvedValue([
      { id: "16413", shortName: "A", longName: "", routeType: "bus" },
    ]);

    renderWithProviders(() => <TestWrapper />);
    await fireEvent.click(screen.getByText("Add route"));

    expect(await screen.findByLabelText("Remove Route A from favourites")).toBeDefined();
    expect(screen.queryByText("16413")).toBeNull();
  });

  it("names a searched route by its long name where short names are only feed IDs", async () => {
    const manifest = getAgencyById("sample")!.manifest as { internalRouteNumbers?: boolean };
    manifest.internalRouteNumbers = true;
    onTestFinished(() => void delete manifest.internalRouteNumbers);
    fetchAllRoutesCatalog.mockResolvedValue([
      { id: "36921", shortName: "36921", longName: "Empire Service", routeType: "rail" },
    ]);
    renderWithProviders(() => <FavouritesTab />);

    await fireEvent.input(screen.getByRole("textbox"), { target: { value: "empire" } });

    expect(await screen.findByLabelText("Add Empire Service to favourites")).toBeDefined();
    expect(screen.queryByText(/36921/)).toBeNull();
  });

  it("renders a genuine error state when the route catalog rejects — never the empty message", async () => {
    fetchAllRoutesCatalog.mockRejectedValue(new Error("catalog down"));

    renderWithProviders(() => <FavouritesTab />);

    const searchInput = screen.getByPlaceholderText(
      "Search routes by number or name...",
    ) as HTMLInputElement;
    await fireEvent.input(searchInput, { target: { value: "Eglinton" } });

    // Shared client retries once (~1s backoff) before the error lands.
    await waitFor(
      () => expect(screen.getByText(/couldn't load the route catalog/i)).toBeDefined(),
      { timeout: 5000 },
    );

    // A rejection must never masquerade as a no-results answer.
    expect(screen.queryByText(/No routes found matching/)).toBeNull();

    // Recovery: catalog comes back → retry repopulates results.
    fetchAllRoutesCatalog.mockResolvedValue([
      { id: "32", shortName: "32", longName: "Eglinton West", routeType: "bus" },
    ]);
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(screen.getByText("Matching Routes (1)")).toBeDefined(), {
      timeout: 5000,
    });
  });
});
