/**
 * Agencies a scheduled run could not update for reasons in their own data. The run passes them to
 * its report job, which lists them in a public GitHub issue, so a report holds IDs and fixed
 * problem names only, never an error's text.
 */
export type AgencyProblem =
  | "unreadable"
  | "shrunk"
  | "cut-accepted"
  | "rejected"
  | "unknown-routes"
  | "outdated";

export interface AttentionReport {
  /** Each section of the issue has one kind of check, and replaces only its own rows. */
  readonly section: "timetables" | "live trips";
  /** Every agency was checked, so one without a row here no longer needs attention. */
  readonly complete: boolean;
  readonly agencies: readonly { readonly agencyId: string; readonly problem: AgencyProblem }[];
  /** Agencies whose own data this run could not judge; an earlier row for one stays. */
  readonly unchecked: readonly string[];
}
