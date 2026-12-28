/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * DOM text mapping for painted run spans.
 *
 * A painted run span normally contains a single text node, but some paint
 * paths split it into multiple nodes / inner elements — most notably
 * `applyCompressedPunctuation`, which wraps squeezed punctuation chars in
 * child `<span>`s (and hyperlinks wrap text in `<a>`). Mapping helper
 * functions that only look at `span.firstChild` then clamp clicks, carets and
 * selection rects to the first fragment.
 *
 * These helpers treat the span's descendant text nodes as one logical string
 * starting at `data-pm-start`, so DOM position <-> ProseMirror mapping stays
 * correct regardless of how the run was split for rendering.
 */

export interface RunTextSegment {
  node: Text;
  /** Logical character offset of this text node within the run span. */
  start: number;
  length: number;
}

function collectTextSegments(
  node: Node,
  segments: RunTextSegment[],
  cursor: { offset: number }
): void {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) {
      const text = child as Text;
      if (text.length > 0) {
        segments.push({ node: text, start: cursor.offset, length: text.length });
        cursor.offset += text.length;
      }
    } else if (child.nodeType === 1) {
      collectTextSegments(child, segments, cursor);
    }
  }
}

/** Descendant text nodes of a run span in DOM order, with logical offsets. */
export function getRunTextSegments(span: HTMLElement): RunTextSegment[] {
  const segments: RunTextSegment[] = [];
  collectTextSegments(span, segments, { offset: 0 });
  return segments;
}

/** Logical text length of a painted run span (sum of descendant text nodes). */
export function getRunTextLength(span: HTMLElement): number {
  const segments = getRunTextSegments(span);
  const last = segments[segments.length - 1];
  return last ? last.start + last.length : 0;
}

/**
 * Resolve a logical character offset within a run span to a Text node and
 * local offset. Boundaries between sibling text nodes resolve to the start of
 * the following node, matching where the caret/range belongs after margins on
 * inner elements.
 */
export function resolveRunTextPoint(
  span: HTMLElement,
  charOffset: number
): { node: Text; offset: number } | null {
  const segments = getRunTextSegments(span);
  if (segments.length === 0) return null;

  const total = segments[segments.length - 1]!.start + segments[segments.length - 1]!.length;
  const clamped = Math.max(0, Math.min(total, Math.trunc(charOffset)));

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const end = segment.start + segment.length;
    if (clamped < end) {
      return { node: segment.node, offset: clamped - segment.start };
    }
    if (clamped === end) {
      const next = segments[i + 1];
      if (next) return { node: next.node, offset: 0 };
      return { node: segment.node, offset: segment.length };
    }
  }

  const last = segments[segments.length - 1]!;
  return { node: last.node, offset: last.length };
}

/** Create a DOM Range spanning logical character offsets `[start, end]` in a run span. */
export function createRunRange(
  span: HTMLElement,
  startOffset: number,
  endOffset: number
): Range | null {
  const ownerDoc = span.ownerDocument;
  if (!ownerDoc) return null;
  const start = resolveRunTextPoint(span, startOffset);
  const end = resolveRunTextPoint(span, endOffset);
  if (!start || !end) return null;

  try {
    const range = ownerDoc.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range;
  } catch {
    return null;
  }
}

/** Bounding rect for a caret boundary at a logical character offset in a run span. */
export function getRunCharRect(span: HTMLElement, charOffset: number): DOMRect | null {
  const range = createRunRange(span, charOffset, charOffset);
  if (!range) return null;
  return range.getBoundingClientRect();
}
