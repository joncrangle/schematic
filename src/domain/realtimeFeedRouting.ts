import type { RealtimeFeedConfig } from "~/agencies/types";

export type NetworkDocumentFeed = Extract<
  RealtimeFeedConfig,
  {
    kind:
      | "zenbus"
      | "tsimobile"
      | "train_map"
      | "station_timetables"
      | "ferry_sailing_boards"
      | "ferry_vessel_sailings"
      | "swiftly"
      | "samsara_boards"
      | "cityway"
      | "buswhere"
      | "peak_transit"
      | "cadavl_swiv"
      | "passio"
      | "hubup"
      | "transloc"
      | "downtowner"
      | "etaspot"
      | "opentripplanner"
      | "bustime"
      | "connexionz"
      | "tripspark"
      | "infoweb"
      | "coachtracker_boards"
      | "arrival_pages"
      | "route_stop_etas"
      | "rt_predictions"
      | "webwatch";
  }
>;

/** A network document owns departures; supplemental fleet feeds may add vehicle-only services. */
export function resolveNetworkDocumentFeed(
  feeds: readonly RealtimeFeedConfig[],
): NetworkDocumentFeed | undefined {
  const networkFeed = feeds.map(networkDocumentFeed).find((feed) => feed !== undefined);
  if (networkFeed && feeds.filter((feed) => feed.kind !== "fleet_integrations").length !== 1)
    throw new Error("A network document must be the sole realtime feed");
  return networkFeed;
}

/** Exhaustive format routing: a new kind must get a Core owner before it compiles. */
export function networkDocumentFeed(feed: RealtimeFeedConfig): NetworkDocumentFeed | undefined {
  switch (feed.kind) {
    case "zenbus":
    case "tsimobile":
    case "train_map":
    case "station_timetables":
    case "swiftly":
    case "samsara_boards":
    case "cityway":
    case "buswhere":
    case "peak_transit":
    case "cadavl_swiv":
    case "passio":
    case "hubup":
    case "transloc":
    case "downtowner":
    case "etaspot":
    case "opentripplanner":
    case "bustime":
    case "connexionz":
    case "tripspark":
    case "infoweb":
    case "coachtracker_boards":
    case "arrival_pages":
    case "route_stop_etas":
    case "rt_predictions":
    case "webwatch":
    case "ferry_sailing_boards":
    case "ferry_vessel_sailings":
      return feed;
    case "vehicle_positions":
    case "trip_updates":
    case "station_trip_updates":
    case "station_departures":
    case "nextbus":
    case "fleet_integrations":
    case "tmix_anyride":
    case "passio_boards":
    case "connexionz_boards":
    case "etaspot_boards":
      return undefined;
    default: {
      const unsupported: never = feed;
      throw new Error(`Unsupported realtime feed: ${String(unsupported)}`);
    }
  }
}
