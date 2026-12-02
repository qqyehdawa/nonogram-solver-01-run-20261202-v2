// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026" bounty.
//
// Method: exact line solving (forward/backward dynamic programming over block
// placements), probing at every search node (each unknown cell tried both ways),
// and depth-first search branching on the most-constrained line's first
// unknown cell. All work budgets are counts, never the clock, so two runs
// write byte-identical output.
//
// Usage: MAKEFUN_INPUT_DIR=<dir> MAKEFUN_OUTPUT_DIR=<dir> node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Work budgets, in counts only (never the wall clock), per puzzle. The four
// 60-to-70-a-side puzzles do not finish within any affordable budget (the
// kit's own reference search runs past 100 s on them), so they get a small
// budget: enough for propagation and a probing attempt, without letting four
// hopeless searches eat the run's 60 s wall.
const MAX_LINE_SOLVES_SMALL = 400000;
const MAX_LINE_SOLVES_LARGE = 100000;
const LARGE_PUZZLE_CELLS = 2500;
const MAX_DFS_NODES = 20000;

type Status = 'solved' | 'stuck' | 'contradiction' | 'budget';

class Solver {
  readonly W: number;
  readonly H: number;
  readonly rows: number[][];
  readonly cols: number[][];
  work = 0;
  nodes = 0;
  budgetOut = false;
  private lineBudget: number;

  // Reused scratch buffers (sized for the largest line / clue in this puzzle).
  private fwd: Uint8Array;
  private bwd: Uint8Array;
  private prefE: Int32Array;
  private prefF: Int32Array;
  private fillMark: Int32Array;
  private lineBuf: Int8Array;
  private outBuf: Int8Array;

  constructor(W: number, H: number, rows: number[][], cols: number[][]) {
    this.W = W;
    this.H = H;
    this.rows = rows;
    this.cols = cols;
    this.lineBudget = W * H > LARGE_PUZZLE_CELLS ? MAX_LINE_SOLVES_LARGE : MAX_LINE_SOLVES_SMALL;
    const maxL = Math.max(W, H);
    let maxK = 0;
    for (const c of rows) maxK = Math.max(maxK, c.length);
    for (const c of cols) maxK = Math.max(maxK, c.length);
    this.fwd = new Uint8Array((maxK + 1) * (maxL + 1));
    this.bwd = new Uint8Array((maxK + 1) * (maxL + 1));
    this.prefE = new Int32Array(maxL + 1);
    this.prefF = new Int32Array(maxL + 1);
    this.fillMark = new Int32Array(maxL + 1);
    this.lineBuf = new Int8Array(maxL);
    this.outBuf = new Int8Array(maxL);
  }

  private outOfBudget(): boolean {
    return this.budgetOut || this.work > this.lineBudget || this.nodes > MAX_DFS_NODES;
  }

  /**
   * Solve one line exactly. `line` holds the current cells (UNKNOWN/FILLED/EMPTY)
   * of length L against `clue`. Writes the forced value of every cell into `out`
   * (UNKNOWN where the line does not force the cell). Returns false when no
   * placement of the blocks is consistent with the known cells.
   */
  private solveLine(line: Int8Array, L: number, clue: number[], out: Int8Array): boolean {
    const k = clue.length;
    const stride = L + 1;
    const fwd = this.fwd;
    const bwd = this.bwd;
    // Clear the region this call uses: the DP writes every cell except the
    // fwd[j][0] and bwd[j][L] edges, which must read as 0, not as stale
    // values left by an earlier line with a different length.
    fwd.fill(0, 0, (k + 1) * stride);
    bwd.fill(0, 0, (k + 1) * stride);
    const prefE = this.prefE;
    const prefF = this.prefF;
    prefE[0] = 0;
    prefF[0] = 0;
    for (let i = 0; i < L; i++) {
      prefE[i + 1] = prefE[i] + (line[i] === EMPTY ? 1 : 0);
      prefF[i + 1] = prefF[i] + (line[i] === FILLED ? 1 : 0);
    }
    const noEmpty = (a: number, b: number): boolean => prefE[b] - prefE[a] === 0;
    const noFilled = (a: number, b: number): boolean => prefF[b] - prefF[a] === 0;

    // fwd[j][i]: blocks 0..j-1 fit inside [0, i).
    for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1]!;
      const base = j * stride;
      const prev = (j - 1) * stride;
      for (let i = 1; i <= L; i++) {
        let ok = 0;
        if (line[i - 1] !== FILLED && fwd[base + i - 1] === 1) ok = 1;
        const s = i - len;
        if (ok === 0 && s >= 0 && noEmpty(s, i)) {
          if (j === 1) {
            if (fwd[s] === 1) ok = 1;
          } else if (s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1) {
            ok = 1;
          }
        }
        fwd[base + i] = ok;
      }
    }
    if (fwd[k * stride + L] !== 1) return false;

    // bwd[j][i]: blocks j..k-1 fit inside [i, L).
    for (let i = 0; i <= L; i++) bwd[k * stride + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j]!;
      const base = j * stride;
      const next = (j + 1) * stride;
      for (let i = L - 1; i >= 0; i--) {
        let ok = 0;
        if (line[i] !== FILLED && bwd[base + i + 1] === 1) ok = 1;
        const e = i + len;
        if (ok === 0 && e <= L && noEmpty(i, e)) {
          if (j === k - 1) {
            if (bwd[k * stride + e] === 1) ok = 1;
          } else if (e < L && line[e] !== FILLED && bwd[next + e + 1] === 1) {
            ok = 1;
          }
        }
        bwd[base + i] = ok;
      }
    }

    // A cell can be empty when some split of the blocks leaves it out, and can
    // be filled when some block placement covers it.
    const fillMark = this.fillMark;
    for (let i = 0; i <= L; i++) fillMark[i] = 0;
    for (let j = 0; j < k; j++) {
      const len = clue[j]!;
      const base = j * stride;
      const prev = (j - 1) * stride;
      const next = (j + 1) * stride;
      for (let s = 0; s + len <= L; s++) {
        if (!noEmpty(s, s + len)) continue;
        let left: boolean;
        if (j === 0) left = fwd[s] === 1;
        else left = s >= 1 && line[s - 1] !== FILLED && fwd[base + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        let right: boolean;
        if (j === k - 1) right = bwd[k * stride + e] === 1;
        else right = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
        if (!right) continue;
        fillMark[s]++;
        fillMark[e]--;
      }
    }
    let cover = 0;
    for (let c = 0; c < L; c++) {
      cover += fillMark[c];
      const canFill = cover > 0;
      let canEmpty = false;
      if (line[c] !== FILLED) {
        for (let j = 0; j <= k; j++) {
          if (fwd[j * stride + c] === 1 && bwd[j * stride + c + 1] === 1) {
            canEmpty = true;
            break;
          }
        }
      }
      if (!canFill && !canEmpty) return false;
      out[c] = canFill && !canEmpty ? FILLED : !canFill && canEmpty ? EMPTY : UNKNOWN;
    }
    return true;
  }

  /** Whether a completed grid satisfies every row and column clue. */
  private verify(grid: Int8Array): boolean {
    const { W, H } = this;
    const clueOf = (cells: Int8Array, n: number): number[] => {
      const out: number[] = [];
      let run = 0;
      for (let i = 0; i < n; i++) {
        if (cells[i] === FILLED) run++;
        else if (run > 0) {
          out.push(run);
          run = 0;
        }
      }
      if (run > 0) out.push(run);
      return out;
    };
    const same = (a: number[], b: number[]): boolean =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) this.lineBuf[x] = grid[y * W + x];
      if (!same(clueOf(this.lineBuf, W), this.rows[y]!)) return false;
    }
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) this.lineBuf[y] = grid[y * W + x];
      if (!same(clueOf(this.lineBuf, H), this.cols[x]!)) return false;
    }
    return true;
  }

  /**
   * Propagate exact line solving to a fixed point on `grid` (changed in place).
   * Only lines flagged in `rowDirty` / `colDirty` are (re-)solved. When every
   * cell is known the grid is verified before reporting 'solved'.
   */
  private propagate(grid: Int8Array, rowDirty: Uint8Array, colDirty: Uint8Array): Status {
    const { W, H } = this;
    for (let changed = true; changed; ) {
      changed = false;
      for (let y = 0; y < H; y++) {
        if (rowDirty[y] !== 1) continue;
        rowDirty[y] = 0;
        let unknown = 0;
        for (let x = 0; x < W; x++) {
          const v = grid[y * W + x]!;
          this.lineBuf[x] = v;
          if (v === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > this.lineBudget) {
          this.budgetOut = true;
          return 'budget';
        }
        if (!this.solveLine(this.lineBuf, W, this.rows[y]!, this.outBuf)) return 'contradiction';
        for (let x = 0; x < W; x++) {
          const v = this.outBuf[x]!;
          if (v !== UNKNOWN && v !== this.lineBuf[x]) {
            grid[y * W + x] = v;
            colDirty[x] = 1;
            changed = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (colDirty[x] !== 1) continue;
        colDirty[x] = 0;
        let unknown = 0;
        for (let y = 0; y < H; y++) {
          const v = grid[y * W + x]!;
          this.lineBuf[y] = v;
          if (v === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > this.lineBudget) {
          this.budgetOut = true;
          return 'budget';
        }
        if (!this.solveLine(this.lineBuf, H, this.cols[x]!, this.outBuf)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          const v = this.outBuf[y]!;
          if (v !== UNKNOWN && v !== this.lineBuf[y]) {
            grid[y * W + x] = v;
            rowDirty[y] = 1;
            changed = true;
          }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return this.verify(grid) ? 'solved' : 'contradiction';
  }

  private allDirty(): [Uint8Array, Uint8Array] {
    return [new Uint8Array(this.H).fill(1), new Uint8Array(this.W).fill(1)];
  }

  /** One trial: set `cell` to `value` on a copy and propagate from that line. */
  private trial(grid: Int8Array, cell: number, value: number): { grid: Int8Array; status: Status } {
    const g = grid.slice();
    g[cell] = value;
    const rowDirty = new Uint8Array(this.H);
    const colDirty = new Uint8Array(this.W);
    rowDirty[Math.floor(cell / this.W)] = 1;
    colDirty[cell % this.W] = 1;
    const status = this.propagate(g, rowDirty, colDirty);
    return { grid: g, status };
  }

  /**
   * Probing on `grid` (changed in place): propagate, then try every unknown
   * cell both ways. A value that contradicts is ruled out; cells both trials
   * agree on are set. Passes repeat while a pass keeps forcing cells.
   */
  private probe(grid: Int8Array): Status {
    const [dr, dc] = this.allDirty();
    let status = this.propagate(grid, dr, dc);
    if (status !== 'stuck') return status;
    for (let moved = true; moved; ) {
      moved = false;
      for (let cell = 0; cell < grid.length; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        if (this.outOfBudget()) return 'budget';
        const a = this.trial(grid, cell, FILLED);
        if (a.status === 'solved') {
          grid.set(a.grid);
          return 'solved';
        }
        const b = this.trial(grid, cell, EMPTY);
        if (this.outOfBudget()) return 'budget';
        if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
        if (a.status === 'solved') {
          grid.set(a.grid);
          return 'solved';
        }
        if (b.status === 'solved') {
          grid.set(b.grid);
          return 'solved';
        }
        if (a.status === 'contradiction') {
          grid.set(b.grid);
          moved = true;
        } else if (b.status === 'contradiction') {
          grid.set(a.grid);
          moved = true;
        } else {
          let changed = false;
          for (let i = 0; i < grid.length; i++) {
            if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
              grid[i] = a.grid[i]!;
              changed = true;
            }
          }
          if (changed) {
            const [dr2, dc2] = this.allDirty();
            status = this.propagate(grid, dr2, dc2);
            if (status !== 'stuck') return status;
            moved = true;
          }
        }
      }
    }
    return 'stuck';
  }

  /** The first unknown cell of the line (row or column) with the fewest unknowns. */
  private branchCell(grid: Int8Array): number {
    const { W, H } = this;
    let best = -1;
    let bestCount = Infinity;
    for (let y = 0; y < H; y++) {
      let n = 0;
      let first = -1;
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * W + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      let first = -1;
      for (let y = 0; y < H; y++) {
        if (grid[y * W + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * W + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    return best;
  }

  /** Depth-first search with probing at every node. Returns a solution or null. */
  private search(grid: Int8Array): Int8Array | null {
    if (this.outOfBudget()) return null;
    this.nodes++;
    const status = this.probe(grid);
    if (status === 'solved') return grid;
    if (status !== 'stuck') return null;
    const cell = this.branchCell(grid);
    if (cell < 0) return null;
    for (const v of [FILLED, EMPTY]) {
      const g = grid.slice();
      g[cell] = v;
      const r = this.search(g);
      if (r !== null) return r;
      if (this.outOfBudget()) return null;
    }
    return null;
  }

  solve(): Int8Array {
    const start = new Int8Array(this.W * this.H);
    const found = this.search(start);
    if (found !== null) return found;
    // Unsolved (budget out or search exhausted): answer with the plain
    // propagation grid, so the instance is still answered in the stated format.
    // The fallback propagation is a fresh, cheap, deterministic pass.
    const partial = new Int8Array(this.W * this.H);
    this.work = 0;
    this.nodes = 0;
    this.budgetOut = false;
    const [dr, dc] = this.allDirty();
    this.propagate(partial, dr, dc);
    return partial;
  }
}

function parsePuzzle(text: string): { W: number; H: number; rows: number[][]; cols: number[][] } {
  const lines = text.split('\n');
  const [W, H] = lines[0]!.trim().split(/\s+/).map(Number);
  const parseClue = (line: string | undefined): number[] => {
    const t = (line ?? '').trim();
    if (t === '' || t === '0') return [];
    return t.split(/\s+/).map(Number);
  };
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let y = 0; y < H!; y++) rows.push(parseClue(lines[1 + y]));
  for (let x = 0; x < W!; x++) cols.push(parseClue(lines[1 + H! + x]));
  return { W: W!, H: H!, rows, cols };
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(inputDir).sort()) {
    const puzzle = parsePuzzle(readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8'));
    const solver = new Solver(puzzle.W, puzzle.H, puzzle.rows, puzzle.cols);
    const grid = solver.solve();
    const lines: string[] = [];
    for (let y = 0; y < puzzle.H; y++) {
      let row = '';
      for (let x = 0; x < puzzle.W; x++) row += grid[y * puzzle.W + x] === FILLED ? '#' : '.';
      lines.push(row);
    }
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'solution.txt'), lines.join('\n') + '\n');
  }
}

main();
