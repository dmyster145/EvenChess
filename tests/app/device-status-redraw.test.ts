/**
 * Regression tests for the frozen display fixed in 2.1.4: a device status that said "not worn" or
 * "not connected" stopped all drawing while input still changed the state. Now everything is sent
 * regardless, so what got lost while disconnected must go out again after the reconnect.
 *
 * lifecycle.ts, flush.ts, the store and the renderer are the real ones, and each status goes
 * through the SDK's own DeviceStatus.fromJson, which fills in left-out fields (isWearing → false).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DeviceStatus } from '@evenrealities/even_hub_sdk';
import { createStore } from '../../src/state/store';
import { buildInitialState } from '../../src/state/contracts';
import { getCombinedDisplayText } from '../../src/state/selectors';
import { ChessService } from '../../src/chess/chessservice';
import { BoardRenderer } from '../../src/render/boardimage';
import { createFlush } from '../../src/app/flush';
import { createLifecycle } from '../../src/app/lifecycle';
import type { BulletTimerController } from '../../src/app/bullet-timer';
import type { AutosaveController } from '../../src/app/autosave';
import type { EvenHubBridge } from '../../src/evenhub/bridge';

describe('drawing after a device status', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The real modules wired as in app.ts, after the opening screen was drawn. */
  async function start() {
    const chess = new ChessService();
    const store = createStore(buildInitialState(chess));
    const renderer = new BoardRenderer({ largeGrid: false });
    const texts: string[] = [];
    const bridge = {
      updateText: (_id: number, _name: string, content: string) => { texts.push(content); },
      updateImage: () => {},
    } as unknown as EvenHubBridge;
    const flush = createFlush({
      bridge,
      store,
      chess,
      getRenderer: () => renderer,
      imageContainersActive: () => true,
    });
    const lifecycle = createLifecycle({
      bridge,
      store,
      flush,
      branding: { schedule() {}, syncNow() {}, forceNextRefresh() {}, cancel() {} },
      // Device status never reaches these two.
      bulletTimer: {} as BulletTimerController,
      autosave: {} as AutosaveController,
    });
    store.subscribe(() => flush.schedule());
    flush.schedule();
    await vi.advanceTimersByTimeAsync(50);

    async function status(json: Record<string, unknown>): Promise<void> {
      lifecycle.onDeviceStatusChanged(DeviceStatus.fromJson({ sn: 'G2', ...json }));
      await vi.advanceTimersByTimeAsync(50);
    }
    async function doubleTap(): Promise<void> {
      store.dispatch({ type: 'DOUBLE_TAP' });
      await vi.advanceTimersByTimeAsync(50);
    }
    return { store, texts, status, doubleTap };
  }

  it.each<[string, Record<string, unknown>]>([
    ['not worn', { connectType: 'connected', isWearing: false, batteryLevel: 60 }],
    ['isWearing left out', { connectType: 'connected', batteryLevel: 60 }],
    ['in the case', { connectType: 'connected', isWearing: true, isInCase: true, batteryLevel: 60 }],
    ['disconnected', { connectType: 'disconnected', isWearing: true, batteryLevel: 60 }],
  ])('%s: a double-tap still draws the menu', async (_name, json) => {
    const { store, texts, status, doubleTap } = await start();
    await status(json);
    expect(texts).toHaveLength(1); // the opening screen only

    await doubleTap();
    expect(store.getState().phase).toBe('menu');
    expect(texts).toHaveLength(2);
    expect(texts[1]).toBe(getCombinedDisplayText(store.getState(), { boardReady: true }));
  });

  it('text that changed while disconnected goes out again once connected, not while connecting', async () => {
    const { store, texts, status, doubleTap } = await start();
    await status({ connectType: 'connected', isWearing: true, batteryLevel: 60 });
    await status({ connectType: 'disconnected', isWearing: true }); // battery left out → 0
    await doubleTap();
    const menu = getCombinedDisplayText(store.getState(), { boardReady: true });
    expect(texts.slice(1)).toEqual([menu]); // sent into a dead link

    await status({ connectType: 'connecting', isWearing: true, batteryLevel: 60 });
    expect(texts.slice(1)).toEqual([menu]);
    await status({ connectType: 'connected', isWearing: true, batteryLevel: 60 });
    expect(texts.slice(1)).toEqual([menu, menu]);
  });
});
