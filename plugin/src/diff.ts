export type DiffOp = "equal" | "del" | "ins";

export interface DiffSegment {
  op: DiffOp;
  text: string;
}

function tokenizeForDiff(text: string): string[] {
  // Split into: CJK single chars, ASCII word runs, whitespace runs, or single Unicode code point
  const tokens = text.match(/[\u4e00-\u9fff]|[A-Za-z0-9_]+|\s+|[^\u4e00-\u9fffA-Za-z0-9_\s]/gu);
  return tokens ?? [];
}

export function computeDiff(oldText: string, newText: string): DiffSegment[] {
  const a = tokenizeForDiff(oldText);
  const b = tokenizeForDiff(newText);
  const m = a.length;
  const n = b.length;

  // Fallback for very large selections to keep modal instant
  if (m * n > 250000) {
    return [
      { op: "del", text: oldText },
      { op: "ins", text: newText },
    ];
  }

  const dp: Uint32Array[] = Array.from(
    { length: m + 1 },
    () => new Uint32Array(n + 1)
  );

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const raw: DiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push({ op: "equal", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      raw.push({ op: "del", text: a[i] });
      i++;
    } else {
      raw.push({ op: "ins", text: b[j] });
      j++;
    }
  }
  while (i < m) {
    raw.push({ op: "del", text: a[i++] });
  }
  while (j < n) {
    raw.push({ op: "ins", text: b[j++] });
  }

  // Coalesce adjacent segments of the same op
  const merged: DiffSegment[] = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && last.op === seg.op) {
      last.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}
