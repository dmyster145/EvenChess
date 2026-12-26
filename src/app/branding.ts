/**
 * branding.ts — owns the brand image (top of display) and its sync to game state.
 *
 * Replaces the v1 `pendingBrandingMode`/`lastQueuedBrandingMode`/`forceNextBrandingRefresh`/
 * `trySyncBrandingMode` machinery. The latest-wins bridge handles ordering and coalescing — this
 * module just decides which branding image (normal/check/checkmate, at the height that suits the
 * current board) reflects the current state and submits it. No fire-and-forget races with the
 * board; both go through the same per-container latest-wins slot.
 */

import type { Store } from '../state/store';
import type { GameState } from '../state/contracts';
import type { EvenHubBridge } from '../evenhub/bridge';
import { renderCapturedBrandingImage, renderCheckBrandingImage, renderCheckmateBrandingImage, STRIP_DROP } from '../render/branding';
import { boardGridFor } from '../render/boardimage';
import { CONTAINER_ID_BRAND, CONTAINER_NAME_BRAND } from '../render/composer';
import { getCapturedCounts, CAPTURED_ORDER } from '../state/selectors';

export type BrandingMode = 'normal' | 'check' | 'checkmate';

const SCHEDULE_DEBOUNCE_MS = 50;

export interface BrandingDeps {
  bridge: EvenHubBridge;
  store: Store;
  imageContainersActive: () => boolean;
}

export interface BrandingController {
  /** Schedule a debounced sync. Idempotent. */
  schedule(): void;
  /**
   * Sync immediately without waiting for debounce. Used on layout upgrade, reinit, and a change of
   * the board's grid, where it also replaces a picture for the old board still waiting in the bridge.
   */
  syncNow(): void;
  /** Force the next sync to send even if the desired mode matches the cache. Used after layout change. */
  forceNextRefresh(): void;
  /** Cancel any pending sync. Used at shutdown. */
  cancel(): void;
}

export function createBranding(deps: BrandingDeps): BrandingController {
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSentKey: string | null = null;
  let force = false;

  function schedule(): void {
    if (pendingTimer !== null) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      sync();
    }, SCHEDULE_DEBOUNCE_MS);
  }

  function syncNow(): void {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    sync();
  }

  function forceNextRefresh(): void {
    force = true;
  }

  function cancel(): void {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  }

  function sync(): void {
    if (!deps.imageContainersActive()) return;
    const state = deps.store.getState();
    const mode = desiredBrandingMode(state);
    // Each board has its content at another height, so the drop is part of every key.
    const drop = STRIP_DROP[boardGridFor(state)];

    if (mode === 'checkmate') {
      send(`checkmate:${drop}`, renderCheckmateBrandingImage(drop));
      return;
    }
    if (mode === 'check') {
      send(`check:${drop}`, renderCheckBrandingImage(drop));
      return;
    }
    // Normal: the strip shows captured pieces, so the cache key includes the material.
    const { white, black } = getCapturedCounts(state);
    const sig = capturedSignature(black, white);
    send(`normal:${drop}:${sig}`, renderCapturedBrandingImage(black, white, sig, drop));
  }

  function send(key: string, payload: ReturnType<typeof renderCheckBrandingImage>): void {
    const shouldSend = force || key !== lastSentKey;
    force = false;
    if (!shouldSend) return;
    lastSentKey = key;
    deps.bridge.updateImage(CONTAINER_ID_BRAND, CONTAINER_NAME_BRAND, payload);
  }

  return { schedule, syncNow, forceNextRefresh, cancel };
}

function capturedSignature(black: Record<string, number>, white: Record<string, number>): string {
  const b = CAPTURED_ORDER.map((t) => black[t] ?? 0).join('');
  const w = CAPTURED_ORDER.map((t) => white[t] ?? 0).join('');
  return `${b}|${w}`;
}

function desiredBrandingMode(state: GameState): BrandingMode {
  if (state.gameOver?.toLowerCase() === 'checkmate') return 'checkmate';
  if (state.inCheck) return 'check';
  return 'normal';
}
