// makefun-diff-faster: a faster drop-in for make.fun's own makefun-diff 1.0.0.
//
// run(input) returns exactly what makefun-diff 1.0.0's diffPatch returns for
// the same input { old, new }: the same patch string, line for line. The
// rule it implements is the one the house baseline's vendor index.js states
// in its header: lines cut after every '\n' (a last line with no '\n' is a
// line too; two lines are equal only with the same code units, newline or
// its absence included); common prefix kept, then common suffix of what is
// left; between them Myers's greedy search keeping, on each diagonal, the
// path reaching furthest into the old text, taking the deletion's path when
// a deletion and an insertion reach the same point, never moving past either
// text's end, pruning no edge diagonal, following every run of equal lines
// as far as it goes; the first path to reach both ends is the script; then
// the patch with 3 kept lines of context around each change run, runs at
// most 6 kept lines apart sharing a hunk, deletions before insertions, and
// a '%' line after a line that ends its text with no newline.
//
// How this module is faster than the reference: the reference keeps one
// linked-list path object per (depth, diagonal) cell, allocating as it goes.
// This module keeps every depth's furthest old positions in one flat typed
// array (row d starts at d*d + 4*d, slot k + d + 2, value x + 1 with 0 for
// no path, so a fresh zero-filled buffer needs no initialisation), walks
// the diagonals with running pointers instead of index arithmetic, and
// backtracks from the end through those rows to recover the exact same
// script the reference's greedy search finds. Lines are interned to small
// integers once, so every comparison in the search is an integer
// comparison, and the snake after each edit is walked one line at a time
// against those integers (the cases' snakes are short: most cells' first
// compared pair already differs).

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/**
 * One text's lines: the line strings as the patch writes them (each with
 * its '\n', the last one without when the text does not end in one), and
 * the lines interned to integer ids shared with the other text through
 * `ids`. Only the last line of a text can lack its '\n', so the middle
 * lines intern on their raw part (the text before its '\n'); the bare last
 * line, if any, gets a fresh id of its own (shared with the other text's
 * bare last line when the two are the same string), never colliding with a
 * middle line of the same content.
 */
function tokenize(text, ids) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const bare = parts[last] !== '';
  const count = last + (bare ? 1 : 0);
  const lines = new Array(count);
  const codes = new Int32Array(count);
  for (let i = 0; i < last; i++) {
    const part = parts[i];
    lines[i] = part + '\n';
    let id = ids.get(part);
    if (id === undefined) {
      id = ids.size;
      ids.set(part, id);
    }
    codes[i] = id;
  }
  if (bare) {
    lines[last] = parts[last];
    codes[last] = -1; // the caller's bare-line id goes here
  }
  return { lines, codes, bare, barePart: bare ? parts[last] : undefined };
}

/**
 * The edit script of the middle slices a[a0..a1) into b[b0..b1), as runs
 * [{ kind, count }] in order, exactly the runs the reference's greedy
 * search returns for the same slices.
 *
 * The search keeps, for each depth d, the furthest old position reached on
 * each diagonal k (stored value x + 1, 0 for no path). A cell's candidates
 * are the depth d-1 paths on diagonals k-1 (a deletion) and k+1 (an
 * insertion): the deletion wins when both reach the same old position, and
 * a move past either text's end is no candidate. After the edit the path
 * follows every run of lines equal in both as far as it goes. The first
 * cell to reach both ends ends the search; backtracking from it through
 * the stored rows, applying the same choice rule at each depth, recovers
 * the reference's path, snake for snake.
 */
function editRuns(a, b, a0, a1, b0, b1) {
  const n = a1 - a0;
  const m = b1 - b0;
  const aa = a.subarray(a0, a1);
  const bb = b.subarray(b0, b1);
  // Flat rows: row d starts at d*d + 4*d, holds 2d+5 slots, slot k + d + 2.
  // Values are x + 1 (x = old lines consumed), 0 for no path; x + 1 fits in
  // 16 bits while n does, so Uint16Array halves the rows' memory.
  const Buf = n <= 65534 ? Uint16Array : Int32Array;
  let cap = 2048;
  let buf = new Buf((cap + 1) * (cap + 1) + 4 * (cap + 1));
  const rowStart = (d) => d * d + 4 * d;
  // Depth 0: the common run from the first lines, on diagonal 0.
  let x = 0;
  let y = 0;
  const lim0 = n < m ? n : m;
  while (x < lim0 && aa[x] === bb[y]) {
    x++;
    y++;
  }
  buf[2] = x + 1;
  if (x >= n && y >= m) return [];
  let depth = -1;
  let endK = 0;
  for (let d = 1; d <= n + m; d++) {
    while (d > cap) {
      const ncap = cap * 2;
      const nbuf = new Buf((ncap + 1) * (ncap + 1) + 4 * (ncap + 1));
      nbuf.set(buf);
      buf = nbuf;
      cap = ncap;
    }
    const rsPrev = rowStart(d - 1);
    const rsCur = rowStart(d);
    // Running pointers: xp reads the deletion candidate (row d-1, diagonal
    // k-1) and xp + 2 the insertion candidate (diagonal k+1); cp writes
    // row d. At k = -d xp reads row d-1's slot 0, padding that stays 0
    // (no path); at k = d xp + 2 reads its last padding slot, also 0.
    let xp = rsPrev;
    let cp = rsCur + 2;
    let done = false;
    for (let k = -d; k <= d; k += 2) {
      const xrS = buf[xp];
      const xaS = buf[xp + 2];
      // The old position after a deletion (xrS) or an insertion (xaS - 1),
      // -1 where the move is no candidate; the larger wins, the deletion
      // on a tie (xrS >= xaS - 1 is the reference's tie-break).
      const r = xrS >= 1 && xrS <= n ? xrS : -1;
      const a2 = xaS >= 1 && xaS - k - 2 < m ? xaS - 1 : -1;
      let nx = r >= a2 ? r : a2;
      if (nx < 0) {
        xp += 2;
        cp += 2;
        continue;
      }
      let ny = nx - k;
      // The snake: every run of lines equal in both, as far as it goes.
      // Most cells stop at the first pair, so only then work out the limit.
      if (nx < n && ny < m && aa[nx] === bb[ny]) {
        const lim = n - k < m ? n : m + k;
        nx++;
        ny++;
        while (nx < lim && aa[nx] === bb[ny]) {
          nx++;
          ny++;
        }
      }
      buf[cp] = nx + 1;
      if (nx >= n && ny >= m) {
        depth = d;
        endK = k;
        done = true;
        break;
      }
      xp += 2;
      cp += 2;
    }
    if (done) break;
  }
  if (depth < 0) throw new Error('makefun-diff: the search ended without reaching both ends');
  // Backtrack from the end, depth by depth, to the depth-0 run.
  // `rev` collects the runs backwards: each step's snake (kept lines) and
  // its one edit (a deleted or an inserted line).
  const rev = [];
  let cx = n;
  let ck = endK;
  for (let d = depth; d >= 1; d--) {
    const rsPrev = rowStart(d - 1);
    const xrS = buf[rsPrev + ck + d];
    const xaS = buf[rsPrev + ck + d + 2];
    const canRemove = xrS >= 1 && xrS <= n;
    const canAdd = xaS >= 1 && xaS - ck - 2 < m;
    if (canRemove && (!canAdd || xrS - 1 >= xaS - 2)) {
      // A deletion; the snake ran from xrS to cx.
      const kept = cx - xrS;
      if (kept > 0) rev.push({ kind: KEEP, count: kept });
      rev.push({ kind: DELETE, count: 1 });
      cx = xrS - 1;
      ck = ck - 1;
    } else if (canAdd) {
      // An insertion; the snake ran from xaS - 1 to cx.
      const kept = cx - (xaS - 1);
      if (kept > 0) rev.push({ kind: KEEP, count: kept });
      rev.push({ kind: INSERT, count: 1 });
      cx = xaS - 1;
      ck = ck + 1;
    } else {
      throw new Error('makefun-diff: the backtrack found no path');
    }
  }
  // The depth-0 run: the lines the search kept from the first lines.
  if (buf[2] > 1) rev.push({ kind: KEEP, count: buf[2] - 1 });
  // Reverse, merging runs of one kind that stand together.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const lastRun = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (lastRun !== undefined && lastRun.kind === r.kind) lastRun.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and '%' on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const ids = new Map();
  const a = tokenize(input.old, ids);
  const b = tokenize(input.new, ids);
  // The bare last lines' ids: one shared id when both texts end bare on
  // the same line, else a fresh id each (past every id the map handed out).
  let nextId = ids.size;
  if (a.bare && b.bare && a.barePart === b.barePart) {
    a.codes[a.codes.length - 1] = nextId;
    b.codes[b.codes.length - 1] = nextId;
  } else {
    if (a.bare) a.codes[a.codes.length - 1] = nextId++;
    if (b.bare) b.codes[b.codes.length - 1] = nextId++;
  }
  const n = a.codes.length;
  const m = b.codes.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a.codes[prefix] === b.codes[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a.codes[n - 1 - suffix] === b.codes[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.codes, b.codes, prefix, n - suffix, prefix, m - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a.lines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a.lines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b.lines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a.lines[at]));
  }
  return out.join('');
}

