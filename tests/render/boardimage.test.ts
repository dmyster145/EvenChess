import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ImageRawDataUpdate } from '@evenrealities/even_hub_sdk';
import { BoardRenderer, boardGridFor } from '../../src/render/boardimage';
import { BIG_PIECE_SHAPES, SMALL_PIECE_SHAPES } from '../../src/render/pieces';
import * as pngEncode from '../../src/render/png-encode';
import {
  CONTAINER_ID_IMAGE_TOP,
  CONTAINER_ID_IMAGE_BOTTOM,
  composePageForState,
} from '../../src/render/composer';
import { buildInitialState, type GameState } from '../../src/state/contracts';
import { ChessService } from '../../src/chess/chessservice';

// Wrap the real PNG encoder so a test can make it fail once; every other call encodes for real.
vi.mock('../../src/render/png-encode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/render/png-encode')>();
  return { ...actual, encodePixelsToPng: vi.fn(actual.encodePixelsToPng) };
});

// Every board is drawn on the same 224x228 pixels, sent as two images of 112 and 116 rows.
const WIDTH = 224;
const TOP_HEIGHT = 112;
const BOTTOM_HEIGHT = 116;

// Geometry of the three grids, mirroring LAYOUTS in src/render/boardimage.ts: the first square, and
// where the rank numbers (x) and file letters (y) start. `border` is how far the border reaches into
// the outermost squares.
const GRIDS = {
  small: { grid: 'small', cell: 21, x: 23, y: 28, border: 0, labels: { x: 12, y: 202 } },
  largeMarked: { grid: 'largeMarked', cell: 26, x: 14, y: 8, border: 0, labels: { x: 1, y: 220 } },
  largePlain: { grid: 'largePlain', cell: 28, x: 0, y: 0, border: 1, labels: null },
} as const;
type Grid = (typeof GRIDS)[keyof typeof GRIDS];

const KINGS_ONLY = '4k3/8/8/8/8/8/8/4K3 w - - 0 1';
const KINGS_AND_A1_ROOK = '4k3/8/8/8/8/8/8/R3K3 w - - 0 1';

function stateFor(fen?: string, overrides: Partial<GameState> = {}): { state: GameState; chess: ChessService } {
  const chess = new ChessService(fen);
  return { state: { ...buildInitialState(chess), showBoardMarkers: false, ...overrides }, chess };
}

/** State with the piece on `square` selected in `phase` (and, for destSelect, the move to `to`). */
function selecting(
  base: { state: GameState; chess: ChessService },
  square: string,
  phase: 'rowSelect' | 'pieceSelect' | 'destSelect',
  to?: string,
): GameState {
  const piece = base.state.pieces.find((p) => p.square === square)!;
  const selectedMoveIndex = to ? piece.moves.findIndex((m) => m.to === to) : 0;
  return { ...base.state, phase, selectedPieceId: piece.id, selectedMoveIndex };
}

function snapshot(state: GameState, chess: ChessService, grid: Grid = GRIDS.small): Uint8Array {
  return new BoardRenderer(grid.grid).snapshotPixels(state, chess).pixels;
}

/**
 * Board cells (as "file,row" in display coordinates, row 0 at the top) containing any pixel that
 * differs between two snapshots. A pixel outside the 8x8 grid is reported as "outside".
 */
function changedCells(a: Uint8Array, b: Uint8Array, grid: Grid = GRIDS.small): string[] {
  const cells = new Set<string>();
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const file = Math.floor((i % WIDTH - grid.x) / grid.cell);
    const row = Math.floor((Math.floor(i / WIDTH) - grid.y) / grid.cell);
    cells.add(file >= 0 && file < 8 && row >= 0 && row < 8 ? `${file},${row}` : 'outside');
  }
  return [...cells].sort();
}

const wholeRow = (row: number) => [0, 1, 2, 3, 4, 5, 6, 7].map((f) => `${f},${row}`);

/** Decode a 1-bit BMP into one 0/1 byte per pixel, top row first. */
function decodeBmp(data: Uint8Array): Uint8Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const offset = view.getUint32(10, true);
  const width = view.getInt32(18, true);
  const height = view.getInt32(22, true); // positive: rows are stored bottom-up
  const stride = Math.ceil(width / 32) * 4;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const fileRow = offset + (height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      out[y * width + x] = (data[fileRow + (x >> 3)]! >> (7 - (x & 7))) & 1;
    }
  }
  return out;
}

const ids = (updates: ImageRawDataUpdate[]) => updates.map((u) => u.containerID);
const bytes = (u: ImageRawDataUpdate) => u.imageData as Uint8Array;
const top = (pixels: Uint8Array) => pixels.slice(0, WIDTH * TOP_HEIGHT);
const bottom = (pixels: Uint8Array) => pixels.slice(WIDTH * TOP_HEIGHT);

/** Container ID and dimensions, the latter read from the PNG or BMP header. */
function sizeOf(u: ImageRawDataUpdate): string {
  const data = bytes(u);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const png = data[0] === 0x89;
  const [width, height] = png ? [view.getUint32(16), view.getUint32(20)] : [view.getInt32(18, true), view.getInt32(22, true)];
  if (!png) expect([data.length, view.getUint32(2, true)]).toEqual(Array(2).fill(62 + Math.ceil(width / 32) * 4 * height));
  return `${u.containerID}: ${width}x${height} ${png ? 'png' : 'bmp'}`;
}
const TOP_SIZE = `${CONTAINER_ID_IMAGE_TOP}: ${WIDTH}x${TOP_HEIGHT}`;
const BOTTOM_SIZE = `${CONTAINER_ID_IMAGE_BOTTOM}: ${WIDTH}x${BOTTOM_HEIGHT}`;

/** The 5x7 pixels whose top-left corner is (x, y), as rows of '#' and '.'. */
function glyphAt(pixels: Uint8Array, x: number, y: number): string[] {
  return Array.from({ length: 7 }, (_, dy) =>
    [...pixels.slice((y + dy) * WIDTH + x, (y + dy) * WIDTH + x + 5)].map((v) => (v ? '#' : '.')).join(''));
}
// File letters are centred under their column, rank numbers beside their row.
type LabelledGrid = typeof GRIDS.small | typeof GRIDS.largeMarked;
const fileLabel = (pixels: Uint8Array, file: number, grid: LabelledGrid) =>
  glyphAt(pixels, grid.x + file * grid.cell + Math.floor(grid.cell / 2) - 2, grid.labels.y);
const rankLabel = (pixels: Uint8Array, row: number, grid: LabelledGrid) =>
  glyphAt(pixels, grid.labels.x, grid.y + row * grid.cell + Math.floor(grid.cell / 2) - 3);

describe('BoardRenderer orientation', () => {
  for (const [name, grid] of Object.entries(GRIDS)) {
    it(`${name} grid: White at the bottom draws a1 in the bottom-left cell`, () => {
      const without = stateFor(KINGS_ONLY);
      const withRook = stateFor(KINGS_AND_A1_ROOK);
      const diff = changedCells(snapshot(without.state, without.chess, grid), snapshot(withRook.state, withRook.chess, grid), grid);
      expect(diff).toEqual(['0,7']);
    });

    it(`${name} grid: Black at the bottom draws a1 in the top-right cell`, () => {
      const without = stateFor(KINGS_ONLY, { playerColor: 'b' });
      const withRook = stateFor(KINGS_AND_A1_ROOK, { playerColor: 'b' });
      const diff = changedCells(snapshot(without.state, without.chess, grid), snapshot(withRook.state, withRook.chess, grid), grid);
      expect(diff).toEqual(['7,0']);
    });
  }

  it('Position=Top as White draws the board from Black\'s side (a1 in the top-right cell)', () => {
    const without = stateFor(KINGS_ONLY, { boardPosition: 'top' });
    const withRook = stateFor(KINGS_AND_A1_ROOK, { boardPosition: 'top' });
    expect(changedCells(snapshot(without.state, without.chess), snapshot(withRook.state, withRook.chess))).toEqual(['7,0']);
  });

  for (const [name, grid] of Object.entries(GRIDS)) {
    it(`${name} grid: a flipped board is the White view rotated 180 degrees, cell for cell`, () => {
      const { state, chess } = stateFor();
      const white = snapshot(state, chess, grid);
      const black = snapshot({ ...state, playerColor: 'b' }, chess, grid);
      const { cell, x, y, border } = grid;
      const wrong: string[] = [];
      for (let row = 0; row < 8; row++) {
        for (let file = 0; file < 8; file++) {
          for (let dy = 0; dy < cell; dy++) {
            for (let dx = 0; dx < cell; dx++) {
              // A border drawn over the outermost squares does not turn with them.
              const onBorder = (at: number, square: number) => border > 0 && (at + square * cell === 0 || at + square * cell === 8 * cell - 1);
              if (onBorder(dx, file) || onBorder(dy, row) || onBorder(dx, 7 - file) || onBorder(dy, 7 - row)) continue;
              const flipped = black[(y + row * cell + dy) * WIDTH + x + file * cell + dx];
              const original = white[(y + (7 - row) * cell + dy) * WIDTH + x + (7 - file) * cell + dx];
              if (flipped !== original) wrong.push(`${file},${row}: ${dx},${dy}`);
            }
          }
        }
      }
      expect(wrong).toEqual([]);
    });
  }
});

describe('BoardRenderer markers', () => {
  const EXPECTED = {
    A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
    H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
    8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
    1: ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  };
  const lit = (pixels: Uint8Array) => pixels.reduce((n, v) => n + v, 0);

  for (const [name, grid] of Object.entries({ small: GRIDS.small, largeMarked: GRIDS.largeMarked })) {
    it(`${name} grid: A–H run under the files and 8–1 down the ranks, reversed when Black is at the bottom`, () => {
      const { state, chess } = stateFor(undefined, { showBoardMarkers: true });
      const white = snapshot(state, chess, grid);
      const black = snapshot({ ...state, playerColor: 'b' }, chess, grid);
      expect([fileLabel(white, 0, grid), fileLabel(white, 7, grid)]).toEqual([EXPECTED.A, EXPECTED.H]);
      expect([rankLabel(white, 0, grid), rankLabel(white, 7, grid)]).toEqual([EXPECTED[8], EXPECTED[1]]);
      for (let i = 0; i < 8; i++) {
        expect(fileLabel(black, i, grid)).toEqual(fileLabel(white, 7 - i, grid));
        expect(rankLabel(black, i, grid)).toEqual(rankLabel(white, 7 - i, grid));
      }
    });

    it(`${name} grid: turning markers off clears all 16 labels, none of them cut off, and nothing else`, () => {
      const { state, chess } = stateFor(undefined, { showBoardMarkers: true });
      const on = snapshot(state, chess, grid);
      const off = snapshot({ ...state, showBoardMarkers: false }, chess, grid);
      expect(changedCells(on, off, grid)).toEqual(['outside']);
      // The font's A–H have 135 lit pixels and 1–8 have 112: the difference is every label, whole.
      expect(lit(on) - lit(off)).toBe(135 + 112);
      // With markers off, nothing is lit outside the border.
      const outside = off.filter((_, i) => {
        const [col, row] = [i % WIDTH, Math.floor(i / WIDTH)];
        return col < grid.x - 1 || col > grid.x + grid.cell * 8 || row < grid.y - 1 || row > grid.y + grid.cell * 8;
      });
      expect(lit(outside)).toBe(0);
    });
  }

  it.each([
    // Columns of the rank numbers, rows of the file letters, and the empty pixels between each and
    // the border. The picture has columns 0–223 and rows 0–227.
    ['small', { numbers: [12, 16], letters: [202, 208], gaps: [5, 5] }],
    ['largeMarked', { numbers: [1, 5], letters: [220, 226], gaps: [7, 3] }],
  ] as const)('%s grid: the labels are inside the picture, clear of the border', (name, expected) => {
    const grid = GRIDS[name];
    const { state, chess } = stateFor(KINGS_ONLY, { showBoardMarkers: true });
    const on = snapshot(state, chess, grid);
    const off = snapshot({ ...state, showBoardMarkers: false }, chess, grid);
    const label = [...on.keys()].filter((i) => on[i] !== off[i]).map((i) => [i % WIDTH, Math.floor(i / WIDTH)] as const);
    const besideBoard = label.filter(([x]) => x < grid.x - 1).map(([x]) => x);
    const belowBoard = label.filter(([x]) => x >= grid.x - 1).map(([, y]) => y);
    const range = (values: number[]) => [Math.min(...values), Math.max(...values)] as const;
    const [numbers, letters] = [range(besideBoard), range(belowBoard)];
    const border = { left: grid.x - 1, bottom: grid.y + 8 * grid.cell };
    expect({ numbers, letters, gaps: [border.left - numbers[1] - 1, letters[0] - border.bottom - 1] }).toEqual(expected);
  });

  it('the plain large grid has no room for markers and never draws them', () => {
    const { state, chess } = stateFor(undefined, { showBoardMarkers: true });
    const on = snapshot(state, chess, GRIDS.largePlain);
    expect(changedCells(on, snapshot({ ...state, showBoardMarkers: false }, chess, GRIDS.largePlain), GRIDS.largePlain)).toEqual([]);
  });

  it('boardGridFor: only the large board changes its grid with the markers', () => {
    const grids = (['small', 'large'] as const).map((boardSize) =>
      [true, false].map((showBoardMarkers) => boardGridFor({ boardSize, showBoardMarkers })));
    expect(grids).toEqual([['small', 'small'], ['largeMarked', 'largePlain']]);
  });
});

describe('BoardRenderer borders and centering', () => {
  it.each([
    // Just outside the squares, except where those fill the whole picture.
    ['small', 22, 27, 191, 196],
    ['largeMarked', 13, 7, 222, 216],
    ['largePlain', 0, 0, 223, 223],
  ] as const)('%s grid: a full border from (%i, %i) to (%i, %i)', (name, left, topRow, right, bottomRow) => {
    const { state, chess } = stateFor(KINGS_ONLY);
    const { pixels, width, height } = new BoardRenderer(name).snapshotPixels(state, chess);
    expect({ width, height, length: pixels.length }).toEqual({ width: 224, height: 228, length: 224 * 228 });
    const at = (x: number, y: number) => pixels[y * 224 + x];
    const xs = Array.from({ length: right - left + 1 }, (_, i) => left + i);
    const ys = Array.from({ length: bottomRow - topRow + 1 }, (_, i) => topRow + i);
    const sides = [xs.map((x) => at(x, topRow)), xs.map((x) => at(x, bottomRow)), ys.map((y) => at(left, y)), ys.map((y) => at(right, y))];
    expect(sides.map((side) => side.every((v) => v === 1))).toEqual([true, true, true, true]);
    const litColumns = pixels.reduce((set, v, i) => (v ? set.add(i % 224) : set), new Set<number>());
    const litRows = pixels.reduce((set, v, i) => (v ? set.add(Math.floor(i / 224)) : set), new Set<number>());
    expect([Math.min(...litColumns), Math.max(...litColumns), Math.min(...litRows), Math.max(...litRows)]).toEqual([left, right, topRow, bottomRow]);
  });

  /** Dark pixels left, right, above and below what is lit in a dark square (file, row). */
  function margins(pixels: Uint8Array, { cell, x, y }: Grid, file: number, row: number): number[] {
    const lit: Array<[number, number]> = [];
    for (let dy = 0; dy < cell; dy++) {
      for (let dx = 0; dx < cell; dx++) {
        if (pixels[(y + row * cell + dy) * WIDTH + x + file * cell + dx]) lit.push([dx, dy]);
      }
    }
    const [dxs, dys] = [lit.map((p) => p[0]), lit.map((p) => p[1])];
    return [Math.min(...dxs), cell - 1 - Math.max(...dxs), Math.min(...dys), cell - 1 - Math.max(...dys)];
  }

  it.each([
    // White rook on d4: 15x18 pixels on the small board, as in 2.1.4; 19x22 on the large ones.
    ['small', [2, 4, 1, 2]],
    ['largeMarked', [3, 4, 2, 2]],
    ['largePlain', [4, 5, 3, 3]],
  ] as const)('%s grid: a piece sits in the middle of its square', (name, expected) => {
    const { state, chess } = stateFor('4k3/8/8/8/3R4/8/8/4K3 w - - 0 1');
    expect(margins(snapshot(state, chess, GRIDS[name]), GRIDS[name], 3, 4)).toEqual(expected);
  });

  it.each(['largeMarked', 'largePlain'] as const)('%s grid: the selection frame lies just outside its square, 3 pixels wide, and the target X is centred', (name) => {
    const base = stateFor('4k3/8/8/8/3R4/8/8/4K3 w - - 0 1');
    const grid = GRIDS[name];
    const idle = snapshot(base.state, base.chess, grid);
    const shown = snapshot(selecting(base, 'd4', 'destSelect', 'd6'), base.chess, grid);
    // The frame touches the 8 squares around d4 (3,4), the X is in d6 (3,2); d4 itself is untouched.
    expect(changedCells(idle, shown, grid)).toEqual(['2,3', '2,4', '2,5', '3,2', '3,3', '3,5', '4,3', '4,4', '4,5']);
    expect(margins(shown, grid, 3, 4)).toEqual(margins(idle, grid, 3, 4));
    // Each of the 3 lines on each side has lit pixels (the stripes are lit half of the time).
    const [x0, y0] = [grid.x + 3 * grid.cell, grid.y + 4 * grid.cell];
    const changedAt = (x: number, y: number) => shown[y * WIDTH + x] !== idle[y * WIDTH + x];
    for (let d = 1; d <= 3; d++) {
      const along = Array.from({ length: grid.cell }, (_, i) => i);
      expect([
        along.some((i) => changedAt(x0 + i, y0 - d)), along.some((i) => changedAt(x0 + i, y0 + grid.cell - 1 + d)),
        along.some((i) => changedAt(x0 - d, y0 + i)), along.some((i) => changedAt(x0 + grid.cell - 1 + d, y0 + i)),
      ]).toEqual([true, true, true, true]);
    }
    expect(changedAt(x0 + 5, y0 - 4) || changedAt(x0 + 5, y0 + grid.cell + 3)).toBe(false);
    // d6 is dark: a dark X with a lit outline, an odd number of pixels wide, so 3 and 4 is as even as it gets.
    expect(margins(shown, grid, 3, 2)).toEqual([3, 4, 4, 4]);
  });
});

const BIG_PIECES: Record<string, string[]> = {
  k: [
    '0000000001000000000',
    '0000000111110000000',
    '0000000011100000000',
    '0000000001000000000',
    '0000000011100000000',
    '0000011111111100000',
    '0000111111111110000',
    '0001111111111111000',
    '0011111111111111100',
    '0111111111111111110',
    '0111111111111111110',
    '0011111111111111100',
    '0001111111111111000',
    '0001111111111111000',
    '0000111111111110000',
    '0000111111111110000',
    '0000111111111110000',
    '0001111111111111000',
    '0011111111111111100',
    '1111111111111111111',
    '1111111111111111111',
    '1111111111111111111',
  ],
  q: [
    '0000100001000010000',
    '0000100001000010000',
    '0001100011100011000',
    '0001110011100111000',
    '0001111111111111000',
    '0000111111111110000',
    '0000011111111100000',
    '0000011111111100000',
    '0000001111111000000',
    '0000001111111000000',
    '0000001111111000000',
    '0000000111110000000',
    '0000000111110000000',
    '0000000111110000000',
    '0000001111111000000',
    '0000011111111100000',
    '0000111111111110000',
    '0001111111111111000',
    '0011111111111111100',
    '1111111111111111111',
    '1111111111111111111',
    '1111111111111111111',
  ],
  r: [
    '0111011111111101110',
    '0111011111111101110',
    '0111111111111111110',
    '0111111111111111110',
    '0111111111111111110',
    '0011111111111111100',
    '0001111111111111000',
    '0000111111111110000',
    '0000111111111110000',
    '0000111111111110000',
    '0000111111111110000',
    '0000111111111110000',
    '0000111111111110000',
    '0000111111111110000',
    '0001111111111111000',
    '0001111111111111000',
    '0011111111111111100',
    '0111111111111111110',
    '1111111111111111111',
    '1111111111111111111',
    '1111111111111111111',
    '1111111111111111111',
  ],
  b: [
    '0000000001000000000',
    '0000000011100000000',
    '0000000111110000000',
    '0000001111111000000',
    '0000011111111100000',
    '0000011111111100000',
    '0000111110111110000',
    '0000111100011110000',
    '0000111100011110000',
    '0000111111111110000',
    '0000011111111100000',
    '0000011111111100000',
    '0000001111111000000',
    '0000001111111000000',
    '0000001111111000000',
    '0000001111111000000',
    '0000011111111100000',
    '0000111111111110000',
    '0001111111111111000',
    '0011111111111111100',
    '0111111111111111110',
    '0111111111111111110',
  ],
  n: [
    '0000011100000000000',
    '0000111111110000000',
    '0000111111110000000',
    '0001111111110000000',
    '0011111111111110000',
    '0111111111111100000',
    '1111111111111111100',
    '1111111111111111000',
    '1111111111111111100',
    '1111101111111111100',
    '0000001111111111000',
    '0000011111111111000',
    '0000111111111111000',
    '0000111111111110000',
    '0000111111111110000',
    '0000011111111100000',
    '0000011111111100000',
    '0000111111111110000',
    '0001111111111111000',
    '0011111111111111100',
    '0111111111111111110',
    '0111111111111111110',
  ],
  p: [
    '0000000000000000000',
    '0000000000000000000',
    '0000000011100000000',
    '0000000111110000000',
    '0000001111111000000',
    '0000011111111100000',
    '0000011111111100000',
    '0000011111111100000',
    '0000001111111000000',
    '0000000111110000000',
    '0000000111110000000',
    '0000000111110000000',
    '0000000111110000000',
    '0000001111111000000',
    '0000001111111000000',
    '0000011111111100000',
    '0000011111111100000',
    '0000111111111110000',
    '0001111111111111000',
    '0011111111111111100',
    '0111111111111111110',
    '0111111111111111110',
  ],
};

/** The 2.3.0 large-board silhouettes as chosen from the mock-up: 22 rows of 19 pixels per piece. */
describe('the large board pieces', () => {
  it('are the 19x22 shapes chosen from the mock-up, pixel for pixel', () => {
    expect(Object.keys(BIG_PIECE_SHAPES).sort()).toEqual(Object.keys(BIG_PIECES).sort());
    for (const [type, rows] of Object.entries(BIG_PIECES)) {
      const shape = BIG_PIECE_SHAPES[type]!;
      expect([shape.width, shape.height]).toEqual([19, 22]);
      expect(shape.rows.map((r) => r.toString(2).padStart(19, '0'))).toEqual(rows);
    }
  });

  /** Lit pixels of the 224x228 picture drawn by renderFromFen, read from the BMPs. */
  function fromFen(grid: Grid, fen: string): Uint8Array {
    const updates = new BoardRenderer(grid.grid).renderFromFen(fen);
    const pixels = new Uint8Array(WIDTH * (TOP_HEIGHT + BOTTOM_HEIGHT));
    let y0 = 0;
    for (const u of updates) {
      const data = u.imageData as Uint8Array;
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const height = view.getInt32(22, true);
      const stride = Math.ceil(WIDTH / 32) * 4;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < WIDTH; x++) {
          pixels[(y0 + y) * WIDTH + x] = (data[62 + (height - 1 - y) * stride + (x >> 3)]! >> (7 - (x & 7))) & 1;
        }
      }
      y0 += height;
    }
    return pixels;
  }

  // The corners and the four centre squares (across the seam of the two images): both square
  // colours, every board edge. Drawing all 64 takes seconds and times out on a busy machine.
  const SQUARES = [[0, 0], [0, 7], [7, 0], [7, 7], [3, 3], [3, 4], [4, 3], [4, 4]] as const;
  it.each(['largeMarked', 'largePlain'] as const)('%s grid: every piece of both colours stays inside its square, ring included, on both square colours', (name) => {
    const grid = GRIDS[name];
    const empty = fromFen(grid, '8/8/8/8/8/8/8/8');
    let checked = 0;
    for (const letter of 'kqrbnpKQRBNP') {
      for (const [row, file] of SQUARES) {
        const fen = Array.from({ length: 8 }, (_, r) =>
          r === row ? `${file || ''}${letter}${7 - file || ''}` : '8').join('/');
        const board = fromFen(grid, fen);
        const x0 = grid.x + file * grid.cell;
        const y0 = grid.y + row * grid.cell;
        const outside: string[] = [];
        let inside = 0;
        for (let i = 0; i < board.length; i++) {
          if (board[i] === empty[i]) continue;
          const [x, y] = [i % WIDTH, Math.floor(i / WIDTH)];
          if (x >= x0 && x < x0 + grid.cell && y >= y0 && y < y0 + grid.cell) inside++;
          else outside.push(`${x},${y}`);
        }
        expect({ letter, file, row, outside }).toEqual({ letter, file, row, outside: [] });
        expect(inside).toBeGreaterThan(40);
        checked++;
      }
    }
    expect(checked).toBe(12 * SQUARES.length);
  });
});

describe('BoardRenderer image sizes', () => {
  const MIDGAME = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/3P4/2NBPN2/PP3PPP/R1BQ1RK1 w - - 0 9';

  for (const [name, { grid }] of Object.entries(GRIDS)) {
    it(`${name} grid: every image of every drawing path fits its container`, async () => {
      const base = stateFor(undefined, { showBoardMarkers: true });
      const selected = selecting(base, 'b1', 'pieceSelect'); // bottom half only
      const moved = stateFor(MIDGAME, { showBoardMarkers: true });
      const fresh = () => new BoardRenderer(grid);
      const bmp = [`${TOP_SIZE} bmp`, `${BOTTOM_SIZE} bmp`];
      const png = [`${TOP_SIZE} png`, `${BOTTOM_SIZE} png`];

      const r = fresh();
      expect(r.renderFull(base.state, base.chess).map(sizeOf)).toEqual(bmp);
      expect(r.render(selected, base.chess).map(sizeOf)).toEqual([bmp[1]]);
      expect(r.render(moved.state, moved.chess).map(sizeOf)).toEqual(bmp);
      expect(r.renderDrillBoard(2, 5).map(sizeOf)).toEqual(bmp);
      expect(r.renderKnightPathBoard(1, 0, 6, 6, 2, 2).map(sizeOf)).toEqual(bmp);
      expect(r.renderFromFen(MIDGAME).map(sizeOf)).toEqual(bmp);

      const p = fresh();
      expect((await p.renderPngAsync(base.state, base.chess, true)).map(sizeOf)).toEqual(png);
      expect((await p.renderPngAsync(selected, base.chess)).map(sizeOf)).toEqual([png[1]]);
      const movedPngs = await p.renderPngAsync(moved.state, moved.chess);
      expect(movedPngs.map(sizeOf)).toEqual(png);
      expect(movedPngs.map((u) => bytes(u)[24])).toEqual([2, 2]); // a 1-bit PNG shows solid green on the glasses

      vi.mocked(pngEncode.encodePixelsToPng).mockResolvedValueOnce(new Uint8Array(0));
      expect((await fresh().renderPngAsync(base.state, base.chess, true)).map(sizeOf)).toEqual(bmp);
    });
  }

  it.each(['small', 'largeMarked', 'largePlain'] as const)('%s grid: Academy boards have no A–H or 1–8, whatever the setting', (name) => {
    const { grid, cell, x, y } = GRIDS[name];
    const r = new BoardRenderer(grid);
    const base = stateFor(undefined, { showBoardMarkers: true });
    r.renderFull(base.state, base.chess); // a game with markers was on screen before
    const boards = [r.renderDrillBoard(2, 5), r.renderKnightPathBoard(1, 0, 6, 6, 2, 2), r.renderFromFen(MIDGAME)];
    for (const board of boards) {
      const pixels = [...decodeBmp(bytes(board[0]!)), ...decodeBmp(bytes(board[1]!))];
      const beside = pixels.filter((v, i) => {
        const [col, row] = [i % WIDTH, Math.floor(i / WIDTH)];
        return v && (col < x - 1 || col > x + cell * 8 || row < y - 1 || row > y + cell * 8);
      });
      expect(beside).toEqual([]);
    }
  });

  it('they are the containers of the page', () => {
    const containers = composePageForState(stateFor().state).imageObject!.map((c) => `${c.containerID}: ${c.width}x${c.height}`);
    expect(containers.slice(0, 2)).toEqual([TOP_SIZE, BOTTOM_SIZE]);
  });
});

describe('BoardRenderer highlights', () => {
  it('choosing a row frames its whole rank from outside, drawn in the view\'s orientation', () => {
    const base = stateFor();
    const idle = snapshot(base.state, base.chess);
    // Rank 1 is display row 7: the frame is the row above it, plus 'outside' (the margin and border)
    // on the other three sides. Not one square of the rank itself changes.
    expect(changedCells(idle, snapshot(selecting(base, 'b1', 'rowSelect'), base.chess))).toEqual([...wholeRow(6), 'outside'].sort());
  });

  it('with Position=Top, the rank band and target follow the flipped board, not the player colour', () => {
    const base = stateFor(undefined, { boardPosition: 'top' });
    const idle = snapshot(base.state, base.chess);
    // Rank 1 is display row 0 when Black's side is at the bottom.
    expect(changedCells(idle, snapshot(selecting(base, 'b1', 'rowSelect'), base.chess))).toEqual([...wholeRow(1), 'outside'].sort());
    // e2 → e4: e2 is display (3,1) and e4 (3,3). The frame is round e2 (the 8 squares touching it,
    // none of e2 itself); the target X is in e4.
    expect(changedCells(idle, snapshot(selecting(base, 'e2', 'destSelect', 'e4'), base.chess))).toEqual(
      ['2,0', '2,1', '2,2', '3,0', '3,2', '3,3', '4,0', '4,1', '4,2']);
  });

  for (const [name, grid] of Object.entries(GRIDS)) {
    it(`${name} grid: a destination highlight frames the from-square and marks the to-square for White at the bottom`, () => {
      const base = stateFor();
      const idle = snapshot(base.state, base.chess, grid);
      // g1 is (6,7), in the bottom corner: its frame touches the 5 squares next to it and the margin
      // below ('outside'), never g1 itself. f3 is (5,5), with the target X.
      expect(changedCells(idle, snapshot(selecting(base, 'g1', 'destSelect', 'f3'), base.chess, grid), grid)).toEqual(
        ['5,5', '5,6', '5,7', '6,6', '7,6', '7,7', 'outside']);
    });
  }
});

describe('BoardRenderer dirty-half tracking', () => {
  // White pawns on e5 (display row 3, the last row above the split) and d4 (row 4, the first below).
  const SPLIT_FEN = '4k3/8/8/4P3/3P4/8/8/4K3 w - - 0 1';

  for (const [name, grid] of Object.entries(GRIDS)) {
    // The band and the frame lie outside their squares, so on both rows next to the split they
    // reach over it: 3 pixels into the other image.
    it(`${name} grid: a band on display row 3 updates both images`, () => {
      const base = stateFor(SPLIT_FEN);
      const renderer = new BoardRenderer(grid.grid);
      renderer.renderFull(base.state, base.chess);
      expect(ids(renderer.render(selecting(base, 'e5', 'pieceSelect'), base.chess))).toEqual([CONTAINER_ID_IMAGE_TOP, CONTAINER_ID_IMAGE_BOTTOM]);
    });

    it(`${name} grid: a band on display row 4 updates both images`, () => {
      const base = stateFor(SPLIT_FEN);
      const renderer = new BoardRenderer(grid.grid);
      renderer.renderFull(base.state, base.chess);
      expect(ids(renderer.render(selecting(base, 'd4', 'pieceSelect'), base.chess))).toEqual([CONTAINER_ID_IMAGE_TOP, CONTAINER_ID_IMAGE_BOTTOM]);
    });

    it(`${name} grid: a band on display row 2 updates only the top image, one on row 5 only the bottom one`, () => {
      const base = stateFor('4k3/8/8/8/8/N7/P7/4K3 w - - 0 1');
      const renderer = new BoardRenderer(grid.grid);
      renderer.renderFull(base.state, base.chess);
      expect(ids(renderer.render(selecting(base, 'a3', 'rowSelect'), base.chess))).toEqual([CONTAINER_ID_IMAGE_BOTTOM]);
      const high = stateFor('4k3/8/N7/8/8/8/8/4K3 w - - 0 1');
      const other = new BoardRenderer(grid.grid);
      other.renderFull(high.state, high.chess);
      expect(ids(other.render(selecting(high, 'a6', 'rowSelect'), high.chess))).toEqual([CONTAINER_ID_IMAGE_TOP]);
    });
  }

  it('re-rendering an unchanged state sends nothing', () => {
    const { state, chess } = stateFor();
    const renderer = new BoardRenderer('small');
    renderer.renderFull(state, chess);
    expect(renderer.render(state, chess)).toEqual([]);
  });

  for (const [name, grid] of Object.entries(GRIDS)) {
    it(`${name} grid: the half sent after a highlight change matches a fresh full render of the new state`, () => {
      const base = stateFor(SPLIT_FEN);
      const renderer = new BoardRenderer(grid.grid);
      renderer.renderFull(base.state, base.chess);
      for (const square of ['e5', 'd4']) {
        renderer.renderFull(base.state, base.chess);
        const chosen = selecting(base, square, 'pieceSelect');
        const fresh = snapshot(chosen, base.chess, grid);
        expect(renderer.render(chosen, base.chess).map((u) => decodeBmp(bytes(u)))).toEqual([top(fresh), bottom(fresh)]);
      }
    });
  }

  it('clearing a highlight re-sends its half without the highlight', () => {
    const base = stateFor();
    const renderer = new BoardRenderer('small');
    renderer.renderFull(selecting(base, 'b1', 'pieceSelect'), base.chess);
    const updates = renderer.render(base.state, base.chess);
    expect(ids(updates)).toEqual([CONTAINER_ID_IMAGE_BOTTOM]);
    expect(decodeBmp(bytes(updates[0]!))).toEqual(bottom(snapshot(base.state, base.chess)));
  });

  it('toggling Position redraws both halves from the other side', () => {
    const { state, chess } = stateFor();
    const renderer = new BoardRenderer('small');
    renderer.renderFull(state, chess);
    const flipped = { ...state, boardPosition: 'top' as const };
    const updates = renderer.render(flipped, chess);
    expect(ids(updates)).toEqual([CONTAINER_ID_IMAGE_TOP, CONTAINER_ID_IMAGE_BOTTOM]);
    const expected = snapshot(flipped, chess);
    expect(decodeBmp(bytes(updates[0]!))).toEqual(top(expected));
    expect(decodeBmp(bytes(updates[1]!))).toEqual(bottom(expected));
  });

  it('toggling board markers redraws both halves', () => {
    const { state, chess } = stateFor();
    const renderer = new BoardRenderer('small');
    renderer.renderFull(state, chess);
    expect(ids(renderer.render({ ...state, showBoardMarkers: true }, chess))).toEqual([CONTAINER_ID_IMAGE_TOP, CONTAINER_ID_IMAGE_BOTTOM]);
  });

  it('a move that only changes the bottom half sends only the bottom image', () => {
    const chess = new ChessService();
    const state = { ...buildInitialState(chess), showBoardMarkers: false };
    const renderer = new BoardRenderer('small');
    renderer.renderFull(state, chess);
    chess.makeMove('b1', 'c3'); // rows 5 and 7, both below the split
    expect(ids(renderer.render({ ...state, fen: chess.getFen() }, chess))).toEqual([CONTAINER_ID_IMAGE_BOTTOM]);
  });

  it('a bottom-half move that also clears a top-half highlight re-sends both halves', () => {
    const base = stateFor(SPLIT_FEN);
    const renderer = new BoardRenderer('small');
    renderer.renderFull(selecting(base, 'e5', 'pieceSelect'), base.chess); // band on row 3 (top)
    base.chess.makeMove('e1', 'f1'); // row 7 only
    const after = { ...base.state, fen: base.chess.getFen() };
    const updates = renderer.render(after, base.chess);
    expect(ids(updates)).toEqual([CONTAINER_ID_IMAGE_TOP, CONTAINER_ID_IMAGE_BOTTOM]);
    expect(decodeBmp(bytes(updates[0]!))).toEqual(top(snapshot(after, base.chess)));
  });
});

describe('BoardRenderer frames round a chosen row and piece', () => {
  let base: ReturnType<typeof stateFor> | undefined; // building a game takes a few ms: once

  /** A state with one stand-in piece on `square` (display view White) chosen in `phase`, and a stub board. */
  function chosen(
    cells: Record<string, string>,
    square: string | null,
    phase: 'idle' | 'rowSelect' | 'pieceSelect' | 'destSelect',
    targets: string[] = [],
  ): { state: GameState; chess: ChessService } {
    base ??= stateFor();
    const board = Array.from({ length: 8 }, (_, r) => Array.from({ length: 8 }, (_, f) => {
      const letter = cells[`${'abcdefgh'[f]}${8 - r}`];
      return letter ? { type: letter.toLowerCase(), color: letter === letter.toUpperCase() ? 'w' : 'b' } : null;
    }));
    const chess = { getBoard: () => board } as unknown as ChessService;
    const pieces = square ? [{ id: 'chosen', square, moves: targets.map((to) => ({ to })) }] : [];
    return {
      chess,
      state: { ...base.state, fen: `stub ${JSON.stringify(cells)}`, pieces: pieces as unknown as GameState['pieces'], phase, selectedPieceId: square ? 'chosen' : null, selectedMoveIndex: 0 },
    };
  }

  // Where each grid's pieces start in their squares, as in LAYOUTS.
  const INK = {
    small: { shapes: SMALL_PIECE_SHAPES, x: 1, y: 1 },
    largeMarked: { shapes: BIG_PIECE_SHAPES, x: 3, y: 2 },
    largePlain: { shapes: BIG_PIECE_SHAPES, x: 4, y: 3 },
  } as const;
  const SQUARES = [[0, 0], [0, 7], [7, 0], [7, 7], [3, 3], [3, 4], [4, 3], [4, 4]] as const;

  /** Indexes of the pixels a piece of `type` inks on (file, row). */
  function inkOf(grid: Grid, type: string, file: number, row: number): number[] {
    const { shapes, x, y } = INK[grid.grid];
    const shape = shapes[type]!;
    const out: number[] = [];
    shape.rows.forEach((bits, r) => {
      for (let c = 0; c < shape.width; c++) {
        if (bits & (1 << (shape.width - 1 - c))) out.push((grid.y + row * grid.cell + y + r) * WIDTH + grid.x + file * grid.cell + x + c);
      }
    });
    return out;
  }

  it.each(['small', 'largeMarked', 'largePlain'] as const)('%s grid: the ink of a chosen piece, or of a chosen row, is never covered, even at the image edges', (name) => {
    const grid = GRIDS[name];
    let checked = 0;
    for (const letter of 'kqrbnpKQRBNP') {
      for (const [row, file] of SQUARES) {
        // The whole rank is full of this piece, the one on `file` is chosen.
        const cells = Object.fromEntries(Array.from({ length: 8 }, (_, f) => [`${'abcdefgh'[f]}${8 - row}`, letter]));
        const square = `${'abcdefgh'[file]}${8 - row}`;
        const idle = chosen(cells, square, 'idle');
        const before = snapshot(idle.state, idle.chess, grid);
        for (const phase of ['rowSelect', 'pieceSelect'] as const) {
          const shown = chosen(cells, square, phase);
          const after = snapshot(shown.state, shown.chess, grid);
          // A chosen row keeps the ink of its whole rank; a frame may cut into the neighbours of its piece.
          const files = phase === 'rowSelect' ? [0, 1, 2, 3, 4, 5, 6, 7] : [file];
          const covered = files.flatMap((f) => inkOf(grid, letter.toLowerCase(), f, row)).filter((i) => before[i] !== after[i]);
          expect({ letter, row, file, phase, covered }).toEqual({ letter, row, file, phase, covered: [] });
          checked++;
        }
      }
    }
    expect(checked).toBe(12 * SQUARES.length * 2);
  });

  it.each(['small', 'largeMarked'] as const)('%s grid: no frame touches the rank numbers or the file letters', (name) => {
    const grid = GRIDS[name];
    const base = stateFor(undefined, { showBoardMarkers: true });
    const idle = snapshot(base.state, base.chess, grid);
    const touched: string[] = [];
    for (const square of ['b1', 'g1', 'a2', 'b2', 'c2', 'd2', 'e2', 'f2', 'g2', 'h2']) { // the pieces with a move
      const shown = snapshot(selecting(base, square, 'pieceSelect'), base.chess, grid);
      for (let f = 0; f < 8; f++) if (JSON.stringify(fileLabel(shown, f, grid)) !== JSON.stringify(fileLabel(idle, f, grid))) touched.push(`${square}: file ${f}`);
      for (let r = 0; r < 8; r++) if (JSON.stringify(rankLabel(shown, r, grid)) !== JSON.stringify(rankLabel(idle, r, grid))) touched.push(`${square}: rank ${r}`);
    }
    expect(touched).toEqual([]);
  });

  it.each(['small', 'largeMarked', 'largePlain'] as const)('%s grid: where there is room, the squares that are chosen stay exactly as they were', (name) => {
    const grid = GRIDS[name];
    const cells = { d4: 'N', d5: 'B', b4: 'P', g5: 'p', e1: 'K', e8: 'k' };
    const block = (pixels: Uint8Array, file: number, row: number) => Array.from({ length: grid.cell }, (_, dy) =>
      [...pixels.slice((grid.y + row * grid.cell + dy) * WIDTH + grid.x + file * grid.cell, (grid.y + row * grid.cell + dy) * WIDTH + grid.x + (file + 1) * grid.cell)].join('')).join('/');
    const idle = chosen(cells, null, 'idle');
    const before = snapshot(idle.state, idle.chess, grid);
    // d4 (3,4) and d5 (3,3) lie either side of the split.
    for (const square of ['d4', 'd5']) {
      const row = square === 'd4' ? 4 : 3;
      const frame = chosen(cells, square, 'destSelect'); // no target: just the frame round the square
      expect(block(snapshot(frame.state, frame.chess, grid), 3, row)).toBe(block(before, 3, row));
      const band = chosen(cells, square, 'rowSelect');
      const shown = snapshot(band.state, band.chess, grid);
      // The squares between the end caps of the band; the caps lie over the edge squares.
      for (let file = 1; file < 7; file++) expect(block(shown, file, row)).toBe(block(before, file, row));
      expect(changedCells(before, shown, grid)).toContain(`0,${row === 4 ? 3 : 2}`);
    }
  });

  // The frame of a rank or square at the edge of the image: what doesn't fit goes inside, so it is
  // still 3 pixels wide. [from, to] pairs: columns left and right, and the rows above row 0 and below row 7.
  const EDGES = {
    small: { left: [20, 22], right: [191, 193], top: [25, 27], bottom: [196, 198] },
    largeMarked: { left: [11, 13], right: [221, 223], top: [5, 7], bottom: [216, 218] },
    largePlain: { left: [0, 2], right: [221, 223], top: [0, 2], bottom: [224, 226] },
  } as const;

  it.each(['small', 'largeMarked', 'largePlain'] as const)('%s grid: the band round the top and the bottom rank is a closed solid frame, 3 pixels wide', (name) => {
    const grid = GRIDS[name];
    const e = EDGES[name];
    const lit = (pixels: Uint8Array, [x0, x1]: readonly number[], [y0, y1]: readonly number[]) => {
      const dark: string[] = [];
      for (let y = y0!; y <= y1!; y++) for (let x = x0!; x <= x1!; x++) if (!pixels[y * WIDTH + x]) dark.push(`${x},${y}`);
      return dark;
    };
    const lastRow = grid.y + 7 * grid.cell;
    const rank8 = chosen({ a8: 'R', e1: 'K', e8: 'k' }, 'a8', 'rowSelect');
    const high = snapshot(rank8.state, rank8.chess, grid);
    const rank1 = chosen({ a1: 'R', e1: 'K', e8: 'k' }, 'a1', 'rowSelect');
    const low = snapshot(rank1.state, rank1.chess, grid);
    const firstRowEnd = grid.y + grid.cell - 1 + 3;
    expect({
      topRail: lit(high, [e.left[0]!, e.right[1]!], e.top),
      leftCap: lit(high, e.left, [e.top[0]!, firstRowEnd]),
      rightCap: lit(high, e.right, [e.top[0]!, firstRowEnd]),
      bottomRail: lit(low, [e.left[0]!, e.right[1]!], e.bottom),
      leftCapLow: lit(low, e.left, [lastRow - 3, e.bottom[1]!]),
      rightCapLow: lit(low, e.right, [lastRow - 3, e.bottom[1]!]),
    }).toEqual({ topRail: [], leftCap: [], rightCap: [], bottomRail: [], leftCapLow: [], rightCapLow: [] });
  });

  it.each(['largeMarked', 'largePlain'] as const)('%s grid: the frame of a piece in the top right corner is closed and 3 pixels wide', (name) => {
    const grid = GRIDS[name];
    const e = EDGES[name];
    // h8 is a dark square, so every lit pixel round it is the frame.
    const idle = chosen({ h8: 'R', e1: 'K', e8: 'k' }, null, 'idle');
    const shown = chosen({ h8: 'R', e1: 'K', e8: 'k' }, 'h8', 'destSelect');
    const [a, b] = [snapshot(idle.state, idle.chess, grid), snapshot(shown.state, shown.chess, grid)];
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const changedIn = (xs: number[], ys: number[]) => xs.flatMap((x) => ys.map((y) => b[y * WIDTH + x] !== a[y * WIDTH + x])).filter(Boolean).length;
    // The 3 lines on top and the 3 on the right, each of about 31 pixels, are lit in about half of them.
    const sideFrom = grid.x + 7 * grid.cell - 3;
    const top = range(e.top[0]!, e.top[1]!).map((y) => changedIn(range(sideFrom, 223), [y]));
    const right = range(e.right[0]!, e.right[1]!).map((x) => changedIn([x], range(Math.max(0, grid.y - 3), grid.y + grid.cell + 2)));
    expect([top.length, top.every((n) => n >= 12), right.length, right.every((n) => n >= 12)]).toEqual([3, true, 3, true]);
  });

  const same = (a: Uint8Array, b: Uint8Array) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };

  describe('dirty halves', () => {
    // States between which the frames and the band cross the split (display rows 3 and 4) in every way.
    const CELLS = { a8: 'R', a7: 'N', a6: 'B', a5: 'Q', a4: 'R', a3: 'N', a2: 'B', a1: 'R', d5: 'B', d4: 'N', d3: 'P', e1: 'K', h7: 'k' };
    const STATES: Array<[string, () => { state: GameState; chess: ChessService }]> = [
      ['none', () => chosen(CELLS, null, 'idle')],
      ...[8, 7, 6, 5, 4, 3, 2, 1].map((rank): [string, () => { state: GameState; chess: ChessService }] =>
        [`band ${rank}`, () => chosen(CELLS, `a${rank}`, 'rowSelect')]),
      ['corner a8', () => chosen(CELLS, 'a8', 'pieceSelect')],
      ['edge a4', () => chosen(CELLS, 'a4', 'pieceSelect')],
      ['centre d3', () => chosen(CELLS, 'd3', 'pieceSelect')],
      ['seam d5', () => chosen(CELLS, 'd5', 'pieceSelect')],
      ['seam d4', () => chosen(CELLS, 'd4', 'pieceSelect')],
      ['d4 to e6', () => chosen(CELLS, 'd4', 'destSelect', ['e6'])],
      ['d5 to e4', () => chosen(CELLS, 'd5', 'destSelect', ['e4'])],
      ['d4 to c3', () => chosen(CELLS, 'd4', 'destSelect', ['c3'])],
    ];

    it.each(['small', 'largeMarked', 'largePlain'] as const)('%s grid: drawing one state after another sends exactly the images that differ, with the pixels of a fresh drawing', (name) => {
      const grid = GRIDS[name];
      const states = STATES.map(([, make]) => make());
      const fresh = states.map(({ state, chess }) => {
        const pixels = snapshot(state, chess, grid);
        return { top: top(pixels), bottom: bottom(pixels) };
      });
      const wrong: string[] = [];
      let both = 0;
      // One walk through all the states that takes every ordered pair (A, B) once, as an Eulerian
      // circuit of the complete directed graph: each step is drawn incrementally after the last and
      // must send exactly the images that differ from the one before, with a fresh drawing's pixels.
      const n = STATES.length;
      const next = Array.from({ length: n }, () => Array.from({ length: n }, (_, to) => to));
      const circuit: number[] = [];
      const stack = [0];
      while (stack.length) {
        const at = stack[stack.length - 1]!;
        const to = next[at]!.filter((t) => t !== at).pop();
        if (to === undefined) circuit.push(stack.pop()!);
        else {
          next[at] = next[at]!.filter((t) => t !== to);
          stack.push(to);
        }
      }
      circuit.reverse();
      expect(circuit).toHaveLength(n * (n - 1) + 1);
      const renderer = new BoardRenderer(grid.grid);
      renderer.renderFull(states[circuit[0]!]!.state, states[circuit[0]!]!.chess);
      for (let step = 1; step < circuit.length; step++) {
        const [here, there] = [circuit[step - 1]!, circuit[step]!];
        const label = `${STATES[here]![0]} -> ${STATES[there]![0]}`;
        const sent = renderer.render(states[there]!.state, states[there]!.chess);
        const [was, now] = [fresh[here]!, fresh[there]!];
        const differs = [
          ...(same(was.top, now.top) ? [] : [CONTAINER_ID_IMAGE_TOP]),
          ...(same(was.bottom, now.bottom) ? [] : [CONTAINER_ID_IMAGE_BOTTOM]),
        ];
        if (sent.length === 2) both++;
        if (JSON.stringify(ids(sent)) !== JSON.stringify(differs)) wrong.push(`${label}: sent ${ids(sent)}, differs ${differs}`);
        for (const u of sent) {
          const half = u.containerID === CONTAINER_ID_IMAGE_TOP ? now.top : now.bottom;
          if (!same(decodeBmp(bytes(u)), half)) wrong.push(`${label}: image ${u.containerID} differs from a fresh drawing`);
        }
      }
      expect(wrong).toEqual([]);
      expect(both).toBeGreaterThan(0);
    });
  });
});

describe('BoardRenderer BMP encoding', () => {
  it('writes a bottom-up 1-bit BMP header', () => {
    const { state, chess } = stateFor();
    const headers = new BoardRenderer('small').renderFull(state, chess).map((image) => {
      const view = new DataView(bytes(image).buffer);
      return {
        signature: String.fromCharCode(view.getUint8(0), view.getUint8(1)),
        fileSize: view.getUint32(2, true),
        height: view.getInt32(22, true), // positive: bottom-up
        bitsPerPixel: view.getUint16(28, true),
        pixelBytes: view.getUint32(34, true),
      };
    });
    // 28 bytes per row
    expect(headers).toEqual([
      { signature: 'BM', fileSize: 62 + 3136, height: TOP_HEIGHT, bitsPerPixel: 1, pixelBytes: 3136 },
      { signature: 'BM', fileSize: 62 + 3248, height: BOTTOM_HEIGHT, bitsPerPixel: 1, pixelBytes: 3248 },
    ]);
  });

  for (const [name, { grid }] of Object.entries(GRIDS)) {
    it(`${name} grid: the two images decode to the top and bottom parts of the composed board`, () => {
      const { state, chess } = stateFor(undefined, { showBoardMarkers: true });
      const renderer = new BoardRenderer(grid);
      const [topImage, bottomImage] = renderer.renderFull(state, chess);
      const pixels = renderer.snapshotPixels(state, chess).pixels;
      expect(decodeBmp(bytes(topImage!))).toEqual(top(pixels));
      expect(decodeBmp(bytes(bottomImage!))).toEqual(bottom(pixels));
    });
  }
});

describe('BoardRenderer.renderPngAsync', () => {
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

  beforeEach(() => {
    vi.mocked(pngEncode.encodePixelsToPng).mockClear();
  });

  it('sends both halves as PNG on a full render', async () => {
    const { state, chess } = stateFor();
    const updates = await new BoardRenderer('small').renderPngAsync(state, chess, true);
    expect(ids(updates)).toEqual([CONTAINER_ID_IMAGE_TOP, CONTAINER_ID_IMAGE_BOTTOM]);
    expect(updates.map((u) => [...bytes(u).slice(0, 4)])).toEqual([PNG_SIGNATURE, PNG_SIGNATURE]);
  });

  it('falls back to BMPs of both halves when PNG encoding fails', async () => {
    const { state, chess } = stateFor();
    vi.mocked(pngEncode.encodePixelsToPng).mockResolvedValueOnce(new Uint8Array(0));
    const updates = await new BoardRenderer('small').renderPngAsync(state, chess, true);
    expect(ids(updates)).toEqual([CONTAINER_ID_IMAGE_TOP, CONTAINER_ID_IMAGE_BOTTOM]);
    const expected = snapshot(state, chess);
    expect(decodeBmp(bytes(updates[0]!))).toEqual(top(expected));
    expect(decodeBmp(bytes(updates[1]!))).toEqual(bottom(expected));
  });

  it('a highlight-only change encodes just the dirty half', async () => {
    const base = stateFor();
    const renderer = new BoardRenderer('small');
    await renderer.renderPngAsync(base.state, base.chess, true);
    vi.mocked(pngEncode.encodePixelsToPng).mockClear();
    const updates = await renderer.renderPngAsync(selecting(base, 'b1', 'pieceSelect'), base.chess);
    expect(ids(updates)).toEqual([CONTAINER_ID_IMAGE_BOTTOM]);
    expect(pngEncode.encodePixelsToPng).toHaveBeenCalledTimes(1);
  });

  it('a bottom-half move that also clears a top-half highlight re-sends both halves', async () => {
    const base = stateFor('4k3/8/8/4P3/3P4/8/8/4K3 w - - 0 1');
    const renderer = new BoardRenderer('small');
    await renderer.renderPngAsync(selecting(base, 'e5', 'pieceSelect'), base.chess, true); // band on row 3 (top)
    base.chess.makeMove('e1', 'f1'); // row 7 only
    const updates = await renderer.renderPngAsync({ ...base.state, fen: base.chess.getFen() }, base.chess);
    expect(ids(updates)).toEqual([CONTAINER_ID_IMAGE_TOP, CONTAINER_ID_IMAGE_BOTTOM]);
  });
});
