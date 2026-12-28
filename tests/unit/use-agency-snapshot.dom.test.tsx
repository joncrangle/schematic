vi.mock("~/agencies/agencyCatalog", async () => {
  const { makeTestManifest, testAgencyCatalog } = await import("../helpers/agency-fixtures");
  const dated = makeTestManifest({ id: "dated", timezone: "America/Chicago" });
  return {
    agencyCatalog: [
      ...testAgencyCatalog,
      {
        ...testAgencyCatalog[0],
        manifest: { ...dated, attribution: { ...dated.attribution, showsUpdateTime: true } },
      },
    ],
  };
});
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, render, waitFor } from "@solidjs/testing-library";

/**
 * Core agency snapshot hook: polling freshness semantics at the shell seam.
 * A rejected poll must force the freshness badge STALE immediately while the
 * last good snapshot keeps aging underneath — never a fresh-looking all-clear.
 * The server-shipped freshness state acts as a ceiling: client-side
 * aging may degrade it over time but never upgrades it. Production fetches go
 * through the stable portable endpoint `GET /api/snapshot/:agencyId`.
 */

import { fetchSnapshotViaHttp, useAgencySnapshot } from "~/hooks/useAgencySnapshot";
import { queryClient } from "~/lib/queryClient";
import { installMemoryLocalStorage } from "../helpers/local-storage";
import type { AgencySnapshot } from "~/agencies/types";
import type { UiLocale } from "~/domain/locale";

const POLL_MS = 25;

const goodSnapshot = (overrides: Partial<AgencySnapshot> = {}): AgencySnapshot => ({
  agencyId: "sample",
  generatedAt: Date.now(),
  freshness: "live",
  alerts: [],
  ...overrides,
});

const jsonResponse = (snapshot: AgencySnapshot) => Response.json(snapshot);

function stubSnapshotFetch(
  impl: (agencyId: string, locale: string) => AgencySnapshot | Promise<AgencySnapshot>,
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const agencyId = decodeURIComponent(url.pathname.split("/").pop() ?? "sample");
    return jsonResponse(await impl(agencyId, url.searchParams.get("locale") ?? "en-CA"));
  });
}

function mountSnapshotHook(pollInterval = POLL_MS, agencyId = "sample") {
  let api!: ReturnType<typeof useAgencySnapshot>;
  render(() => {
    api = useAgencySnapshot(agencyId, pollInterval);
    return null;
  });
  return api;
}

beforeEach(() => {
  installMemoryLocalStorage();
  queryClient.clear();
  vi.stubGlobal(
    "fetch",
    stubSnapshotFetch((id) => goodSnapshot({ agencyId: id })),
  );
});

afterEach(() => {
  cleanup();
  queryClient.cancelQueries();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("fetchSnapshotViaHttp stable endpoint", () => {
  it("rejects non-2xx responses instead of rendering a fake all-clear", async () => {
    const transport = vi.fn(
      async () => new Response(JSON.stringify({ error: "down" }), { status: 503 }),
    );
    vi.stubGlobal("fetch", transport);

    await expect(
      fetchSnapshotViaHttp("sample", transport as unknown as typeof fetch),
    ).rejects.toThrow(/503/);
  });
});

describe("useAgencySnapshot freshness semantics", () => {
  it.each(["fresh visit", "agency switch"])(
    "shows unavailable status during a %s until that agency's response arrives",
    async (transition) => {
      const { createSignal } = await import("solid-js");
      const [agency, setAgency] = createSignal("sample");
      let resolve!: (snapshot: AgencySnapshot) => void;
      vi.stubGlobal(
        "fetch",
        stubSnapshotFetch((id) => {
          if (transition === "agency switch" && id === "sample") return goodSnapshot();
          return new Promise<AgencySnapshot>((done) => {
            resolve = done;
          });
        }),
      );
      let api!: ReturnType<typeof useAgencySnapshot>;
      render(() => {
        api = useAgencySnapshot(agency, 60_000);
        return null;
      });
      if (transition === "agency switch") {
        await waitFor(() => {
          if (api.snapshot()?.agencyId !== "sample") throw new Error("sample snapshot pending");
        });
        setAgency("regional");
        flush();
      }
      expect(api.snapshot()).toBeUndefined();
      expect(api.freshness().state).toBe("unavailable");
      await waitFor(() => expect(resolve).toBeTypeOf("function"));
      resolve(goodSnapshot({ agencyId: agency() }));
      await waitFor(() => expect(api.snapshot()?.agencyId).toBe(agency()));
      expect(api.freshness().state).toBe("live");
    },
  );

  it.each([
    ["the endpoint fails", () => new Response("outage", { status: 503 }), "503"],
    [
      "no alert source answers",
      () => jsonResponse(goodSnapshot({ freshness: "unavailable" })),
      "No alert source",
    ],
  ])("keeps the last snapshot, marked stale, while %s", async (_, outage, message) => {
    const transport = stubSnapshotFetch(() => goodSnapshot());
    vi.stubGlobal("fetch", transport);
    const api = mountSnapshotHook();

    await waitFor(() => expect(api.snapshot()?.agencyId).toBe("sample"));
    expect(api.freshness().state).toBe("live");

    transport.mockImplementation(async () => outage());

    // Stale immediately once the failed poll settles — not after the
    // 3-minute natural aging window.
    await waitFor(() => expect(api.freshness().state).toBe("stale"), { timeout: 5000 });
    expect(api.error()).toContain(message);
    // Last good snapshot retained (no fabricated reset).
    expect(api.snapshot()?.freshness).toBe("live");

    // Recovery: the port comes back → live again.
    transport.mockImplementation(async () => jsonResponse(goodSnapshot()));
    await waitFor(() => expect(api.freshness().state).toBe("live"), { timeout: 5000 });
    expect(api.error()).toBeNull();
  });

  it("uses the successful fetch timestamp and preserves compact English age text", async () => {
    const fetchedAt = Date.now() - 120_000;
    vi.stubGlobal(
      "fetch",
      stubSnapshotFetch(() =>
        goodSnapshot({ generatedAt: fetchedAt, sourceUpdatedAt: fetchedAt - 120_000 }),
      ),
    );
    const api = mountSnapshotHook();

    await waitFor(() => expect(api.snapshot()?.agencyId).toBe("sample"));
    expect(api.freshness().state).toBe("recent");
    expect(api.freshness().formattedText).toBe("Updated 2 minutes ago");
    expect(api.freshness().shortText).toBe("2m ago");
    expect(api.freshness().updateTimeText).toBeUndefined();
  });

  it("dates the source's last update where the agency asks, and keeps it through an outage", async () => {
    const transport = stubSnapshotFetch((agencyId) =>
      goodSnapshot({ agencyId, sourceUpdatedAt: Date.parse("2026-12-28T20:41:00Z") }),
    );
    vi.stubGlobal("fetch", transport);
    const api = mountSnapshotHook(POLL_MS, "dated");
    const chicagoTime = /^Updated Dec\.? 28, 2:41\sp\.?m\.?$/i;

    await waitFor(() => expect(api.freshness().updateTimeText).toMatch(chicagoTime));

    transport.mockImplementation(async () => new Response("outage", { status: 503 }));
    await waitFor(() => expect(api.freshness().state).toBe("stale"), { timeout: 5000 });
    expect(api.freshness().updateTimeText).toMatch(chicagoTime);
  });

  it("does not expose the previous language snapshot while the requested locale is pending", async () => {
    const { createSignal } = await import("solid-js");
    const [locale, setLocale] = createSignal<UiLocale>("en-CA");
    const englishSnapshot = goodSnapshot({
      alerts: [
        {
          id: "translated-alert",
          kind: "information",
          severity: "degraded",
          lifecycle: "active",
          scope: "network",
          title: "English alert title",
          description: "English alert body",
          startsAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const frenchSnapshot = goodSnapshot({
      alerts: [
        {
          id: "translated-alert",
          kind: "information",
          severity: "degraded",
          lifecycle: "active",
          scope: "network",
          title: "Titre français",
          description: "Texte français",
          startsAt: 1,
          updatedAt: 1,
        },
      ],
    });
    let resolveFrench!: (snapshot: AgencySnapshot) => void;
    const transport = stubSnapshotFetch((id, requestedLocale) => {
      if (requestedLocale === "fr-CA") {
        return new Promise<AgencySnapshot>((resolve) => {
          resolveFrench = resolve;
        });
      }
      return { ...englishSnapshot, agencyId: id };
    });
    vi.stubGlobal("fetch", transport);

    let api!: ReturnType<typeof useAgencySnapshot>;
    render(() => {
      api = useAgencySnapshot("sample", 60_000, undefined, locale);
      return null;
    });

    await waitFor(() => expect(api.snapshot()?.alerts[0]?.title).toBe("English alert title"));
    setLocale("fr-CA");
    await waitFor(() => {
      expect(transport.mock.calls.some(([input]) => String(input).endsWith("?locale=fr-CA"))).toBe(
        true,
      );
    });

    expect(api.snapshot()?.alerts[0]?.title).not.toBe("English alert title");
    expect(api.freshness().state).toBe("unavailable");
    await waitFor(() => expect(resolveFrench).toBeTypeOf("function"));
    resolveFrench({ ...frenchSnapshot, agencyId: "sample" });
    await waitFor(() => expect(api.snapshot()?.alerts[0]?.title).toBe("Titre français"));
  });

  it("retries a transient transport failure before surfacing the snapshot error", async () => {
    let attempts = 0;
    const transport = vi.fn(async (input: RequestInfo | URL) => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("Failed to fetch");
      expect(String(input)).toBe("/api/snapshot/sample?locale=en-CA");
      return jsonResponse(goodSnapshot());
    });
    vi.stubGlobal("fetch", transport);

    // Keep the retry assertion separate from the short polling cadence used by
    // the freshness tests; otherwise a scheduled third poll can race the
    // assertion after the transport retry has already succeeded.
    const api = mountSnapshotHook(60_000);

    await waitFor(() => expect(api.snapshot()?.agencyId).toBe("sample"));
    // Transient transport failure retries inside the fetch layer: at least
    // the failed attempt plus the retry reach the transport.
    expect(transport.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(api.error()).toBeNull();
  });
});
