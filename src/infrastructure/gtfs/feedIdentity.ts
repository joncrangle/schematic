/** Rewrites stop ids and parent stations only, so an operator's renumbering keeps seeded ids stable. */
export interface StopIdRewrite {
  readonly pattern: string;
  readonly replacement: string;
}

export interface FeedIdentity {
  readonly idNamespace?: string;
  readonly stripIdPrefixPattern?: string;
  readonly stopIdRewrite?: StopIdRewrite;
  /** Names each stop by this column, for live sources that state it instead of `stop_id`. */
  readonly stopIdField?: "stop_code";
  /** Applies only to the ids live trips look up; the timetable keeps every variant. */
  readonly stripTripIdSuffixPattern?: string;
  /** Applies to every file, so a publisher that versions its routes keeps one id per line. */
  readonly stripRouteIdSuffixPattern?: string;
}

export function namespaceFeedId(value: string, namespace?: string): string {
  const id = value.trim();
  return id && namespace ? `${namespace}:${id}` : id;
}

/** Drops the part of an id that names one export's version of the same trip or route. */
export function idSuffixStripper(pattern: string): (id: string) => string {
  const suffix = new RegExp(pattern, "u");
  return (id) => id.replace(suffix, "") || id;
}

/** Foreign keys and primary keys share one transformation; public stop codes never change. */
export function createStaticFeedIdentity(identity?: FeedIdentity) {
  const pattern = identity?.stripIdPrefixPattern
    ? new RegExp(identity.stripIdPrefixPattern, "u")
    : undefined;
  const fields = new Set([
    "route_id",
    "trip_id",
    "stop_id",
    "parent_station",
    "shape_id",
    "service_id",
  ]);
  const withoutVersion = identity?.stripRouteIdSuffixPattern
    ? idSuffixStripper(identity.stripRouteIdSuffixPattern)
    : undefined;
  const rewrite = identity?.stopIdRewrite;
  const rewritePattern = rewrite ? new RegExp(rewrite.pattern, "u") : undefined;
  return (field: string, value: string): string => {
    if (!value || !fields.has(field)) return value;
    const stripped = field === "service_id" ? value : pattern ? value.replace(pattern, "") : value;
    if (!stripped) throw new Error(`Empty transformed GTFS ${field}`);
    const unversioned =
      withoutVersion && field === "route_id" ? withoutVersion(stripped.trim()) : stripped;
    const namespaced = namespaceFeedId(unversioned, identity?.idNamespace);
    if (!rewrite || !rewritePattern || (field !== "stop_id" && field !== "parent_station"))
      return namespaced;
    const rewritten = namespaced.replace(rewritePattern, rewrite.replacement);
    if (!rewritten) throw new Error(`Empty transformed GTFS ${field}`);
    return rewritten;
  };
}
