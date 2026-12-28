/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { describe, expect, test } from 'bun:test';
import { Schema } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { findNextChange, findPreviousChange } from './comments';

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
