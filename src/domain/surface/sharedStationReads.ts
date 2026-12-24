import type * as Effect from "effect/Effect";

/** A complete station read, serialized, and when it was made. */
export interface StationRead {
  readonly readAt: number;
  readonly calls: string;
}

/** Carries the last complete read between data centres. Both sides may fail without failing a board. */
export interface SharedStationReads {
  readonly read: (boardKey: string) => Effect.Effect<StationRead | undefined, unknown>;
  readonly write: (boardKey: string, read: StationRead) => Effect.Effect<void, unknown>;
}
