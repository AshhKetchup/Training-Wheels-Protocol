export interface LineDiffResult {
  /** 0-based line indices in `after` that were newly inserted. */
  readonly addedLines: readonly number[];
  /** 0-based line indices in `after` that replaced existing lines. */
  readonly changedLines: readonly number[];
  /** 1-based line number of the first added/changed line (defaults to 1). */
  readonly firstChangedLine: number;
}

export interface StreamEditStep {
  /** 0-based inclusive start line in the current buffer to replace. */
  readonly startLine: number;
  /** 0-based exclusive end line in the current buffer to replace (-1 for end). */
  readonly endLine: number;
  /** Replacement lines for this step. */
  readonly lines: readonly string[];
  /** 1-based cursor line to focus after applying this step. */
  readonly cursorLine: number;
  /** 0-based line range newly written in this step (for live highlight). */
  readonly activeStart: number;
  readonly activeEnd: number;
}

export function splitLines(content: string): string[] {
  if (content === "") return [];
  const normalized = content.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Computes 0-based added and changed line indices in `afterContent` compared to `beforeContent`.
 * Uses a fast common-prefix/suffix trim + LCS table for changed middle regions.
 */
export function computeLineDiff(beforeContent: string, afterContent: string): LineDiffResult {
  const before = splitLines(beforeContent);
  const after = splitLines(afterContent);

  if (after.length === 0) {
    return { addedLines: [], changedLines: [], firstChangedLine: 1 };
  }
  if (before.length === 0) {
    const addedLines = after.map((_, i) => i);
    return { addedLines, changedLines: [], firstChangedLine: 1 };
  }

  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const bMid = before.slice(prefix, before.length - suffix);
  const aMid = after.slice(prefix, after.length - suffix);

  if (bMid.length === 0 && aMid.length === 0) {
    return { addedLines: [], changedLines: [], firstChangedLine: 1 };
  }

  const addedLines: number[] = [];
  const changedLines: number[] = [];

  // Fallback for very large diffs so we never allocate a huge DP matrix.
  if (bMid.length * aMid.length > 400_000) {
    for (let j = 0; j < aMid.length; j += 1) {
      if (j < bMid.length) changedLines.push(prefix + j);
      else addedLines.push(prefix + j);
    }
    const first = Math.min(
      addedLines[0] ?? Number.MAX_SAFE_INTEGER,
      changedLines[0] ?? Number.MAX_SAFE_INTEGER,
    );
    return {
      addedLines,
      changedLines,
      firstChangedLine: first === Number.MAX_SAFE_INTEGER ? 1 : first + 1,
    };
  }

  const m = bMid.length;
  const n = aMid.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (bMid[i] === aMid[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  // Walk LCS alignment and classify unmatched `after` lines as changed (paired with deletions) or added.
  let i = 0;
  let j = 0;
  let pendingDeletes = 0;
  const pendingAfter: number[] = [];

  const flushPending = () => {
    for (let k = 0; k < pendingAfter.length; k += 1) {
      const idx = pendingAfter[k]!;
      if (k < pendingDeletes) changedLines.push(idx);
      else addedLines.push(idx);
    }
    pendingDeletes = 0;
    pendingAfter.length = 0;
  };

  while (i < m && j < n) {
    if (bMid[i] === aMid[j]) {
      flushPending();
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      pendingDeletes += 1;
      i += 1;
    } else {
      pendingAfter.push(prefix + j);
      j += 1;
    }
  }
  while (i < m) {
    pendingDeletes += 1;
    i += 1;
  }
  while (j < n) {
    pendingAfter.push(prefix + j);
    j += 1;
  }
  flushPending();

  const first = Math.min(
    addedLines[0] ?? Number.MAX_SAFE_INTEGER,
    changedLines[0] ?? Number.MAX_SAFE_INTEGER,
  );
  return {
    addedLines,
    changedLines,
    firstChangedLine: first === Number.MAX_SAFE_INTEGER ? 1 : first + 1,
  };
}

/**
 * Builds incremental, SSE-like buffer edit steps from `beforeContent` to `afterContent`.
 *
 * - Keeps unchanged prefix and suffix lines untouched in place so existing code stays anchored.
 * - Streams the changed/added middle block in smooth chunks (capped at `maxFrames` so large files
 *   stay snappy while still visibly streaming line-by-line / block-by-block).
 */
export function buildStreamSteps(
  beforeContent: string,
  afterContent: string,
  options: { readonly maxFrames?: number; readonly minChunkLines?: number } = {},
): StreamEditStep[] {
  const before = splitLines(beforeContent);
  const after = splitLines(afterContent);

  const maxFrames = Math.max(1, options.maxFrames ?? 28);
  const minChunkLines = Math.max(1, options.minChunkLines ?? 2);

  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMidEnd = before.length - suffix;
  const newMid = after.slice(prefix, after.length - suffix);

  if (oldMidEnd === prefix && newMid.length === 0) {
    return [];
  }

  if (newMid.length === 0) {
    return [
      {
        startLine: prefix,
        endLine: oldMidEnd,
        lines: [],
        cursorLine: Math.max(1, prefix),
        activeStart: prefix,
        activeEnd: prefix,
      },
    ];
  }

  const chunkSize = Math.max(minChunkLines, Math.ceil(newMid.length / maxFrames));
  const steps: StreamEditStep[] = [];
  let written = 0;

  while (written < newMid.length) {
    const nextEnd = Math.min(newMid.length, written + chunkSize);
    const slice = newMid.slice(written, nextEnd);
    const isFirst = written === 0;

    // First step replaces the old middle block with the first chunk;
    // subsequent steps insert directly after the previously streamed chunk.
    const startLine = prefix + written;
    const endLine = isFirst ? oldMidEnd : prefix + written;

    steps.push({
      startLine,
      endLine,
      lines: slice,
      cursorLine: Math.max(1, prefix + nextEnd),
      activeStart: prefix + written,
      activeEnd: prefix + nextEnd,
    });

    written = nextEnd;
  }

  return steps;
}
