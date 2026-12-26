/**
 * Board renderer — renders the chess board as two stacked images (224x112 and 224x116), whatever its
 * grid.
 * Base board cached (rebuilt on FEN change); highlight-based dirty tracking.
 */

import type { GameState } from '../state/contracts';
import type { ChessService } from '../chess/chessservice';
import { getSelectedPiece, getSelectedMove, getSelectedRow, getBoardViewColor } from '../state/selectors';
import { ImageRawDataUpdate } from '@evenrealities/even_hub_sdk';
import {
  CONTAINER_ID_IMAGE_TOP,
  CONTAINER_ID_IMAGE_BOTTOM,
  CONTAINER_NAME_IMAGE_TOP,
  CONTAINER_NAME_IMAGE_BOTTOM,
  IMAGE_WIDTH,
  IMAGE_TOP_HEIGHT,
  IMAGE_BOTTOM_HEIGHT,
} from './composer';
import { SMALL_PIECE_SHAPES, BIG_PIECE_SHAPES, type PieceShape } from './pieces';
import {
  BMP_HEADER_SIZE,
  getBmpRowStride,
  getBmpFileSize,
  writeMonoBmpHeader,
} from './bmp-constants';
import { squareToDisplayCoords, rankToDisplayRank } from '../chess/square-utils';
import { encodePixelsToPng } from './png-encode';

const BUF_W = IMAGE_WIDTH;
const BUF_H = IMAGE_TOP_HEIGHT + IMAGE_BOTTOM_HEIGHT;
/** The two images meet here, between display rows 3 and 4 of every grid. */
const SPLIT_Y = IMAGE_TOP_HEIGHT;
/** Where the bottom image starts in a board buffer. It has a few more rows than the top one. */
const TOP_PIXELS = BUF_W * SPLIT_Y;

/** The three boards: the large one fills the space of its labels with bigger squares without them. */
export type BoardGrid = 'small' | 'largeMarked' | 'largePlain';

export function boardGridFor(state: Pick<GameState, 'boardSize' | 'showBoardMarkers'>): BoardGrid {
  if (state.boardSize === 'small') return 'small';
  return state.showBoardMarkers ? 'largeMarked' : 'largePlain';
}

// Grid layout — all dimension-dependent constants in one place so the layouts can coexist.
interface GridLayout {
  cell: number;
  gridX: number;
  gridY: number;
  borderL: number;
  borderR: number;
  borderT: number;
  borderB: number;
  /** The piece shapes this grid draws: 19x19 on the small board, 19x22 on the large ones. */
  shapes: Record<string, PieceShape>;
  /**
   * Where a piece's box (the shape's width x height) starts in its square. The 19x19 silhouettes
   * fill at most columns 1–15 and rows 0–17 of their box, so centering them takes more than
   * centering the box; the 19x22 ones fill their box, so theirs is centred as it is.
   */
  pieceX: number;
  pieceY: number;
  /** Left edge of the rank numbers and top edge of the file letters; null without room for them. */
  labels: { x: number; y: number } | null;
}

function makeLayout(
  { cell, gridX, shapes, pieceX, pieceY, labels }: Pick<GridLayout, 'cell' | 'gridX' | 'shapes' | 'pieceX' | 'pieceY' | 'labels'>,
): GridLayout {
  const gridY = SPLIT_Y - 4 * cell;
  const size = cell * 8;
  // The border runs just outside the squares, or over their outermost pixels if they fill the width.
  const outside = size < BUF_W ? 1 : 0;
  return {
    cell, gridX, gridY, shapes, pieceX, pieceY, labels,
    borderL: gridX - outside,
    borderR: gridX + size - 1 + outside,
    borderT: gridY - outside,
    borderB: gridY + size - 1 + outside,
  };
}

const LAYOUTS: Record<BoardGrid, GridLayout> = {
  // Squares from (23, 28) to (190, 195)
  small: makeLayout({ cell: 21, gridX: 23, shapes: SMALL_PIECE_SHAPES, pieceX: 1, pieceY: 1, labels: { x: 12, y: 202 } }),
  // Squares from (14, 8) to (221, 215)
  largeMarked: makeLayout({ cell: 26, gridX: 14, shapes: BIG_PIECE_SHAPES, pieceX: 3, pieceY: 2, labels: { x: 1, y: 220 } }),
  // Squares from (0, 0) to (223, 223); the border is drawn over their outermost pixels
  largePlain: makeLayout({ cell: 28, gridX: 0, shapes: BIG_PIECE_SHAPES, pieceX: 4, pieceY: 3, labels: null }),
};

function hlKey(file: number, rank: number, style: string): string {
  return `${file},${rank},${style}`;
}

/** Width of the frames drawn around a chosen row or square. */
const FRAME = 3;

/**
 * The image rows (inclusive) a highlight really changes. The row band and the selected frame are
 * drawn outside their squares, so they reach FRAME rows above and below them, and can lie in the
 * other image than their square, or in both.
 */
function highlightRows(rank: number, style: Highlight['style'], g: GridLayout): [number, number] {
  const reach = style === 'destination' ? 0 : FRAME;
  return [Math.max(0, g.gridY + rank * g.cell - reach), Math.min(BUF_H - 1, g.gridY + rank * g.cell + g.cell - 1 + reach)];
}

function touchesTop(rank: number, style: Highlight['style'], g: GridLayout): boolean {
  return highlightRows(rank, style, g)[0] < SPLIT_Y;
}

function touchesBottom(rank: number, style: Highlight['style'], g: GridLayout): boolean {
  return highlightRows(rank, style, g)[1] >= SPLIT_Y;
}

const BMP_ROW_STRIDE = getBmpRowStride(IMAGE_WIDTH);

function initBmpBuffer(height: number): Uint8Array {
  const data = new Uint8Array(getBmpFileSize(IMAGE_WIDTH, height));
  writeMonoBmpHeader(data, IMAGE_WIDTH, height, 0xffffff);
  return data;
}

/** BMP encodes pixels bottom-up; this writes one image's pixels into its preallocated buffer. */
function encodeBmpPixels(bmpBuffer: Uint8Array, pixels: Uint8Array): void {
  bmpBuffer.fill(0, BMP_HEADER_SIZE);

  const height = pixels.length / IMAGE_WIDTH;
  for (let y = 0; y < height; y++) {
    const srcRow = height - 1 - y;
    const dstOffset = BMP_HEADER_SIZE + y * BMP_ROW_STRIDE;
    for (let x = 0; x < IMAGE_WIDTH; x++) {
      if (pixels[srcRow * IMAGE_WIDTH + x]) {
        const byteIdx = dstOffset + Math.floor(x / 8);
        const bitIdx = 7 - (x % 8);
        bmpBuffer[byteIdx]! |= 1 << bitIdx;
      }
    }
  }
}

function getHighlightDirtyHalves(
  prevKeys: Set<string>,
  currentKeys: Set<string>,
  g: GridLayout,
): { topDirty: boolean; bottomDirty: boolean } {
  let topDirty = false;
  let bottomDirty = false;
  const allKeys = new Set([...prevKeys, ...currentKeys]);
  for (const key of allKeys) {
    if (prevKeys.has(key) !== currentKeys.has(key)) {
      const [, rank, style] = key.split(',');
      if (touchesTop(parseInt(rank!, 10), style as Highlight['style'], g)) topDirty = true;
      if (touchesBottom(parseInt(rank!, 10), style as Highlight['style'], g)) bottomDirty = true;
    }
  }
  return { topDirty, bottomDirty };
}

function buffersDiffer(a: Uint8Array, b: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (a[i] !== b[i]) return true;
  }
  return false;
}

function refreshDirtyHalvesFromBase(
  workPixels: Uint8Array,
  basePixels: Uint8Array,
  highlights: Highlight[],
  topDirty: boolean,
  bottomDirty: boolean,
  g: GridLayout,
): void {
  // A highlight is drawn only into the half being refreshed (clipped to its rows): the other half
  // keeps its pixels. What the clip leaves is the whole truth, whichever highlights reach into it.
  if (topDirty) {
    workPixels.subarray(0, TOP_PIXELS).set(basePixels.subarray(0, TOP_PIXELS));
    for (const hl of highlights) {
      highlightCell(workPixels, hl.file, hl.rank, hl.style, g, 0, SPLIT_Y);
    }
  }
  if (bottomDirty) {
    workPixels.subarray(TOP_PIXELS).set(basePixels.subarray(TOP_PIXELS));
    for (const hl of highlights) {
      highlightCell(workPixels, hl.file, hl.rank, hl.style, g, SPLIT_Y, BUF_H);
    }
  }
}

export class BoardRenderer {
  // Renderer is stateful by design for speed:
  // - caches rebuilt board base (pieces/labels)
  // - tracks previous highlight keys for dirty-half detection
  // - reuses working pixel buffers/BMP buffers to avoid per-frame allocations
  // Callers must avoid concurrent render* calls on the same instance.
  // The grid is fixed per instance: a setting that changes it needs a new renderer (side-effects.ts).
  readonly grid: BoardGrid;
  private readonly g: GridLayout;
  private basePixels: Uint8Array = new Uint8Array(BUF_W * BUF_H);
  private prevBasePixels: Uint8Array = new Uint8Array(BUF_W * BUF_H);
  private workPixels: Uint8Array = new Uint8Array(BUF_W * BUF_H);
  private lastFen = '';
  private lastShowBoardMarkers = true;
  /** Color drawn at the bottom of the board (see getBoardViewColor). */
  private lastViewColor: 'w' | 'b' = 'w';
  private prevHighlightKeys = new Set<string>();
  private currentHighlightKeys = new Set<string>();
  private cachedTopBmp: Uint8Array = initBmpBuffer(IMAGE_TOP_HEIGHT);
  private cachedBottomBmp: Uint8Array = initBmpBuffer(IMAGE_BOTTOM_HEIGHT);
  private drillBasePixels: Uint8Array | null = null;

  constructor(grid: BoardGrid) {
    this.grid = grid;
    this.g = LAYOUTS[grid];
  }

  /** Returns only the image halves that changed (highlight-based dirty tracking).
   * When forceBothHalves is true, always returns both halves without re-initing buffers (faster than renderFull for cross-half). */
  render(state: GameState, chess: ChessService, forceBothHalves = false): ImageRawDataUpdate[] {
    const fen = state.fen;
    const showBoardMarkers = state.showBoardMarkers;
    const fenChanged = fen !== this.lastFen;
    const markersChanged = showBoardMarkers !== this.lastShowBoardMarkers;
    const viewColor = getBoardViewColor(state);
    const viewColorChanged = viewColor !== this.lastViewColor;
    let baseTopDirty = false;
    let baseBottomDirty = false;

    if (fenChanged || markersChanged || viewColorChanged) {
      this.prevBasePixels.set(this.basePixels);
      this.rebuildBase(chess, showBoardMarkers, viewColor);
      this.lastFen = fen;
      this.lastShowBoardMarkers = showBoardMarkers;
      this.lastViewColor = viewColor;
      if (markersChanged || viewColorChanged) {
        baseTopDirty = true;
        baseBottomDirty = true;
      } else if (fenChanged) {
        baseTopDirty = buffersDiffer(this.prevBasePixels, this.basePixels, 0, TOP_PIXELS);
        baseBottomDirty = buffersDiffer(this.prevBasePixels, this.basePixels, TOP_PIXELS, BUF_W * BUF_H);
      }
    }

    const highlights = getHighlights(state);
    this.currentHighlightKeys.clear();
    for (const h of highlights) this.currentHighlightKeys.add(hlKey(h.file, h.rank, h.style));
    const highlightDirty = getHighlightDirtyHalves(this.prevHighlightKeys, this.currentHighlightKeys, this.g);

    // Fast path: highlight-only changes use dirty tracking (skip when caller needs both halves)
    if (!fenChanged && !markersChanged && !viewColorChanged && !forceBothHalves) {
      const topDirty = highlightDirty.topDirty;
      const bottomDirty = highlightDirty.bottomDirty;

      if (!topDirty && !bottomDirty) return [];

      // Refresh each dirty half from base + current highlights so we never encode stale highlights
      // (e.g. after using cached images, workPixels was never updated).
      refreshDirtyHalvesFromBase(this.workPixels, this.basePixels, highlights, topDirty, bottomDirty, this.g);
      const tmp = this.prevHighlightKeys;
      this.prevHighlightKeys = this.currentHighlightKeys;
      this.currentHighlightKeys = tmp;

      const dirty: ImageRawDataUpdate[] = [];
      if (topDirty) {
        encodeBmpPixels(this.cachedTopBmp, this.workPixels.subarray(0, TOP_PIXELS));
        dirty.push(new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_TOP, containerName: CONTAINER_NAME_IMAGE_TOP, imageData: this.cachedTopBmp.slice() }));
      }
      if (bottomDirty) {
        encodeBmpPixels(this.cachedBottomBmp, this.workPixels.subarray(TOP_PIXELS));
        dirty.push(new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_BOTTOM, containerName: CONTAINER_NAME_IMAGE_BOTTOM, imageData: this.cachedBottomBmp.slice() }));
      }
      return dirty;
    }

    // FEN/markers/perspective changed or caller forced both halves: encode dirty halves.
    const topDirty = forceBothHalves || markersChanged || viewColorChanged || baseTopDirty || highlightDirty.topDirty;
    const bottomDirty = forceBothHalves || markersChanged || viewColorChanged || baseBottomDirty || highlightDirty.bottomDirty;
    if (!topDirty && !bottomDirty) return [];

    const tmp = this.prevHighlightKeys;
    this.prevHighlightKeys = this.currentHighlightKeys;
    this.currentHighlightKeys = tmp;
    refreshDirtyHalvesFromBase(this.workPixels, this.basePixels, highlights, topDirty, bottomDirty, this.g);

    const dirty: ImageRawDataUpdate[] = [];
    if (topDirty) {
      encodeBmpPixels(this.cachedTopBmp, this.workPixels.subarray(0, TOP_PIXELS));
      dirty.push(new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_TOP, containerName: CONTAINER_NAME_IMAGE_TOP, imageData: this.cachedTopBmp.slice() }));
    }
    if (bottomDirty) {
      encodeBmpPixels(this.cachedBottomBmp, this.workPixels.subarray(TOP_PIXELS));
      dirty.push(new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_BOTTOM, containerName: CONTAINER_NAME_IMAGE_BOTTOM, imageData: this.cachedBottomBmp.slice() }));
    }
    return dirty;
  }

  /**
   * Debug-only: the fully composed board pixel buffer (base + highlights) for the
   * current state, exactly as encoded for the glasses. The top image's rows come first,
   * then the bottom image's. Values are 0/1.
   */
  snapshotPixels(state: GameState, chess: ChessService): { pixels: Uint8Array; width: number; height: number } {
    this.renderFull(state, chess);
    return { pixels: this.workPixels.slice(), width: BUF_W, height: BUF_H };
  }

  renderFull(state: GameState, chess: ChessService): ImageRawDataUpdate[] {
    // Used for startup / mode transitions. Reset dirty-tracking state so both halves are regenerated deterministically.
    // forceBothHalves=true ensures both halves are always returned regardless of whether base pixels or highlights
    // differ from the previous render (e.g. same FEN called twice in startup re-render path).
    this.cachedTopBmp = initBmpBuffer(IMAGE_TOP_HEIGHT);
    this.cachedBottomBmp = initBmpBuffer(IMAGE_BOTTOM_HEIGHT);
    this.prevHighlightKeys.clear();
    this.currentHighlightKeys.clear();
    this.lastFen = '';
    return this.render(state, chess, true);
  }


  /**
   * Same as render() but encodes dirty halves as PNG for smaller BLE payload.
   * Returns [] only when nothing changed. If PNG encoding fails, it falls back to render()'s BMPs
   * itself, so callers never need a fallback of their own.
   */
  async renderPngAsync(state: GameState, chess: ChessService, forceBothHalves = false): Promise<ImageRawDataUpdate[]> {
    const fen = state.fen;
    const showBoardMarkers = state.showBoardMarkers;
    const fenChanged = fen !== this.lastFen;
    const markersChanged = showBoardMarkers !== this.lastShowBoardMarkers;
    const viewColor = getBoardViewColor(state);
    const viewColorChanged = viewColor !== this.lastViewColor;
    let baseTopDirty = false;
    let baseBottomDirty = false;

    if (fenChanged || markersChanged || viewColorChanged) {
      this.prevBasePixels.set(this.basePixels);
      this.rebuildBase(chess, showBoardMarkers, viewColor);
      this.lastFen = fen;
      this.lastShowBoardMarkers = showBoardMarkers;
      this.lastViewColor = viewColor;
      if (markersChanged || viewColorChanged) {
        baseTopDirty = true;
        baseBottomDirty = true;
      } else if (fenChanged) {
        baseTopDirty = buffersDiffer(this.prevBasePixels, this.basePixels, 0, TOP_PIXELS);
        baseBottomDirty = buffersDiffer(this.prevBasePixels, this.basePixels, TOP_PIXELS, BUF_W * BUF_H);
      }
    }

    const highlights = getHighlights(state);
    this.currentHighlightKeys.clear();
    for (const h of highlights) this.currentHighlightKeys.add(hlKey(h.file, h.rank, h.style));
    const highlightDirty = getHighlightDirtyHalves(this.prevHighlightKeys, this.currentHighlightKeys, this.g);

    if (!fenChanged && !markersChanged && !viewColorChanged && !forceBothHalves) {
      const topDirty = highlightDirty.topDirty;
      const bottomDirty = highlightDirty.bottomDirty;
      if (!topDirty && !bottomDirty) return [];

      // Refresh each dirty half from base + current highlights so we never encode stale highlights.
      refreshDirtyHalvesFromBase(this.workPixels, this.basePixels, highlights, topDirty, bottomDirty, this.g);
      const tmp = this.prevHighlightKeys;
      this.prevHighlightKeys = this.currentHighlightKeys;
      this.currentHighlightKeys = tmp;

      const topPixels = this.workPixels.subarray(0, TOP_PIXELS);
      const bottomPixels = this.workPixels.subarray(TOP_PIXELS);
      // Encodes run one at a time in png-encode's queue.
      const [topPng, bottomPng] = await Promise.all([
        topDirty ? encodePixelsToPng(topPixels, IMAGE_WIDTH, IMAGE_TOP_HEIGHT) : Promise.resolve(new Uint8Array(0)),
        bottomDirty ? encodePixelsToPng(bottomPixels, IMAGE_WIDTH, IMAGE_BOTTOM_HEIGHT) : Promise.resolve(new Uint8Array(0)),
      ]);
      if ((topDirty && topPng.length === 0) || (bottomDirty && bottomPng.length === 0)) {
        return this.render(state, chess, true);
      }
      const dirty: ImageRawDataUpdate[] = [];
      // PNG encoder returns fresh Uint8Arrays; no defensive copy needed before enqueue/send.
      if (topDirty && topPng.length > 0) dirty.push(new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_TOP, containerName: CONTAINER_NAME_IMAGE_TOP, imageData: topPng }));
      if (bottomDirty && bottomPng.length > 0) dirty.push(new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_BOTTOM, containerName: CONTAINER_NAME_IMAGE_BOTTOM, imageData: bottomPng }));
      return dirty;
    }

    const topDirty = forceBothHalves || markersChanged || viewColorChanged || baseTopDirty || highlightDirty.topDirty;
    const bottomDirty = forceBothHalves || markersChanged || viewColorChanged || baseBottomDirty || highlightDirty.bottomDirty;
    if (!topDirty && !bottomDirty) return [];

    const tmpKeys = this.prevHighlightKeys;
    this.prevHighlightKeys = this.currentHighlightKeys;
    this.currentHighlightKeys = tmpKeys;
    refreshDirtyHalvesFromBase(this.workPixels, this.basePixels, highlights, topDirty, bottomDirty, this.g);

    // FEN/marker changes may dirty both halves.
    const [topPng, bottomPng] = await Promise.all([
      topDirty
        ? encodePixelsToPng(this.workPixels.subarray(0, TOP_PIXELS), IMAGE_WIDTH, IMAGE_TOP_HEIGHT)
        : Promise.resolve(new Uint8Array(0)),
      bottomDirty
        ? encodePixelsToPng(this.workPixels.subarray(TOP_PIXELS), IMAGE_WIDTH, IMAGE_BOTTOM_HEIGHT)
        : Promise.resolve(new Uint8Array(0)),
    ]);
    if ((topDirty && topPng.length === 0) || (bottomDirty && bottomPng.length === 0)) return this.render(state, chess, true);
    const dirty: ImageRawDataUpdate[] = [];
    if (topDirty && topPng.length > 0) {
      dirty.push(new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_TOP, containerName: CONTAINER_NAME_IMAGE_TOP, imageData: topPng }));
    }
    if (bottomDirty && bottomPng.length > 0) {
      dirty.push(new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_BOTTOM, containerName: CONTAINER_NAME_IMAGE_BOTTOM, imageData: bottomPng }));
    }
    return dirty;
  }

  private rebuildBase(chess: ChessService, showBoardMarkers: boolean = true, viewColor: 'w' | 'b' = 'w'): void {
    const pixels = this.basePixels;
    const g = this.g;
    const flip = viewColor === 'b';
    drawEmptyBoard(pixels, g);
    if (showBoardMarkers && g.labels) {
      drawFileLabels(pixels, g, g.labels.y, flip);
      drawRankLabels(pixels, g, g.labels.x, flip);
    }

    const board = chess.getBoard();
    for (let rank = 0; rank < 8; rank++) {
      const row = board[rank];
      if (!row) continue;
      for (let file = 0; file < 8; file++) {
        const piece = row[file];
        if (piece) {
          // board[0] is chess rank 8 (display row 0 for White). Flip 180° when Black is at the bottom.
          const dRow = flip ? 7 - rank : rank;
          const dFile = flip ? 7 - file : file;
          drawPiece(pixels, dFile, dRow, piece.color, piece.type, g);
        }
      }
    }
  }

  /** Encode both halves of a full-board buffer as BMP updates. */
  private encodeBothHalvesBmp(pixels: Uint8Array): ImageRawDataUpdate[] {
    encodeBmpPixels(this.cachedTopBmp, pixels.subarray(0, TOP_PIXELS));
    encodeBmpPixels(this.cachedBottomBmp, pixels.subarray(TOP_PIXELS));
    return [
      new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_TOP, containerName: CONTAINER_NAME_IMAGE_TOP, imageData: this.cachedTopBmp.slice() }),
      new ImageRawDataUpdate({ containerID: CONTAINER_ID_IMAGE_BOTTOM, containerName: CONTAINER_NAME_IMAGE_BOTTOM, imageData: this.cachedBottomBmp.slice() }),
    ];
  }

  /** Render empty board for drill mode (no pieces, no labels). Uses cached base; always returns both halves for full board updates. */
  renderDrillBoard(cursorFile: number, cursorRank: number): ImageRawDataUpdate[] {
    if (!this.drillBasePixels) {
      this.drillBasePixels = new Uint8Array(BUF_W * BUF_H);
      drawEmptyBoard(this.drillBasePixels, this.g);
    }

    this.workPixels.set(this.drillBasePixels);
    const displayRank = 7 - cursorRank;
    highlightCell(this.workPixels, cursorFile, displayRank, 'selected', this.g);

    // Always send both halves so the device never shows a half-stale board (one panel with the old
    // highlight, one with the new).
    return this.encodeBothHalvesBmp(this.workPixels);
  }

  renderKnightPathBoard(
    knightFile: number,
    knightRank: number,
    targetFile: number,
    targetRank: number,
    highlightFile: number,
    highlightRank: number,
  ): ImageRawDataUpdate[] {
    const pixels = this.workPixels;
    const g = this.g;
    drawEmptyBoard(pixels, g);

    // Convert rank indices to display coords (rank 1 at bottom = display row 7)
    const knightDisplayRank = 7 - knightRank;
    const targetDisplayRank = 7 - targetRank;
    const highlightDisplayRank = 7 - highlightRank;

    highlightCell(pixels, targetFile, targetDisplayRank, 'destination', g);
    drawPiece(pixels, knightFile, knightDisplayRank, 'w', 'n', g);

    if (highlightFile !== knightFile || highlightRank !== knightRank) {
      highlightCell(pixels, highlightFile, highlightDisplayRank, 'selected', g);
    }

    return this.encodeBothHalvesBmp(pixels);
  }

  renderFromFen(fen: string): ImageRawDataUpdate[] {
    const pixels = this.workPixels;
    const g = this.g;
    drawEmptyBoard(pixels, g);

    const fenParts = fen.split(' ');
    const position = fenParts[0] ?? '';
    const rows = position.split('/');

    for (let fenRank = 0; fenRank < 8; fenRank++) {
      const row = rows[fenRank] ?? '';
      let file = 0;

      for (const char of row) {
        if (file >= 8) break;

        const digit = parseInt(char, 10);
        if (!isNaN(digit)) {
          file += digit;
        } else {
          const color = char === char.toUpperCase() ? 'w' : 'b';
          const pieceType = char.toLowerCase();
          drawPiece(pixels, file, fenRank, color, pieceType, g);
          file++;
        }
      }
    }

    return this.encodeBothHalvesBmp(pixels);
  }
}

interface Highlight {
  file: number;
  rank: number;
  style: 'selected' | 'destination' | 'rowBand';
}

function getHighlights(state: GameState): Highlight[] {
  const highlights: Highlight[] = [];
  const piece = getSelectedPiece(state);
  const pc = getBoardViewColor(state);

  switch (state.phase) {
    case 'rowSelect': {
      const row = getSelectedRow(state);
      if (row != null) {
        const displayRank = rankToDisplayRank(row, pc);
        for (let file = 0; file < 8; file++) {
          highlights.push({ file, rank: displayRank, style: 'rowBand' });
        }
      }
      break;
    }

    case 'pieceSelect': {
      const row = getSelectedRow(state);
      if (row != null) {
        const displayRank = rankToDisplayRank(row, pc);
        for (let file = 0; file < 8; file++) {
          highlights.push({ file, rank: displayRank, style: 'rowBand' });
        }
      }
      // Hashed outline drawn AFTER the band so it reads on top.
      if (piece) {
        highlights.push({ ...squareToCoords(piece.square, pc), style: 'selected' });
      }
      break;
    }

    case 'destSelect': {
      if (piece) {
        highlights.push({ ...squareToCoords(piece.square, pc), style: 'selected' });
      }
      const move = getSelectedMove(state);
      if (move) {
        highlights.push({ ...squareToCoords(move.to, pc), style: 'destination' });
      }
      break;
    }

    case 'promotionSelect': {
      const pm = state.pendingPromotionMove;
      if (pm) {
        highlights.push({ ...squareToCoords(pm.from, pc), style: 'selected' });
        highlights.push({ ...squareToCoords(pm.to, pc), style: 'destination' });
      }
      break;
    }
  }

  return highlights;
}

function cellX(file: number, g: GridLayout): number {
  return g.gridX + file * g.cell;
}

function cellY(rank: number, g: GridLayout): number {
  return g.gridY + rank * g.cell;
}

function setPixel(pixels: Uint8Array, x: number, y: number, value: number): void {
  if (x >= 0 && x < BUF_W && y >= 0 && y < BUF_H) {
    pixels[y * BUF_W + x] = value;
  }
}

function fillCell(pixels: Uint8Array, file: number, rank: number, value: number, g: GridLayout): void {
  const x0 = cellX(file, g);
  const y0 = cellY(rank, g);
  for (let dy = 0; dy < g.cell; dy++) {
    for (let dx = 0; dx < g.cell; dx++) {
      setPixel(pixels, x0 + dx, y0 + dy, value);
    }
  }
}

/** Fill a light square with a dot pattern (checkerboard 0/1). */
/** Clear the buffer and draw the empty checkerboard with its border (no labels or pieces). */
function drawEmptyBoard(pixels: Uint8Array, g: GridLayout): void {
  pixels.fill(0);
  for (let rank = 0; rank < 8; rank++) {
    for (let file = 0; file < 8; file++) {
      if ((rank + file) % 2 === 1) {
        fillCell(pixels, file, rank, 0, g);
      } else {
        fillCellLightDots(pixels, file, rank, g);
      }
    }
  }
  drawBorder(pixels, g);
}

function fillCellLightDots(pixels: Uint8Array, file: number, rank: number, g: GridLayout): void {
  const x0 = cellX(file, g);
  const y0 = cellY(rank, g);
  for (let dy = 0; dy < g.cell; dy++) {
    for (let dx = 0; dx < g.cell; dx++) {
      const value = (dx + dy) % 2 === 0 ? 0 : 1;
      setPixel(pixels, x0 + dx, y0 + dy, value);
    }
  }
}

/** Rows highlightCell may draw in: set by every call from its yMin/yMax (see refreshDirtyHalvesFromBase). */
let clipYMin = 0;
let clipYMax = BUF_H;

function setHighlightPixel(pixels: Uint8Array, x: number, y: number, value: number): void {
  if (y >= clipYMin && y < clipYMax) setPixel(pixels, x, y, value);
}

/**
 * The FRAME positions of one side of a frame, outermost first, each as [position, thickness index
 * with 0 outermost]. `inner` is the square's own edge pixel and `step` -1 for the top/left side, 1
 * for the bottom/right one. Positions outside the image (0..size-1) don't fit: they are replaced by
 * pixels inside the square, from its edge inwards, so the frame is always FRAME wide.
 */
function sideLines(inner: number, step: -1 | 1, size: number, out: number[]): number {
  let n = 0;
  let misses = 0;
  for (let d = FRAME; d >= 1; d--) {
    const pos = inner + step * d;
    if (pos >= 0 && pos < size) {
      out[2 * n] = pos;
      out[2 * n + 1] = FRAME - d;
      n++;
    } else {
      misses++;
    }
  }
  for (let j = 0; j < misses; j++) {
    out[2 * n] = inner - step * j;
    out[2 * n + 1] = FRAME - 1 - j;
    n++;
  }
  return n;
}

// Scratch for sideLines: two sides at a time, so highlightCell allocates nothing.
const SIDE_A: number[] = new Array(2 * FRAME).fill(0);
const SIDE_B: number[] = new Array(2 * FRAME).fill(0);

/**
 * A FRAME-wide frame around the rectangle (x0, y0)-(x1, y1), outside it. `top`..`right` choose the
 * sides to draw; the top and bottom rails reach around a corner whose side is drawn too. `striped`
 * draws the diagonal pattern, else solid.
 */
function drawFrame(
  pixels: Uint8Array,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  sides: { top: boolean; bottom: boolean; left: boolean; right: boolean },
  striped: boolean,
): void {
  const xFrom = x0 - FRAME;
  const yFrom = y0 - FRAME;
  const railFrom = sides.left ? x0 - FRAME : x0;
  const railTo = sides.right ? x1 + FRAME : x1;
  if (sides.top || sides.bottom) {
    const nTop = sideLines(y0, -1, BUF_H, SIDE_A);
    const nBottom = sideLines(y1, 1, BUF_H, SIDE_B);
    for (let x = railFrom; x <= railTo; x++) {
      if (sides.top) {
        for (let i = 0; i < nTop; i++) {
          setHighlightPixel(pixels, x, SIDE_A[2 * i]!, striped ? ((x - xFrom + SIDE_A[2 * i + 1]!) % 4 < 2 ? 1 : 0) : 1);
        }
      }
      if (sides.bottom) {
        for (let i = 0; i < nBottom; i++) {
          setHighlightPixel(pixels, x, SIDE_B[2 * i]!, striped ? ((x - xFrom + SIDE_B[2 * i + 1]!) % 4 < 2 ? 1 : 0) : 1);
        }
      }
    }
  }
  if (sides.left || sides.right) {
    const nLeft = sideLines(x0, -1, BUF_W, SIDE_A);
    const nRight = sideLines(x1, 1, BUF_W, SIDE_B);
    for (let y = y0 - FRAME; y <= y1 + FRAME; y++) {
      if (sides.left) {
        for (let i = 0; i < nLeft; i++) {
          setHighlightPixel(pixels, SIDE_A[2 * i]!, y, striped ? ((y - yFrom + SIDE_A[2 * i + 1]!) % 4 < 2 ? 1 : 0) : 1);
        }
      }
      if (sides.right) {
        for (let i = 0; i < nRight; i++) {
          setHighlightPixel(pixels, SIDE_B[2 * i]!, y, striped ? ((y - yFrom + SIDE_B[2 * i + 1]!) % 4 < 2 ? 1 : 0) : 1);
        }
      }
    }
  }
}

/**
 * Draw one highlight. The row band and the selected frame lie OUTSIDE their squares (FRAME wide,
 * over the neighbouring squares, pieces and border), so what is chosen stays untouched; only where
 * the image ends does the part that doesn't fit go inside (see sideLines). `yMin`/`yMax` limit the
 * rows drawn, for refreshing a single image half.
 */
function highlightCell(
  pixels: Uint8Array,
  file: number,
  rank: number,
  style: Highlight['style'],
  g: GridLayout,
  yMin = 0,
  yMax = BUF_H,
): void {
  clipYMin = yMin;
  clipYMax = yMax;
  const x0 = cellX(file, g);
  const y0 = cellY(rank, g);

  if (style === 'rowBand') {
    // Solid frame around the whole rank, drawn cell by cell: rails above and below every cell
    // (cells abut → one continuous strip) and end caps on the board-edge files, with the rails of
    // those files reaching around the corners.
    drawFrame(pixels, x0, y0, x0 + g.cell - 1, y0 + g.cell - 1,
      { top: true, bottom: true, left: file === 0, right: file === 7 }, false);
  } else if (style === 'selected') {
    // Diagonal striped frame around the square.
    drawFrame(pixels, x0, y0, x0 + g.cell - 1, y0 + g.cell - 1, { top: true, bottom: true, left: true, right: true }, true);
  } else {
    // Destination: outlined X centered in the cell. On white (light) squares: dark border + white X.
    const isLightSquare = (rank + file) % 2 === 0;
    const outlineVal = isLightSquare ? 0 : 1;
    const xVal = isLightSquare ? 1 : 0;
    const pad = 5;
    const size = g.cell - pad * 2;
    // On light squares the background is stippled; use a thicker outline so the dark border reads as uniform.
    const outlineSpread = isLightSquare ? 2 : 1;
    const oxMin = -2 - (outlineSpread - 1);
    const oxMax = 1 + (outlineSpread - 1);
    const oyMin = -1 - (outlineSpread - 1);
    const oyMax = 1 + (outlineSpread - 1);
    const tMin = -1 - (outlineSpread - 1);
    const tMax = 0 + (outlineSpread - 1);

    // First pass: outline around the X
    for (let i = 0; i < size; i++) {
      const d1 = i;
      const d2 = size - 1 - i;
      for (let ox = oxMin; ox <= oxMax; ox++) {
        for (let oy = oyMin; oy <= oyMax; oy++) {
          if (ox >= -1 && ox <= 0) continue;
          setHighlightPixel(pixels, x0 + pad + d1 + ox, y0 + pad + i + oy, outlineVal);
          setHighlightPixel(pixels, x0 + pad + d2 + ox, y0 + pad + i + oy, outlineVal);
        }
      }
      for (let t = tMin; t <= tMax; t++) {
        for (let oy2 = 1; oy2 <= outlineSpread; oy2++) {
          setHighlightPixel(pixels, x0 + pad + d1 + t, y0 + pad + i - oy2, outlineVal);
          setHighlightPixel(pixels, x0 + pad + d1 + t, y0 + pad + i + oy2, outlineVal);
          setHighlightPixel(pixels, x0 + pad + d2 + t, y0 + pad + i - oy2, outlineVal);
          setHighlightPixel(pixels, x0 + pad + d2 + t, y0 + pad + i + oy2, outlineVal);
        }
      }
    }

    // Second pass: X fill on top
    for (let i = 0; i < size; i++) {
      const d1 = i;
      const d2 = size - 1 - i;
      for (let t = -1; t <= 0; t++) {
        setHighlightPixel(pixels, x0 + pad + d1 + t, y0 + pad + i, xVal);
        setHighlightPixel(pixels, x0 + pad + d2 + t, y0 + pad + i, xVal);
      }
    }
  }
}

function drawBorder(pixels: Uint8Array, g: GridLayout): void {
  for (let x = g.borderL; x <= g.borderR; x++) {
    setPixel(pixels, x, g.borderT, 1);
    setPixel(pixels, x, g.borderB, 1);
  }
  for (let y = g.borderT; y <= g.borderB; y++) {
    setPixel(pixels, g.borderL, y, 1);
    setPixel(pixels, g.borderR, y, 1);
  }
}

function drawFileLabels(pixels: Uint8Array, g: GridLayout, y: number, flip = false): void {
  const files = flip ? 'HGFEDCBA' : 'ABCDEFGH';
  for (let f = 0; f < 8; f++) {
    const lx = cellX(f, g) + Math.floor(g.cell / 2) - 2;
    drawChar(pixels, lx, y, files[f]!);
  }
}

function drawRankLabels(pixels: Uint8Array, g: GridLayout, x: number, flip = false): void {
  const ranks = flip ? '12345678' : '87654321';
  for (let r = 0; r < 8; r++) {
    const ly = cellY(r, g) + Math.floor(g.cell / 2) - 3;
    drawChar(pixels, x, ly, ranks[r]!);
  }
}

const FONT: Record<string, number[]> = {
  'A': [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  'B': [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
  'C': [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
  'D': [0b11110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11110],
  'E': [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
  'F': [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
  'G': [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
  'H': [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  'K': [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
  '!': [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00000, 0b00100],
  'e': [0b00000, 0b01110, 0b10001, 0b11111, 0b10000, 0b10001, 0b01110],
  'v': [0b00000, 0b00000, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
  'n': [0b00000, 0b00000, 0b10110, 0b11001, 0b10001, 0b10001, 0b10001],
  'h': [0b10000, 0b10000, 0b10110, 0b11001, 0b10001, 0b10001, 0b10001],
  's': [0b00000, 0b01110, 0b10000, 0b01110, 0b00001, 0b10001, 0b01110],
  '1': [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  '2': [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
  '3': [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110],
  '4': [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  '5': [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  '6': [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  '7': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  '8': [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
};

function drawChar(pixels: Uint8Array, x: number, y: number, ch: string): void {
  const glyph = FONT[ch];
  if (!glyph) return;
  for (let row = 0; row < 7; row++) {
    const bits = glyph[row]!;
    for (let col = 0; col < 5; col++) {
      if (bits & (1 << (4 - col))) {
        setPixel(pixels, x + col, y + row, 1);
      }
    }
  }
}

/** True if the shape has a pixel at (row, col); false outside its width x height box. */
function isSet(shape: PieceShape, row: number, col: number): boolean {
  if (row < 0 || row >= shape.height || col < 0 || col >= shape.width) return false;
  const bits = shape.rows[row];
  return bits !== undefined && (bits & (1 << (shape.width - 1 - col))) !== 0;
}

/** Check if a pixel is on an edge (adjacent to empty space). Used for white piece outlines. */
function isEdgePixel(shape: PieceShape, row: number, col: number): boolean {
  return !isSet(shape, row - 1, col) || !isSet(shape, row + 1, col) ||
    !isSet(shape, row, col - 1) || !isSet(shape, row, col + 1);
}

/**
 * Draw a one-pixel ring just outside the silhouette. With `diagonal` false only the 4 orthogonal
 * neighbours count (a thin ring without chunky corners); with it true all 8 do.
 */
function drawRing(pixels: Uint8Array, x0: number, y0: number, shape: PieceShape, value: number, diagonal: boolean): void {
  for (let row = -1; row <= shape.height; row++) {
    for (let col = -1; col <= shape.width; col++) {
      if (isSet(shape, row, col)) continue;
      let adjacent = false;
      for (let dr = -1; dr <= 1 && !adjacent; dr++) {
        for (let dc = -1; dc <= 1 && !adjacent; dc++) {
          if (dr === 0 && dc === 0) continue;
          if (!diagonal && dr !== 0 && dc !== 0) continue;
          adjacent = isSet(shape, row + dr, col + dc);
        }
      }
      if (adjacent) setPixel(pixels, x0 + col, y0 + row, value);
    }
  }
}

function drawPiece(
  pixels: Uint8Array,
  file: number,
  rank: number,
  color: 'w' | 'b',
  type: string,
  g: GridLayout,
): void {
  const isDark = (rank + file) % 2 === 1;
  const shape = g.shapes[type];
  if (!shape) return;

  const x0 = cellX(file, g) + g.pieceX;
  const y0 = cellY(rank, g) + g.pieceY;

  if (color === 'b') {
    // Black pieces: a thin white ring for contrast on either square colour, then a black fill.
    drawRing(pixels, x0, y0, shape, 1, false);
    for (let row = 0; row < shape.height; row++) {
      for (let col = 0; col < shape.width; col++) {
        if (isSet(shape, row, col)) setPixel(pixels, x0 + col, y0 + row, 0);
      }
    }
    return;
  }

  // White pieces: contrasting outline + solid white interior.
  const outlineVal = isDark ? 1 : 0;
  for (let row = 0; row < shape.height; row++) {
    for (let col = 0; col < shape.width; col++) {
      if (isSet(shape, row, col)) {
        setPixel(pixels, x0 + col, y0 + row, isEdgePixel(shape, row, col) ? outlineVal : 1);
      }
    }
  }
  // On light squares add an outer outline ring so the dark border is thick without shrinking the piece.
  if (!isDark) drawRing(pixels, x0, y0, shape, outlineVal, true);
}

function squareToCoords(square: string, playerColor: 'w' | 'b' = 'w'): { file: number; rank: number } {
  const { file, displayRank } = squareToDisplayCoords(square, playerColor);
  return { file, rank: displayRank };
}
