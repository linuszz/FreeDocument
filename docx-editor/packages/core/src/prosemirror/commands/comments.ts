/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Comment and Track Changes Commands
 *
 * PM commands for adding/removing comments and accepting/rejecting tracked changes.
 */

import type { Command, Transaction } from 'prosemirror-state';
import type { EditorState } from 'prosemirror-state';

/** Collect existing comment IDs marked or anchor-bounded inside `[from, to]`. */
export function collectOverlappingCommentIds(
  state: EditorState,
  from: number,
  to: number,
  ignoredIds: ReadonlySet<number> = new Set()
): Set<number> {
  const ids = new Set<number>();
  const commentType = state.schema.marks.comment;
  state.doc.nodesBetween(from, to, (node) => {
    if (node.type.name === 'commentAnchor') {
      const id = Number(node.attrs.id);
      if (Number.isFinite(id) && !ignoredIds.has(id)) ids.add(id);
    }
    if (!commentType) return;
    for (const mark of node.marks) {
      if (mark.type === commentType) {
        const id = Number(mark.attrs.commentId);
        if (Number.isFinite(id) && !ignoredIds.has(id)) ids.add(id);
      }
    }
  });
  return ids;
}

/**
 * Build a transaction that adds `commentId` over `[from, to]` and removes any
 * existing comments whose range overlaps that target range.
 *
 * ProseMirror comment marks are mutually exclusive, so `addMark` already drops
 * an older comment mark on the covered text. Without also removing the old
 * `commentAnchor` boundary nodes and definitions, the old comment would keep a
 * second overlapping range in OOXML (and reappear when the document reloads).
 * Replaced IDs are returned so the caller can delete their definitions/replies.
 * `extraReplacedIds` carries overlaps captured before a pending mark replaced
 * their marks (manual add-comment flow).
 */
export function addCommentReplacingOverlaps(
  state: EditorState,
  from: number,
  to: number,
  commentId: number,
  pendingCommentId = -1,
  extraReplacedIds: Iterable<number> = []
): { tr: Transaction; replacedIds: Set<number> } | null {
  const commentType = state.schema.marks.comment;
  if (!commentType) return null;

  const replacedIds = collectOverlappingCommentIds(
    state,
    from,
    to,
    new Set([pendingCommentId, commentId])
  );
  for (const extraId of extraReplacedIds) {
    if (Number.isFinite(extraId) && extraId !== pendingCommentId && extraId !== commentId) {
      replacedIds.add(extraId);
    }
  }

  const tr = state.tr;
  if (pendingCommentId !== commentId) {
    tr.removeMark(from, to, commentType.create({ commentId: pendingCommentId }));
  }
  for (const id of replacedIds) {
    tr.removeMark(0, state.doc.content.size, commentType.create({ commentId: id }));
  }
  tr.addMark(from, to, commentType.create({ commentId }));

  if (replacedIds.size > 0) {
    const anchorPositions: number[] = [];
    state.doc.descendants((node, pos) => {
      if (node.type.name === 'commentAnchor' && replacedIds.has(Number(node.attrs.id))) {
        anchorPositions.push(pos);
      }
    });
    // No size-changing steps ran before this point, so positions from the
    // original document are still valid; delete back-to-front.
    for (const pos of anchorPositions.sort((a, b) => b - a)) {
      tr.delete(pos, pos + 1);
    }
  }

  return { tr, replacedIds };
}

/**
 * Add a comment mark to the current selection, replacing overlapping old ones.
 */
export function addCommentMark(commentId: number): Command {
  return (state, dispatch) => {
    const { from, to, empty } = state.selection;
    if (empty) return false;

    if (!state.schema.marks.comment) return false;

    if (dispatch) {
      const result = addCommentReplacingOverlaps(state, from, to, commentId);
      if (!result) return false;
      dispatch(result.tr);
    }
    return true;
  };
}

/**
 * Remove a comment mark by ID from the entire document.
 */
export function removeCommentMark(commentId: number): Command {
  return (state, dispatch) => {
    const commentType = state.schema.marks.comment;
    if (!commentType) return false;

    if (dispatch) {
      const tr = state.tr;
      state.doc.descendants((node, pos) => {
        if (node.isText) {
          for (const mark of node.marks) {
            if (mark.type === commentType && mark.attrs.commentId === commentId) {
              tr.removeMark(pos, pos + node.nodeSize, mark);
            }
          }
        }
      });
      if (tr.steps.length > 0) {
        dispatch(tr);
      }
    }
    return true;
  };
}

/**
 * Resolve a tracked change: accept or reject.
 * - Accept: keep insertions (remove mark), delete deletions (remove text)
 * - Reject: keep deletions (remove mark), delete insertions (remove text)
 */
function resolveChange(from: number, to: number, mode: 'accept' | 'reject'): Command {
  return (state, dispatch) => {
    const insertionType = state.schema.marks.insertion;
    const deletionType = state.schema.marks.deletion;
    if (!insertionType && !deletionType) return false;

    // "keep" mark type: remove the mark but keep the text
    // "remove" mark type: remove both the mark and the text
    const keepType = mode === 'accept' ? insertionType : deletionType;
    const removeType = mode === 'accept' ? deletionType : insertionType;

    if (dispatch) {
      const tr = state.tr;
      const deleteRanges: Array<{ from: number; to: number }> = [];

      state.doc.nodesBetween(from, to, (node, pos) => {
        if (!node.isText) return;
        const nodeEnd = pos + node.nodeSize;
        const rangeFrom = Math.max(from, pos);
        const rangeTo = Math.min(to, nodeEnd);

        if (removeType && node.marks.some((m) => m.type === removeType)) {
          deleteRanges.push({ from: rangeFrom, to: rangeTo });
        }

        if (keepType && node.marks.some((m) => m.type === keepType)) {
          tr.removeMark(rangeFrom, rangeTo, keepType);
        }
      });

      for (const range of deleteRanges.reverse()) {
        tr.delete(range.from, range.to);
      }

      if (tr.steps.length > 0) {
        dispatch(tr);
      }
    }
    return true;
  };
}

/**
 * Accept a tracked change at the given range.
 * - Insertion: remove mark, keep text
 * - Deletion: remove mark AND text
 */
export function acceptChange(from: number, to: number): Command {
  return resolveChange(from, to, 'accept');
}

/**
 * Reject a tracked change at the given range.
 * - Insertion: remove mark AND text
 * - Deletion: remove mark, keep text
 */
export function rejectChange(from: number, to: number): Command {
  return resolveChange(from, to, 'reject');
}

/**
 * Accept all tracked changes in the document.
 */
export function acceptAllChanges(): Command {
  return (state, dispatch) => {
    return acceptChange(0, state.doc.content.size)(state, dispatch);
  };
}

/**
 * Reject all tracked changes in the document.
 */
export function rejectAllChanges(): Command {
  return (state, dispatch) => {
    return rejectChange(0, state.doc.content.size)(state, dispatch);
  };
}

interface ChangeRange {
  from: number;
  to: number;
  type: 'insertion' | 'deletion';
}

/**
 * Find the next tracked change after the given position.
 */
export function findNextChange(state: EditorState, startPos: number): ChangeRange | null {
  const insertionType = state.schema.marks.insertion;
  const deletionType = state.schema.marks.deletion;
  if (!insertionType && !deletionType) return null;

  let result: ChangeRange | null = null;

  state.doc.descendants((node, pos) => {
    if (result) return false;
    if (!node.isText) return;
    if (pos + node.nodeSize <= startPos) return;

    for (const mark of node.marks) {
      if (mark.type === insertionType || mark.type === deletionType) {
        result = {
          from: Math.max(pos, startPos),
          to: pos + node.nodeSize,
          type: mark.type === insertionType ? 'insertion' : 'deletion',
        };
        return false;
      }
    }
  });

  // Wrap around (only once)
  if (!result && startPos > 0) {
    return findNextChange(state, 0);
  }

  return result;
}

/**
 * Find the previous tracked change before the given position.
 */
export function findPreviousChange(state: EditorState, startPos: number): ChangeRange | null {
  const insertionType = state.schema.marks.insertion;
  const deletionType = state.schema.marks.deletion;
  if (!insertionType && !deletionType) return null;

  let result: ChangeRange | null = null;

  state.doc.descendants((node, pos) => {
    if (!node.isText) return;
    if (pos >= startPos) return false;

    for (const mark of node.marks) {
      if (mark.type === insertionType || mark.type === deletionType) {
        result = {
          from: pos,
          to: pos + node.nodeSize,
          type: mark.type === insertionType ? 'insertion' : 'deletion',
        };
      }
    }
  });

  // Wrap around (only once — guard prevents infinite recursion)
  if (!result && startPos < state.doc.content.size) {
    return findPreviousChange(state, state.doc.content.size);
  }

  return result;
}
