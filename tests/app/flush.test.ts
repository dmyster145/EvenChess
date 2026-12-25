/**
 * Tests for flush.ts — the single render function from store state to glasses containers.
 *
 * Strategy: a fake bridge records updateImage/updateText calls; a real Store + ChessService +
 * BoardRenderer are wired in (no mocking) so the test exercises the actual render pipeline. Fake
 * timers let us assert debounce/coalescing behavior precisely.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createStore } from '../../src/state/store';
import { buildInitialState } from '../../src/state/contracts';
import { ChessService } from '../../src/chess/chessservice';
import { BoardRenderer } from '../../src/render/boardimage';
import { createFlush } from '../../src/app/flush';
import { CONTAINER_ID_TEXT } from '../../src/render/composer';
import type { EvenHubBridge } from '../../src/evenhub/bridge';

// The real BoardRenderer runs here; its PNG encoder (UPNG) is pure JS, so these tests exercise the
// same PNG path as the device.

interface FakeBridge {
  imageCalls: Array<{ id: number; payload: { containerID?: number; imageData?: unknown } }>;
  textCalls: Array<{ id: number; content: string }>;
}

function makeFakeBridge(): EvenHubBridge & FakeBridge {
  const imageCalls: FakeBridge['imageCalls'] = [];
  const textCalls: FakeBridge['textCalls'] = [];
  const fake: Partial<EvenHubBridge> & FakeBridge = {
    imageCalls,
    textCalls,
    updateImage(id, _name, payload) {
      imageCalls.push({ id, payload });
    },
    updateText(id, _name, content) {
      textCalls.push({ id, content });
      return Promise.resolve(true);
    },
    clearPending() { /* not exercised here */ },
  };
  // Cast — only the methods flush.ts actually calls are needed.
  return fake as unknown as EvenHubBridge & FakeBridge;
}

describe('createFlush', () => {
  let chess: ChessService;
  let renderer: BoardRenderer;
  let bridge: EvenHubBridge & FakeBridge;
  let store: ReturnType<typeof createStore>;
  let imagesActive: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    chess = new ChessService();
    renderer = new BoardRenderer('small');
    bridge = makeFakeBridge();
    store = createStore(buildInitialState(chess));
    imagesActive = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeFlush(): ReturnType<typeof createFlush> {
    return createFlush({
      bridge,
      store,
      chess,
      getRenderer: () => renderer,
      imageContainersActive: () => imagesActive,
    });
  }

  it('schedule() coalesces multiple calls inside the debounce window into one flush', async () => {
    const flush = makeFlush();
    flush.schedule();
    flush.schedule();
    flush.schedule();
    expect(bridge.textCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(20);
    // Exactly one text send (the initial layout).
    expect(bridge.textCalls.length).toBe(1);
  });

  it('flushNow() bypasses the debounce', async () => {
    const flush = makeFlush();
    await flush.flushNow();
    expect(bridge.textCalls.length).toBe(1);
    expect(bridge.textCalls[0]?.id).toBe(CONTAINER_ID_TEXT);
  });

  it('text-only path (boardReady=false) sends text but NOT images', async () => {
    imagesActive = false;
    const flush = makeFlush();
    await flush.flushNow();
    expect(bridge.textCalls).toHaveLength(1);
    expect(bridge.imageCalls).toHaveLength(0);
  });

  it('full-layout path (boardReady=true) sends text + at least one image', async () => {
    imagesActive = true;
    const flush = makeFlush();
    // flush.ts yields with setTimeout(0) before rendering so a queued input can drain. Under fake
    // timers we must advance past that yield to let the render complete.
    const flushPromise = flush.flushNow({ force: true });
    await vi.advanceTimersByTimeAsync(1);
    await flushPromise;
    expect(bridge.textCalls.length).toBeGreaterThanOrEqual(1);
    expect(bridge.imageCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('text dedup is keyed on boardReady — flipping the layout always re-sends text (race #10)', async () => {
    const flush = makeFlush();
    imagesActive = false;
    await flush.flushNow();
    expect(bridge.textCalls).toHaveLength(1);

    // Flip to full layout — text content is identical but the cache key changes, so we expect a re-send.
    imagesActive = true;
    const flushPromise = flush.flushNow();
    await vi.advanceTimersByTimeAsync(1);
    await flushPromise;
    expect(bridge.textCalls).toHaveLength(2);
  });

  it('a second flush with unchanged text does not re-send it', async () => {
    const flush = makeFlush();
    await flush.flushNow();
    await flush.flushNow();
    flush.schedule();
    await vi.advanceTimersByTimeAsync(20);
    expect(bridge.textCalls).toHaveLength(1);
  });

  it('a flush after the text changes sends the new text', async () => {
    const flush = makeFlush();
    await flush.flushNow();
    store.dispatch({ type: 'DOUBLE_TAP' }); // idle → menu changes the HUD text
    await flush.flushNow();
    expect(bridge.textCalls).toHaveLength(2);
    expect(bridge.textCalls[1]?.content).not.toBe(bridge.textCalls[0]?.content);
  });

  it('a forced flush re-sends unchanged text', async () => {
    const flush = makeFlush();
    await flush.flushNow();
    await flush.flushNow({ force: true });
    expect(bridge.textCalls).toHaveLength(2);
    expect(bridge.textCalls[1]?.content).toBe(bridge.textCalls[0]?.content);
  });

  it('a normal live-play flush renders the board through the diffing PNG path, not a full render', async () => {
    imagesActive = true;
    const pngSpy = vi.spyOn(renderer, 'renderPngAsync');
    const fullSpy = vi.spyOn(renderer, 'renderFull');
    const flush = makeFlush();
    const flushPromise = flush.flushNow();
    await vi.advanceTimersByTimeAsync(1);
    await flushPromise;
    expect(pngSpy).toHaveBeenCalledTimes(1);
    expect(fullSpy).not.toHaveBeenCalled();
  });

  it('a forced flush re-renders the whole board', async () => {
    imagesActive = true;
    const pngSpy = vi.spyOn(renderer, 'renderPngAsync');
    const fullSpy = vi.spyOn(renderer, 'renderFull');
    const flush = makeFlush();
    const flushPromise = flush.flushNow({ force: true });
    await vi.advanceTimersByTimeAsync(1);
    await flushPromise;
    expect(fullSpy).toHaveBeenCalledTimes(1);
    expect(pngSpy).not.toHaveBeenCalled();
  });

  it('a render that finishes after the renderer was swapped (the board got another grid) sends no images', async () => {
    imagesActive = true;
    const flush = makeFlush();
    let finishRender = (): void => {};
    vi.spyOn(renderer, 'renderPngAsync').mockImplementation(async (state, c) => {
      await new Promise<void>((resolve) => { finishRender = resolve; });
      return renderer.render(state, c, true);
    });
    const done = flush.flushNow();
    await vi.advanceTimersByTimeAsync(1);
    renderer = new BoardRenderer('largePlain');
    finishRender();
    await done;
    expect(bridge.imageCalls).toEqual([]);
  });

  it('neither does a flush whose renderer was swapped before it started drawing', async () => {
    imagesActive = true;
    const flush = makeFlush();
    const done = flush.flushNow({ force: true }); // waits one timer tick before it draws
    renderer = new BoardRenderer('largePlain');
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(bridge.imageCalls).toEqual([]);
  });

  it('cancel() prevents a pending debounced flush from firing', async () => {
    const flush = makeFlush();
    flush.schedule();
    flush.cancel();
    await vi.advanceTimersByTimeAsync(50);
    expect(bridge.textCalls).toHaveLength(0);
  });

  it('setForceFullRefresh() makes the next scheduled flush re-send unchanged text', async () => {
    const flush = makeFlush();
    await flush.flushNow();
    flush.setForceFullRefresh();
    flush.schedule();
    await vi.advanceTimersByTimeAsync(20);
    expect(bridge.textCalls).toHaveLength(2);
    expect(bridge.textCalls[1]?.content).toBe(bridge.textCalls[0]?.content);
  });

  it('setForceFullRefresh() applies to one flush only', async () => {
    const flush = makeFlush();
    await flush.flushNow();
    flush.setForceFullRefresh();
    await flush.flushNow();
    expect(bridge.textCalls).toHaveLength(2); // forced: the same text went out again
    await flush.flushNow();
    expect(bridge.textCalls).toHaveLength(2); // back to skipping unchanged text
  });
});
