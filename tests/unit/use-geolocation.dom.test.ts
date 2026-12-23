vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createComponent } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { STORAGE_KEY_COORDS, type Coordinates } from "../../src/domain/location/locationLadder";
import { installMemoryLocalStorage } from "../helpers/local-storage";
import { loadHook, withMount } from "../helpers/geolocation-harness";

// Spoof operations (persisted restore included) are gated behind
// isDevServer(); pin the dev build so the root-route wiring tests below
// exercise an armed gate regardless of the ambient import.meta.env.
const mocks = vi.hoisted(() => ({ isDevBuild: true }));
vi.mock("~/lib/devFlags", () => ({ isDevServer: () => mocks.isDevBuild }));

const KEY_COORDS = STORAGE_KEY_COORDS;

/**
 * Resolves the location ladder from the CURRENT module registry. Suites that
 * vi.resetModules() produce a fresh singleton, so reads must never bind to a
 * stale first import.
 */
async function ladderNow() {
  return (await import("../../src/hooks/useGeolocation")).getLocationLadder();
}

function seedCoords(timestampMs: number): void {
  const coords: Coordinates = {
    latitude: 43.6709,
    longitude: -79.3857,
    accuracy: 15,
    timestamp: timestampMs,
  };
  localStorage.setItem(KEY_COORDS, JSON.stringify(coords));
}

beforeEach(() => {
  mocks.isDevBuild = true;
  installMemoryLocalStorage();
});

afterEach(async () => {
  cleanup();
  (await ladderNow()).clearSpoof();
  vi.useRealTimers();
});

describe("useGeolocation permission & underground state machine", () => {
  it("restores a fresh underground cache as granted on init", async () => {
    seedCoords(Date.now() - 60_000);
    const mod = await loadHook();
    const { api, dispose } = withMount(mod.useGeolocation);

    expect(api.status()).toBe("granted");
    expect(api.coords()?.latitude).toBe(43.6709);
    expect(api.effectiveFix()).toEqual({
      fix: {
        latitude: 43.6709,
        longitude: -79.3857,
        accuracy: 15,
        timestamp: expect.any(Number),
      },
      source: "gps",
    });
    dispose();
  });
});

describe("Root route dev-spoof restore wiring", () => {
  const templateInnerHtmlDescriptor = Object.getOwnPropertyDescriptor(
    HTMLTemplateElement.prototype,
    "innerHTML",
  );
  if (templateInnerHtmlDescriptor?.set && templateInnerHtmlDescriptor.get) {
    const { get: getTemplateInnerHtml, set: setTemplateInnerHtml } = {
      get: templateInnerHtmlDescriptor.get,
      set: templateInnerHtmlDescriptor.set,
    };
    Object.defineProperty(HTMLTemplateElement.prototype, "innerHTML", {
      configurable: true,
      get: getTemplateInnerHtml,
      set(value: string) {
        const shell = value.trimStart().startsWith("<html");
        if (!shell) {
          setTemplateInnerHtml.call(this, value);
          return;
        }
        setTemplateInnerHtml.call(
          this,
          value
            .replace(/<html\b[^>]*>/gi, '<div data-ttc-test-shell="html">')
            .replace(/<\/html>/gi, "</div>")
            .replace(/<head\b[^>]*>/gi, '<div data-ttc-test-shell="head">')
            .replace(/<\/head>/gi, "</div>")
            .replace(/<body\b[^>]*>/gi, '<div data-ttc-test-shell="body">')
            .replace(/<\/body>/gi, "</div>"),
        );
      },
    });
  }

  async function mountRealRoot() {
    vi.resetModules();
    const [hookMod, appMod] = await Promise.all([
      import("~/hooks/useGeolocation"),
      import("~/AppRoot"),
    ]);
    render(() => createComponent(appMod.default, {}));
    return hookMod;
  }

  it("the same mount without a persisted spoof never claims dev-spoof", async () => {
    const hook = await mountRealRoot();
    expect(hook.getLocationLadder().effectiveFix().source).not.toBe("dev-spoof");
  });
});
