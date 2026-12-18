import { createHash } from "node:crypto";
import { normalize } from "../source/markdown.js";

export function fingerprint(text: string): string {
  return createHash("sha256").update(normalize(text)).digest("hex").slice(0, 16);
}
