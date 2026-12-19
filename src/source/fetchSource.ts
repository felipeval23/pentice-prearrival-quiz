import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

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
  if (url.startsWith("file:")) return checked(url, await readLocal(url), opts.maxBytes);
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

  return checked(url, await res.text(), opts.maxBytes);
}

/** Local file, for demos: edit the Markdown on disk and run the weekly check (HOUSE_RULES_URL=file:///...). */
async function readLocal(url: string): Promise<string> {
  try {
    return await readFile(fileURLToPath(url), "utf8");
  } catch (err) {
    throw new SourceFetchError(`Could not read house rules from ${url}: ${(err as Error).message}`);
  }
}

function checked(url: string, body: string, maxBytes: number): FetchedSource {
  if (Buffer.byteLength(body, "utf8") > maxBytes) {
    throw new SourceFetchError(`House rules document is larger than ${maxBytes} bytes`);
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
