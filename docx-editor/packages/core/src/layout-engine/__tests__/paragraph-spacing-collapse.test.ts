/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { describe, expect, test } from 'bun:test';
import { layoutDocument } from '../index';
import type { ParagraphBlock, ParagraphMeasure } from '../types';

function para(id: number, before: number, after: number): ParagraphBlock {
  return {
    kind: 'paragraph',
    id,
    pmStart: id * 10,
    pmEnd: id * 10 + 5,
    runs: [{ kind: 'text', text: 'text', pmStart: id * 10 + 1, pmEnd: id * 10 + 5 }],
    attrs: {
      spacing: {
        before: before || undefined,
        after: after || undefined,
        line: 20,
        lineUnit: 'px',
        lineRule: 'exact',
      },
    },
  };
}

const measure = (height: number): ParagraphMeasure => ({
  kind: 'paragraph',
  lines: [
    {
      fromRun: 0,
      fromChar: 0,
      toRun: 0,
      toChar: 4,
      width: 40,
      ascent: 14,
      descent: 4,
      lineHeight: height,
    },
  ],
  totalHeight: height,
});

describe('HTML auto paragraph spacing collapse', () => {
  test('collapses adjacent before/after to the larger side when enabled', () => {
    // heights are lineHeight 20; spacing values here are pixels (see attrs).
    const blocks = [para(1, 0, 13), para(2, 5, 0), para(3, 20, 0)];
    const measures = [measure(20), measure(20), measure(20)];
    const options = {
      pageSize: { w: 400, h: 600 },
      margins: { top: 20, right: 20, bottom: 20, left: 20 },
      pageGap: 20,
      collapseParagraphSpacing: true,
    };
    const layout = layoutDocument(blocks, measures, options);
    const frags = layout.pages[0]!.fragments;
    // Block 0 at y=20; gap before block 1 = max(13,5)=13 -> y=20+20+13 = 53.
    expect(frags[0]!.y).toBe(20);
    expect(frags[1]!.y).toBe(53);
    // Block 1 after=0 + block 2 before=20 -> gap=20 (no double sum since block1 after now 0).
    expect(frags[2]!.y).toBe(53 + 20 + 20);
  });

  test('keeps default sum behavior when option is not set', () => {
    const blocks = [para(1, 0, 13), para(2, 5, 0)];
    const layout = layoutDocument(blocks, [measure(20), measure(20)], {
      pageSize: { w: 400, h: 600 },
      margins: { top: 20, right: 20, bottom: 20, left: 20 },
      pageGap: 20,
    });
    const frags = layout.pages[0]!.fragments;
    // Sum: 13 + 5 = 18 -> y = 20 + 20 + 18 = 58.
    expect(frags[1]!.y).toBe(58);
  });
});
