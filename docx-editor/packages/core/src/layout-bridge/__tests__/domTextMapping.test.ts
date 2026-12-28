/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Regression: `applyCompressedPunctuation` splits a painted run span into
 * several descendant text nodes + inner `<span>`s. Click/caret/selection DOM
 * mapping must treat the span's descendant text as one logical run; reading
 * only `span.firstChild` clamped clicks to the first fragment (template-361:
 * caret could not move past the first few chars of a compressed line).
 */

import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  clickToPositionDom,
  createRunRange,
  getRunTextLength,
  getRunTextSegments,
  resolveRunTextPoint,
} from '../index';

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

function fragmentedSpan(): HTMLElement {
  const span = document.createElement('span');
  span.className = 'layout-run layout-run-text';
  span.dataset.pmStart = '10';
  span.dataset.pmEnd = '17';
  // Model applyCompressedPunctuation output: "abc" + <span>，</span> + "def".
  span.appendChild(document.createTextNode('abc'));
  const mark = document.createElement('span');
  mark.textContent = '，';
  span.appendChild(mark);
  span.appendChild(document.createTextNode('def'));
  return span;
}

describe('domTextMapping across fragmented run spans', () => {
  test('counts and resolves logical offsets across child text nodes', () => {
    const span = fragmentedSpan();
    expect(getRunTextLength(span)).toBe(7);
    expect(getRunTextSegments(span).map((s) => ({ start: s.start, length: s.length }))).toEqual([
      { start: 0, length: 3 },
      { start: 3, length: 1 },
      { start: 4, length: 3 },
    ]);

    const firstText = span.childNodes[0] as Text;
    const squeezedText = span.childNodes[1]!.firstChild as Text;
    const lastText = span.childNodes[2] as Text;
    expect(resolveRunTextPoint(span, 0)).toEqual({ node: firstText, offset: 0 });
    // Boundary between "abc" and the compressed-punctuation span resolves to
    // the start of the inner span's text node.
    expect(resolveRunTextPoint(span, 3)).toEqual({ node: squeezedText, offset: 0 });
    expect(resolveRunTextPoint(span, 5)).toEqual({ node: lastText, offset: 1 });
    expect(resolveRunTextPoint(span, 7)).toEqual({ node: lastText, offset: 3 });

    expect(createRunRange(span, 1, 5)?.toString()).toBe('bc，d');
  });

  test('clickToPositionDom maps clicks past the first text-node fragment', () => {
    const pages = document.createElement('div');
    const page = document.createElement('div');
    page.className = 'layout-page';
    const paragraph = document.createElement('div');
    paragraph.className = 'layout-paragraph';
    paragraph.dataset.pmStart = '9';
    paragraph.dataset.pmEnd = '18';
    const line = document.createElement('div');
    line.className = 'layout-line';
    const span = fragmentedSpan();
    line.appendChild(span);
    paragraph.appendChild(line);
    page.appendChild(paragraph);
    pages.appendChild(page);
    document.body.appendChild(pages);

    // happy-dom has no layout geometry / elementsFromPoint; stub both.
    const originalElementsFromPoint = (document as unknown as { elementsFromPoint?: unknown })
      .elementsFromPoint;
    const originalRect = Range.prototype.getBoundingClientRect;
    const charWidth = 10;
    const spanLeft = 100;
    const offsetOf = (node: Node, offset: number): number => {
      const segments = getRunTextSegments(span);
      for (const segment of segments) {
        if (segment.node === node) return segment.start + offset;
      }
      return 0;
    };
    (
      document as unknown as { elementsFromPoint: (x: number, y: number) => Element[] }
    ).elementsFromPoint = () => [span, page];
    Range.prototype.getBoundingClientRect = function (this: Range) {
      const logical = offsetOf(this.startContainer, this.startOffset);
      const left = spanLeft + logical * charWidth;
      return {
        x: left,
        y: 200,
        left,
        top: 200,
        right: left,
        bottom: 216,
        width: 0,
        height: 16,
        toJSON: () => ({}),
      } as DOMRect;
    };

    try {
      // Click at logical offset 5 ("def" second char): beyond the 3-char
      // firstChild text node. Old code clamped this to pmStart + 3.
      const pos = clickToPositionDom(pages, spanLeft + 5 * charWidth + 2, 208, 1);
      expect(pos).toBe(15);
    } finally {
      Range.prototype.getBoundingClientRect = originalRect;
      if (originalElementsFromPoint === undefined) {
        delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
      } else {
        (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint =
          originalElementsFromPoint;
      }
      pages.remove();
    }
  });
});
