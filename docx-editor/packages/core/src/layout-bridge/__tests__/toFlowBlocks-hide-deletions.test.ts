/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { describe, expect, test } from 'bun:test';
import { schema } from '../../prosemirror/schema';
import { toFlowBlocks } from '../toFlowBlocks';

describe('toFlowBlocks hideTrackedDeletions', () => {
  test('excludes deleted runs from layout flow only when enabled and keeps PM content intact', () => {
    const deletionMark = schema.marks.deletion.create({
      revisionId: 7,
      author: 'Reviewer',
      date: '2026-01-01',
    });
    const insertionMark = schema.marks.insertion.create({
      revisionId: 8,
      author: 'Reviewer',
      date: '2026-01-01',
    });
    const pmDoc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('before '),
        schema.text('deleted ', [deletionMark]),
        schema.text('inserted', [insertionMark]),
        schema.text(' after'),
      ]),
    ]);

    const markup = toFlowBlocks(pmDoc, { hideTrackedDeletions: false });
    const markupTexts =
      markup[0]!.kind === 'paragraph'
        ? markup[0]!.runs.filter((r) => r.kind === 'text').map((r) => r.text)
        : [];
    expect(markupTexts.join('')).toContain('deleted');
    expect(markupTexts.join('')).toContain('inserted');

    const finalBlocks = toFlowBlocks(pmDoc, { hideTrackedDeletions: true });
    const finalTexts =
      finalBlocks[0]!.kind === 'paragraph'
        ? finalBlocks[0]!.runs.filter((r) => r.kind === 'text').map((r) => r.text)
        : [];
    expect(finalTexts.join('')).toBe('before inserted after');
    expect(finalTexts.join('')).not.toContain('deleted');

    // ProseMirror document itself still has the tracked deletion for save/undo.
    expect(pmDoc.textContent).toContain('deleted');
  });
});
