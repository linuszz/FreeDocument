/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { describe, expect, test } from 'bun:test';
import {
  injectReplyCommentRangeMarkers,
  isSyntheticEmptyComment,
  normalizeCommentMarkers,
} from '../commentRangeUtils';
import type { BlockContent, Paragraph, ParagraphContent } from '../../types/document';
import type { Comment } from '../../types/content';

const run = (text: string) => ({
  type: 'run' as const,
  content: [{ type: 'text' as const, text }],
});
const start = (id: number): ParagraphContent =>
  ({ type: 'commentRangeStart', id }) as ParagraphContent;
const end = (id: number): ParagraphContent => ({ type: 'commentRangeEnd', id }) as ParagraphContent;

function comment(id: number, text: string, parentId?: number): Comment {
  return {
    id,
    author: 'Tester',
    content: [
      {
        type: 'paragraph',
        content: [run(text)],
      },
    ],
    ...(parentId != null ? { parentId } : {}),
  };
}

function markerSeq(blocks: BlockContent[]): string[] {
  const paragraph = blocks[0] as Paragraph;
  return paragraph.content
    .filter((c) => c.type === 'commentRangeStart' || c.type === 'commentRangeEnd')
    .map((c) => (c.type === 'commentRangeStart' ? `S:${c.id}` : `E:${c.id}`));
}

describe('injectReplyCommentRangeMarkers', () => {
  test('auto-threaded top-level comment does not get duplicate markers; its reply attaches once', () => {
    const insertion = {
      type: 'insertion' as const,
      info: { id: 1, author: 'Tester', date: '2026-12-29T10:00:00Z' },
      content: [run('inserted')],
    };
    const blocks: BlockContent[] = [
      {
        type: 'paragraph',
        content: [start(1), insertion, end(1)] as ParagraphContent[],
      },
    ];
    // Comment 1 overlaps tracked change 1 (auto-threaded parentId=1), and
    // comment 2 is a real reply to comment 1. Both parentId values are 1.
    const comments = [
      comment(1, 'top-level threaded under revision 1', 1),
      comment(2, 'reply to comment 1', 1),
    ];

    expect(injectReplyCommentRangeMarkers(blocks, comments)).toBe(1);
    expect(markerSeq(blocks)).toEqual(['S:1', 'S:2', 'E:1', 'E:2']);

    // Idempotent: saving again must not inject a second copy.
    expect(injectReplyCommentRangeMarkers(blocks, comments)).toBe(0);
    expect(markerSeq(blocks)).toEqual(['S:1', 'S:2', 'E:1', 'E:2']);
  });

  test('tracked-change reply wraps the revision content and is idempotent', () => {
    const insertion = {
      type: 'insertion' as const,
      info: { id: 5, author: 'Tester', date: '2026-12-29T10:00:00Z' },
      content: [run('ins')],
    };
    const blocks: BlockContent[] = [
      { type: 'paragraph', content: [insertion] as ParagraphContent[] },
    ];
    const comments = [comment(10, 'reply to revision 5', 5)];

    expect(injectReplyCommentRangeMarkers(blocks, comments)).toBe(1);
    expect(markerSeq(blocks)).toEqual(['S:10', 'E:10']);
    expect(injectReplyCommentRangeMarkers(blocks, comments)).toBe(0);
    expect(markerSeq(blocks)).toEqual(['S:10', 'E:10']);
  });

  test('reply to a cross-paragraph parent injects markers in both paragraphs', () => {
    const blocks: BlockContent[] = [
      { type: 'paragraph', content: [start(10), run('alpha')] },
      { type: 'paragraph', content: [run('beta'), end(10)] },
    ];
    const comments = [comment(10, 'parent'), comment(11, 'reply', 10)];

    expect(injectReplyCommentRangeMarkers(blocks, comments)).toBe(1);
    const first = (blocks[0] as Paragraph).content
      .filter((c) => c.type === 'commentRangeStart' || c.type === 'commentRangeEnd')
      .map((c) => (c.type === 'commentRangeStart' ? `S:${c.id}` : `E:${c.id}`));
    const second = (blocks[1] as Paragraph).content
      .filter((c) => c.type === 'commentRangeStart' || c.type === 'commentRangeEnd')
      .map((c) => (c.type === 'commentRangeStart' ? `S:${c.id}` : `E:${c.id}`));
    expect(first).toEqual(['S:10', 'S:11']);
    expect(second).toEqual(['E:10', 'E:11']);
  });
});

describe('normalizeCommentMarkers', () => {
  test('keeps one start and last end per ID and drops orphan IDs when definitions are given', () => {
    const blocks: BlockContent[] = [
      {
        type: 'paragraph',
        content: [
          start(1),
          start(1),
          run('a'),
          end(1),
          end(1),
          start(2),
          run('b'),
          end(2),
        ] as ParagraphContent[],
      },
    ];

    normalizeCommentMarkers(blocks, new Set([1]));
    expect(markerSeq(blocks)).toEqual(['S:1', 'E:1']);
  });

  test('spans paragraphs keeping only the first start and last end', () => {
    const blocks: BlockContent[] = [
      {
        type: 'paragraph',
        content: [start(7), run('a'), end(7)] as ParagraphContent[],
      },
      {
        type: 'paragraph',
        content: [start(7), run('b'), end(7)] as ParagraphContent[],
      },
    ];
    normalizeCommentMarkers(blocks);
    const seq = (blocks as Paragraph[]).map((p) =>
      p.content
        .filter((c) => c.type === 'commentRangeStart' || c.type === 'commentRangeEnd')
        .map((c) => (c.type === 'commentRangeStart' ? `S:${c.id}` : `E:${c.id}`))
    );
    expect(seq).toEqual([['S:7'], ['E:7']]);
  });
});

describe('isSyntheticEmptyComment', () => {
  test('matches only Unknown + no date + no text', () => {
    expect(isSyntheticEmptyComment({ id: 2, author: 'Unknown', content: [] })).toBe(true);
    expect(
      isSyntheticEmptyComment({
        id: 2,
        author: 'Alice',
        content: [],
      })
    ).toBe(false);
    expect(isSyntheticEmptyComment(comment(2, 'real'))).toBe(false);
    expect(
      isSyntheticEmptyComment({
        ...comment(2, 'dated'),
        author: 'Unknown',
        date: '2026-12-29T10:00:00Z',
      })
    ).toBe(false);
  });
});
