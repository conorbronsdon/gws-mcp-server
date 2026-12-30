/**
 * Makes gmail_messages_get and gmail_threads_get results readable.
 *
 * The Gmail API returns every body as base64url in `body.data`, and gws passes
 * it through. A model then has to decode base64 to read a message, and one HTML
 * newsletter part is enough to push everything after it past the output limit.
 */

/**
 * How much of a mail response to read before decoding it. The normal output
 * limit applies to the decoded result; cutting the raw response there would
 * leave JSON that can't be parsed.
 */
export const MAX_RAW_MAIL = 20_000_000;

interface MessagePart {
  mimeType?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { data?: string; text?: string; omitted?: string; [key: string]: unknown };
  parts?: MessagePart[];
}

/** Decode bytes, preferring UTF-8 and falling back to the part's declared charset. Undefined if neither fits. */
function decodeText(bytes: Buffer, part: MessagePart): string | undefined {
  const contentType = part.headers?.find((h) => h.name?.toLowerCase() === "content-type")?.value ?? "";
  const declared = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1];
  // ISO-2022-JP is 7-bit, so it also passes as UTF-8; its escape byte gives it away.
  const isEscaped = declared !== undefined && /^iso-2022-/i.test(declared) && bytes.includes(0x1b);
  for (const charset of isEscaped ? [declared] : ["utf-8", declared]) {
    if (!charset) continue;
    try {
      return new TextDecoder(charset, { fatal: true }).decode(bytes);
    } catch {
      // Invalid for this charset, or a charset Node doesn't know: try the next.
    }
  }
  return undefined;
}

function isType(part: MessagePart, type: string): boolean {
  return part.mimeType?.toLowerCase() === type;
}

/** Replace base64url `data` with decoded `text` on every text part. Other parts are left alone. */
function decodePart(part: MessagePart): void {
  const data = part.body?.data;
  if (part.body && typeof data === "string" && part.mimeType?.toLowerCase().startsWith("text/")) {
    const text = decodeText(Buffer.from(data, "base64url"), part);
    if (text !== undefined) {
      delete part.body.data;
      part.body.text = text;
    }
  }
  part.parts?.forEach(decodePart);
}

/** Drop HTML bodies that have a non-empty plain-text alternative, leaving a note in their place. */
function omitHtmlAlternative(part: MessagePart, hasPlainText = false): void {
  if (hasPlainText && isType(part, "text/html") && part.body?.text !== undefined) {
    delete part.body.text;
    part.body.omitted = "HTML left out to fit the output limit; read the text/plain part instead";
  }
  const covered = hasPlainText || (
    isType(part, "multipart/alternative") &&
    part.parts?.some((p) => isType(p, "text/plain") && p.body?.text?.trim()) === true
  );
  part.parts?.forEach((p) => omitHtmlAlternative(p, covered));
}

/**
 * Decode the text bodies in a gws message or thread response. HTML that has
 * a plain-text alternative is dropped only when the result would exceed `limit`.
 * Anything that isn't a message or thread (or isn't JSON) is returned unchanged.
 */
export function decodeMailBodies(stdout: string, limit: number): string {
  let response: { payload?: MessagePart; messages?: Array<{ payload?: MessagePart }> };
  try {
    response = JSON.parse(stdout);
  } catch {
    return stdout;
  }
  const payloads = [response, ...(response?.messages ?? [])].flatMap((m) => m?.payload ? [m.payload] : []);
  if (payloads.length === 0) return stdout;

  payloads.forEach((p) => decodePart(p));
  const full = JSON.stringify(response, null, 2);
  if (full.length <= limit) return full;
  payloads.forEach((p) => omitHtmlAlternative(p));
  return JSON.stringify(response, null, 2);
}
