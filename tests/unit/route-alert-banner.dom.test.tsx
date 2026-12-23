// @vitest-environment happy-dom
import { describe, expect, it, afterEach } from "vitest";
import { flush } from "solid-js";
import { render, screen, cleanup } from "@solidjs/testing-library";
import { RouteAlertBanner, AlertAccordionItem } from "~/components/route/RouteAlertBanner";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { DEFAULT_PREFERENCES } from "~/domain/preferences/UserPreferences";
import { I18nProvider } from "~/i18n/I18nContext";
import { en } from "~/i18n/en";
import { fr } from "~/i18n/fr";
import { makeAlert } from "../helpers/fixtures";

afterEach(cleanup);

describe("RouteAlertBanner presentation", () => {
  it("localizes a French directional chip while preserving the operator title", async () => {
    const title = "Ligne 97 : Retards en direction du sud";
    const description = "Les retards continuent en direction du sud.";

    render(() => (
      <UserPreferencesProvider
        storage={{
          load: async () => ({ ...DEFAULT_PREFERENCES, locale: "fr-CA" }),
          save: async () => {},
        }}
      >
        <I18nProvider loadDictionary={async (locale) => (locale === "fr-CA" ? fr : en)}>
          <RouteAlertBanner alerts={[makeAlert({ title, description })]} />
        </I18nProvider>
      </UserPreferencesProvider>
    ));

    expect(await screen.findByText(title)).toBeDefined();
    expect(screen.getByText("[Direction sud]")).toBeDefined();
    screen.getByRole("button").click();
    flush();
    expect(screen.getByText(description)).toBeDefined();
  });

  it("calls onToggle when an item's button is clicked", () => {
    let called = false;
    render(() => (
      <AlertAccordionItem
        alert={makeAlert({ title: "97 Yonge: Delay" })}
        isExpanded={false}
        onToggle={() => {
          called = true;
        }}
      />
    ));
    screen.getByRole("button").click();
    expect(called).toBe(true);
  });

  it("never renders a duplicate title paragraph when the description is identical to the title", () => {
    render(() => (
      <AlertAccordionItem
        alert={makeAlert({ title: "97 Yonge: Delay", description: "97 Yonge: Delay" })}
        isExpanded={true}
        onToggle={() => {}}
      />
    ));
    expect(screen.getAllByText("97 Yonge: Delay").length).toBe(1);
  });
});

describe("RouteAlertBanner", () => {
  it("renders a labelled region listing every alert", () => {
    render(() => (
      <RouteAlertBanner
        alerts={[
          makeAlert({ id: "alert_yonge_delay", title: "97 Yonge: Construction delay" }),
          makeAlert({ id: "alert_carlton_short", title: "506 Carlton: Short turn" }),
        ]}
      />
    ));
    expect(screen.getByRole("region", { name: "Route service alerts" })).toBeDefined();
    expect(screen.getByText("97 Yonge: Construction delay")).toBeDefined();
    expect(screen.getByText("506 Carlton: Short turn")).toBeDefined();
  });
});
