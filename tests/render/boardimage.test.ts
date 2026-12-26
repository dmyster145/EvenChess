import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ImageRawDataUpdate } from '@evenrealities/even_hub_sdk';
import { BoardRenderer, boardGridFor } from '../../src/render/boardimage';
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
  phase: 'pieceSelect' | 'destSelect',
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
    // White rook on d4: 15x18 pixels. Small as in 2.1.4.
    ['small', [2, 4, 1, 2]],
    ['largeMarked', [5, 6, 4, 4]],
    ['largePlain', [6, 7, 5, 5]],
  ] as const)('%s grid: a piece sits in the middle of its square', (name, expected) => {
    const { state, chess } = stateFor('4k3/8/8/8/3R4/8/8/4K3 w - - 0 1');
    expect(margins(snapshot(state, chess, GRIDS[name]), GRIDS[name], 3, 4)).toEqual(expected);
  });

  it.each(['largeMarked', 'largePlain'] as const)('%s grid: the selection frame fills its square evenly, and the target X is centred', (name) => {
    const base = stateFor('4k3/8/8/8/3R4/8/8/4K3 w - - 0 1');
    const grid = GRIDS[name];
    const idle = snapshot(base.state, base.chess, grid);
    const shown = snapshot(selecting(base, 'd4', 'destSelect', 'd6'), base.chess, grid);
    expect(changedCells(idle, shown, grid)).toEqual(['3,2', '3,4']);
    expect(margins(shown, grid, 3, 4)).toEqual([0, 0, 0, 0]);
    // d6 is dark: a dark X with a lit outline, an odd number of pixels wide, so 3 and 4 is as even as it gets.
    expect(margins(shown, grid, 3, 2)).toEqual([3, 4, 4, 4]);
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
  it('selecting a piece outlines its whole rank, drawn in the view\'s orientation', () => {
    const base = stateFor();
    const idle = snapshot(base.state, base.chess);
    expect(changedCells(idle, snapshot(selecting(base, 'b1', 'pieceSelect'), base.chess))).toEqual(wholeRow(7));
  });

  it('with Position=Top, the rank band and target follow the flipped board, not the player colour', () => {
    const base = stateFor(undefined, { boardPosition: 'top' });
    const idle = snapshot(base.state, base.chess);
    // Rank 1 is display row 0 when Black's side is at the bottom.
    expect(changedCells(idle, snapshot(selecting(base, 'b1', 'pieceSelect'), base.chess))).toEqual(wholeRow(0));
    // e2 → e4: e2 is display (3,1), e4 is display (3,3).
    expect(changedCells(idle, snapshot(selecting(base, 'e2', 'destSelect', 'e4'), base.chess))).toEqual(['3,1', '3,3']);
  });

  for (const [name, grid] of Object.entries(GRIDS)) {
    it(`${name} grid: a destination highlight marks the from- and to-squares for White at the bottom`, () => {
      const base = stateFor();
      const idle = snapshot(base.state, base.chess, grid);
      expect(changedCells(idle, snapshot(selecting(base, 'g1', 'destSelect', 'f3'), base.chess, grid), grid)).toEqual(['5,5', '6,7']);
    });
  }
});

describe('BoardRenderer dirty-half tracking', () => {
  // White pawns on e5 (display row 3, the last row above the split) and d4 (row 4, the first below).
  const SPLIT_FEN = '4k3/8/8/4P3/3P4/8/8/4K3 w - - 0 1';

  for (const [name, grid] of Object.entries(GRIDS)) {
    it(`${name} grid: a band on display row 3 updates only the top image`, () => {
      const base = stateFor(SPLIT_FEN);
      const renderer = new BoardRenderer(grid.grid);
      renderer.renderFull(base.state, base.chess);
      expect(ids(renderer.render(selecting(base, 'e5', 'pieceSelect'), base.chess))).toEqual([CONTAINER_ID_IMAGE_TOP]);
    });

    it(`${name} grid: a band on display row 4 updates only the bottom image`, () => {
      const base = stateFor(SPLIT_FEN);
      const renderer = new BoardRenderer(grid.grid);
      renderer.renderFull(base.state, base.chess);
      expect(ids(renderer.render(selecting(base, 'd4', 'pieceSelect'), base.chess))).toEqual([CONTAINER_ID_IMAGE_BOTTOM]);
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
      const above = selecting(base, 'e5', 'pieceSelect');
      expect(decodeBmp(bytes(renderer.render(above, base.chess)[0]!))).toEqual(top(snapshot(above, base.chess, grid)));
      renderer.renderFull(base.state, base.chess);
      const below = selecting(base, 'd4', 'pieceSelect');
      expect(decodeBmp(bytes(renderer.render(below, base.chess)[0]!))).toEqual(bottom(snapshot(below, base.chess, grid)));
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
