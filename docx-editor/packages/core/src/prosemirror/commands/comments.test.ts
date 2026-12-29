/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { describe, expect, test } from 'bun:test';
import { Schema } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import {
  addCommentReplacingOverlaps,
  collectOverlappingCommentIds,
  findNextChange,
  findPreviousChange,
} from './comments';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*', group: 'block' },
    text: { group: 'inline' },
  },
  marks: {
    insertion: {},
    deletion: {},
  },
});

function stateWithTwoChanges(): EditorState {
  const doc = schema.node('doc', null, [
    schema.node('paragraph', null, [
      schema.text('a'),
      schema.text('INS1', [schema.marks.insertion.create()]),
      schema.text('b'),
      schema.text('INS2', [schema.marks.insertion.create()]),
    ]),
  ]);
  return EditorState.create({ doc, selection: TextSelection.create(doc, 1) });
}

describe('tracked change navigation', () => {
  test('next advances from selection.to instead of sticking on current change', () => {
    const state = stateWithTwoChanges();

    const first = findNextChange(state, state.selection.to);
    expect(first).toMatchObject({ from: 2, to: 6, type: 'insertion' });

    // Selecting the first change [2, 6]: searching from selection.from would
    // return it again, while searching from selection.to reaches the second.
    const selected = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, first!.from, first!.to))
    );
    expect(findNextChange(selected, selected.selection.from)).toMatchObject({
      from: 2,
      to: 6,
    });
    expect(findNextChange(selected, selected.selection.to)).toMatchObject({
      from: 7,
      to: 11,
      type: 'insertion',
    });
  });

  test('previous moves from the selected change back to the earlier change', () => {
    const state = stateWithTwoChanges();
    const second = findNextChange(state, 7)!;
    const selected = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, second.from, second.to))
    );

    expect(findPreviousChange(selected, selected.selection.from)).toMatchObject({
      from: 2,
      to: 6,
      type: 'insertion',
    });
  });
});

const commentSchema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*', group: 'block' },
    text: { group: 'inline' },
    commentAnchor: {
      inline: true,
      group: 'inline',
      atom: true,
      selectable: false,
      attrs: { kind: { default: 'start' }, id: { default: 0 } },
    },
  },
  marks: {
    comment: {
      attrs: { commentId: { default: 0 } },
      inclusive: false,
    },
  },
});

describe('addCommentReplacingOverlaps', () => {
  test('replaces an existing comment range with a single new mark', () => {
    const oldMark = commentSchema.marks.comment.create({ commentId: 1 });
    const doc = commentSchema.node('doc', null, [
      commentSchema.node('paragraph', null, [
        commentSchema.node('commentAnchor', { kind: 'start', id: 1 }),
        commentSchema.text('hello', [oldMark]),
        commentSchema.node('commentAnchor', { kind: 'end', id: 1 }),
      ]),
    ]);
    const state = EditorState.create({ doc });
    const paraSize = doc.firstChild!.nodeSize;
    const result = addCommentReplacingOverlaps(state, 0, paraSize, 10);
    expect(result).not.toBeNull();
    expect(result!.replacedIds).toEqual(new Set([1]));

    const next = state.apply(result!.tr);
    const para = next.doc.firstChild!;
    expect(para.textContent).toBe('hello');
    // Old start/end anchors are gone; only the text node remains.
    expect(para.childCount).toBe(1);
    const marks = para.firstChild!.marks;
    expect(marks.map((m) => m.attrs.commentId)).toEqual([10]);
  });

  test('adds a mark when no comment overlaps the range', () => {
    const doc = commentSchema.node('doc', null, [
      commentSchema.node('paragraph', null, [commentSchema.text('plain')]),
    ]);
    const state = EditorState.create({ doc });
    const result = addCommentReplacingOverlaps(state, 0, doc.firstChild!.nodeSize, 5);
    expect(result).not.toBeNull();
    expect(result!.replacedIds.size).toBe(0);
    const next = state.apply(result!.tr);
    expect(next.doc.firstChild!.firstChild!.marks.map((m) => m.attrs.commentId)).toEqual([5]);
  });

  test('replaces a comment already overwritten by a pending mark via extraReplacedIds', () => {
    const oldMark = commentSchema.marks.comment.create({ commentId: 1 });
    const pendingMark = commentSchema.marks.comment.create({ commentId: -1 });
    const doc = commentSchema.node('doc', null, [
      commentSchema.node('paragraph', null, [
        commentSchema.node('commentAnchor', { kind: 'start', id: 1 }),
        commentSchema.text('hello', [oldMark]),
        commentSchema.node('commentAnchor', { kind: 'end', id: 1 }),
      ]),
    ]);
    const state = EditorState.create({ doc });
    const beforePending = collectOverlappingCommentIds(state, 0, doc.firstChild!.nodeSize);
    expect(beforePending).toEqual(new Set([1]));

    // Simulate starting the manual add-comment flow: the pending mark replaces
    // the old comment mark on the selection (old anchors remain).
    const pendingState = state.apply(state.tr.addMark(2, 7, pendingMark));
    const result = addCommentReplacingOverlaps(
      pendingState,
      0,
      pendingState.doc.firstChild!.nodeSize,
      10,
      -1,
      [...beforePending]
    );
    expect(result).not.toBeNull();
    expect(result!.replacedIds).toEqual(new Set([1]));
    const next = pendingState.apply(result!.tr);
    const para = next.doc.firstChild!;
    expect(para.childCount).toBe(1);
    expect(para.firstChild!.marks.map((m) => m.attrs.commentId)).toEqual([10]);
  });
});
