import { interchangeCatalog } from "./interchangeCatalog";
import { decodeInterchangeDataset, type InterchangeDataset } from "~/domain/map/Interchange";
export { decodeInterchangeDataset } from "~/domain/map/Interchange";

let interchanges: InterchangeDataset | undefined;

/**
 * Reads the generated artifact only. Regional overrides are applied by
 * scripts/seed.ts before this module is bundled, never at runtime. Decoded on
 * first use, so a new Worker isolate starts without it.
 */
export function loadInterchanges(): InterchangeDataset {
  return (interchanges ??= decodeInterchangeDataset(
    interchangeCatalog.flatMap(({ hubs }) => decodeInterchangeDataset(hubs)),
  ));
}
