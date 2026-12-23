import { describe, expect, it } from "vitest";
import { extractStrongTitle, stripHtml } from "~/infrastructure/realtime/stripHtml";

describe("stripHtml (Core GTFS-RT alert text)", () => {
  it("strips tags and decodes a GRT-style detour body", () => {
    expect(
      stripHtml(
        "<strong>Emergency detour on Route 6</strong> <br />Emergency detour on Route 6 Bridge-Courtland. <br />Closed stop: 4051. <br />Use alternate stop: 4038.",
      ),
    ).toBe(
      "Emergency detour on Route 6\nEmergency detour on Route 6 Bridge-Courtland.\nClosed stop: 4051.\nUse alternate stop: 4038.",
    );
  });

  it("does not lift a title from stylesheet or script contents", () => {
    expect(
      extractStrongTitle(
        '<script>const text = "<strong>Hidden title</strong>";</script><strong>Rider title</strong>',
      ),
    ).toBe("Rider title");
  });
});
