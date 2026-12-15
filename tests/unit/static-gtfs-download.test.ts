import { describe, expect, it, vi } from "vitest";
import { fetchStaticGtfs, GtfsDownloadError } from "~/infrastructure/gtfs/download";

const url = "https://example.test/gtfs";
const navigation = {
  "User-Agent": expect.stringContaining("Macintosh"),
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate, br",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Upgrade-Insecure-Requests": "1",
};
const text = (value: string) => new TextEncoder().encode(value);

describe("fetchStaticGtfs", () => {
  it.each([
    { name: "no profile", profile: undefined, headers: { Accept: "application/zip" } },
    { name: "browser-navigation", profile: "browser-navigation" as const, headers: navigation },
  ])("sends the $name headers through fetch", async ({ profile, headers }) => {
    const fetch = vi.fn(async () => new Response("zip"));
    await fetchStaticGtfs(url, { profile, accept: "application/zip", fetch, curl: null });
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ headers }));
  });

  it("does not use curl without a profile", async () => {
    const curl = vi.fn();
    await fetchStaticGtfs(url, {
      accept: "*/*",
      fetch: async () => new Response("zip"),
      curl,
    });
    expect(curl).not.toHaveBeenCalled();
  });

  it("returns the final response of a redirected curl download", async () => {
    const curl = vi.fn(async () =>
      text(
        "HTTP/2 302 \r\nlocation: https://example.test/document\r\ncontent-length: 174\r\n\r\n" +
          'HTTP/2 200 \r\ncontent-type: application/zip\r\netag: "v2"\r\ncontent-encoding: gzip\r\n\r\n' +
          "PK\r\n\r\nbody",
      ),
    );
    const response = await fetchStaticGtfs(url, {
      profile: "browser-navigation",
      accept: "*/*",
      curl,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"v2"');
    // curl has already decoded the body.
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.text()).toBe("PK\r\n\r\nbody");
    expect(curl).toHaveBeenCalledWith(
      expect.arrayContaining(["Sec-Fetch-Mode: navigate", "--location", url]),
      undefined,
    );
  });

  it("returns a blocked curl download with its HTTP status", async () => {
    const response = await fetchStaticGtfs(url, {
      profile: "browser-navigation",
      accept: "*/*",
      curl: async () => text("HTTP/2 403 \r\ncontent-type: text/html\r\n\r\ndenied"),
    });
    expect(response.status).toBe(403);
    expect(response.ok).toBe(false);
  });

  it("rejects curl output that holds no HTTP response", async () => {
    await expect(
      fetchStaticGtfs(url, {
        profile: "browser-navigation",
        accept: "*/*",
        curl: async () => text(""),
      }),
    ).rejects.toBeInstanceOf(GtfsDownloadError);
  });
});
