/*
 * Copyright (c) 2026 Casual Office. All rights reserved.
 */

/**
 * `w:characterSpacingControl = "compressPunctuation"` (`characterSpacingControl`
 * in settings.xml): full-width CJK punctuation may give up part of its advance
 * when a line is about to wrap or an end-of-line punctuation mark may hang past
 * the right margin (`w:overflowPunct`).
 *
 * Pinned from template-234's rent clause: "该房屋每年租金为人民币 … 元（大写：
 * … 万 … 仟 … 佰 … 元整）。" fits one line in WPS only when "（", "：" and "）"
 * are squeezed and the final "。" hangs slightly past the margin.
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
  // @ts-expect-error — deterministic 8px-per-character metrics.
  HTMLCanvasElement.prototype.getContext = () => fakeCtx;
  resetCanvasContext();
});

afterAll(() => {
  resetCanvasContext();
  GlobalRegistrator.unregister();
});

function paragraph(text: string, compressPunctuation = true): ParagraphBlock {
  return {
    kind: 'paragraph',
    id: 0,
    runs: [{ kind: 'text', text, pmStart: 1, pmEnd: 1 + text.length }],
    attrs: {
      defaultFontSize: 12,
      defaultFontFamily: 'Calibri',
      ...(compressPunctuation ? { compressPunctuation: true } : {}),
    },
    pmStart: 0,
    pmEnd: text.length + 1,
  } as ParagraphBlock;
}

describe('compressPunctuation', () => {
  test('squeezes an opening bracket so one more character fits', () => {
    // 11 chars * 8px = 88px against an 85px column: the opening "（" at index 8
    // can give up half its 8px advance (4px), covering the 2.5px overflow
    // beyond the 0.5px width tolerance.
    const text = '一二三四五六七八（九十';
    const measure = measureParagraph(paragraph(text, true), 85);

    expect(measure.lines.length).toBe(1);
    const line = measure.lines[0];
    expect(line.toChar).toBe(text.length);
    expect(line.width).toBeLessThanOrEqual(85 + 0.5 + 0.01);
    expect(line.compressed).toEqual([{ run: 0, char: 8, squeeze: 2.5 }]);
  });

  test('does not squeeze when the document disables it', () => {
    const text = '一二三四五六七八（九十';
    const measure = measureParagraph(paragraph(text, false), 85);

    expect(measure.lines.length).toBe(2);
    expect(measure.lines[0].compressed).toBeUndefined();
    expect(measure.lines[0].toChar).toBe(10);
  });

  test('a lone comma only gives up a small trim, not half its advance', () => {
    // Same 3px deficit, but the lone "，" budget is 0.15 * 8 = 1.2px -> it
    // cannot drag the next character onto the line.
    const text = '一二三四五六七八，九十';
    const measure = measureParagraph(paragraph(text, true), 85);

    expect(measure.lines.length).toBe(2);
    expect(measure.lines[0].compressed).toBeUndefined();
  });

  test('closing punctuation next to another mark gives up half advance', () => {
    // "》。" is an adjacent pair; the closing "》" (non-opening) has a 4px
    // budget, covering the 3.5px overflow at an 84px column.
    const text = '一二三四五六七八》。九';
    const measure = measureParagraph(paragraph(text, true), 84);

    expect(measure.lines.length).toBe(1);
    const squeezed = measure.lines[0].compressed ?? [];
    expect(squeezed.reduce((s, c) => s + (c.squeeze ?? 0), 0)).toBeCloseTo(3.5, 5);
    expect(squeezed.some((c) => c.char === 8)).toBe(true);
  });

  test('a trailing period hangs past the margin instead of wrapping alone', () => {
    // 10 chars exactly fill 80px; the final "。" would start a line by itself,
    // so it hangs past the right margin (`w:overflowPunct`).
    const text = '一二三四五六七八九十。';
    const measure = measureParagraph(paragraph(text, true), 80);

    expect(measure.lines.length).toBe(1);
    expect(measure.lines[0].toChar).toBe(text.length);
    expect(measure.lines[0].width).toBeGreaterThan(80);
  });
});
