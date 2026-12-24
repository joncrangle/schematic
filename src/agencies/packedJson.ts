/**
 * An agency file kept as JSON text until something reads it.
 *
 * As object literals, every agency's files become live objects when the Worker
 * starts, and each new isolate then pays to garbage-collect around them. The
 * server build packs them instead (see
 * scripts/lib/agency-schematics-vite-plugin.ts), so only the agencies a request
 * reads are parsed.
 *
 * The built modules import this file directly, so it must stay free of path
 * aliases and runtime dependencies.
 */
export interface AgencyHeader {
  readonly id?: string;
  readonly status?: string;
}

export class PackedJson {
  constructor(
    readonly json: string,
    /** The manifest fields registry lookups need before the file is parsed. */
    readonly header: AgencyHeader = {},
  ) {}
}

export function unpackJson(raw: unknown): unknown {
  return raw instanceof PackedJson ? JSON.parse(raw.json) : raw;
}

export function agencyHeader(manifestRaw: unknown): AgencyHeader {
  const { id, status } =
    manifestRaw instanceof PackedJson ? manifestRaw.header : (manifestRaw as AgencyHeader);
  return { id, status };
}
