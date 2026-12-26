/**
 * lifecycle.ts — owns foreground/background, exit-dialog, wearing, and visibility signals.
 *
 * CRITICAL: shutDownPageContainer(1)'s SDK event polarity is INVERTED vs a real background.
 * After an exit request the SDK fires:
 *   - FOREGROUND_ENTER (sys=4) when the dialog APPEARS (~100ms later). Leave the page untouched:
 *     rebuilding it here is what used to blank the board (see onExitDialogShown).
 *   - FOREGROUND_EXIT  (sys=5) when the user taps "No" (dialog cancelled — KEEP RUNNING).
 *   - SYSTEM_EXIT      (sys=7) when the user taps "Yes" (confirmed exit — clean up).
 * So a FOREGROUND_EXIT right after an exit request means "cancelled, keep running" — NOT
 * "backgrounded". Treating it as a background (suspend timers, recovery churn) is what froze the
 * board after "No" (in earlier versions; see the exit note in app.ts). The bridge arms
 * `exitDialogPending` synchronously in requestSystemExit(); we branch on it here.
 *
 * Outside the exit-dialog window the events have normal meaning (sys=4 resume, sys=5 background).
 *
 * The firmware also emits DUPLICATE events for one physical transition (~50–100ms apart), so all
 * sys events are deduped by (type, time) before any state-changing decision.
 *
 * Browser visibilitychange/pagehide/pageshow are deliberately NOT used: the SDK's sys events
 * (4/5/6/7) are the authoritative foreground/background/exit signal on G2. The browser events fire
 * at unpredictable times in iOS WKWebView, and racing them against this state machine caused the
 * exit-dialog freeze (in earlier versions).
 */

import type { Store } from '../state/store';
import type { EvenHubBridge } from '../evenhub/bridge';
import type { FlushController } from './flush';
import type { BrandingController } from './branding';
import type { BulletTimerController } from './bullet-timer';
import type { AutosaveController } from './autosave';
import { DeviceConnectType, OsEventTypeList, type EvenHubEvent } from '@evenrealities/even_hub_sdk';
import { debugLog } from '../debug/logger';

const SYS_EVENT_DEDUP_MS = 600;

export interface LifecycleDeps {
  bridge: EvenHubBridge;
  store: Store;
  flush: FlushController;
  branding: BrandingController;
  bulletTimer: BulletTimerController;
  autosave: AutosaveController;
}

export interface LifecycleController {
  /** Forwarded from the SDK's `onEvenHubEvent`; handles only the sysEvent lifecycle types. */
  onHubEvent(event: EvenHubEvent): void;
  /** Forwarded from the SDK's `onDeviceStatusChanged`. */
  onDeviceStatusChanged(status: DeviceStatusUpdate): void;
}

export interface DeviceStatusUpdate {
  isWearing?: boolean;
  isInCase?: boolean;
  connectType?: string;
  isCharging?: boolean;
  batteryLevel?: number;
}

const FOREGROUND_ENTER = OsEventTypeList.FOREGROUND_ENTER_EVENT;
const FOREGROUND_EXIT = OsEventTypeList.FOREGROUND_EXIT_EVENT;
const ABNORMAL_EXIT = (OsEventTypeList as unknown as { ABNORMAL_EXIT_EVENT?: number }).ABNORMAL_EXIT_EVENT ?? 6;
const SYSTEM_EXIT = (OsEventTypeList as unknown as { SYSTEM_EXIT_EVENT?: number }).SYSTEM_EXIT_EVENT ?? 7;

export function createLifecycle(deps: LifecycleDeps): LifecycleController {
  let isHidden = false;
  // Set when a FOREGROUND_ENTER arrives while we already believe we're showing — i.e. an overlay
  // (e.g. the glasses' system menu) appeared on top of the app. The
  // paired FOREGROUND_EXIT then means the overlay dismissed, NOT a genuine background. See the
  // overlay-disambiguation note in onHubEvent's normal-lifecycle branch.
  let overlayActive = false;
  // True while an overlay paused a running bullet clock — so its dismissal knows to
  // resume it, and a not-yet-started clock is never started by opening/closing the menu.
  let overlayPausedBullet = false;
  // True while a genuine background paused a running bullet clock, so the return resumes it
  // without charging the time away (same policy as the overlay path).
  let hiddenPausedBullet = false;

  // Last reported worn/connected state. Used only to notice a change to worn or to connected,
  // which forces a full redraw (see onDeviceStatusChanged).
  let lastWearing = true;
  let lastConnected = true;
  // False until the first status that is not the SDK's startup default (see onDeviceStatusChanged).
  let sawRealStatus = false;

  // Firmware emits duplicate sys events ~50–100ms apart for one physical transition. Dedupe
  // identical consecutive sys events within 600ms before any state-changing decision.
  let lastSysType = -1;
  let lastSysAt = 0;

  /** Forget overlay/background pause bookkeeping once the app has shut down. */
  function resetPauseTracking(): void {
    overlayActive = false;
    overlayPausedBullet = false;
    hiddenPausedBullet = false;
  }

  /** Pause a running bullet clock; returns true if this call paused it. */
  function pauseRunningBullet(): boolean {
    const st = deps.store.getState();
    if (st.mode !== 'bullet' || !st.timerActive) return false;
    deps.store.dispatch({ type: 'BULLET_PAUSE' });
    return true;
  }

  // --- Genuine background / foreground (no exit dialog pending) ---

  function onHide(reason: string): void {
    if (isHidden) {
      debugLog('lifecycle hide ignored (already hidden)', { reason }, 'LCY');
      return;
    }
    isHidden = true;
    debugLog('lifecycle hide', { reason }, 'LCY');
    hiddenPausedBullet = pauseRunningBullet();
    deps.bulletTimer.suspend();
    deps.autosave.flushNow();
  }

  function onShow(reason: string): void {
    if (!isHidden) {
      debugLog('lifecycle show ignored (already showing)', { reason }, 'LCY');
      return;
    }
    isHidden = false;
    debugLog('lifecycle show', { reason }, 'LCY');
    if (hiddenPausedBullet) {
      hiddenPausedBullet = false;
      deps.store.dispatch({ type: 'BULLET_RESUME' });
    }
    deps.bulletTimer.resume();
    deps.flush.setForceFullRefresh();
    deps.branding.forceNextRefresh();
    void deps.flush.flushNow({ force: true });
    deps.branding.syncNow();
  }

  // --- Exit-dialog handling (inverted polarity) ---

  // The exit dialog (the menu's Exit item → shutDownPageContainer(1)) is ENABLED for ER submission.
  // CRITICAL: while it is on screen we must do NOTHING to the page/images — mirror the firmware
  // long-press exit, which the app doesn't touch and which leaves the board intact. The earlier
  // "rebuild the page on sys=4" step is what DECOMPOSED the board: rebuildPageContainer swaps the
  // image containers to empty placeholders, and on this exit path the refills come back
  // `sendFailed`, leaving a blank/broken board after "No". Not rebuilding keeps the firmware's
  // last-rendered frame on screen. (An earlier WebView-reload recovery was also removed: the host
  // keeps the BLE session across reload, so it didn't help and added a ~2s blank.)

  /** sys=4 while exit dialog pending: the dialog appeared. Leave the page ALONE (see note above). */
  function onExitDialogShown(): void {
    debugLog('exit-dialog shown (sys=4) — leaving page untouched (host shows its own frame)', {}, 'LCY');
  }

  /**
   * sys=5 while exit dialog pending: user tapped "No". Keep running, and do NOTHING to the page or
   * images — the firmware retains the last board frame (mirrors the working long-press exit).
   *
   * Earlier versions lost the image channel here (shutDownPageContainer(1) tore it down for the
   * native session); checked on real glasses on 2026-12-26 it works, and the board keeps updating.
   * The page is still left alone while the dialog is up, because the host shows its own frame, and
   * we don't rebuild, reinit or reload it afterwards: a rebuild re-decomposes the board (empty
   * containers + refills), and a WebView reload triggered a spurious sys=7 that exits the app.
   * So we just clear the flag and schedule a gentle, diff-gated flush (unchanged board → no image
   * sends), leaving the retained frame visible. See the exit-affordance note in app.ts for context.
   */
  function onExitDialogCancelled(): void {
    debugLog('exit-dialog cancelled (sys=5) — app stays alive, page left intact (flush scheduled)', {}, 'LCY');
    deps.bridge.clearExitDialog();
    deps.flush.schedule();
    deps.branding.schedule();
  }

  function doSystemExitCleanup(reason: string): void {
    debugLog('lifecycle system-exit cleanup', { reason }, 'LCY');
    deps.bridge.clearExitDialog();
    deps.flush.cancel();
    deps.branding.cancel();
    deps.bulletTimer.suspend();
    deps.autosave.flushNow();
    void (async () => {
      try {
        await deps.bridge.shutdown();
      } catch (err) {
        console.error('[lifecycle] bridge.shutdown error', err);
      }
      resetPauseTracking();
    })();
  }

  function doAbnormalExitCleanup(): void {
    debugLog('lifecycle abnormal-exit cleanup', {}, 'LCY');
    deps.bridge.clearExitDialog();
    deps.bridge.clearPending();
    deps.bulletTimer.suspend();
    deps.autosave.flushNow();
  }

  function onHubEvent(event: EvenHubEvent): void {
    const sysEvent = event.sysEvent;
    if (!sysEvent) return;
    // Protobuf strips zero values: CLICK_EVENT (0) arrives as undefined. We only care about
    // lifecycle types (4/5/6/7), all non-zero, so `?? 0` then a membership check is safe.
    const eventType = sysEvent.eventType ?? 0;
    if (
      eventType !== FOREGROUND_ENTER &&
      eventType !== FOREGROUND_EXIT &&
      eventType !== ABNORMAL_EXIT &&
      eventType !== SYSTEM_EXIT
    ) {
      return;
    }

    // Dedupe duplicate firmware echoes (one physical transition → 2 events ~50–100ms apart).
    const now = Date.now();
    if (eventType === lastSysType && now - lastSysAt < SYS_EVENT_DEDUP_MS) {
      debugLog('lifecycle dup sys event ignored', { eventType }, 'LCY');
      return;
    }
    lastSysType = eventType;
    lastSysAt = now;

    // --- Exit-dialog path: inverted polarity ---
    if (deps.bridge.isExitDialogPending()) {
      if (eventType === FOREGROUND_ENTER) {
        onExitDialogShown();
        return;
      }
      if (eventType === FOREGROUND_EXIT) {
        onExitDialogCancelled();
        return;
      }
      if (eventType === SYSTEM_EXIT) {
        doSystemExitCleanup('exit-dialog-confirmed');
        return;
      }
      if (eventType === ABNORMAL_EXIT) {
        doAbnormalExitCleanup();
        return;
      }
      return;
    }

    // --- Normal lifecycle ---
    // Overlay disambiguation: a system overlay (e.g. the glasses' system menu) — like the exit
    // dialog — surfaces as FOREGROUND_ENTER (appeared) then FOREGROUND_EXIT (dismissed), the
    // INVERSE order of a genuine background (FOREGROUND_EXIT to leave, FOREGROUND_ENTER to return).
    // We tell them apart by isHidden at ENTER time: a FOREGROUND_ENTER received while we already
    // believe we're showing means an overlay appeared, so the paired FOREGROUND_EXIT is that overlay
    // dismissing — NOT a real background. Treating that EXIT as a background would suspend the
    // bullet timer and latch the app "hidden" every time the user closed the overlay.
    if (eventType === FOREGROUND_ENTER) {
      if (!isHidden) {
        overlayActive = true;
        // Pause the bullet clock while the overlay is up, as the app's own menu does (handleOpenMenu). Only when it's actually running, so we can decide
        // on dismiss whether to resume (and never start a not-yet-started clock).
        overlayPausedBullet = pauseRunningBullet();
        debugLog('overlay appeared (foreground-enter while showing) — pausing bullet clock if running', { paused: overlayPausedBullet }, 'LCY');
        return;
      }
      overlayActive = false;
      onShow('foreground-enter');
      return;
    }
    if (eventType === FOREGROUND_EXIT) {
      if (overlayActive) {
        overlayActive = false;
        // Resume the bullet clock the overlay paused. The reducer no-ops unless we're back in a game
        // phase.
        if (overlayPausedBullet) {
          deps.store.dispatch({ type: 'BULLET_RESUME' });
          overlayPausedBullet = false;
        }
        debugLog('overlay dismissed (foreground-exit) — not a background', {}, 'LCY');
        return;
      }
      onHide('foreground-exit');
      return;
    }
    if (eventType === ABNORMAL_EXIT) {
      doAbnormalExitCleanup();
      return;
    }
    if (eventType === SYSTEM_EXIT) {
      doSystemExitCleanup('system-exit');
      return;
    }
  }

  /**
   * Device status may only TRIGGER a redraw, never stop one. It is not reliable enough to decide
   * that nobody is looking: the SDK's DeviceStatus.fromJson reports a left-out isWearing as false
   * (and a left-out connectType as 'none'), so one incomplete status looks like "not worn". When
   * flush.ts skipped drawing on that, the display froze while input still worked.
   *
   * What is sent while disconnected may be lost but is still remembered as sent (flush.ts text
   * cache, renderer diff), so the redraw waits for 'connected'; 'connecting' does not count.
   */
  function onDeviceStatusChanged(status: DeviceStatusUpdate): void {
    const wearing = status.isWearing !== false && status.isInCase !== true;
    const connected = status.connectType === DeviceConnectType.Connected;

    // The SDK pushes one default/uninitialized DeviceStatus at startup with everything zeroed
    // (connectType none/disconnected, batteryLevel 0) even though the device is connected —
    // getDeviceInfo() returns a real battery moments earlier. Treat not connected + no battery as
    // "no information" until the first real status. This does not protect drawing; it only avoids
    // a pointless full redraw when that first status arrives and would look like a reconnect.
    // Later in the session the same values are taken as a disconnect, so the reconnect redraws.
    const battery = status.batteryLevel ?? 0;
    if (!sawRealStatus && !connected && battery <= 0) {
      debugLog('device-status ignored (startup default: not connected + no battery)', {
        isWearing: status.isWearing ?? null,
        connectType: status.connectType ?? null,
      }, 'DEV');
      return;
    }
    sawRealStatus = true;

    debugLog('device-status', {
      wearing,
      connected,
      // As the SDK reported them, so a copied log shows what `wearing`/`connected` came from.
      isWearing: status.isWearing ?? null,
      connectType: status.connectType ?? null,
      battery: status.batteryLevel ?? null,
      isCharging: status.isCharging ?? null,
      isInCase: status.isInCase ?? null,
    }, 'DEV');

    const becameWorn = wearing && !lastWearing;
    const becameConnected = connected && !lastConnected;
    lastWearing = wearing;
    lastConnected = connected;

    if (becameWorn || becameConnected) {
      deps.flush.setForceFullRefresh();
      deps.branding.forceNextRefresh();
      deps.flush.schedule();
      deps.branding.schedule();
    }
  }

  return { onHubEvent, onDeviceStatusChanged };
}
