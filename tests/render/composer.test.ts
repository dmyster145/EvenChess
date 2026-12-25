import { describe, it, expect } from 'vitest';
import {
  validateEvenHubPageContainer,
  type ImageContainerProperty,
  type TextContainerProperty,
} from '@evenrealities/even_hub_sdk';
import {
  composeStartupPage,
  composeTextOnlyStartupPage,
  composePageForState,
  CONTAINER_ID_TEXT,
  CONTAINER_ID_IMAGE_TOP,
  CONTAINER_ID_IMAGE_BOTTOM,
  CONTAINER_ID_BRAND,
  BRAND_HEIGHT,
} from '../../src/render/composer';
import { buildInitialState, type GameState } from '../../src/state/contracts';
import { ChessService } from '../../src/chess/chessservice';

describe('render/composer — page containers', () => {
  const state = buildInitialState(new ChessService());

  const pages = {
    'text-only startup': composeTextOnlyStartupPage(state),
    'full startup': composeStartupPage(state),
    rebuild: composePageForState(state),
  };

  for (const [name, page] of Object.entries(pages)) {
    it(`${name} passes SDK validation`, () => {
      expect(validateEvenHubPageContainer(page).valid).toBe(true);
    });

    it(`${name} registers no native OS menu (the menu is opened by double-tap)`, () => {
      expect(page.menuObject).toBeUndefined();
    });
  }
});

type Box = { x: number; y: number; width: number; height: number };
const box = (c: ImageContainerProperty | TextContainerProperty): Box =>
  ({ x: c.xPosition!, y: c.yPosition!, width: c.width!, height: c.height! });
const hudText = (page: { textObject?: TextContainerProperty[] }) =>
  page.textObject!.find((c) => c.containerID === CONTAINER_ID_TEXT)!;

describe('render/composer — container placement', () => {
  /** Every visible container by ID. The input container covers the whole screen on purpose. */
  function boxes(overrides: Partial<GameState>): Record<number, Box> {
    const page = composePageForState({ ...buildInitialState(new ChessService()), ...overrides });
    expect(validateEvenHubPageContainer(page).valid).toBe(true);
    return Object.fromEntries([hudText(page), ...page.imageObject!].map((c) => [c.containerID!, box(c)]));
  }

  const atRight = {
    [CONTAINER_ID_TEXT]: { x: 0, y: 8, width: 344, height: 280 },
    [CONTAINER_ID_IMAGE_TOP]: { x: 352, y: 44, width: 224, height: 112 },
    [CONTAINER_ID_IMAGE_BOTTOM]: { x: 352, y: 156, width: 224, height: 112 },
    [CONTAINER_ID_BRAND]: { x: 364, y: 4, width: 200, height: 40 },
  };
  // Centred would be x=176, but the HUD needs 220px of text, so the board starts at x=228.
  const atCenter = {
    [CONTAINER_ID_TEXT]: { x: 0, y: 8, width: 220, height: 280 },
    [CONTAINER_ID_IMAGE_TOP]: { x: 228, y: 44, width: 224, height: 112 },
    [CONTAINER_ID_IMAGE_BOTTOM]: { x: 228, y: 156, width: 224, height: 112 },
    [CONTAINER_ID_BRAND]: { x: 240, y: 4, width: 200, height: 40 },
  };

  const boards = [['small', true], ['small', false], ['large', true], ['large', false]] as const;
  for (const [boardSize, showBoardMarkers] of boards) {
    it.each([
      ['right', 'idle', atRight],
      ['right', 'viewLog', atRight],
      ['center', 'idle', atCenter],
      // The move log needs the full text width, so the board moves to the right edge.
      ['center', 'viewLog', atRight],
    ] as const)(`${boardSize} board, markers ${showBoardMarkers}, %s alignment in %s`, (boardAlignment, phase, expected) => {
      expect(boxes({ boardSize, showBoardMarkers, boardAlignment, phase })).toEqual(expected);
    });
  }

  it.each(['right', 'center'] as const)('%s alignment: everything is on screen, within the SDK\'s image limits, and nothing overlaps', (boardAlignment) => {
    const { [CONTAINER_ID_TEXT]: text, ...images } = boxes({ boardAlignment });
    expect(Object.keys(images)).toHaveLength(3);
    for (const { width, height } of Object.values(images)) {
      expect(width >= 20 && width <= 288 && height >= 20 && height <= 144, `${width}x${height}`).toBe(true);
    }
    const all = [text!, ...Object.values(images)];
    const offScreen = all.filter((a) => a.x < 0 || a.y < 0 || a.x + a.width > 576 || a.y + a.height > 288);
    const overlapping = all.flatMap((a, i) => all.slice(i + 1).filter((b) =>
      a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height));
    expect({ offScreen, overlapping }).toEqual({ offScreen: [], overlapping: [] });
  });

  it('gives every image a higher container ID than every text container, so images draw in front', () => {
    const page = composePageForState(buildInitialState(new ChessService()));
    const textIds = page.textObject!.map((c) => c.containerID!);
    const imageIds = page.imageObject!.map((c) => c.containerID!);
    expect(Math.min(...imageIds)).toBeGreaterThan(Math.max(...textIds));
  });

  it('text-only startup centres the brand strip at the top, above full-width text', () => {
    const page = composeTextOnlyStartupPage(buildInitialState(new ChessService()));
    expect(page.imageObject!.map(box)).toEqual([{ x: 188, y: 20, width: 200, height: BRAND_HEIGHT }]);
    expect(box(hudText(page))).toEqual({ x: 0, y: 64, width: 576, height: 224 });
  });
});
