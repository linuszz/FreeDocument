/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { describe, expect, test } from 'bun:test';
import { toProseDoc } from '../toProseDoc';
import type { Document, Paragraph } from '../../../types/document';

function docWith(paragraph: Paragraph): Document {
  return {
    package: {
      document: { content: [paragraph] },
    },
  } as unknown as Document;
}

function nodeSummary(doc: Document): string[] {
  const pm = toProseDoc(doc);
  const out: string[] = [];
  pm.forEach((node) => {
    out.push(node.type.name === 'paragraph' ? `p:${node.textContent}` : node.type.name);
  });
  return out;
}

describe('leading hard page break placement', () => {
  test('a leading page break with text after it moves the paragraph to the next page', () => {
    const doc = docWith({
      type: 'paragraph',
      content: [
        {
          type: 'run',
          content: [
            { type: 'break', breakType: 'page' },
            { type: 'text', text: '一般条款' },
          ],
        },
      ],
    });

    expect(nodeSummary(doc)).toEqual(['pageBreak', 'p:一般条款']);
  });

  test('a break-only paragraph keeps its trailing pageBreak after the empty paragraph', () => {
    const doc = docWith({
      type: 'paragraph',
      content: [{ type: 'run', content: [{ type: 'break', breakType: 'page' }] }],
    });

    expect(nodeSummary(doc)).toEqual(['p:', 'pageBreak']);
  });
});
