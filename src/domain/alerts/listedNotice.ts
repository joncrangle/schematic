import { stableAlertFallbackId } from "./stableAlertId";

const PREFIX = "listed-notice";

/**
 * Stands in for a row number that changes between reads. The text has its own part, so a
 * notice that only changes what it selects can still be recognised.
 */
export function listedNoticeId(sourceUrl: string, text: unknown, content: unknown): string {
  const textPart = stableAlertFallbackId(PREFIX, sourceUrl, text);
  return `${textPart}.${stableAlertFallbackId("c", sourceUrl, content)}`;
}

/** Such an id changes with every edit, so its absence alone proves nothing ended. */
export function isListedNoticeId(alertId: string): boolean {
  return alertId.startsWith(`${PREFIX}-`);
}

export function sameListedText(first: string, second: string): boolean {
  return first.split(".")[0] === second.split(".")[0];
}
