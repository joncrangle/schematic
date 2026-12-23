// @vitest-environment happy-dom
/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES, encodeUserPreferences } from "~/domain/preferences/UserPreferences";
import {
  createLocalStoragePreferencesStorage,
  PREFERENCES_STORAGE_KEY,
} from "~/infrastructure/storage/PreferencesStorage";
import { MemoryLocalStorage } from "../helpers/fixtures";

let localStorage: MemoryLocalStorage;

beforeEach(() => {
  localStorage = new MemoryLocalStorage();
  Object.defineProperty(navigator, "languages", {
    configurable: true,
    value: ["en-US"],
  });
  Object.defineProperty(window, "localStorage", { configurable: true, value: localStorage });
  vi.stubGlobal("localStorage", localStorage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createLocalStoragePreferencesStorage", () => {
  it("uses the browser language when there is no saved preference", async () => {
    Object.defineProperty(navigator, "languages", {
      configurable: true,
      value: ["fr-FR", "en-CA"],
    });

    await expect(createLocalStoragePreferencesStorage().load()).resolves.toMatchObject({
      locale: "fr-CA",
    });
  });

  it("round-trips valid preferences through the domain codec", async () => {
    const preferences = {
      ...DEFAULT_PREFERENCES,
      reducedMotion: "reduce" as const,
      dateOrder: "dmy" as const,
      timeFormat: "24h" as const,
      unitSystem: "imperial" as const,
    };
    const storage = createLocalStoragePreferencesStorage();

    await storage.save(preferences);

    expect(localStorage.getItem(PREFERENCES_STORAGE_KEY)).toBe(encodeUserPreferences(preferences));
    await expect(storage.load()).resolves.toEqual(preferences);
  });

  it("returns defaults when reading storage throws", async () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("read failed");
    });

    await expect(createLocalStoragePreferencesStorage().load()).resolves.toEqual(
      DEFAULT_PREFERENCES,
    );
  });
});
