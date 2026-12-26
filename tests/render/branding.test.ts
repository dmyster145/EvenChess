import { describe, it, expect, vi } from 'vitest';
import UPNG from 'upng-js';
import type { ImageRawDataUpdate } from '@evenrealities/even_hub_sdk';
import {
  layoutCapturedStrip,
  preloadBrandingImages,
  renderBlankBrandingImage,
  renderCapturedBrandingImage,
  STRIP_DROP,
  type StripOp,
} from '../../src/render/branding';
import { BRAND_HEIGHT, BRAND_WIDTH } from '../../src/render/composer';
import { BoardRenderer } from '../../src/render/boardimage';
import { ChessService } from '../../src/chess/chessservice';
import { baseGameState } from '../helpers/game-state';

type Counts = Record<string, number>;

/** Every captured piece is either drawn (with its count) or included in a "+N". */
function accountedFor(ops: StripOp[], outline: boolean): number {
  let total = 0;
  let lastPieceDrawn = false;
  const side = ops.filter((op) => op.kind === 'text' || op.outline === outline);
  for (const op of side) {
    if (op.kind === 'piece') {
      total += 1;
      lastPieceDrawn = true;
    } else if (op.text.startsWith('+')) {
      total += Number(op.text.slice(1));
      lastPieceDrawn = false;
    } else if (lastPieceDrawn) {
      total += Number(op.text) - 1; // a count digit after a piece: n pieces, one already counted
      lastPieceDrawn = false;
    }
  }
  return total;
}

const sum = (c: Counts) => Object.values(c).reduce((a, b) => a + b, 0);
// Piece silhouettes are drawn in columns 1–15 of their 19px box.
const inBounds = (ops: StripOp[]) =>
  ops.every((op) => op.kind === 'piece'
    ? op.x + 1 >= 0 && op.x + 16 <= BRAND_WIDTH
    : op.x >= 0 && op.x + op.text.length * 6 <= BRAND_WIDTH);

describe('captured-pieces strip layout', () => {
  it('a light capture uses the roomy layout: White at the left edge, Black at the right', () => {
    const ops = layoutCapturedStrip({ p: 1 }, { n: 1 });
    expect(ops).toEqual([
      { kind: 'piece', type: 'p', x: 2, outline: false },
      { kind: 'piece', type: 'n', x: BRAND_WIDTH - 2 - 19, outline: true },
    ]);
  });

  it('one of each piece captured on both sides draws all ten pieces (compact layout)', () => {
    const each = { q: 1, r: 1, b: 1, n: 1, p: 1 };
    const ops = layoutCapturedStrip(each, each);
    expect(ops.filter((o) => o.kind === 'piece')).toHaveLength(10);
    expect(ops.some((o) => o.kind === 'text')).toBe(false);
    expect(inBounds(ops)).toBe(true);
  });

  it('when even the compact layout overflows, the rest is counted as "+N", never dropped', () => {
    const white = { q: 1, r: 2, b: 2, n: 2, p: 8 };
    const black = { q: 1, r: 2, b: 2, n: 2, p: 7 };
    const ops = layoutCapturedStrip(white, black);
    expect(accountedFor(ops.filter((o) => o.kind === 'piece' ? !o.outline : o.x < BRAND_WIDTH / 2), false)).toBe(sum(white));
    expect(accountedFor(ops.filter((o) => o.kind === 'piece' ? o.outline : o.x >= BRAND_WIDTH / 2), true)).toBe(sum(black));
    expect(ops.some((o) => o.kind === 'text' && o.text.startsWith('+'))).toBe(true);
    expect(inBounds(ops)).toBe(true);
  });

  it('a lopsided capture gives the busy side the space the other does not need', () => {
    const white = { q: 1, r: 2, b: 2, n: 2, p: 8 };
    const ops = layoutCapturedStrip(white, { p: 1 });
    expect(ops.filter((o) => o.kind === 'piece' && !o.outline)).toHaveLength(5); // all of White's types fit
    expect(ops.some((o) => o.kind === 'text' && o.text.startsWith('+'))).toBe(false);
    expect(inBounds(ops)).toBe(true);
  });
});

/** One '0'/'1' string per pixel row of a strip image, read from the encoded BMP or PNG alone. */
function rowsOf(update: ImageRawDataUpdate): string[] {
  const data = Uint8Array.from(update.imageData as Uint8Array | number[]);
  if (data[0] === 0x89) {
    const png = UPNG.decode(data.buffer);
    const rgba = new Uint8Array(UPNG.toRGBA8(png)[0]!);
    return Array.from({ length: png.height }, (_, y) =>
      Array.from({ length: png.width }, (_, x) => (rgba[(y * png.width + x) * 4]! > 0 ? '1' : '0')).join(''));
  }
  const view = new DataView(data.buffer);
  const [width, height] = [view.getInt32(18, true), view.getInt32(22, true)];
  const stride = Math.ceil(width / 32) * 4;
  return Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => (data[62 + (height - 1 - y) * stride + (x >> 3)]! >> (7 - (x & 7))) & 1).join(''));
}

/** First and last lit row, and a hash of everything from the one to the other. */
async function ink(update: ImageRawDataUpdate): Promise<{ from: number; to: number; hash: string }> {
  const rows = rowsOf(update);
  expect([rows.length, ...new Set(rows.map((r) => r.length))]).toEqual([BRAND_HEIGHT, BRAND_WIDTH]);
  const lit = rows.flatMap((r, y) => (r.includes('1') ? [y] : []));
  const [from, to] = [Math.min(...lit), Math.max(...lit)];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rows.slice(from, to + 1).join('')));
  return { from, to, hash: [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('') };
}

// The hashes are of the 2.2.0 strip as it was when every board had it in the middle (pieces on rows
// 10–27, banners on 12–26), so the same hash means the whole content moved and nothing was cut off.
describe('height of the strip content above each board', () => {
  const FEW = { black: { p: 1 }, white: { n: 1, p: 3 } };
  const MANY = { black: { q: 1, r: 2, b: 2, n: 2, p: 7 }, white: { q: 1, r: 2, b: 2, n: 2, p: 8 } };

  it('MANY needs a "+N" on both sides', () => {
    const more = layoutCapturedStrip(MANY.white, MANY.black).flatMap((op) => (op.kind === 'text' && op.text.startsWith('+') ? [op.text] : []));
    expect(more).toEqual(['+10', '+9']);
  });

  describe.each([
    ['small', [22, 39], [24, 38]],
    ['largeMarked', [22, 39], [24, 38]],
    ['largePlain', [14, 31], [16, 30]],
  ] as const)('%s board', (grid, pieces, banner) => {
    const drop = STRIP_DROP[grid];

    it.each([
      ['a few captured pieces', FEW, '5416a4c07e294415'],
      ['more captured pieces than fit', MANY, '13a5b70cda7c72ff'],
    ] as const)('%s', async (name, { black, white }, hash) => {
      expect(await ink(renderCapturedBrandingImage(black, white, name, drop))).toEqual({ from: pieces[0], to: pieces[1], hash });
    });

    it('no captured pieces: blank', () => {
      expect(renderCapturedBrandingImage({}, { p: 0 }, 'none', drop).imageData).toEqual(renderBlankBrandingImage().imageData);
    });

    it('CHECK! and CHECKMATE!, as BMP before the preload and as PNG after it', async () => {
      vi.resetModules();
      const fresh = await import('../../src/render/branding');
      const expected = [
        { from: banner[0], to: banner[1], hash: '1560550b0b2ed916' },
        { from: banner[0], to: banner[1], hash: 'd7104454237f55b5' },
      ];
      const banners = () => [fresh.renderCheckBrandingImage(drop), fresh.renderCheckmateBrandingImage(drop)];
      const formats = () => banners().map((b) => (b.imageData as Uint8Array)[0]);
      expect(formats()).toEqual([0x42, 0x42]);
      expect(await Promise.all(banners().map(ink))).toEqual(expected);
      await fresh.preloadBrandingImages();
      expect(formats()).toEqual([0x89, 0x89]);
      expect(await Promise.all(banners().map(ink))).toEqual(expected);
    });
  });

  it('the same captures for another board are drawn again, not taken from the cache', () => {
    const at = (drop: 4 | 12) => renderCapturedBrandingImage(FEW.black, FEW.white, 'same', drop);
    const low = at(12);
    expect(at(12)).toBe(low);
    expect(at(4).imageData).not.toEqual(low.imageData);
    expect(at(12).imageData).toEqual(low.imageData);
  });
});

describe('branding preload', () => {
  it('encodes each banner once per height, and none of them again when they are shown', async () => {
    vi.resetModules();
    const encoder = await import('../../src/render/png-encode');
    const encode = vi.spyOn(encoder, 'encodePackedPixelsToPng');
    const fresh = await import('../../src/render/branding');
    await fresh.preloadBrandingImages();
    expect(encode).toHaveBeenCalledTimes(4);
    const shown = Object.values(fresh.STRIP_DROP).map((drop) => [fresh.renderCheckBrandingImage(drop), fresh.renderCheckmateBrandingImage(drop)]);
    expect(shown.flat().map((b) => (b.imageData as Uint8Array)[24])).toEqual(Array(6).fill(2)); // a 1-bit PNG shows solid green on the glasses
    expect(encode).toHaveBeenCalledTimes(4);
  });

  it('keeps the blank strip as a BMP (a blank PNG encodes as 1-bit, which renders solid green)', async () => {
    await preloadBrandingImages();
    const data = renderBlankBrandingImage().imageData as number[];
    expect(String.fromCharCode(data[0]!, data[1]!)).toBe('BM');
  });
});

describe('BMP palettes', () => {
  // Palette entry 1 sits at bytes 58..61 as B, G, R, 0.
  it('draws the strip in pure green', () => {
    const data = renderBlankBrandingImage().imageData as number[];
    expect(data.slice(58, 62)).toEqual([0, 255, 0, 0]);
  });

  it('draws the board in white', () => {
    const chess = new ChessService();
    const [top] = new BoardRenderer('small').renderFull(baseGameState(), chess);
    const data = Array.from(top!.imageData as Uint8Array);
    expect(String.fromCharCode(data[0]!, data[1]!)).toBe('BM');
    expect(data.slice(58, 62)).toEqual([255, 255, 255, 0]);
  });
});
