/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { measureParagraph } from '../measureParagraph';
import { resetCanvasContext } from '../measureContainer';
import type { ParagraphBlock } from '../../../layout-engine/types';

beforeAll(() => {
  GlobalRegistrator.register();
  const fakeCtx = {
    font: '',
    measureText: (s: string) => ({
      width: s.length * 8,
      actualBoundingBoxAscent: 12,
      actualBoundingBoxDescent: 4,
    }),
  };
  // @ts-expect-error deterministic 8px-per-character metrics
  HTMLCanvasElement.prototype.getContext = () => fakeCtx;
  resetCanvasContext();
});

afterAll(() => {
  resetCanvasContext();
  GlobalRegistrator.unregister();
});

describe('list marker occupies first-line width', () => {
  test('first line text width excludes marker + default tab slot', () => {
    const text = '一'.repeat(50);
    const block: ParagraphBlock = {
      kind: 'paragraph',
      id: 0,
      runs: [{ kind: 'text', text, pmStart: 1, pmEnd: 1 + text.length }],
      attrs: {
        defaultFontSize: 12,
        defaultFontFamily: 'SimSun',
        defaultTabStop: 420, // 28px default tab interval
        listMarker: '第一条',
        indent: { left: 28, hanging: 28 },
      },
      pmStart: 0,
      pmEnd: text.length + 1,
    } as ParagraphBlock;

    const measure = measureParagraph(block, 300);
    // Text starts at the default tab stop (28px), leaving 272px = 34 chars.
    expect(measure.lines[0]!.toChar).toBe(34);
  });
});
