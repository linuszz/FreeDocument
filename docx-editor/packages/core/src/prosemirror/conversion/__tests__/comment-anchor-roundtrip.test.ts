/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Comment range anchors must survive load/edit/save round trips even when the
 * range has no comment mark: empty point comments, nested comments, ranges
 * around non-text nodes (fields/SDT/math), and cross-paragraph ranges.
 */
import { describe, expect, test } from 'bun:test';
import { EditorState } from 'prosemirror-state';
import { toProseDoc } from '../toProseDoc';
import { fromProseDoc } from '../fromProseDoc';
import { schema } from '../../schema';
import { serializeParagraph } from '../../../docx/serializer/paragraphSerializer';
import { serializeComments } from '../../../docx/serializer/commentSerializer';
import type {
  Document,
  Paragraph,
  ParagraphContent,
  Run,
  SimpleField,
} from '../../../types/document';

const run = (text: string): Run => ({ type: 'run', content: [{ type: 'text', text }] });
const start = (id: number): ParagraphContent =>
  ({ type: 'commentRangeStart', id }) as ParagraphContent;
const end = (id: number): ParagraphContent => ({ type: 'commentRangeEnd', id }) as ParagraphContent;

const field: SimpleField = {
  type: 'simpleField',
  instruction: 'PAGE',
  fieldType: 'PAGE',
  content: [run('1')],
};

function docWith(paragraphs: Paragraph[]): Document {
  return {
    package: {
      document: {
        content: paragraphs,
        comments: [0, 10, 11, 12, 15].map((id) => ({
          id,
          author: 'Tester',
          content: [{ type: 'paragraph', content: [run(`comment ${id}`)] }],
        })),
      },
    },
  } as unknown as Document;
}

function markerSeq(content: ParagraphContent[]): string[] {
  return content
    .filter((c) => c.type === 'commentRangeStart' || c.type === 'commentRangeEnd')
    .map((c) => (c.type === 'commentRangeStart' ? `S:${c.id}` : `E:${c.id}`));
}

function paragraphContent(doc: Document, index: number): ParagraphContent[] {
  return (doc.package.document.content[index] as Paragraph).content;
}

describe('comment range anchor round-trip', () => {
  test('preserves empty, nested, non-text-wrapped and cross-paragraph ranges', () => {
    const source = docWith([
      {
        type: 'paragraph',
        content: [
          start(0),
          run('outer-a'),
          start(12),
          run('inner'),
          end(12),
          run('outer-b'),
          end(0),
          start(11),
          end(11),
          start(15),
          field,
          end(15),
        ],
      },
      { type: 'paragraph', content: [start(10), run('cross-start')] },
      { type: 'paragraph', content: [run('middle')] },
      { type: 'paragraph', content: [run('cross-end'), end(10)] },
    ]);

    const pmDoc = toProseDoc(source);
    const rebuilt = fromProseDoc(pmDoc, source);

    expect(markerSeq(paragraphContent(rebuilt, 0))).toEqual([
      'S:0',
      'S:12',
      'E:12',
      'E:0',
      'S:11',
      'E:11',
      'S:15',
      'E:15',
    ]);
    expect(markerSeq(paragraphContent(rebuilt, 1))).toEqual(['S:10']);
    expect(markerSeq(paragraphContent(rebuilt, 2))).toEqual([]);
    expect(markerSeq(paragraphContent(rebuilt, 3))).toEqual(['E:10']);

    // The field must stay inside comment 15's range.
    const content0 = paragraphContent(rebuilt, 0);
    const idxStart = content0.findIndex((c) => c.type === 'commentRangeStart' && c.id === 15);
    const idxField = content0.findIndex((c) => c.type === 'simpleField');
    const idxEnd = content0.findIndex((c) => c.type === 'commentRangeEnd' && c.id === 15);
    expect(idxStart).toBeGreaterThan(-1);
    expect(idxStart).toBeLessThan(idxField);
    expect(idxField).toBeLessThan(idxEnd);

    // Serialized XML retains every marker AND commentReference at each end.
    const xml0 = serializeParagraph(rebuilt.package.document.content[0] as Paragraph);
    expect(xml0).toContain('<w:commentRangeStart w:id="0"/>');
    expect(xml0).toContain('<w:commentRangeEnd w:id="0"/>');
    expect(xml0).toContain('<w:commentReference w:id="0"/>');
    expect(xml0).toContain('<w:commentRangeStart w:id="11"/>');
    expect(xml0).toContain('<w:commentRangeEnd w:id="11"/>');
    expect(xml0).toContain('<w:commentReference w:id="11"/>');
    expect(xml0).toContain('<w:commentRangeStart w:id="12"/>');
    expect(xml0).toContain('<w:commentRangeEnd w:id="12"/>');
    expect(xml0).toContain('<w:commentReference w:id="12"/>');
    expect(xml0).toContain('<w:commentRangeStart w:id="15"/>');
    expect(xml0).toContain('<w:commentRangeEnd w:id="15"/>');
    expect(xml0).toContain('<w:commentReference w:id="15"/>');
  });

  test('normal + tracked edits in an unrelated paragraph preserve all comment anchors and references', () => {
    const source = docWith([
      { type: 'paragraph', content: [start(11), end(11), run('alpha')] },
      { type: 'paragraph', content: [run('middle')] },
      { type: 'paragraph', content: [start(0), run('commented'), end(0)] },
      { type: 'paragraph', content: [start(10), run('cross-start')] },
      { type: 'paragraph', content: [run('cross-end'), end(10)] },
    ]);
    const pmDoc = toProseDoc(source);

    let middlePos = -1;
    pmDoc.descendants((node, pos) => {
      if (node.type.name === 'paragraph' && node.textContent === 'middle') {
        middlePos = pos;
        return false;
      }
    });
    expect(middlePos).toBeGreaterThanOrEqual(0);

    // Apply a normal text insertion and a tracked-change insertion in the
    // unrelated paragraph via ProseMirror state.
    const state = EditorState.create({ doc: pmDoc });
    const insertAt = middlePos + 1;
    let tr = state.tr.insertText('X', insertAt);
    tr = tr.insertText('Y', insertAt + 1);
    const insertionMark = schema.marks.insertion.create({
      revisionId: 77,
      author: 'Tester',
      date: null,
    });
    tr = tr.addMark(insertAt + 1, insertAt + 2, insertionMark);
    const edited = state.apply(tr).doc;
    const rebuilt = fromProseDoc(edited, source);

    expect(markerSeq(paragraphContent(rebuilt, 0))).toEqual(['S:11', 'E:11']);
    expect(markerSeq(paragraphContent(rebuilt, 2))).toEqual(['S:0', 'E:0']);
    expect(markerSeq(paragraphContent(rebuilt, 3))).toEqual(['S:10']);
    expect(markerSeq(paragraphContent(rebuilt, 4))).toEqual(['E:10']);
    const editedPara = paragraphContent(rebuilt, 1);
    const collectText = (items: unknown[]): string =>
      items
        .map((raw) => {
          if (!raw || typeof raw !== 'object') return '';
          const item = raw as { type?: string; text?: string; content?: unknown };
          if (item.type === 'text') return item.text ?? '';
          if (Array.isArray(item.content)) return collectText(item.content);
          return '';
        })
        .join('');
    const editedText = collectText(editedPara);
    expect(editedText).toBe('XYmiddle');
    expect(editedPara.some((c) => c.type === 'insertion')).toBe(true);
    const xml2 = serializeParagraph(rebuilt.package.document.content[2] as Paragraph);
    expect(xml2).toContain('<w:commentRangeStart w:id="0"/>');
    expect(xml2).toContain('<w:commentRangeEnd w:id="0"/>');
    expect(xml2).toContain('<w:commentReference w:id="0"/>');
    const xml0 = serializeParagraph(rebuilt.package.document.content[0] as Paragraph);
    expect(xml0).toContain('<w:commentReference w:id="11"/>');
    const xml3 = serializeParagraph(rebuilt.package.document.content[3] as Paragraph);
    expect(xml3).toContain('<w:commentRangeStart w:id="10"/>');
    const xml4 = serializeParagraph(rebuilt.package.document.content[4] as Paragraph);
    expect(xml4).toContain('<w:commentRangeEnd w:id="10"/>');
    expect(xml4).toContain('<w:commentReference w:id="10"/>');

    // comments.xml model still contains every original comment.
    const commentsXml = serializeComments(rebuilt.package.document.comments ?? []);
    for (const id of [0, 10, 11, 12, 15]) {
      expect(commentsXml).toContain(`<w:comment w:id="${id}"`);
    }
  });

  test('mark-only comments created in the editor still serialize their ranges', () => {
    const pmDoc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('new', [schema.marks.comment.create({ commentId: 99 })]),
      ]),
    ]);
    const rebuilt = fromProseDoc(pmDoc);
    const content = paragraphContent(rebuilt, 0);
    expect(markerSeq(content)).toEqual(['S:99', 'E:99']);
    const xml = serializeParagraph(rebuilt.package.document.content[0] as Paragraph);
    expect(xml).toContain('<w:commentReference w:id="99"/>');
  });

  test('duplicate boundary markers in corrupted input are deduped on load and save', () => {
    const source = docWith([
      {
        type: 'paragraph',
        content: [start(12), start(12), run('dup'), end(12), end(12)],
      },
    ]);
    const pmDoc = toProseDoc(source);
    let starts = 0;
    let ends = 0;
    pmDoc.descendants((node) => {
      if (node.type.name !== 'commentAnchor') return;
      if (node.attrs.kind === 'start') starts++;
      else ends++;
    });
    expect(starts).toBe(1);
    expect(ends).toBe(1);

    const rebuilt = fromProseDoc(pmDoc, source);
    expect(markerSeq(paragraphContent(rebuilt, 0))).toEqual(['S:12', 'E:12']);
    const xml = serializeParagraph(rebuilt.package.document.content[0] as Paragraph);
    expect((xml.match(/<w:commentRangeStart w:id="12"\/>/g) ?? []).length).toBe(1);
    expect((xml.match(/<w:commentRangeEnd w:id="12"\/>/g) ?? []).length).toBe(1);
    expect((xml.match(/<w:commentReference w:id="12"\/>/g) ?? []).length).toBe(1);
  });

  test('comment mark spanning multiple paragraphs serializes as one continuous range', () => {
    const mark = schema.marks.comment.create({ commentId: 99 });
    const pmDoc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('alpha', [mark])]),
      schema.node('paragraph', null, [schema.text('beta', [mark])]),
    ]);
    const rebuilt = fromProseDoc(pmDoc);
    expect(markerSeq(paragraphContent(rebuilt, 0))).toEqual(['S:99']);
    expect(markerSeq(paragraphContent(rebuilt, 1))).toEqual(['E:99']);
  });
});
