// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES, type UserPreferences } from "~/domain/preferences/UserPreferences";
import { UserPreferencesProvider, useUserPreferences } from "~/context/UserPreferencesContext";
import { I18nProvider, useI18n } from "~/i18n/I18nContext";
import { en, type TranslationDictionary } from "~/i18n/en";
import type { UiLocale } from "~/domain/locale";
import { fr } from "~/i18n/fr";
import type { PreferencesStorage } from "~/infrastructure/storage/PreferencesStorage";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function memoryStorage(preferences: UserPreferences): PreferencesStorage {
  return { load: async () => preferences, save: async () => {} };
}

function Probe(props: { readonly onMount?: () => void }) {
  const preferences = useUserPreferences();
  const i18n = useI18n();
  const [count, setCount] = createSignal(1);
  props.onMount?.();
  return (
    <section>
      <p>{i18n.t("Language")}</p>
      <output data-testid="plural-result">{i18n.plural("Push recipient count", 5)}</output>
      <output data-testid="display-locale">{i18n.displayLocale()}</output>
      <output data-testid="count">{count()}</output>
      <button aria-label="increment" onClick={() => setCount((value) => value + 1)}>
        Increment
      </button>
      <button
        aria-label="select French"
        onClick={() => preferences.setPreference("locale", "fr-CA")}
      >
        French
      </button>
      <button
        aria-label="select English"
        onClick={() => preferences.setPreference("locale", "en-CA")}
      >
        English
      </button>
    </section>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.lang = "en-CA";
});

describe("I18nProvider loading and switching", () => {
  it("ignores an older locale load after the rider switches back", async () => {
    const frenchLoad = deferred<TranslationDictionary>();
    const loadDictionary = vi.fn((locale: UiLocale) =>
      locale === "fr-CA" ? frenchLoad.promise : Promise.resolve(en),
    );
    render(() => (
      <UserPreferencesProvider storage={memoryStorage(DEFAULT_PREFERENCES)}>
        <I18nProvider loadDictionary={loadDictionary}>
          <Probe />
        </I18nProvider>
      </UserPreferencesProvider>
    ));

    await screen.findByText("Language");
    fireEvent.click(screen.getByRole("button", { name: "select French" }));
    await waitFor(() => expect(loadDictionary).toHaveBeenCalledWith("fr-CA"));
    fireEvent.click(screen.getByRole("button", { name: "select English" }));
    expect(await screen.findByText("Language")).toBeTruthy();
    frenchLoad.resolve(fr);
    await waitFor(() => expect(document.documentElement.lang).toBe("en-CA"));
    expect(screen.queryByText("Langue")).toBeNull();
  });

  it("uses English chrome and lang metadata when the selected bundle fails", async () => {
    const failure = vi.fn(async (_locale: UiLocale) => {
      throw new Error("chunk missing");
    });
    render(() => (
      <UserPreferencesProvider storage={memoryStorage({ ...DEFAULT_PREFERENCES, locale: "fr-CA" })}>
        <I18nProvider loadDictionary={failure}>
          <Probe />
        </I18nProvider>
      </UserPreferencesProvider>
    ));
    expect(await screen.findByText("Language")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("display-locale").textContent).toBe("en-CA"));
    expect(document.documentElement.lang).toBe("en-CA");
    expect(failure).toHaveBeenCalledWith("fr-CA");
  });
});
