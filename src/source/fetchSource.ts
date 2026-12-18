import { createHash } from "node:crypto";

export interface FetchedSource {
  url: string;
  content: string;
  contentHash: string;
  fetchedAt: string;
}

export class SourceFetchError extends Error {}

/**
 * Downloads the house-rules Markdown. Bounded in time and size: this is untrusted input
 * from a configurable URL, and it ends up inside an LLM prompt.
 */
export async function fetchSource(
  url: string,
  opts: { timeoutMs: number; maxBytes: number; fetchImpl?: typeof fetch },
): Promise<FetchedSource> {
  const doFetch = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(url, {
      signal: AbortSignal.timeout(opts.timeoutMs),
      headers: { accept: "text/markdown, text/plain;q=0.9, */*;q=0.1" },
    });
  } catch (err) {
    throw new SourceFetchError(`Could not fetch house rules from ${url}: ${(err as Error).message}`);
  }
  if (!res.ok) throw new SourceFetchError(`House rules URL answered HTTP ${res.status}`);

  const body = await res.text();
  if (Buffer.byteLength(body, "utf8") > opts.maxBytes) {
    throw new SourceFetchError(`House rules document is larger than ${opts.maxBytes} bytes`);
  }
  if (!/^#{1,2}\s+\S/m.test(body)) {
    throw new SourceFetchError("Document does not look like Markdown house rules (no headings found)");
  }
  return {
    url,
    content: body,
    contentHash: createHash("sha256").update(body).digest("hex"),
    fetchedAt: new Date().toISOString(),
  };
}
