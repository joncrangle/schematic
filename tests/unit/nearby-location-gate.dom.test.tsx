// @vitest-environment happy-dom
import { afterEach, describe, it, expect, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { NearbyLocationGate } from "../../src/components/nearby/NearbyLocationGate";

type GateProps = Parameters<typeof NearbyLocationGate>[0];

function baseProps(overrides: Partial<GateProps> = {}): GateProps {
  return {
    status: "idle",
    spoofActive: false,
    onRequestPermission: vi.fn(),
    onDeferPriming: vi.fn(),
    ...overrides,
  } as GateProps;
}

afterEach(() => cleanup());

describe("NearbyLocationGate", () => {
  it("renders the idle priming card and actions", () => {
    const { getByText, getByRole } = render(() => (
      <NearbyLocationGate {...baseProps({ status: "idle" })} />
    ));

    expect(getByText("Find Nearby Transit")).toBeTruthy();
    expect(getByRole("button", { name: "Not Now" })).toBeTruthy();
    expect(getByRole("button", { name: "Allow Location" })).toBeTruthy();
  });

  it("renders the prompting state with hasData=true", () => {
    const { queryByText } = render(() => (
      <NearbyLocationGate {...baseProps({ status: "prompting", hasData: true })} />
    ));

    expect(queryByText("Waiting for Permission") !== null).toBe(false);
  });

  it.each([
    { status: "denied" as const, heading: "Location Permission Denied" },
    { status: "expired" as const, heading: "Location Expired" },
  ])("renders the $status failure card with retry", ({ status, heading }) => {
    const { getByText, getByRole } = render(() => (
      <NearbyLocationGate {...baseProps({ status })} />
    ));

    expect(getByText(heading)).toBeTruthy();
    expect(getByRole("button", { name: "Try Again" })).toBeTruthy();
  });

  it("shows a provider error when supplied and uses generic copy otherwise", () => {
    const fallback = render(() => <NearbyLocationGate {...baseProps({ status: "unavailable" })} />);
    expect(fallback.getByText("Unable to determine your current location.")).toBeTruthy();
    fallback.unmount();

    const custom = render(() => (
      <NearbyLocationGate {...baseProps({ status: "unavailable", errorMessage: "GPS chip sad" })} />
    ));
    expect(custom.getByText("GPS chip sad")).toBeTruthy();
    expect(custom.queryByText("Unable to determine your current location.")).toBeNull();
  });
});
