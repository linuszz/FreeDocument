/*
 * Copyright (c) 2026 Casual Office. All rights reserved.
 */

/**
 * Two measurement regressions that both showed up as "the paragraph wraps far
 * too early" on Chinese contracts (template-613):
 *
 * 1. A trailing run of spaces must hang past the margin instead of starting a
 *    new line. Contract fill-in blanks are exactly that shape
 *    ("出租方(以下简称甲方)：" + underlined spaces).
 * 2. An empty `fontFamily` must fall back to the default family. Building a
 *    canvas font string from `''` produces `"14px "`, which is invalid — the
 *    browser silently keeps the PREVIOUS font, so a 10.5pt body run was
 *    measured with the 18pt title's metrics (24.5px/char instead of 14.5px)
 *    and every line wrapped at ~60% of the column.
 */

import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { measureParagraph } from '../measureParagraph';
import { buildFontString, resetCanvasContext } from '../measureContainer';
import type { ParagraphBlock } from '../../../layout-engine/types';

/** `measureContainer.ts` keeps this private; mirrored here for the assertion. */
const DEFAULT_FONT_FAMILY = 'Calibri';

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
  // @ts-expect-error — deterministic metrics for the wrap assertions.
  HTMLCanvasElement.prototype.getContext = () => fakeCtx;
  resetCanvasContext();
});

afterAll(() => {
  resetCanvasContext();
  GlobalRegistrator.unregister();
});

function paragraph(text: string, fontFamily?: string): ParagraphBlock {
  return {
    kind: 'paragraph',
    id: 0,
    runs: [{ kind: 'text', text, pmStart: 1, pmEnd: 1 + text.length, fontFamily }],
    attrs: { defaultFontSize: 12, defaultFontFamily: fontFamily ?? DEFAULT_FONT_FAMILY },
    pmStart: 0,
    pmEnd: text.length + 1,
  } as ParagraphBlock;
}

describe('trailing spaces', () => {
  test('do not start a new line', () => {
    // "abc" + 20 spaces = 184px at 8px/char, against a 100px column.
    const measure = measureParagraph(paragraph('abc' + ' '.repeat(20)), 100);

    expect(measure.lines.length).toBe(1);
    expect(measure.totalHeight).toBe(measure.lines[0].lineHeight);
  });

  test('a paragraph of only spaces keeps its single line', () => {
    const measure = measureParagraph(paragraph(' '.repeat(30)), 100);

    expect(measure.lines.length).toBe(1);
  });

  test('a space run that overflows before a line break hangs instead of wrapping', () => {
    // template-395's 法定代表人/地址 field paragraph:
    //   "法定代表人：" + 48-space blank + 8 more spaces + <w:br/> + "地址：" + blank
    // Word hangs the 8 overflow spaces at the end of the line, so the break puts
    // 地址 on the very next line. Wrapping them produced a blank line before
    // every field — two per page — and an extra page in the exported PDF.
    const label = '法定代表人：';
    const block: ParagraphBlock = {
      kind: 'paragraph',
      id: 0,
      runs: [
        { kind: 'text', text: label, pmStart: 1, pmEnd: 1 + label.length },
        { kind: 'text', text: ' '.repeat(20), pmStart: 20, pmEnd: 40 },
        { kind: 'text', text: ' '.repeat(8), pmStart: 40, pmEnd: 48 },
        { kind: 'lineBreak', pmStart: 48, pmEnd: 49 },
        { kind: 'text', text: '地址：', pmStart: 49, pmEnd: 52 },
      ],
      attrs: { defaultFontSize: 12, defaultFontFamily: DEFAULT_FONT_FAMILY },
      pmStart: 0,
      pmEnd: 53,
    } as ParagraphBlock;

    // 7 chars * 8px = 56px of label, then 28 spaces = 224px against 200px.
    const measure = measureParagraph(block, 200);

    expect(measure.lines.length).toBe(2);
    // The overhanging spaces stay on the first line.
    expect(measure.lines[0].width).toBeGreaterThan(200);
  });
});

describe('CJK text split across runs', () => {
  test('a run boundary inside a CJK sentence does not force an early wrap', () => {
    // template-383: a commented clause is split into three runs by a comment
    // range ("…定价执行。" | "产品价格下跌…执行" | "。"). findWordBreaks only
    // splits on spaces, so each run is one "word" — the second run has to fill
    // the rest of the line, not jump to the next one. Before the fix the first
    // line stopped at the run boundary with ~150pt of the cell still free.
    const first = '一二三四五六七八九十';
    const second = '甲乙丙丁戊己庚辛壬癸';
    const block: ParagraphBlock = {
      kind: 'paragraph',
      id: 0,
      runs: [
        { kind: 'text', text: first, pmStart: 1, pmEnd: 1 + first.length },
        {
          kind: 'text',
          text: second,
          pmStart: 1 + first.length,
          pmEnd: 1 + first.length + second.length,
        },
      ],
      attrs: { defaultFontSize: 12, defaultFontFamily: DEFAULT_FONT_FAMILY },
      pmStart: 0,
      pmEnd: 1 + first.length + second.length,
    } as ParagraphBlock;

    // 140px column at 8px/char → 17 chars per line: 10 from run 1 + 7 from run 2.
    const measure = measureParagraph(block, 140);

    expect(measure.lines.length).toBe(2);
    expect(measure.lines[0].width).toBe(17 * 8);
    expect(measure.lines[1].width).toBe(3 * 8);
  });

  test('Latin words are still not split mid-word when they do not fit', () => {
    const cjk = '一二三四五六七八九十甲乙丙丁戊己庚辛'; // 18 chars = 144px
    const block: ParagraphBlock = {
      kind: 'paragraph',
      id: 0,
      runs: [
        { kind: 'text', text: cjk, pmStart: 1, pmEnd: 1 + cjk.length },
        { kind: 'text', text: 'hello', pmStart: 1 + cjk.length, pmEnd: 1 + cjk.length + 5 },
      ],
      attrs: { defaultFontSize: 12, defaultFontFamily: DEFAULT_FONT_FAMILY },
      pmStart: 0,
      pmEnd: 1 + cjk.length + 5,
    } as ParagraphBlock;

    // "hello" is 5 chars = 40px; 144 + 40 > 160 → the whole word moves to
    // line 2 rather than splitting inside "hello".
    const measure = measureParagraph(block, 160);

    expect(measure.lines.length).toBe(2);
    expect(measure.lines[0].width).toBe(144);
    expect(measure.lines[1].width).toBe(40);
  });
});

describe('line grid', () => {
  test('w:docGrid linePitch sets the base of auto line spacing', () => {
    const block = paragraph('文本');
    block.attrs = {
      ...block.attrs,
      spacing: { line: 400 / 240, lineUnit: 'multiplier', lineRule: 'auto' },
      docGridLinePitch: 312,
    };

    const measure = measureParagraph(block, 600);

    // 312 twips = 20.8px base; w:line=400 is 400/240 → 34.67px = 26pt, which is
    // exactly what Word/WPS render for template-395.docx (PDF line pitch 26.0pt).
    expect(Math.round(measure.lines[0].lineHeight * 100) / 100).toBe(34.67);
  });

  test('without a grid the font metric is used', () => {
    const block = paragraph('文本');
    block.attrs = {
      ...block.attrs,
      spacing: { line: 400 / 240, lineUnit: 'multiplier', lineRule: 'auto' },
    };

    const measure = measureParagraph(block, 600);

    expect(measure.lines[0].lineHeight).toBeLessThan(34);
  });
});

describe('buildFontString', () => {
  test('an empty family falls back instead of producing an invalid font', () => {
    const font = buildFontString({ fontFamily: '', fontSize: 10.5 });

    expect(font).not.toMatch(/\s$/); // "14px " would be invalid and ignored
    expect(font).toContain('px');
    expect(font.toLowerCase()).toContain(DEFAULT_FONT_FAMILY.toLowerCase());
  });

  test('an explicit family is kept', () => {
    const font = buildFontString({ fontFamily: 'SimSun', fontSize: 10.5 });

    expect(font.toLowerCase()).toContain('simsun');
  });
});
