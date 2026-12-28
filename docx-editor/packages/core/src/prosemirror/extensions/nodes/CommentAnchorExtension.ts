/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Comment Anchor Extension — zero-width inline marker for OOXML
 * `w:commentRangeStart` / `w:commentRangeEnd`.
 *
 * Comment ranges cannot be represented by the mutually-exclusive `comment`
 * mark alone: empty ranges have no text node to mark, nested ranges need two
 * active IDs at once, and ranges around SDT/field/math/image nodes have no
 * text at all. Keeping the range boundaries as real ProseMirror leaf nodes
 * makes them survive edits and round-trip through `fromProseDoc` without
 * losing `commentRangeStart`/`commentRangeEnd`/`commentReference` on save.
 */

import { createNodeExtension } from '../create';

export const CommentAnchorExtension = createNodeExtension({
  name: 'commentAnchor',
  schemaNodeName: 'commentAnchor',
  nodeSpec: {
    inline: true,
    group: 'inline',
    atom: true,
    selectable: false,
    draggable: false,
    attrs: {
      kind: { default: 'start' },
      id: { default: 0 },
    },
    parseDOM: [
      {
        tag: 'span.docx-comment-anchor',
        getAttrs(dom) {
          const el = dom as HTMLElement;
          return {
            kind: el.dataset.commentAnchorKind === 'end' ? 'end' : 'start',
            id: parseInt(el.dataset.commentAnchorId || '0', 10),
          };
        },
      },
    ],
    toDOM(node) {
      return [
        'span',
        {
          class: 'docx-comment-anchor',
          'data-comment-anchor-kind': String(node.attrs.kind),
          'data-comment-anchor-id': String(node.attrs.id),
          'aria-hidden': 'true',
          style: 'display: inline-block; width: 0; height: 0; overflow: hidden;',
        },
      ];
    },
  },
});
