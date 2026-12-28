/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Floating tables with `w:tblpPr/@w:vertAnchor="text"` anchor to the paragraph
 * that FOLLOWS the table (Word/WPS semantics). Deferring the table until that
 * paragraph is laid out keeps a signature table at the end of the document
 * instead of pinning it to `marginTop + tblpY` on the current page where it
 * overlapped body text (template-383).
 */
import { describe, expect, test } from 'bun:test';
import { layoutDocument } from '../index';
import type {
  FlowBlock,
  Measure,
  LayoutOptions,
  ParagraphBlock,
  ParagraphMeasure,
  ParagraphFragment,
  TableBlock,
  TableMeasure,
  TableFragment,
  PageMargins,
} from '../types';

const PAGE = { w: 816, h: 1056 };
const MARGINS: PageMargins = { top: 96, right: 96, bottom: 96, left: 96 };
const LH = 24;

function para(id: number, nLines: number): { block: ParagraphBlock; measure: ParagraphMeasure } {
  const lines = Array.from({ length: nLines }, () => ({
    fromRun: 0,
    fromChar: 0,
    toRun: 0,
    toChar: 1,
    width: 100,
    ascent: LH * 0.8,
    descent: LH * 0.2,
    lineHeight: LH,
  }));
  return {
    block: {
      kind: 'paragraph',
      id,
      runs: [{ kind: 'text', text: 'x', pmStart: id, pmEnd: id + 1 }],
      attrs: {},
      pmStart: id,
      pmEnd: id + 1,
    },
    measure: { kind: 'paragraph', lines, totalHeight: nLines * LH },
  };
}

function floatingTable(id: number, tblpY: number): { block: TableBlock; measure: TableMeasure } {
  const block: TableBlock = {
    kind: 'table',
    id,
    rows: [{ id: 0, cells: [], height: 100 }],
    floating: { horzAnchor: 'page', vertAnchor: 'text', tblpX: 100, tblpY },
  };
  const measure: TableMeasure = {
    kind: 'table',
    rows: [{ cells: [], height: 100 }],
    columnWidths: [300],
    totalWidth: 300,
    totalHeight: 100,
  };
  return { block, measure };
}

function layout(blocks: FlowBlock[], measures: Measure[]) {
  const opts: LayoutOptions = { pageSize: PAGE, margins: MARGINS, pageGap: 20 };
  return layoutDocument(blocks, measures, opts);
}

function floatingTablesOf(layout: ReturnType<typeof layoutDocument>) {
  const out: Array<{ page: number; y: number }> = [];
  layout.pages.forEach((pg, page) => {
    for (const f of pg.fragments) {
      if (f.kind === 'table' && (f as TableFragment).isFloating) out.push({ page, y: f.y });
    }
  });
  return out;
}

describe('floating table vertAnchor=text', () => {
  test('anchors to the following paragraph top, not the preceding cursor', () => {
    const p0 = para(0, 1); // y = 96
    const table = floatingTable(1, 60); // anchor paragraph is at y = 120
    const anchor = para(2, 1);
    const layoutResult = layout(
      [p0.block, table.block, anchor.block],
      [p0.measure, table.measure, anchor.measure]
    );

    const anchorFrag = layoutResult.pages[0].fragments.find(
      (f) => f.kind === 'paragraph' && f.blockId === 2
    ) as ParagraphFragment;
    expect(anchorFrag.y).toBe(120); // immediately after the 1-line paragraph 0
    expect(floatingTablesOf(layoutResult)).toEqual([{ page: 0, y: 180 }]);
  });

  test('lands on the following paragraph page when the table appears at a page end', () => {
    // 36 lines exactly fill page 0; the anchor paragraph starts page 1.
    const filler = para(0, 36);
    const table = floatingTable(1, 60);
    const anchor = para(2, 1);
    const layoutResult = layout(
      [filler.block, table.block, anchor.block],
      [filler.measure, table.measure, anchor.measure]
    );

    const anchorFrag = layoutResult.pages[1].fragments.find(
      (f) => f.kind === 'paragraph' && f.blockId === 2
    ) as ParagraphFragment;
    expect(anchorFrag.y).toBe(96);
    // Not on page 0 where the table block was encountered.
    expect(floatingTablesOf(layoutResult)).toEqual([{ page: 1, y: 156 }]);
  });
});
