/**
 * Page Composer — translates GameState into Even Hub SDK container configs.
 * 2-column layout: text on left, board on right (split into 2 image containers).
 * The board's position depends on state.boardAlignment (and the View Log screen). Its containers
 * never depend on boardSize or showBoardMarkers, so changing those needs no page rebuild; they only
 * change what boardimage.ts draws inside.
 */

import {
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerProperty,
  ImageContainerProperty,
} from '@evenrealities/even_hub_sdk';
import type { GameState } from '../state/contracts';
import { getCombinedDisplayText } from '../state/selectors';
import { DISPLAY_WIDTH, DISPLAY_HEIGHT } from '../state/constants';

// Master toggle for the invisible gesture-capture container. When true, an invisible
// full-screen text container (isEventCapture:1) sits behind everything and receives all
// touch/scroll gestures, so the firmware never re-anchors/scrolls the VISIBLE menu text as
// you swipe. Kept as a one-line flag so image-loading can be A/B isolated against it without
// touching the rest of the layout: flip to false → single visible capture container (the
// original known-good layout, image IDs 2/3/4).
const USE_INPUT_CAPTURE_CONTAINER = true;

// Container IDs. Draw order follows ascending containerID (lower = drawn first = behind), so the
// INPUT capture container takes the lowest ID to render behind the visible HUD/board. When the
// capture container is disabled the visible text reclaims ID 1 and images fall back to 2/3/4.
const CONTAINER_ID_INPUT = 1;
const CONTAINER_ID_TEXT = USE_INPUT_CAPTURE_CONTAINER ? 2 : 1;
const CONTAINER_ID_IMAGE_TOP = USE_INPUT_CAPTURE_CONTAINER ? 3 : 2;
const CONTAINER_ID_IMAGE_BOTTOM = USE_INPUT_CAPTURE_CONTAINER ? 4 : 3;
const CONTAINER_ID_BRAND = USE_INPUT_CAPTURE_CONTAINER ? 5 : 4;

const CONTAINER_NAME_TEXT = 'chess-hud';
const CONTAINER_NAME_IMAGE_TOP = 'board-top';
const CONTAINER_NAME_IMAGE_BOTTOM = 'board-bot';
const CONTAINER_NAME_BRAND = 'brand';
const CONTAINER_NAME_INPUT = 'input';

// The brand container is repurposed as the captured-pieces strip directly above the
// board, centered over it, occupying the 44px gap above the board. It also shows the
// CHECK!/CHECKMATE! banner in place of the strip.
const BRAND_WIDTH = 200;
const BRAND_HEIGHT = 40;

// Size of the board's two stacked images, the same for every board. They meet between two ranks; the
// bottom one is taller to make room for the file letters. The SDK allows image containers of
// 20–288 × 20–144.
const IMAGE_WIDTH = 224;
const IMAGE_TOP_HEIGHT = 112;
const IMAGE_BOTTOM_HEIGHT = 116;

/** Top of the board images. */
const BOARD_TOP_Y = 44;

/** Centers the 200px strip over the board. */
const STRIP_OFFSET_X = (IMAGE_WIDTH - BRAND_WIDTH) / 2;

/** Top of the HUD text in the gameplay layout (the strip sits above the board, not the text). */
const TEXT_Y = 8;

// Gap between text container right edge and board left edge
const TEXT_BOARD_GAP = 8;

export interface BoardLayout {
  boardX: number;
  boardTopY: number;
  /** Left edge of the captured-pieces strip above the board. */
  stripX: number;
  textWidth: number;
}

/**
 * Compute the board/text layout for the current state.
 * When center alignment + viewLog, board shifts right so the full text width is available.
 */
export function getBoardLayout(state: GameState): BoardLayout {
  const isCenter = state.boardAlignment === 'center';
  // When viewing the move log in center alignment, temporarily shift to right so full text width is available.
  const useRight = !isCenter || state.phase === 'viewLog';

  // Minimum boardX ensures text area is wide enough for HUD arrows (220px + 8px gap = 228).
  const MIN_CENTER_BOARD_X = 228;

  let boardX: number;
  if (useRight) {
    boardX = DISPLAY_WIDTH - IMAGE_WIDTH;
  } else {
    boardX = Math.max(MIN_CENTER_BOARD_X, Math.floor((DISPLAY_WIDTH - IMAGE_WIDTH) / 2));
  }

  const textWidth = boardX - TEXT_BOARD_GAP;

  return { boardX, boardTopY: BOARD_TOP_Y, stripX: boardX + STRIP_OFFSET_X, textWidth };
}

// ---------------------------------------------------------------------------

// The visible HUD/board containers only capture events when the dedicated INPUT container is off.
const VISIBLE_EVENT_CAPTURE = USE_INPUT_CAPTURE_CONTAINER ? 0 : 1;

/**
 * Invisible full-screen gesture-capture container. Full display size (not a small box) so the
 * firmware never renders a scroll indicator on it; content is a single space so nothing shows.
 * Its lowest containerID draws it behind the visible HUD/board. All visible containers set
 * isEventCapture:0 so their gestures fall through to this one — the firmware then never re-anchors
 * the visible menu text on swipe.
 */
function buildInputCaptureContainer(): TextContainerProperty {
  return new TextContainerProperty({
    xPosition: 0,
    yPosition: 0,
    width: DISPLAY_WIDTH,
    height: DISPLAY_HEIGHT,
    borderWidth: 0,
    borderColor: 0,
    paddingLength: 0,
    containerID: CONTAINER_ID_INPUT,
    containerName: CONTAINER_NAME_INPUT,
    content: ' ',
    isEventCapture: 1,
  });
}

/**
 * Startup layout with text + optional brand only (full-width text, no board image slots).
 * Used for text-first BLE bring-up; `upgradeToFullLayout` later calls `composePageForState`.
 */
function buildTextOnlyContainers(state: GameState): ContainerSet {
  const startupTextY = BRAND_HEIGHT + 20 + 4;
  const textWidth = DISPLAY_WIDTH;

  const textObjects: TextContainerProperty[] = [];
  if (USE_INPUT_CAPTURE_CONTAINER) textObjects.push(buildInputCaptureContainer());
  textObjects.push(
    new TextContainerProperty({
      xPosition: 0,
      yPosition: startupTextY,
      width: textWidth,
      height: DISPLAY_HEIGHT - startupTextY,
      containerID: CONTAINER_ID_TEXT,
      containerName: CONTAINER_NAME_TEXT,
      content: getCombinedDisplayText(state),
      isEventCapture: VISIBLE_EVENT_CAPTURE,
    }),
  );

  const imageObjects: ImageContainerProperty[] = [];
  const brandX = Math.floor((textWidth - BRAND_WIDTH) / 2);
  if (brandX >= 0) {
    imageObjects.push(
      new ImageContainerProperty({
        xPosition: brandX,
        yPosition: 20,
        width: BRAND_WIDTH,
        height: BRAND_HEIGHT,
        containerID: CONTAINER_ID_BRAND,
        containerName: CONTAINER_NAME_BRAND,
      }),
    );
  }

  return { totalNum: textObjects.length + imageObjects.length, textObjects, imageObjects };
}

export function composeTextOnlyStartupPage(state: GameState): CreateStartUpPageContainer {
  const containers = buildTextOnlyContainers(state);
  return new CreateStartUpPageContainer({
    containerTotalNum: containers.totalNum,
    textObject: containers.textObjects,
    imageObject: containers.imageObjects,
  });
}

export function composeStartupPage(state: GameState): CreateStartUpPageContainer {
  const containers = buildContainers(state);
  return new CreateStartUpPageContainer({
    containerTotalNum: containers.totalNum,
    textObject: containers.textObjects,
    imageObject: containers.imageObjects,
  });
}

export function composePageForState(state: GameState): RebuildPageContainer {
  const containers = buildContainers(state);
  return new RebuildPageContainer({
    containerTotalNum: containers.totalNum,
    textObject: containers.textObjects,
    imageObject: containers.imageObjects,
  });
}

interface ContainerSet {
  totalNum: number;
  textObjects: TextContainerProperty[];
  imageObjects: ImageContainerProperty[];
}

function buildContainers(state: GameState): ContainerSet {
  const { boardX, boardTopY, stripX, textWidth } = getBoardLayout(state);

  const textObjects: TextContainerProperty[] = [];
  const imageObjects: ImageContainerProperty[] = [];

  if (USE_INPUT_CAPTURE_CONTAINER) textObjects.push(buildInputCaptureContainer());
  textObjects.push(
    new TextContainerProperty({
      xPosition: 0,
      yPosition: TEXT_Y,
      width: textWidth,
      height: DISPLAY_HEIGHT - TEXT_Y,
      containerID: CONTAINER_ID_TEXT,
      containerName: CONTAINER_NAME_TEXT,
      content: getCombinedDisplayText(state),
      isEventCapture: VISIBLE_EVENT_CAPTURE,
    }),
  );

  imageObjects.push(
    new ImageContainerProperty({
      xPosition: boardX,
      yPosition: boardTopY,
      width: IMAGE_WIDTH,
      height: IMAGE_TOP_HEIGHT,
      containerID: CONTAINER_ID_IMAGE_TOP,
      containerName: CONTAINER_NAME_IMAGE_TOP,
    }),
  );

  imageObjects.push(
    new ImageContainerProperty({
      xPosition: boardX,
      yPosition: boardTopY + IMAGE_TOP_HEIGHT,
      width: IMAGE_WIDTH,
      height: IMAGE_BOTTOM_HEIGHT,
      containerID: CONTAINER_ID_IMAGE_BOTTOM,
      containerName: CONTAINER_NAME_IMAGE_BOTTOM,
    }),
  );

  // Brand container, repurposed as the captured-pieces strip directly above the board:
  // centered over it, filling the gap between the top of the display and the board.
  // Renders the captured silhouettes (or the CHECK!/CHECKMATE! banner). Only placed when
  // the gap can fit it.
  if (boardTopY >= BRAND_HEIGHT + 2) {
    imageObjects.push(
      new ImageContainerProperty({
        xPosition: stripX,
        yPosition: boardTopY - BRAND_HEIGHT,
        width: BRAND_WIDTH,
        height: BRAND_HEIGHT,
        containerID: CONTAINER_ID_BRAND,
        containerName: CONTAINER_NAME_BRAND,
      }),
    );
  }

  const totalNum = textObjects.length + imageObjects.length;
  return { totalNum, textObjects, imageObjects };
}

export {
  CONTAINER_ID_TEXT,
  CONTAINER_NAME_TEXT,
  CONTAINER_ID_IMAGE_TOP,
  CONTAINER_ID_IMAGE_BOTTOM,
  CONTAINER_ID_BRAND,
  CONTAINER_NAME_IMAGE_TOP,
  CONTAINER_NAME_IMAGE_BOTTOM,
  CONTAINER_NAME_BRAND,
  IMAGE_WIDTH,
  IMAGE_TOP_HEIGHT,
  IMAGE_BOTTOM_HEIGHT,
  BRAND_WIDTH,
  BRAND_HEIGHT,
  TEXT_Y,
};
