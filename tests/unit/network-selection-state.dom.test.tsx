// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { flush } from "solid-js";
import { afterEach, expect, it } from "vitest";
import { allProviders } from "~/agencies/browserRegistry";
import { NetworkSelectionState } from "~/components/NetworkSelectionState";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { DEFAULT_PREFERENCES } from "~/domain/preferences/UserPreferences";
import { I18nProvider } from "~/i18n/I18nContext";

afterEach(cleanup);

it("tells apart networks that share a name, and finds one by where it runs", async () => {
  render(() => (
    <UserPreferencesProvider
      storage={{ load: async () => DEFAULT_PREFERENCES, save: async () => {} }}
    >
      <I18nProvider>
        <NetworkSelectionState
          providers={allProviders().filter(({ manifest }) => manifest.name === "Link Transit")}
          hasLocation={false}
          status="denied"
          onSelectAgency={() => undefined}
          onRequestLocation={() => undefined}
        />
      </I18nProvider>
    </UserPreferencesProvider>
  ));
  await screen.findAllByRole("listitem");
  const rows = () => screen.getAllByRole("listitem").map((row) => row.textContent);
  expect(new Set(rows()).size).toBe(2);

  fireEvent.input(screen.getByRole("textbox"), { target: { value: "wenatchee" } });
  flush();
  expect(rows()).toEqual([expect.stringContaining("Washington")]);
});
