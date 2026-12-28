/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { describe, test, expect } from 'bun:test';
import { layoutDocument } from '../index';
import type {
  ParagraphBlock,
  ParagraphMeasure,
  MeasuredLine,
  TableBlock,
  TableMeasure,
  TableFragment,
} from '../types';

function tallRowTable(cantSplit = false): {
  block: TableBlock;
  measure: TableMeasure;
} {
  const textBlock: ParagraphBlock = {
    kind: 'paragraph',
    id: 2,
    pmStart: 1,
    pmEnd: 22,
    runs: [{ kind: 'text', text: 'x'.repeat(20), pmStart: 1, pmEnd: 21 }],
    attrs: {},
  };
  const lines: MeasuredLine[] = Array.from({ length: 20 }, (_, i) => ({
    fromRun: 0,
    fromChar: i,
    toRun: 0,
    toChar: i + 1,
    width: 50,
    ascent: 16,
    descent: 4,
    lineHeight: 20,
  }));
  const paraMeasure: ParagraphMeasure = {
    kind: 'paragraph',
    lines,
    totalHeight: 400,
  };
  const block: TableBlock = {
    kind: 'table',
    id: 1,
    rows: [
      {
        id: 3,
        cantSplit,
        cells: [{ id: 4, blocks: [textBlock] }],
      },
    ],
    columnWidths: [400],
    pmStart: 0,
    pmEnd: 30,
  };
  const measure: TableMeasure = {
    kind: 'table',
    rows: [{ cells: [{ blocks: [paraMeasure], width: 400, height: 400 }], height: 400 }],
    columnWidths: [400],
    totalWidth: 400,
    totalHeight: 400,
  };
  return { block, measure };
}

const PAGE_OPTIONS = {
  pageSize: { w: 400, h: 400 },
  margins: { top: 50, right: 50, bottom: 50, left: 50 }, // 300px content height
  pageGap: 20,
};

describe('table row splitting across pages', () => {
  test('splits a tall row at a text-line boundary (no cantSplit)', () => {
    const { block, measure } = tallRowTable(false);
    const layout = layoutDocument([block], [measure], PAGE_OPTIONS);

    expect(layout.pages.length).toBe(2);
    const first = layout.pages[0]!.fragments[0] as TableFragment;
    const second = layout.pages[1]!.fragments[0] as TableFragment;

    expect(first.kind).toBe('table');
    expect(first.height).toBe(300); // 15 lines x 20px
    expect(first.rowSlices).toEqual([{ rowIndex: 0, startOffset: 0, endOffset: 300 }]);
    expect(first.continuesOnNext).toBe(true);

    expect(second.height).toBe(100); // remaining 5 lines
    expect(second.continuesFromPrev).toBe(true);
    expect(second.rowSlices).toEqual([{ rowIndex: 0, startOffset: 300, endOffset: 400 }]);
  });

  test('keeps a w:cantSplit row atomic on one page', () => {
    const { block, measure } = tallRowTable(true);
    const layout = layoutDocument([block], [measure], PAGE_OPTIONS);

    expect(layout.pages.length).toBe(1);
    const fragment = layout.pages[0]!.fragments[0] as TableFragment;
    expect(fragment.height).toBe(400);
    expect(fragment.rowSlices).toBeUndefined();
  });
});
