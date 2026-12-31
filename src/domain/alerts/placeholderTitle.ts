/**
 * Headline a decoder gives an alert whose feed publishes none. Decoders write
 * it and interpretation recognises it, so both read this one definition.
 */
export const PLACEHOLDER_ALERT_TITLE = "Transit Alert";

/** What riders read when a feed reports lost service with no words of its own. */
export const UNEXPLAINED_LOSS = {
  title: "Service unavailable",
  description: "The operator reports a service interruption but has not published further details.",
};
