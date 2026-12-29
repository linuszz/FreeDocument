/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Helpers for keeping comment range markers consistent with comment definitions.
 *
 * A comment ID must appear in OOXML as exactly one `commentRangeStart`,
 * one `commentRangeEnd` (which serializes to one `commentReference`) and one
 * matching definition in `comments.xml`. Corrupted/interrupted saves and
 * repeated annotations on the same range used to accumulate duplicate
 * markers or orphan anchors. These helpers normalize the document content
 * before serialization and identify placeholder definitions that older
 * versions synthesized for orphan markers.
 */

import type { BlockContent, Comment } from '../types/document';

/** True when a comment's paragraph content contains any non-whitespace text. */
export function commentContentHasText(comment: Comment): boolean {
  let hasText = false;
  const seen = new WeakSet<object>();

  const visit = (value: unknown, depth: number): void => {
    if (hasText || depth > 24 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    const record = value as Record<string, unknown>;
    if (
      record.type === 'text' &&
      typeof record.text === 'string' &&
      record.text.trim().length > 0
    ) {
      hasText = true;
      return;
    }
    for (const key of ['content', 'rows', 'cells']) {
      if (Array.isArray(record[key])) visit(record[key], depth + 1);
    }
  };

  visit(comment.content, 0);
  return hasText;
}

/**
 * The old fallback in `reconcileCommentDefinitions` created definitions with
 * `author: 'Unknown'`, no date and empty content for orphan body markers.
 * Recognize exactly that shape so previously corrupted files can self-heal.
 */
export function isSyntheticEmptyComment(comment: Comment): boolean {
  return comment.author === 'Unknown' && !comment.date && !commentContentHasText(comment);
}

interface MarkerOccurrence {
  array: unknown[];
  index: number;
  kind: 'start' | 'end';
  id: number;
}

/**
 * Keep at most one `commentRangeStart` (first occurrence) and one
 * `commentRangeEnd` (last occurrence) per comment ID across the document.
 * When `definedIds` is provided, markers whose ID has no comment definition
 * are dropped as orphans.
 */
export function normalizeCommentMarkers(
  blocks: BlockContent[],
  definedIds?: ReadonlySet<number>
): void {
  const occurrences: MarkerOccurrence[] = [];
  const seen = new WeakSet<object>();

  const visit = (value: unknown, depth: number): void => {
    if (depth > 24 || !value || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        const item = value[index];
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const record = item as Record<string, unknown>;
          if (record.type === 'commentRangeStart' || record.type === 'commentRangeEnd') {
            if (typeof record.id === 'number' && Number.isFinite(record.id)) {
              occurrences.push({
                array: value,
                index,
                kind: record.type === 'commentRangeStart' ? 'start' : 'end',
                id: record.id,
              });
            }
            continue;
          }
        }
        visit(item, depth + 1);
      }
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of ['content', 'rows', 'cells']) {
      if (Array.isArray(record[key])) visit(record[key], depth + 1);
    }
  };

  visit(blocks, 0);
  if (occurrences.length === 0) return;

  const firstStart = new Map<number, MarkerOccurrence>();
  const lastEnd = new Map<number, MarkerOccurrence>();
  for (const occurrence of occurrences) {
    if (definedIds && !definedIds.has(occurrence.id)) continue;
    if (occurrence.kind === 'start') {
      if (!firstStart.has(occurrence.id)) firstStart.set(occurrence.id, occurrence);
    } else {
      lastEnd.set(occurrence.id, occurrence);
    }
  }

  const keep = new Set<MarkerOccurrence>();
  for (const occurrence of firstStart.values()) keep.add(occurrence);
  for (const occurrence of lastEnd.values()) keep.add(occurrence);

  const removals = new Map<unknown[], number[]>();
  for (const occurrence of occurrences) {
    if (keep.has(occurrence)) continue;
    const indices = removals.get(occurrence.array);
    if (indices) indices.push(occurrence.index);
    else removals.set(occurrence.array, [occurrence.index]);
  }
  for (const [array, indices] of removals) {
    indices.sort((a, b) => b - a);
    for (const index of indices) array.splice(index, 1);
  }
}

/**
 * Inject `commentRangeStart`/`commentRangeEnd` markers for reply comments
 * that do not have their own markers yet. Markers are only added when the
 * reply ID is not already present in the document and never duplicated.
 *
 * - Replies to a comment (`parentId` matches a comment with markers) share the
 *   parent's range markers, inserted right after the parent start/end.
 * - Replies to a tracked change (`parentId` matches an insertion/deletion ID)
 *   wrap the tracked-change content with the reply's own range markers.
 *
 * Returns the number of marker sets injected.
 */
export function injectReplyCommentRangeMarkers(
  blocks: BlockContent[],
  comments: Comment[]
): number {
  if (comments.length === 0) return 0;

  const existingIds = new Set<number>();
  collectMarkerIds(blocks, existingIds);
  const commentIds = new Set(comments.map((c) => c.id));
  const pendingReplies = comments.filter((c) => c.parentId != null && !existingIds.has(c.id));
  if (pendingReplies.length === 0) return 0;

  let injected = 0;

  // Resolve replies to comment ranges. Loop so replies to replies can attach
  // once their parent reply gets markers.
  let progress = true;
  while (progress) {
    progress = false;
    for (const reply of pendingReplies) {
      if (existingIds.has(reply.id)) continue;
      const parentId = reply.parentId!;
      if (!commentIds.has(parentId) || !existingIds.has(parentId)) continue;
      const added = injectReplyMarkersAtParent(blocks, parentId, reply.id);
      if (added) {
        existingIds.add(reply.id);
        injected++;
        progress = true;
      }
    }
  }

  // Remaining replies whose parent is a tracked change: wrap the TC content.
  for (const reply of pendingReplies) {
    if (existingIds.has(reply.id)) continue;
    const parentId = reply.parentId!;
    if (commentIds.has(parentId)) continue; // unresolved comment parent; nothing to anchor
    const added = injectReplyMarkersAroundRevision(blocks, parentId, reply.id);
    if (added) {
      existingIds.add(reply.id);
      injected++;
    }
  }

  return injected;
}

function collectMarkerIds(blocks: BlockContent[], out: Set<number>): void {
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 24 || !value || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      (record.type === 'commentRangeStart' || record.type === 'commentRangeEnd') &&
      typeof record.id === 'number' &&
      Number.isFinite(record.id)
    ) {
      out.add(record.id);
      return;
    }
    for (const key of ['content', 'rows', 'cells']) {
      if (Array.isArray(record[key])) visit(record[key], depth + 1);
    }
  };
  visit(blocks, 0);
}

function forEachParagraph(
  blocks: BlockContent[],
  visit: (paragraph: Extract<BlockContent, { type: 'paragraph' }>) => void
): void {
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      visit(block);
    } else if (block.type === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) forEachParagraph(cell.content, visit);
      }
    } else {
      const inner = (block as unknown as { content?: unknown }).content;
      if (Array.isArray(inner)) {
        forEachParagraph(inner as BlockContent[], visit);
      }
    }
  }
}

function injectReplyMarkersAtParent(
  blocks: BlockContent[],
  parentId: number,
  replyId: number
): boolean {
  let injected = false;
  forEachParagraph(blocks, (block) => {
    if (
      !block.content.some(
        (item) =>
          (item.type === 'commentRangeStart' || item.type === 'commentRangeEnd') &&
          item.id === parentId
      )
    ) {
      return;
    }
    const next: typeof block.content = [];
    for (const item of block.content) {
      if (item.type === 'commentRangeStart' && item.id === parentId) {
        next.push(item, { type: 'commentRangeStart', id: replyId });
        injected = true;
      } else if (item.type === 'commentRangeEnd' && item.id === parentId) {
        next.push(item, { type: 'commentRangeEnd', id: replyId });
        injected = true;
      } else {
        next.push(item);
      }
    }
    block.content = next;
  });
  return injected;
}

function injectReplyMarkersAroundRevision(
  blocks: BlockContent[],
  revisionId: number,
  replyId: number
): boolean {
  let injected = false;
  forEachParagraph(blocks, (block) => {
    const items = block.content;
    const hasRevision = items.some(
      (item) =>
        (item.type === 'insertion' || item.type === 'deletion') && item.info.id === revisionId
    );
    if (!hasRevision) return;

    const next: typeof items = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if ((item.type === 'insertion' || item.type === 'deletion') && item.info.id === revisionId) {
        next.push({ type: 'commentRangeStart', id: replyId }, item);
        const following = items[i + 1];
        if (
          following &&
          (following.type === 'insertion' || following.type === 'deletion') &&
          following.type !== item.type &&
          following.info.author === item.info.author &&
          following.info.date === item.info.date
        ) {
          next.push(following);
          i++;
        }
        next.push({ type: 'commentRangeEnd', id: replyId });
        injected = true;
      } else {
        next.push(item);
      }
    }
    block.content = next;
  });
  return injected;
}
