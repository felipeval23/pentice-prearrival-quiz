/**
 * Minimal Markdown handling, on purpose: the two buildings use different styles
 * (Harbor Lofts: bullet lists; Pine Court: wrapped prose paragraphs), so nothing here
 * depends on bullets. A document is split by headings, then into sentences.
 */

export interface Section {
  /** Stable slug used as a key in the database and in stats. */
  id: string;
  title: string;
  /** Plain text of the section (markdown removed, whitespace collapsed). */
  text: string;
  sentences: string[];
}

export interface ParsedRules {
  title: string;
  sections: Section[];
  /** Normalized full text, used for grounding checks. */
  normalizedText: string;
}

/**
 * Normalization used on BOTH sides of every grounding comparison.
 * Handles hard-wrapped lines, bullet markers, bold/italic markers, smart quotes and dash variants,
 * so a quote the LLM copies across a line break still matches.
 */
export function normalize(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*[-*+]\s+/gm, " ") // bullet markers
    .replace(/^#+\s*/gm, " ") // heading markers
    .replace(/(\*\*|__|\*|_|`)/g, "") // emphasis and code markers
    .replace(/[\u2018\u2019\u201B]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function plain(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function splitSentences(text: string): string[] {
  // Split on ". " followed by an uppercase letter. Times like "4:00 PM." and amounts like "2.0 m" survive.
  return text
    .split(/(?<=[.!?;])\s+(?=[A-Z])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function parseRules(markdown: string): ParsedRules {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let title = "House rules";
  const sections: { title: string; body: string[] }[] = [];
  let current: { title: string; body: string[] } | null = null;

  for (const line of lines) {
    const h1 = /^#\s+(.+)$/.exec(line);
    const h2 = /^##+\s+(.+)$/.exec(line);
    if (h1 && !h2) {
      title = plain(h1[1] ?? title);
      current = { title: "Introduction", body: [] };
      sections.push(current);
    } else if (h2) {
      current = { title: plain(h2[1] ?? ""), body: [] };
      sections.push(current);
    } else if (current) {
      // A new bullet starts a new sentence boundary even if the previous one had no final period.
      current.body.push(/^\s*[-*+]\s+/.test(line) ? `\n${line}` : line);
    }
  }

  const parsed: Section[] = sections
    .map((s) => {
      const text = plain(s.body.join("\n"));
      const bulletAware = s.body
        .join("\n")
        .split(/\n(?=\s*[-*+]\s)/)
        .flatMap((chunk) => splitSentences(plain(chunk)));
      return { id: slug(s.title), title: s.title, text, sentences: bulletAware };
    })
    .filter((s) => s.text.length > 0);

  return { title, sections: parsed, normalizedText: normalize(markdown) };
}
