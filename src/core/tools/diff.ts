// Minimal unified-diff generator (LCS-based, 3 lines of context). Files the
// agent edits are small enough that an O(n·m) DP is fine; oversized inputs
// fall back to a whole-file replace hunk.

const MAX_DP_LINES = 400;
const CONTEXT = 3;

interface Op {
  kind: " " | "-" | "+";
  line: string;
}

function diffMiddle(oldLines: string[], newLines: string[]): Op[] {
  if (oldLines.length > MAX_DP_LINES || newLines.length > MAX_DP_LINES) {
    return [
      ...oldLines.map((line) => ({ kind: "-" as const, line })),
      ...newLines.map((line) => ({ kind: "+" as const, line })),
    ];
  }
  // LCS table.
  const n = oldLines.length;
  const m = newLines.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        oldLines[i] === newLines[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: " ", line: oldLines[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: "-", line: oldLines[i++] });
    } else {
      ops.push({ kind: "+", line: newLines[j++] });
    }
  }
  while (i < n) ops.push({ kind: "-", line: oldLines[i++] });
  while (j < m) ops.push({ kind: "+", line: newLines[j++] });
  return ops;
}

/**
 * Keep large-file edits local. The old implementation fell back to a complete
 * remove/add whenever either document exceeded 400 lines, so replacing a
 * 20-line CSS block in a 1,000-line page returned the entire page to the model.
 * Strip the exact common prefix/suffix first and only diff the changed middle.
 */
function diffOps(oldLines: string[], newLines: string[]): Op[] {
  let prefix = 0;
  const shared = Math.min(oldLines.length, newLines.length);
  while (prefix < shared && oldLines[prefix] === newLines[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const before = oldLines
    .slice(0, prefix)
    .map((line) => ({ kind: " " as const, line }));
  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);
  const after = oldLines
    .slice(oldLines.length - suffix)
    .map((line) => ({ kind: " " as const, line }));
  return [...before, ...diffMiddle(oldMiddle, newMiddle), ...after];
}

/** Unified diff between two texts; "" when identical. */
export function unifiedDiff(oldText: string, newText: string, relPath: string): string {
  if (oldText === newText) return "";
  const ops = diffOps(oldText.split("\n"), newText.split("\n"));
  const changed = new Set<number>();
  ops.forEach((op, idx) => {
    if (op.kind !== " ") {
      for (let k = Math.max(0, idx - CONTEXT); k <= Math.min(ops.length - 1, idx + CONTEXT); k++) {
        changed.add(k);
      }
    }
  });
  const out: string[] = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
  ];
  // Walk ops, emitting hunks over the marked regions.
  let idx = 0;
  let oldLine = 1;
  let newLine = 1;
  while (idx < ops.length) {
    if (!changed.has(idx)) {
      if (ops[idx].kind !== "+") oldLine++;
      if (ops[idx].kind !== "-") newLine++;
      idx++;
      continue;
    }
    const hunkOldStart = oldLine;
    const hunkNewStart = newLine;
    const hunk: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    while (idx < ops.length && changed.has(idx)) {
      const op = ops[idx];
      hunk.push(op.kind + op.line);
      if (op.kind !== "+") {
        oldLine++;
        oldCount++;
      }
      if (op.kind !== "-") {
        newLine++;
        newCount++;
      }
      idx++;
    }
    out.push(`@@ -${hunkOldStart},${oldCount} +${hunkNewStart},${newCount} @@`);
    out.push(...hunk);
  }
  return out.join("\n");
}

export interface UnifiedDiffReceipt {
  /** Bounded display/replay form. The checkpoint plus current file remain the exact receipt. */
  diff: string;
  fullChars: number;
  addedLines: number;
  deletedLines: number;
  truncated: boolean;
}

/**
 * Produce a bounded diff receipt for tool/event transport. Large authored files
 * remain exactly recoverable from the pre-mutation checkpoint and the current
 * file, so copying a multi-megabyte diff into every later model request is both
 * wasteful and less reliable than retaining stable source references.
 */
export function boundedUnifiedDiff(
  oldText: string,
  newText: string,
  relPath: string,
  maxChars = 64_000,
): UnifiedDiffReceipt {
  const full = unifiedDiff(oldText, newText, relPath);
  let addedLines = 0;
  let deletedLines = 0;
  for (const line of full.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) addedLines += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletedLines += 1;
  }
  if (full.length <= maxChars) {
    return {
      diff: full,
      fullChars: full.length,
      addedLines,
      deletedLines,
      truncated: false,
    };
  }
  const marker =
    `\n… diff receipt bounded (${full.length.toLocaleString()} chars total; ` +
    "exact before/current content remains available through the checkpoint and file) …\n";
  const body = Math.max(2_000, maxChars - marker.length);
  const head = Math.floor(body * 0.62);
  const tail = body - head;
  return {
    diff: full.slice(0, head) + marker + full.slice(-tail),
    fullChars: full.length,
    addedLines,
    deletedLines,
    truncated: true,
  };
}
