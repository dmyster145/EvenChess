/**
 * The small board must look exactly as it did in 2.1.4, when its images were 200x100 each. It is now
 * drawn 12px further right and down in the larger images it shares with the large board, and the
 * pixels around it stay dark. The hashes were recorded from the 2.1.4 code: one per 200x200 picture.
 */

import { describe, it, expect } from 'vitest';
import UPNG from 'upng-js';
import type { ImageRawDataUpdate } from '@evenrealities/even_hub_sdk';
import { BoardRenderer } from '../../src/render/boardimage';
import { buildInitialState, type GameState } from '../../src/state/contracts';
import { ChessService } from '../../src/chess/chessservice';

/** Where the 2.1.4 picture starts in the new one, and how large it is. */
const LEFT = 12;
const TOP = 12;
const OLD_SIZE = 200;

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

/** Hash of the 2.1.4 part of a picture made of both images, plus the number of lit pixels around it. */
async function picture(updates: ImageRawDataUpdate[]): Promise<{ hash: string; litAround: number }> {
  expect(updates).toHaveLength(2);
  const rows = updates.flatMap(rowsOf);
  const old = rows.slice(TOP, TOP + OLD_SIZE).map((r) => r.slice(LEFT, LEFT + OLD_SIZE)).join('');
  expect(old).toHaveLength(OLD_SIZE * OLD_SIZE);
  const lit = (s: string) => s.split('1').length - 1;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(old)));
  const hash = [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { hash, litAround: lit(rows.join('')) - lit(old) };
}

type Position = { state: GameState; chess: ChessService };

function position(fen: string | undefined, overrides: Partial<GameState>): Position {
  const chess = new ChessService(fen);
  return { state: { ...buildInitialState(chess), boardSize: 'small', ...overrides }, chess };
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
    const { state, chess } = POSITIONS[name]({ showBoardMarkers });
    expect(await picture(new BoardRenderer('small').renderFull(state, chess))).toEqual({ hash, litAround: 0 });
    expect(await picture(await new BoardRenderer('small').renderPngAsync(state, chess, true))).toEqual({ hash, litAround: 0 });
  });

  it.each<[string, (r: BoardRenderer) => ImageRawDataUpdate[], string]>([
    ['coordinate drill, c6', (r) => r.renderDrillBoard(2, 5), 'da9c71cbd1303a9a'],
    ['coordinate drill, h1', (r) => r.renderDrillBoard(7, 0), '9ab3588b4768304a'],
    ['knight path', (r) => r.renderKnightPathBoard(1, 0, 6, 6, 2, 2), '48d0fb8471e22ecc'],
    ['puzzle or famous game', (r) => r.renderFromFen(MIDGAME), '2ad72b7fb33798aa'],
  ])('Academy: %s', async (_name, draw, hash) => {
    expect(await picture(draw(new BoardRenderer('small')))).toEqual({ hash, litAround: 0 });
  });
});
