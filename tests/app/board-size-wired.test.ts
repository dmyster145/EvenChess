/**
 * All three boards (small, large with markers, large without) share the same image containers, so
 * changing the size or the markers must never rebuild the page, and whatever was being drawn or sent
 * at that moment must not end up over the new board. These
 * tests run the whole app (initApp with the real store, side effects, flush, composer, renderer and
 * bridge) on fake glasses that remember the containers of their page and note every image that
 * doesn't fit.
 *
 * Only the engine and the voice controller are left out, and PNG encoding can be slowed down.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import UPNG from 'upng-js';
import {
  ImageRawDataUpdateResult,
  OsEventTypeList,
  StartUpPageCreateResult,
  type CreateStartUpPageContainer,
  type EvenHubEvent,
  type ImageRawDataUpdate,
  type RebuildPageContainer,
} from '@evenrealities/even_hub_sdk';
import type { BackgroundSnapshot } from '../../src/app/background-snapshot';
import { BoardRenderer, boardGridFor, type BoardGrid } from '../../src/render/boardimage';
import { buildInitialState } from '../../src/state/contracts';
import { ChessService } from '../../src/chess/chessservice';

const TOP = 3;
const BOTTOM = 4;
const STRIP = 5;
const CONTAINERS: Record<number, string> = { [TOP]: '224x112', [BOTTOM]: '224x112', [STRIP]: '200x40' };

type Settings = { boardSize: 'small' | 'large'; showBoardMarkers: boolean };
const SETTINGS: Record<BoardGrid | 'smallPlain', Settings> = {
  small: { boardSize: 'small', showBoardMarkers: true },
  smallPlain: { boardSize: 'small', showBoardMarkers: false },
  largeMarked: { boardSize: 'large', showBoardMarkers: true },
  largePlain: { boardSize: 'large', showBoardMarkers: false },
};
type Board = keyof typeof SETTINGS;

interface Picture {
  size: string;
  /** '0' or '1' per pixel, top row first. */
  pixels: string;
}

/** Decode what the app sent, from the encoded bytes alone. */
function decode(data: Uint8Array): Picture {
  if (data[0] === 0x89) {
    const png = UPNG.decode(data.slice().buffer);
    const rgba = new Uint8Array(UPNG.toRGBA8(png)[0]!);
    const pixels = Array.from({ length: png.width * png.height }, (_, i) => (rgba[i * 4]! > 0 ? 1 : 0));
    return { size: `${png.width}x${png.height}`, pixels: pixels.join('') };
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = view.getInt32(18, true);
  const height = view.getInt32(22, true);
  const stride = Math.ceil(width / 32) * 4;
  expect(data.length).toBe(62 + stride * height);
  const pixels: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels.push((data[62 + (height - 1 - y) * stride + (x >> 3)]! >> (7 - (x & 7))) & 1);
  }
  return { size: `${width}x${height}`, pixels: pixels.join('') };
}

/** Which grid an image shows, from its outer border line: each grid has it in another row. */
function gridOf(id: number, { pixels }: Picture): BoardGrid {
  const lit = (row: number) => pixels.slice(row * 224, (row + 1) * 224).includes('1');
  const [plain, marked] = id === TOP ? [0, 11] : [111, 100];
  return lit(plain) ? 'largePlain' : lit(marked) ? 'largeMarked' : 'small';
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Glasses on a link of adjustable speed. */
class FakeGlasses {
  /** Container size by ID of the page being shown. */
  page = new Map<number, string>();
  shown = new Map<number, Picture>();
  /** Every image that differs from its container. */
  misfits: string[] = [];
  /** Page and board image calls in the order they started, such as 'page' and 'top small'. */
  calls: string[] = [];
  imageMs = 5;
  pageMs = 5;
  /** How many of the next image sends fail. */
  imageFailures = 0;
  storage = new Map<string, string>();
  emit: (event: EvenHubEvent) => void = () => {};

  private show(container: CreateStartUpPageContainer | RebuildPageContainer): void {
    this.page = new Map((container.imageObject ?? []).map((c) => [c.containerID!, `${c.width}x${c.height}`]));
    this.shown.clear(); // a new page starts with empty images
  }

  readonly sdk = {
    createStartUpPageContainer: async (container: CreateStartUpPageContainer) => {
      await sleep(this.pageMs);
      this.show(container);
      return StartUpPageCreateResult.success;
    },
    rebuildPageContainer: async (container: RebuildPageContainer) => {
      this.calls.push('page');
      await sleep(this.pageMs);
      this.show(container);
      return true;
    },
    updateImageRawData: async (update: ImageRawDataUpdate) => {
      const id = update.containerID!;
      const picture = decode(Uint8Array.from(update.imageData as Uint8Array | number[]));
      if (id !== STRIP) this.calls.push(`${id === TOP ? 'top' : 'bottom'} ${gridOf(id, picture)}`);
      await sleep(this.imageMs);
      if (this.imageFailures > 0) {
        this.imageFailures--;
        return ImageRawDataUpdateResult.sendFailed;
      }
      if (this.page.get(id) !== picture.size) this.misfits.push(`${picture.size} for container ${id}, which is ${this.page.get(id)}`);
      this.shown.set(id, picture);
      return ImageRawDataUpdateResult.success;
    },
    textContainerUpgrade: async () => { await sleep(1); return true; },
    getLocalStorage: async (key: string) => this.storage.get(key) ?? '',
    setLocalStorage: async (key: string, value: string) => { this.storage.set(key, value); return true; },
    shutDownPageContainer: async () => true,
    getDeviceInfo: async () => null,
    audioControl: async () => true,
    onEvenHubEvent: (handler: (event: EvenHubEvent) => void) => { this.emit = handler; return () => {}; },
    onDeviceStatusChanged: () => () => {},
    onLaunchSource: () => () => {},
  };
}

let glasses: FakeGlasses;
/** Extra time each PNG encode takes, as on a slow phone. */
let encodeMs = 0;

vi.mock('@evenrealities/even_hub_sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@evenrealities/even_hub_sdk')>()),
  waitForEvenAppBridge: async () => glasses.sdk,
}));
vi.mock('../../src/render/png-encode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/render/png-encode')>();
  return {
    ...actual,
    encodePixelsToPng: async (...args: Parameters<typeof actual.encodePixelsToPng>) => {
      const png = await actual.encodePixelsToPng(...args);
      if (encodeMs > 0) await sleep(encodeMs);
      return png;
    },
  };
});
vi.mock('../../src/engine/stockfishbridge', () => ({
  StockfishBridge: class {
    init = async () => {};
    getBestMove = async () => null;
    stop = () => {};
  },
}));
vi.mock('../../src/voice/controller', () => ({
  createVoiceController: () => ({
    warm() {}, start: () => false, feed() {}, cancel() {}, isListening: () => false,
    hasPendingConfirm: () => false, confirm() {}, abort() {}, injectTranscript() {}, dispose() {},
  }),
}));

/** What the host calls around its move to a headless WebView. */
const host = globalThis as unknown as { __getStateSnapshot: () => string; __restoreState: (raw: string) => void };
const appState = () => (JSON.parse(host.__getStateSnapshot()) as { evenchess: BackgroundSnapshot }).evenchess;
const restore = (changes: Partial<BackgroundSnapshot>) =>
  host.__restoreState(JSON.stringify({ evenchess: { ...appState(), ...changes } }));

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Long enough for every queued call and timeout to finish. */
const settle = () => wait(60_000);

/** Load the app as a fresh WebView would, without waiting for the glasses. */
async function launch(board: Board, alignment = 'right'): Promise<void> {
  glasses.storage.set('evenchess-board-size', SETTINGS[board].boardSize);
  glasses.storage.set('evenchess-board-markers', SETTINGS[board].showBoardMarkers ? '1' : '0');
  glasses.storage.set('evenchess-board-alignment', alignment);
  vi.resetModules();
  const { initApp } = await import('../../src/app');
  void initApp({ restore: async () => {} } as unknown as Parameters<typeof initApp>[0]);
}

async function start(board: Board = 'small', alignment?: string): Promise<void> {
  await launch(board, alignment);
  await settle();
  expectBoard(board);
  glasses.calls = [];
}

// --- Gestures, far enough apart that the input filters let each one through ---
const gesture = async (eventType: OsEventTypeList, gapMs: number) => {
  glasses.emit({ textEvent: { eventType } } as unknown as EvenHubEvent);
  await wait(gapMs);
};
const tap = (gapMs = 600) => gesture(OsEventTypeList.CLICK_EVENT, gapMs);
const doubleTap = () => gesture(OsEventTypeList.DOUBLE_CLICK_EVENT, 650);
const next = async (rows: number) => { for (let i = 0; i < rows; i++) await gesture(OsEventTypeList.SCROLL_BOTTOM_EVENT, 160); };
const previous = async (rows: number) => { for (let i = 0; i < rows; i++) await gesture(OsEventTypeList.SCROLL_TOP_EVENT, 160); };

const DISPLAY_OPTIONS_ROW = 4;
const OPTION_ROW = { alignment: 0, size: 1, markers: 2, position: 3 };

async function openDisplayOptions(row: number): Promise<void> {
  await doubleTap();
  await next(DISPLAY_OPTIONS_ROW);
  await tap();
  await next(row);
}

/** The glasses show the current game on this board, pixel for pixel, and every image fitted. */
function expectBoard(board: Board): void {
  expect(glasses.misfits).toEqual([]);
  const saved = appState();
  expect(saved).toMatchObject(SETTINGS[board]);
  expect(Object.fromEntries(glasses.page)).toEqual(CONTAINERS);
  expect(Object.fromEntries([...glasses.shown].map(([id, p]) => [id, p.size]))).toEqual(CONTAINERS);
  const chess = new ChessService(saved.fen);
  const state = { ...buildInitialState(chess), ...saved, gameOver: null };
  const grid = board === 'smallPlain' ? 'small' : board;
  expect(boardGridFor(state)).toBe(grid);
  expect([gridOf(TOP, glasses.shown.get(TOP)!), gridOf(BOTTOM, glasses.shown.get(BOTTOM)!)]).toEqual([grid, grid]);
  const expected = new BoardRenderer(grid).snapshotPixels(state, chess).pixels.join('');
  expect(glasses.shown.get(TOP)!.pixels + glasses.shown.get(BOTTOM)!.pixels === expected, 'board drawn as the state says').toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  glasses = new FakeGlasses();
  encodeMs = 0;
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const both = (grid: BoardGrid) => [`top ${grid}`, `bottom ${grid}`];

describe('starting with saved settings', () => {
  it.each(['small', 'smallPlain', 'largeMarked', 'largePlain'] as const)('%s: one page, then both images', async (board) => {
    await launch(board);
    await settle();
    expectBoard(board);
    expect(glasses.calls).toEqual(['page', ...both(board === 'smallPlain' ? 'small' : board)]);
  });

  it.each([
    ['size', 1, 'small', 'largeMarked'],
    ['size', 2, 'small', 'small'],
    ['markers', 1, 'largeMarked', 'largePlain'],
    ['markers', 2, 'largeMarked', 'largeMarked'],
  ] as const)('%s toggled %i time(s) while the full page is still being built', async (row, toggles, from, to) => {
    await launch(from);
    await wait(20);
    glasses.pageMs = 3000;
    await openDisplayOptions(OPTION_ROW[row]);
    for (let i = 0; i < toggles; i++) await tap(140);
    await settle();
    expectBoard(to);
  });
});

/** The two settings that change the grid: the row to tap, the board before, and the board after. */
const TOGGLES = [
  ['size', 'small', 'largeMarked'],
  ['size', 'smallPlain', 'largePlain'],
  ['markers', 'largeMarked', 'largePlain'],
  ['markers', 'largePlain', 'largeMarked'],
] as const;
const gridName = (board: Board): BoardGrid => (board === 'smallPlain' ? 'small' : board);

describe.each(TOGGLES)('changing the %s in Display Options, %s to %s', (row, from, to) => {
  const [before, after] = [gridName(from), gridName(to)];

  /** Tap Position (which redraws the board from the other side), then go back to this row. */
  async function flipBoardFirst(gapMs?: number): Promise<void> {
    await openDisplayOptions(OPTION_ROW.position);
    glasses.calls = [];
    await tap(gapMs);
    await previous(OPTION_ROW.position - OPTION_ROW[row]);
  }

  it.each(['right', 'center'])('%s alignment: each change redraws both images on the same page', async (alignment) => {
    await start(from, alignment);
    await openDisplayOptions(OPTION_ROW[row]);
    expect(glasses.calls).toEqual([]);
    await tap();
    expectBoard(to);
    await tap();
    expectBoard(from);
    expect(glasses.calls).toEqual([...both(after), ...both(before)]);
  });

  it('an old image on the wire is drawn over, and one waiting behind it is never sent', async () => {
    await start(from);
    glasses.imageMs = 2500;
    await flipBoardFirst(); // the top image is being sent, the bottom one waits
    await tap();
    expect(glasses.calls).toEqual([`top ${before}`]); // still on the wire
    await settle();
    expectBoard(to);
    expect(glasses.calls).toEqual([`top ${before}`, `bottom ${after}`, `top ${after}`]);
  });

  it.each([1, 2])('a board still being encoded when the setting changes %i time(s) is not sent late', async (toggles) => {
    await start(from);
    encodeMs = 2000;
    await flipBoardFirst(); // the encode is ready only after the changes below
    for (let i = 0; i < toggles; i++) await tap(140);
    await settle();
    expectBoard(toggles === 1 ? to : from);
    // Only what the changes asked for: nothing from the encode that finished last.
    expect(glasses.calls).toEqual([...both(after), ...both(before)].slice(0, toggles * 2));
  });

  it.each([2, 3])('%i quick toggles on a slow link end on the last setting', async (toggles) => {
    await start(from);
    await openDisplayOptions(OPTION_ROW[row]);
    glasses.imageMs = 1500;
    for (let i = 0; i < toggles; i++) await tap(140);
    await settle();
    expectBoard(toggles === 3 ? to : from);
    expect(glasses.calls).not.toContain('page');
  });

  it.each([400, 1600, 3200])('a second toggle %ims after the first, before, between or after its images', async (gapMs) => {
    await start(from);
    await openDisplayOptions(OPTION_ROW[row]);
    glasses.imageMs = 1500;
    await tap(gapMs);
    await tap();
    await settle();
    expectBoard(from);
    expect(glasses.calls).not.toContain('page');
  });

  it('image failures around the change: the retry redraws the new grid', async () => {
    await start(from);
    glasses.imageMs = 300;
    glasses.imageFailures = 3;
    await flipBoardFirst(); // both images fail
    await tap(); // the third failure in a row triggers the retry
    await settle();
    expect(glasses.imageFailures).toBe(0);
    expectBoard(to);
    expect(glasses.calls).not.toContain('page');
  });
});

describe('changing several display options in a row', () => {
  it.each([5, 1500])('size and markers, images taking %ims: every board on the way fits, the last one stays', async (imageMs) => {
    await start('small');
    await openDisplayOptions(OPTION_ROW.size);
    glasses.imageMs = imageMs;
    await tap(160); // large, with markers
    await next(1);
    await tap(160); // large, without
    await previous(1);
    await tap(160); // small, without
    await settle();
    expectBoard('smallPlain');
    expect(glasses.calls).not.toContain('page');
    await tap();
    await settle();
    expectBoard('largePlain');
    expect(glasses.calls).not.toContain('page');
  });

  it('size and markers while an older board is still being encoded', async () => {
    await start('small');
    await openDisplayOptions(OPTION_ROW.position);
    encodeMs = 2000;
    await tap(160);
    await previous(1);
    await tap(160); // small, without markers: another slow encode
    await previous(1);
    await tap(160); // large
    await settle();
    expectBoard('largePlain');
    expect(glasses.calls).toEqual(both('largePlain'));
  });

  it('with an alignment change: only that one rebuilds the page', async () => {
    await start('largeMarked');
    await openDisplayOptions(OPTION_ROW.markers);
    glasses.imageMs = 1500;
    await tap(160);
    await previous(2);
    await tap(160); // alignment
    await next(1);
    await tap(160); // size
    await settle();
    expectBoard('smallPlain');
    expect(glasses.calls.filter((c) => c === 'page')).toHaveLength(1);
  });

  it('markers on the small board redraw it as before', async () => {
    await start('small');
    await openDisplayOptions(OPTION_ROW.markers);
    await tap();
    expectBoard('smallPlain');
    await tap();
    expectBoard('small');
    expect(glasses.calls).toEqual([...both('small'), ...both('small')]);
  });
});

describe('background restore with other settings', () => {
  const boards = Object.keys(SETTINGS) as Board[];
  const pairs = boards.flatMap((from) => boards.filter((to) => to !== from).map((to) => [from, to] as const));

  it.each(pairs)('%s to %s: redrawn on the same page', async (from, to) => {
    await start(from);
    restore(SETTINGS[to]);
    await settle();
    expectBoard(to);
    expect(glasses.calls).toEqual(both(gridName(to)));
  });

  it.each(['smallPlain', 'largeMarked', 'largePlain'] as const)('a snapshot that arrives before the app is ready: %s', async (to) => {
    await start('small');
    const saved = { ...appState(), ...SETTINGS[to] };
    glasses = new FakeGlasses();
    const launching = launch('small');
    await launching; // initApp is waiting for the bridge and has not registered its restorer yet
    host.__restoreState(JSON.stringify({ evenchess: saved }));
    await settle();
    expectBoard(to);
  });

  it('while an old image is on the wire and another is being encoded', async () => {
    await start('largeMarked');
    await openDisplayOptions(OPTION_ROW.position);
    glasses.imageMs = 2500;
    await tap(100); // on the wire
    encodeMs = 1000;
    await tap(100); // being encoded
    restore(SETTINGS.largePlain);
    await settle();
    expectBoard('largePlain');
    expect(glasses.calls).toEqual(['top largeMarked', 'bottom largePlain', 'top largePlain']);
  });
});
