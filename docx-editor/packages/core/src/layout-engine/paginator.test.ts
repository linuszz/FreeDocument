/*
 * Copyright (c) 2026 Casual Office. All rights reserved.
 */

import { describe, expect, test } from 'bun:test';

import { createPaginator } from './paginator';
import type { ParagraphFragment } from './types';

function makeParagraphFragment(id: number): ParagraphFragment {
  return {
    kind: 'paragraph',
    blockId: id,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    fromLine: 0,
    toLine: 1,
  };
}

describe('Paginator oversized fragment handling', () => {
  test('places oversized fragment on current empty page', () => {
    const paginator = createPaginator({
      pageSize: { w: 200, h: 200 },
      margins: { top: 20, right: 20, bottom: 20, left: 20 },
    });

    const fragment = makeParagraphFragment(1);
    paginator.addFragment(fragment, 300);

    expect(paginator.pages.length).toBe(1);
    expect(fragment.y).toBe(20);
    expect(paginator.getCurrentState().cursorY).toBe(320);
  });

  test('moves oversized fragment to next page when current page already has content', () => {
    const paginator = createPaginator({
      pageSize: { w: 200, h: 200 },
      margins: { top: 20, right: 20, bottom: 20, left: 20 },
    });

    paginator.addFragment(makeParagraphFragment(1), 40);

    const oversized = makeParagraphFragment(2);
    paginator.addFragment(oversized, 300);

    expect(paginator.pages.length).toBe(2);
    expect(oversized.y).toBe(20);
    expect(oversized.x).toBe(20);
    expect(paginator.pages[1].fragments.length).toBe(1);
  });
});

/**
 * Word collapses the gap between paragraphs when a page/column break lands in
 * it: the previous paragraph's space-after becomes bottom-of-page whitespace and
 * never pushes the next block onto a fresh page.
 *
 * template-618 (WPS PDF, 4 pages): a 2-line body paragraph (39pt) fits the
 * remaining 41.5pt on its own but not together with the previous paragraph's
 * 6pt after. Word keeps both lines; we pushed them to page 2, lost the same gap
 * before every page break and rendered the document one page long (5 vs 4).
 */
describe('Paginator spacing collapse at page breaks', () => {
  const geometry = {
    pageSize: { w: 200, h: 110 },
    margins: { top: 10, right: 10, bottom: 10, left: 10 },
  };

  test('space-after does not push the next block onto a new page', () => {
    const paginator = createPaginator(geometry);
    // Fill 70 of the 90pt column, leaving 20pt.
    paginator.addFragment(makeParagraphFragment(1), 70, 0, 6);
    expect(paginator.pages.length).toBe(1);

    // 18pt block: fits once the 6pt gap is collapsed, not with it (24 > 20).
    const next = makeParagraphFragment(2);
    paginator.addFragment(next, 18, 0, 0);

    expect(paginator.pages.length).toBe(1);
    // Placed immediately after the previous fragment (no gap, no new page).
    expect(next.y).toBe(80);
  });

  test('a real overflow still breaks and drops the gap on the new page', () => {
    const paginator = createPaginator(geometry);
    paginator.addFragment(makeParagraphFragment(1), 70, 0, 6);

    const next = makeParagraphFragment(2);
    paginator.addFragment(next, 40, 0, 0);

    expect(paginator.pages.length).toBe(2);
    // New page: no leftover space-after above the fragment.
    expect(next.y).toBe(10);
  });
});
