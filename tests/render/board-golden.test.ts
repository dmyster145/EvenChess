/**
 * Two boards must keep the pictures they had, with only dark pixels around them:
 * - the small board looks exactly as in 2.1.4, when its images were 200x100 each. It is now drawn
 *   12px further right and down in the larger images it shares with the large board.
 * - the large board without markers fills the first 224 rows, as it did before the bottom image grew
 *   from 112 to 116 rows.
 * The hashes were recorded from the code before those changes: one per picture.
 */

import { describe, it, expect } from 'vitest';
import UPNG from 'upng-js';
import type { ImageRawDataUpdate } from '@evenrealities/even_hub_sdk';
import { BoardRenderer } from '../../src/render/boardimage';
import { buildInitialState, type GameState } from '../../src/state/contracts';
import { ChessService } from '../../src/chess/chessservice';

/** Where the recorded picture starts in the new one (both x and y), and how large it is. */
const RECORDED = {
  small: { from: 12, size: 200 },
  largePlain: { from: 0, size: 224 },
} as const;
type Recorded = keyof typeof RECORDED;

const MIDGAME = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/3P4/2NBPN2/PP3PPP/R1BQ1RK1 w - - 0 9';
const ENDGAME = '8/5pk1/1R4p1/4P2p/r6P/6P1/5PK1/8 w - - 0 40';
const PROMOTION = '4k3/P7/8/8/8/8/8/4K3 w - - 0 1';

/** One '0'/'1' string per pixel row, read from the encoded BMP or PNG alone. */
function rowsOf(update: ImageRawDataUpdate): string[] {
  const data = update.imageData as Uint8Array;
  if (data[0] === 0x89) {
    const png = UPNG.decode(data.slice().buffer);
    const rgba = new Uint8Array(UPNG.toRGBA8(png)[0]!);
    return Array.from({ length: png.height }, (_, y) =>
      Array.from({ length: png.width }, (_, x) => (rgba[(y * png.width + x) * 4]! > 0 ? '1' : '0')).join(''));
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const [width, height] = [view.getInt32(18, true), view.getInt32(22, true)];
  const stride = Math.ceil(width / 32) * 4;
  return Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => (data[62 + (height - 1 - y) * stride + (x >> 3)]! >> (7 - (x & 7))) & 1).join(''));
}

/** Hash of the recorded part of a picture made of both images, plus the number of lit pixels around it. */
async function picture(grid: Recorded, updates: ImageRawDataUpdate[]): Promise<{ hash: string; litAround: number }> {
  expect(updates).toHaveLength(2);
  const { from, size } = RECORDED[grid];
  const rows = updates.flatMap(rowsOf);
  const old = rows.slice(from, from + size).map((r) => r.slice(from, from + size)).join('');
  expect(old).toHaveLength(size * size);
  const lit = (s: string) => s.split('1').length - 1;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(old)));
  const hash = [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { hash, litAround: lit(rows.join('')) - lit(old) };
}

type Position = { state: GameState; chess: ChessService };

function position(fen: string | undefined, overrides: Partial<GameState>): Position {
  const chess = new ChessService(fen);
  return { state: { ...buildInitialState(chess), ...overrides }, chess };
}

/** The piece on `square` selected with its first move as the target. */
function select({ state, chess }: Position, square: string, phase: 'pieceSelect' | 'destSelect'): Position {
  const piece = state.pieces.find((p) => p.square === square)!;
  return { chess, state: { ...state, phase, selectedPieceId: piece.id, selectedMoveIndex: 0 } };
}

const POSITIONS = {
  start: (o: Partial<GameState>) => position(undefined, o),
  'start, playing Black': (o: Partial<GameState>) => position(undefined, { playerColor: 'b', ...o }),
  'middlegame from the top, knight move shown': (o: Partial<GameState>) =>
    select(position(MIDGAME, { boardPosition: 'top', ...o }), 'f3', 'destSelect'),
  'endgame, rank band shown': (o: Partial<GameState>) => select(position(ENDGAME, o), 'b6', 'pieceSelect'),
  promotion: (o: Partial<GameState>) => {
    const base = position(PROMOTION, o);
    const move = base.state.pieces.find((p) => p.square === 'a7')!.moves[0]!;
    return { ...base, state: { ...base.state, phase: 'promotionSelect' as const, pendingPromotionMove: move } };
  },
};

/** Both encodings of a position. */
async function pictures(grid: Recorded, { state, chess }: Position): Promise<unknown[]> {
  return [
    await picture(grid, new BoardRenderer(grid).renderFull(state, chess)),
    await picture(grid, await new BoardRenderer(grid).renderPngAsync(state, chess, true)),
  ];
}

const ACADEMY = {
  'coordinate drill, c6': (r: BoardRenderer) => r.renderDrillBoard(2, 5),
  'coordinate drill, h1': (r: BoardRenderer) => r.renderDrillBoard(7, 0),
  'knight path': (r: BoardRenderer) => r.renderKnightPathBoard(1, 0, 6, 6, 2, 2),
  'puzzle or famous game': (r: BoardRenderer) => r.renderFromFen(MIDGAME),
};

describe('the small board is the 2.1.4 picture in the middle of the new one', () => {
  it.each<[keyof typeof POSITIONS, boolean, string]>([
    ['start', true, 'a326a831343de5f6'],
    ['start', false, 'd06afd5d04145253'],
    ['start, playing Black', true, '7731145a1c2f994e'],
    ['start, playing Black', false, '18068a4c52978c5a'],
    ['middlegame from the top, knight move shown', true, '24a306a180b4654f'],
    ['middlegame from the top, knight move shown', false, '153318c9c0775a01'],
    ['endgame, rank band shown', true, 'e521873db5b5bc57'],
    ['endgame, rank band shown', false, '94f5bcd247af37a1'],
    ['promotion', true, 'f7c2618c269a9b0d'],
    ['promotion', false, '7393cb38b21d13cd'],
  ])('%s, markers %s, as BMP and as PNG', async (name, showBoardMarkers, hash) => {
    const shown = await pictures('small', POSITIONS[name]({ boardSize: 'small', showBoardMarkers }));
    expect(shown).toEqual([{ hash, litAround: 0 }, { hash, litAround: 0 }]);
  });

  it.each<[keyof typeof ACADEMY, string]>([
    ['coordinate drill, c6', 'da9c71cbd1303a9a'],
    ['coordinate drill, h1', '9ab3588b4768304a'],
    ['knight path', '48d0fb8471e22ecc'],
    ['puzzle or famous game', '2ad72b7fb33798aa'],
  ])('Academy: %s', async (name, hash) => {
    expect(await picture('small', ACADEMY[name](new BoardRenderer('small')))).toEqual({ hash, litAround: 0 });
  });
});

describe('the large board without markers is the recorded picture, with the rows below it blank', () => {
  it.each<[keyof typeof POSITIONS, string]>([
    ['start', 'de8a0688ae911003'],
    ['start, playing Black', '41302c5fe8fee290'],
    ['middlegame from the top, knight move shown', 'd59e4f67961ed446'],
    ['endgame, rank band shown', 'd795e9b7200cb4fa'],
    ['promotion', '3149b8e15a7ed3e5'],
  ])('%s, as BMP and as PNG', async (name, hash) => {
    const shown = await pictures('largePlain', POSITIONS[name]({ boardSize: 'large', showBoardMarkers: false }));
    expect(shown).toEqual([{ hash, litAround: 0 }, { hash, litAround: 0 }]);
  });

  it.each<[keyof typeof ACADEMY, string]>([
    ['coordinate drill, c6', '75fadbe5e9cbb763'],
    ['coordinate drill, h1', 'db80755ffc04c882'],
    ['knight path', 'fd403e79d3c4850e'],
    ['puzzle or famous game', 'ff76ab98defa1c4f'],
  ])('Academy: %s', async (name, hash) => {
    expect(await picture('largePlain', ACADEMY[name](new BoardRenderer('largePlain')))).toEqual({ hash, litAround: 0 });
  });
});
