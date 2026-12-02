import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

/** Loads hand-written scenario files; each calls defineProfile (see README.md). */
export async function loadScenarioFiles(files: readonly string[]): Promise<void> {
  for (const file of files) await import(pathToFileURL(resolve(file)).href);
}
