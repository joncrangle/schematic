import { parse, type DefaultTreeAdapterTypes } from "parse5";

type Document = DefaultTreeAdapterTypes.Document;

let shared: Map<string, Document> | undefined;

/** Parses each page once while `decode` tries its layouts in turn, then drops the trees. */
export function sharingParsedPages<T>(decode: () => T): T {
  if (shared) return decode();
  shared = new Map();
  try {
    return decode();
  } finally {
    shared = undefined;
  }
}

/** Callers share the returned tree, so they must only read it. */
export function parsedPage(html: string): Document {
  let document = shared?.get(html);
  if (!document) {
    document = parse(html);
    shared?.set(html, document);
  }
  return document;
}
