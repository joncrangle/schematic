// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InterchangeBadgeMarker } from "~/components/map/InterchangeBadgeMarker";
import type { InterchangeBadgeInfo, PositionedInterchangeBadge } from "~/core/map";

const badgeInfo: readonly InterchangeBadgeInfo[] = [
  {
    hubId: "union",
    activeStationId: "union",
    activeStationName: "Union",
    targetAgencyId: "go",
    targetAgencyName: "GO Transit",
    targetStationId: "union",
    targetStationName: "Union",
    agencyLabel: "GO",
    mode: "rail",
    color: "#00853F",
    x: 100,
    y: 200,
  },
  {
    hubId: "union",
    activeStationId: "union",
    activeStationName: "Union",
    targetAgencyId: "yrt",
    targetAgencyName: "York Region Transit",
    targetStationId: "union",
    targetStationName: "Union",
    agencyLabel: "YRT",
    color: "#004B87",
    x: 100,
    y: 200,
  },
];

const badges: readonly PositionedInterchangeBadge[] = badgeInfo.map((badge, index) => ({
  ...badge,
  width: 42,
  height: 18,
  rectY: -9,
  cornerRadius: 9,
  transformOrigin: "21px 0px",
  xOffsetFromCenter: index === 0 ? -44 : 2,
  yOffsetFromCenter: 0,
  rowTotalWidth: 88,
  textX: 19,
  hasIcon: true,
  isCompact: false,
}));

afterEach(cleanup);

describe("InterchangeBadgeMarker", () => {
  it("renders peer agencies as an inline accessible row and switches on pointer or keyboard action", () => {
    const onSelect = vi.fn();
    const { container } = render(() => (
      <svg>
        <InterchangeBadgeMarker badges={badges} onSelect={onSelect} />
      </svg>
    ));

    const controls = container.querySelectorAll('[role="button"]');
    expect(controls).toHaveLength(2);
    expect(controls[0]?.getAttribute("aria-label")).toBe("Switch to GO Transit at Union");
    expect(container.textContent).toContain("GO");
    expect(container.textContent).toContain("⇄ YRT");

    fireEvent.click(controls[0]!);
    fireEvent.keyDown(controls[1]!, { key: "Enter" });

    expect(onSelect).toHaveBeenNthCalledWith(1, badges[0]);
    expect(onSelect).toHaveBeenNthCalledWith(2, badges[1]);
  });

  it("renders no interactive controls in hidden mode", () => {
    const { container } = render(() => (
      <svg>
        <InterchangeBadgeMarker badges={[]} onSelect={vi.fn()} />
      </svg>
    ));

    expect(container.querySelectorAll('[role="button"]')).toHaveLength(0);
    expect(container.querySelector(".interchange-badge-row")).toBeNull();
  });
});
