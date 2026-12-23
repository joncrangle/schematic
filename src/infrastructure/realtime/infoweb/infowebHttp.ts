import * as Schema from "effect/Schema";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";

const Reply = Schema.Struct({ result: Schema.Tuple([Schema.Unknown]) });

/** Calls one method of the rider planner's JSON-RPC service, which needs no session. */
export async function callInfoWeb<T>(
  options: VendorOptions,
  origin: string,
  method: string,
  params: Readonly<Record<string, unknown>>,
  schema: Schema.Codec<T, unknown>,
  interval?: number,
): Promise<T> {
  const url = new URL("/InfoWeb", origin).href;
  const body = await readVendorDocument(options, url, {
    interval,
    body: { version: "1.1", method, params },
  });
  return Schema.decodeUnknownSync(schema)(Schema.decodeUnknownSync(Reply)(body).result[0]);
}

/** Asks for one stop's board. Every line that serves the stop is listed, with its remarks. */
export function boardRequest(stopId: string, times: number) {
  return {
    LinesRequest: {
      StopId: stopId,
      Radius: "0",
      GetStopTimes: "1",
      GetStopTripInfo: "0",
      NumStopTimes: String(times),
      NumTimesPerLine: "-1",
      SuppressLinesUnloadOnly: "1",
      Client: "MobileWeb",
    },
  };
}
