// Cold-boot cases reset app modules to recreate the location singleton. Keep
// the real Solid runtime and DOM event delegation shared with the statically
// imported testing library; reloading them leaves later portal clicks unhandled.
vi.mock("solid-js", async (importOriginal) => importOriginal());
vi.mock("@solidjs/web", async (importOriginal) => importOriginal());
vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, cleanup, fireEvent as baseFireEvent } from "@solidjs/testing-library";
import { flush } from "solid-js";

const fireEvent = new Proxy(baseFireEvent, {
  get(target, prop, receiver) {
    const orig = Reflect.get(target, prop, receiver);
    if (typeof orig === "function") {
      return (...args: unknown[]) => {
        const result = (orig as Function).apply(target, args);
        flush();
        return result;
      };
    }
    return orig;
  },
});

/**
 * SpoofDrawer: left-quarter map trigger plus spoof panel for developer
 * location pinning. Visible only in dev builds via the shared isDevServer()
 * helper. Panel geometry is responsive (popover <md, left sheet >=md) with
 * NearbyFloatingPill-style outside-pointerdown close; these tests assert
 * behavior at public seams, not breakpoint styling.
 */

const mocks = vi.hoisted(() => ({ isDevBuild: true }));
vi.mock("~/lib/devFlags", () => ({ isDevServer: () => mocks.isDevBuild }));
import { SPOOF_STORAGE_KEY } from "~/lib/location-source";
import { installMemoryLocalStorage } from "../helpers/local-storage";

/**
 * Resolves the location ladder from the CURRENT module registry. Suites that
 * vi.resetModules() produce a fresh singleton, so reads must never bind to a
 * stale first import.
 */
async function ladderNow() {
  return (await import("~/hooks/useGeolocation")).getLocationLadder();
}

beforeEach(() => {
  mocks.isDevBuild = true;
  installMemoryLocalStorage();
});

afterEach(async () => {
  cleanup();
  (await ladderNow()).clearSpoof();
  vi.unstubAllGlobals();
});

type CoordinationModule = typeof import("~/context/NearbyCoordinationContext");
type ShellSessionModule = typeof import("~/lib/shellSession");
type NearbyFocusModule = typeof import("~/components/nearby/nearbyFocus");

/**
 * Resolves the drawer and its coordination context from the SAME module
 * registry. Some suites vi.resetModules() first (persisted-spoof restore,
 * local-address coarse-ip); context identity is per-module-instance, so a
 * stale provider can never wrap a freshly-imported drawer.
 */
async function loadSpoofDrawer(): Promise<{
  mod: typeof import("~/components/map/SpoofDrawer");
  ctx: CoordinationModule;
  shell: ShellSessionModule;
  focus: NearbyFocusModule;
}> {
  const [mod, ctx, shell, focus] = await Promise.all([
    import("~/components/map/SpoofDrawer"),
    import("~/context/NearbyCoordinationContext"),
    import("~/lib/shellSession"),
    import("~/components/nearby/nearbyFocus"),
  ]);
  return { mod, ctx, shell, focus };
}

/**
 * Mounts the drawer under a mandatory NearbyCoordinationProvider built from
 * the same registry's factory. Pass an open signal pair to drive the
 * coordinated nearby state from the test.
 */
async function mountDrawer() {
  const { mod, ctx, shell, focus } = await loadSpoofDrawer();
  const session = shell.createShellSession();
  const coordination = ctx.createNearbyCoordination(session, focus.createNearbyFocusAdapter());
  const ui = render(() => (
    <ctx.NearbyCoordinationProvider value={coordination}>
      <mod.SpoofDrawer />
    </ctx.NearbyCoordinationProvider>
  ));
  return { mod, setNearbyOpen: session.setNearbyOpen, ...ui };
}

function openDialog() {
  fireEvent.click(screen.getByRole("button", { name: "Location spoof settings" }));
  return screen.getByRole("dialog", { name: "Location spoof settings" });
}

describe("SpoofDrawer open/close", () => {
  it("does not close on a pointerdown on the trigger (trigger owns toggle)", async () => {
    await mountDrawer();
    const trigger = screen.getByRole("button", { name: "Location spoof settings" });
    fireEvent.click(trigger);

    // pointerdown precedes click; the outside-close handler must ignore it so
    // the trigger's onClick can complete its toggle without flicker.
    fireEvent.pointerDown(trigger);
    expect(screen.queryByRole("dialog", { name: "Location spoof settings" })).not.toBeNull();

    fireEvent.click(trigger);
    expect(screen.queryByRole("dialog", { name: "Location spoof settings" })).toBeNull();
  });
});

describe("SpoofDrawer spoof application", () => {
  async function mountAndOpen() {
    await mountDrawer();
    openDialog();
  }

  function latitudeInput(): HTMLInputElement {
    return screen.getByLabelText("Latitude") as HTMLInputElement;
  }

  it("offers Apply changes while active drafts diverge, and applies them", async () => {
    await mountAndOpen();
    fireEvent.click(screen.getByRole("button", { name: /Hub Plaza/ }));
    fireEvent.click(screen.getByRole("button", { name: "Start spoofing" }));
    expect(screen.queryByRole("button", { name: "Apply changes" })).toBeNull();

    fireEvent.change(latitudeInput(), { target: { value: "43.7051" } });
    const apply = screen.getByRole("button", { name: "Apply changes" });
    expect((await ladderNow()).effectiveFix().fix?.latitude).toBe(43.5);

    fireEvent.click(apply);

    expect((await ladderNow()).effectiveFix().fix?.latitude).toBe(43.7051);
    expect(screen.queryByRole("button", { name: "Apply changes" })).toBeNull();
  });
});

describe("SpoofDrawer coverage preview", () => {
  it("reports Sample Transit resolution for an in-bbox draft", async () => {
    await mountDrawer();
    openDialog();

    expect(screen.getByText("Resolves to: Sample Transit")).toBeDefined();
  });
});

describe("SpoofDrawer persisted-spoof restore", () => {
  function latitudeInput(): HTMLInputElement {
    return screen.getByLabelText("Latitude") as HTMLInputElement;
  }

  function longitudeInput(): HTMLInputElement {
    return screen.getByLabelText("Longitude") as HTMLInputElement;
  }

  /** Page-refresh shape: storage holds an applied spoof, but the hook
   *  singleton re-imports with a null signal (the SSR pass has no storage),
   *  so nothing claims dev-spoof until the root's post-mount restore runs.
   *  Module reset gives this test its own pristine hook+drawer pair sharing
   *  one fresh registry, mirroring a cold page load. */
  async function mountWithPersistedSpoof() {
    localStorage.setItem(
      SPOOF_STORAGE_KEY,
      JSON.stringify({
        latitude: 43.5,
        longitude: -79.5,
        accuracyMeters: 10,
        appliedAt: Date.now(),
      }),
    );
    vi.resetModules();
    const hook = await import("~/hooks/useGeolocation");
    await mountDrawer();
    expect(hook.getLocationLadder().effectiveFix().source).not.toBe("dev-spoof");
    hook.getLocationLadder().restorePersistedSpoof();
    expect(hook.getLocationLadder().effectiveFix().source).toBe("dev-spoof");
  }

  it("seeds draft inputs from the restored spoof when opened after restore", async () => {
    await mountWithPersistedSpoof();

    fireEvent.click(screen.getByRole("button", { name: "Location spoof settings" }));

    // Drafts reflect the CURRENT applied position at open time, not the
    // creation-time defaults — otherwise isSpoofing() plus stale defaults
    // immediately offer a spurious "Apply changes".
    expect(latitudeInput().value).toBe("43.5");
    expect(longitudeInput().value).toBe("-79.5");
    expect(screen.getByRole("button", { name: "Stop spoofing" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Apply changes" })).toBeNull();
  });
});

describe("SpoofDrawer Auto (agency-less) spoofing", () => {
  function agencySelect(): HTMLSelectElement {
    return screen.getByLabelText("Agency") as HTMLSelectElement;
  }

  it("reseeds Auto from an agency-less persisted spoof on cold boot", async () => {
    localStorage.setItem(
      SPOOF_STORAGE_KEY,
      JSON.stringify({
        latitude: 0,
        longitude: -30,
        accuracyMeters: 10,
        appliedAt: Date.now(),
      }),
    );
    vi.resetModules();
    const hook = await import("~/hooks/useGeolocation");
    await mountDrawer();
    hook.getLocationLadder().restorePersistedSpoof();

    fireEvent.click(screen.getByRole("button", { name: "Location spoof settings" }));

    expect(agencySelect().value).toBe("");
    expect(screen.getByRole("button", { name: "Stop spoofing" })).toBeDefined();
  });
});
