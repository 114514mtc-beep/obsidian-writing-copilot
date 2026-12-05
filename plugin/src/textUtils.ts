const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export interface UrlValidationResult {
  valid: boolean;
  normalized?: string;
  error?: string;
}

export function validateLoopbackUrl(raw: string): UrlValidationResult {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    return { valid: false, error: "Bridge URL cannot be empty" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: "Invalid Bridge URL format" };
  }
  if (parsed.protocol !== "http:") {
    return { valid: false, error: "Bridge URL must use http:// on loopback" };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: "Bridge URL must not contain credentials" };
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(host)) {
    return {
      valid: false,
      error: `Bridge URL hostname must be loopback (127.0.0.1, localhost, or [::1]), got: ${host}`,
    };
  }
  return { valid: true, normalized: parsed.origin };
}

export type FrontmatterExtraction =
  | { status: "absent" }
  | { status: "unterminated" }
  | { status: "ok"; yaml: string; bodyStartIndex: number };

export function extractFrontmatterYaml(rawText: string): FrontmatterExtraction {
  if (!rawText) return { status: "absent" };
  const stripped = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

  // Must start with `---` on the very first line to be frontmatter
  if (!/^---(?:\r?\n|$)/.test(stripped)) {
    return { status: "absent" };
  }

  const emptyMatch = stripped.match(/^---\r?\n---(?:\r?\n|$)/);
  if (emptyMatch) {
    return { status: "ok", yaml: "", bodyStartIndex: emptyMatch[0].length };
  }

  const closedMatch = stripped.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (closedMatch) {
    return {
      status: "ok",
      yaml: closedMatch[1],
      bodyStartIndex: closedMatch[0].length,
    };
  }

  // Opened with `---` on line 1 without a closing delimiter -> fail closed
  return { status: "unterminated" };
}

export function isAiOptOutValue(val: unknown): boolean {
  if (val === false) return true;
  if (val === null || val === undefined) return false;
  const norm = String(val).trim().toLowerCase();
  return norm === "false" || norm === "off" || norm === "disabled" || norm === "no";
}

export function isAiDisabledFromRawText(
  rawText: string,
  yamlParser?: (yaml: string) => unknown
): boolean {
  const extracted = extractFrontmatterYaml(rawText);
  if (extracted.status === "absent") return false;
  if (extracted.status === "unterminated") return true;

  const yamlBlock = extracted.yaml;
  if (typeof yamlParser === "function") {
    if (!yamlBlock.trim()) return false;
    try {
      const parsed = yamlParser(yamlBlock);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return isAiOptOutValue((parsed as Record<string, unknown>).ai);
      }
      return false;
    } catch {
      return true;
    }
  }

  for (const line of yamlBlock.split(/\r?\n/)) {
    const kv = line.match(/^(?:ai|"ai"|'ai')\s*:\s*(.*)$/i);
    if (!kv) continue;
    const rawVal = kv[1]
      .replace(/\s+#.*$/, "")
      .trim()
      .replace(/^['"]|['"]$/g, "");
    if (isAiOptOutValue(rawVal)) {
      return true;
    }
  }
  return false;
}

export function stripFrontmatter(content: string): string {
  const extracted = extractFrontmatterYaml(content);
  if (extracted.status === "absent") return content.trim();
  if (extracted.status === "unterminated") return "";
  const noBom = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  return noBom.slice(extracted.bodyStartIndex).trim();
}

function segmentGraphemes(text: string): { index: number; segment: string }[] {
  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: new (
        locale?: string,
        opts?: { granularity: "grapheme" }
      ) => { segment(input: string): Iterable<{ index: number; segment: string }> };
    }
  ).Segmenter;

  if (typeof SegmenterCtor === "function") {
    const segmenter = new SegmenterCtor(undefined, { granularity: "grapheme" });
    return Array.from(segmenter.segment(text));
  }

  const re =
    /(?:\p{RI}\p{RI})|(?:\P{M}\p{M}*(?:\u200D\P{M}\p{M}*)*)|[\s\S]/gu;
  const out: { index: number; segment: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ index: m.index, segment: m[0] });
  }
  return out;
}

export function findNextClauseEnd(text: string): number {
  if (!text) return 0;
  const graphemes = segmentGraphemes(text);
  if (graphemes.length === 0) return 0;

  const punctRe = /^[，。！？；：、\n,.!?;:]/;
  const quoteRe = /^[”’」』"'）)]$/;

  for (let i = 1; i < graphemes.length; i++) {
    const seg = graphemes[i];
    if (punctRe.test(seg.segment)) {
      let endIdx = i;
      while (
        endIdx + 1 < graphemes.length &&
        quoteRe.test(graphemes[endIdx + 1].segment)
      ) {
        endIdx += 1;
      }
      const last = graphemes[endIdx];
      return last.index + last.segment.length;
    }
  }

  const limit = Math.min(graphemes.length, 14) - 1;
  const target = graphemes[limit];
  return target.index + target.segment.length;
}
