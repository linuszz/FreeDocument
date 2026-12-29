/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Regression: full `repackDocx` (used by `save({ selective: false })` and
 * `DocumentAgent.toBuffer()`) never wrote comment parts. New comments vanished
 * from the saved package while document.xml still contained comment range
 * markers, producing documents that rendered yellow highlights with zero
 * comments in the sidebar. Also covers deleting all comments and recovering
 * missing definitions from the original package.
 */

import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import JSZip from 'jszip';
import { parseDocx } from './parser';
import { repackDocx } from './rezip';
import { attemptSelectiveSave } from './selectiveSave';
import { DocumentAgent } from '../agent/DocumentAgent';
import type { BlockContent, Document, Paragraph } from '../types/document';
import type { Comment } from '../types/content';

const FIXTURES_DIR = path.resolve(__dirname, '../../../../e2e/fixtures');

async function loadFixture(name: string): Promise<ArrayBuffer> {
  const buffer = fs.readFileSync(path.join(FIXTURES_DIR, name));
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function makeComment(id: number, text: string, author = 'Test User', parentId?: number): Comment {
  return {
    id,
    author,
    ...(parentId != null ? { parentId } : {}),
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'run', content: [{ type: 'text', text }] }],
      },
    ],
  };
}

function findParagraphWithText(blocks: BlockContent[], requireParaId = false): Paragraph | null {
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      const hasText = block.content.some(
        (item) =>
          item.type === 'run' &&
          item.content.some((c) => c.type === 'text' && (c.text ?? '').trim().length > 0)
      );
      if (hasText && (!requireParaId || block.paraId)) return block;
    } else if (block.type === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) {
          const found = findParagraphWithText(cell.content, requireParaId);
          if (found) return found;
        }
      }
    } else if (block.type === 'blockSdt') {
      const inner = (block as unknown as { content?: BlockContent[] }).content;
      if (inner) {
        const found = findParagraphWithText(inner, requireParaId);
        if (found) return found;
      }
    }
  }
  return null;
}

function wrapParagraphWithComment(paragraph: Paragraph, id: number): void {
  paragraph.content = [
    { type: 'commentRangeStart', id },
    ...paragraph.content,
    { type: 'commentRangeEnd', id },
  ];
}

function stripCommentMarkers(blocks: BlockContent[]): void {
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      block.content = block.content.filter(
        (item) => item.type !== 'commentRangeStart' && item.type !== 'commentRangeEnd'
      );
    } else if (block.type === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) stripCommentMarkers(cell.content);
      }
    } else if (block.type === 'blockSdt') {
      const inner = (block as unknown as { content?: BlockContent[] }).content;
      if (inner) stripCommentMarkers(inner);
    }
  }
}

function commentMarkerCounts(
  xml: string
): Map<number, { start: number; end: number; reference: number }> {
  const counts = new Map<number, { start: number; end: number; reference: number }>();
  for (const match of xml.matchAll(
    /<w:comment(RangeStart|RangeEnd|Reference)\b[^>]*\bw:id="(-?\d+)"/g
  )) {
    const kind = match[1] as 'RangeStart' | 'RangeEnd' | 'Reference';
    const id = parseInt(match[2]!, 10);
    const entry = counts.get(id) ?? { start: 0, end: 0, reference: 0 };
    if (kind === 'RangeStart') entry.start++;
    else if (kind === 'RangeEnd') entry.end++;
    else entry.reference++;
    counts.set(id, entry);
  }
  return counts;
}

function markerIdsFromXml(xml: string): Set<number> {
  const ids = new Set<number>();
  for (const match of xml.matchAll(
    /<w:comment(?:RangeStart|RangeEnd|Reference)\b[^>]*\bw:id="(-?\d+)"/g
  )) {
    ids.add(parseInt(match[1]!, 10));
  }
  return ids;
}

interface ZipCommentInfo {
  zip: JSZip;
  docXml: string;
  commentsXml: string | null;
  relsXml: string;
  contentTypesXml: string;
  commentPaths: string[];
}

async function inspectZip(buffer: ArrayBuffer): Promise<ZipCommentInfo> {
  const zip = await JSZip.loadAsync(buffer);
  const commentsFile = zip.file('word/comments.xml');
  return {
    zip,
    docXml: (await zip.file('word/document.xml')!.async('text')) ?? '',
    commentsXml: commentsFile ? await commentsFile.async('text') : null,
    relsXml: (await zip.file('word/_rels/document.xml.rels')?.async('text')) ?? '',
    contentTypesXml: (await zip.file('[Content_Types].xml')?.async('text')) ?? '',
    commentPaths: Object.keys(zip.files).filter((p) => /^word\/comments/i.test(p)),
  };
}

function expectNoCommentPackageArtifacts(info: ZipCommentInfo): void {
  expect(info.commentPaths).toEqual([]);
  expect(info.commentsXml).toBeNull();
  expect(info.relsXml).not.toMatch(/comments(?:Extended|Ids|Extensible)?\.xml/i);
  expect(info.contentTypesXml).not.toMatch(/\/word\/comments(?:Extended|Ids|Extensible)?\.xml/i);
  expect(info.docXml).not.toContain('<w:commentRangeStart');
  expect(info.docXml).not.toContain('<w:commentRangeEnd');
  expect(info.docXml).not.toContain('<w:commentReference');
}

async function baseWithComments(
  fixture = 'example-with-image.docx'
): Promise<{ buffer: ArrayBuffer; ids: number[] }> {
  const clean = await loadFixture(fixture);
  const doc = await parseDocx(clean, { preloadFonts: false });
  expect(await (await JSZip.loadAsync(clean)).file('word/comments.xml')).toBeNull();

  const paragraph = findParagraphWithText(doc.package.document.content);
  expect(paragraph).not.toBeNull();
  const ids = [1, 2];
  for (const id of ids) wrapParagraphWithComment(paragraph!, id);
  doc.package.document.comments = idList(ids).map((id) =>
    makeComment(id, `原批注 ${id}`, 'Original Author')
  );
  const buffer = await repackDocx(doc);
  return { buffer, ids };
}

function idList(ids: number[]): number[] {
  return [...ids];
}

function commentText(comment: Comment): string {
  return comment.content
    .flatMap((p) => p.content)
    .flatMap((item) => (item.type === 'run' ? item.content : []))
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('');
}

describe('repackDocx comments packaging', () => {
  test('clean base + 5 new comments -> full save reparses all comments and aligned anchors', async () => {
    const clean = await loadFixture('example-with-image.docx');
    const doc = await parseDocx(clean, { preloadFonts: false });
    const paragraph = findParagraphWithText(doc.package.document.content);
    expect(paragraph).not.toBeNull();

    const ids = [11, 12, 13, 14, 15];
    for (const id of ids) wrapParagraphWithComment(paragraph!, id);
    doc.package.document.comments = ids.map((id, i) =>
      makeComment(id, `批注内容 ${i + 1}`, `Author ${i + 1}`)
    );

    // Exercise the full DocumentAgent.toBuffer() path (no selective options).
    const out = await new DocumentAgent(doc).toBuffer();
    const info = await inspectZip(out);
    expect(info.commentsXml).not.toBeNull();
    expect(markerIdsFromXml(info.docXml)).toEqual(new Set(ids));
    for (const id of ids) {
      expect(info.commentsXml!).toContain(`<w:comment w:id="${id}"`);
      expect(info.docXml).toContain(`<w:commentRangeStart w:id="${id}"/>`);
      expect(info.docXml).toContain(`<w:commentRangeEnd w:id="${id}"/>`);
      expect(info.docXml).toContain(`<w:commentReference w:id="${id}"/>`);
    }
    expect(info.relsXml).toContain('comments.xml');
    expect(info.contentTypesXml).toContain('/word/comments.xml');

    const reparsed = await parseDocx(out, { preloadFonts: false });
    const comments = reparsed.package.document.comments ?? [];
    expect(comments.map((c) => c.id).sort((a, b) => a - b)).toEqual(ids);
    for (const comment of comments) {
      const index = ids.indexOf(comment.id);
      expect(comment.author).toBe(`Author ${index + 1}`);
      expect(commentText(comment)).toBe(`批注内容 ${index + 1}`);
    }
  });

  test('existing comments + new comment -> full save keeps old and new definitions', async () => {
    const { buffer: baseBuffer } = await baseWithComments();
    const baseDoc = await parseDocx(baseBuffer, { preloadFonts: false });
    expect((baseDoc.package.document.comments ?? []).map((c) => c.id).sort()).toEqual([1, 2]);

    const paragraph = findParagraphWithText(baseDoc.package.document.content);
    expect(paragraph).not.toBeNull();
    wrapParagraphWithComment(paragraph!, 20);
    baseDoc.package.document.comments = [
      ...(baseDoc.package.document.comments ?? []),
      makeComment(20, '新增批注', 'New Author'),
    ];

    const out = await repackDocx(baseDoc, { updateModifiedDate: false });
    const info = await inspectZip(out);
    expect(markerIdsFromXml(info.docXml)).toEqual(new Set([1, 2, 20]));
    expect(info.commentsXml).not.toBeNull();
    for (const id of [1, 2, 20]) {
      expect(info.commentsXml!).toContain(`<w:comment w:id="${id}"`);
    }
    expect(info.commentsXml!).toContain('原批注 1');
    expect(info.commentsXml!).toContain('原批注 2');
    expect(info.commentsXml!).toContain('新增批注');

    const reparsed = await parseDocx(out, { preloadFonts: false });
    const comments = reparsed.package.document.comments ?? [];
    expect(comments.map((c) => c.id).sort((a, b) => a - b)).toEqual([1, 2, 20]);
  });

  test('deleting all comments removes comment parts + metadata in full and selective save', async () => {
    const { buffer: baseBuffer } = await baseWithComments();

    // Full repack path (`save({ selective: false })`).
    const fullDoc = await parseDocx(baseBuffer, { preloadFonts: false });
    stripCommentMarkers(fullDoc.package.document.content);
    fullDoc.package.document.comments = [];
    const fullOut = await repackDocx(fullDoc, { updateModifiedDate: false });
    const fullInfo = await inspectZip(fullOut);
    expectNoCommentPackageArtifacts(fullInfo);
    expect(
      (await parseDocx(fullOut, { preloadFonts: false })).package.document.comments ?? []
    ).toEqual([]);

    // Selective save path.
    const selDoc = await parseDocx(baseBuffer, { preloadFonts: false });
    const targetParagraph = findParagraphWithText(selDoc.package.document.content, true);
    expect(targetParagraph).not.toBeNull();
    const paraId = targetParagraph!.paraId!;
    stripCommentMarkers(selDoc.package.document.content);
    selDoc.package.document.comments = [];
    const selOut = await attemptSelectiveSave(selDoc, baseBuffer, {
      changedParaIds: new Set([paraId]),
      structuralChange: false,
      hasUntrackedChanges: false,
    });
    expect(selOut).not.toBeNull();
    const selInfo = await inspectZip(selOut!);
    expectNoCommentPackageArtifacts(selInfo);
    expect(
      (await parseDocx(selOut!, { preloadFonts: false })).package.document.comments ?? []
    ).toEqual([]);
  });

  test('comment replies (parentId) survive full repack', async () => {
    const clean = await loadFixture('example-with-image.docx');
    const doc = await parseDocx(clean, { preloadFonts: false });
    const paragraph = findParagraphWithText(doc.package.document.content);
    expect(paragraph).not.toBeNull();
    wrapParagraphWithComment(paragraph!, 30);
    doc.package.document.comments = [
      makeComment(30, '父批注', 'Parent Author'),
      makeComment(31, '回复批注', 'Reply Author', 30),
    ];

    const out = await repackDocx(doc, { updateModifiedDate: false });
    const info = await inspectZip(out);
    expect(info.commentsXml).not.toBeNull();
    expect(info.commentsXml!).toContain('<w:comment w:id="30"');
    expect(info.commentsXml!).toContain('<w:comment w:id="31"');
    expect(info.commentPaths).toContain('word/commentsExtended.xml');

    const reparsed = await parseDocx(out, { preloadFonts: false });
    const comments = reparsed.package.document.comments ?? [];
    expect(comments).toHaveLength(2);
    const parent = comments.find((c) => c.id === 30);
    const reply = comments.find((c) => c.id === 31);
    expect(parent?.author).toBe('Parent Author');
    expect(reply?.author).toBe('Reply Author');
    expect(reply?.parentId).toBe(30);
  });

  test('recovers missing comment definitions from original package (no orphan anchors)', async () => {
    const clean = await loadFixture('example-with-image.docx');
    const doc = await parseDocx(clean, { preloadFonts: false });
    const paragraph = findParagraphWithText(doc.package.document.content);
    expect(paragraph).not.toBeNull();
    wrapParagraphWithComment(paragraph!, 7);
    doc.package.document.comments = [makeComment(7, '可恢复批注', 'Alice')];

    const withCommentBuffer = await repackDocx(doc, { updateModifiedDate: false });
    const reparsed = await parseDocx(withCommentBuffer, { preloadFonts: false });
    expect((reparsed.package.document.comments ?? []).map((c) => c.id)).toEqual([7]);

    // Simulate an inconsistent document: body still has id=7 anchors, comments
    // array lost the definition. Full repack must recover it from original.
    reparsed.package.document.comments = [];
    const out = await repackDocx(reparsed, { updateModifiedDate: false });
    const info = await inspectZip(out);
    expect(markerIdsFromXml(info.docXml)).toEqual(new Set([7]));
    expect(info.commentsXml).not.toBeNull();
    expect(info.commentsXml!).toContain('<w:comment w:id="7"');
    expect(info.commentsXml!).toContain('可恢复批注');
    expect(info.commentsXml!).toContain('Alice');

    const outParsed = await parseDocx(out, { preloadFonts: false });
    const recovered = (outParsed.package.document.comments ?? []).find((c) => c.id === 7);
    expect(recovered?.author).toBe('Alice');
    expect(recovered ? commentText(recovered) : '').toBe('可恢复批注');
  });

  test('unrecoverable marker id has its orphan anchors removed (no Unknown placeholder)', async () => {
    const clean = await loadFixture('example-with-image.docx');
    const doc = await parseDocx(clean, { preloadFonts: false });
    const paragraph = findParagraphWithText(doc.package.document.content);
    expect(paragraph).not.toBeNull();
    wrapParagraphWithComment(paragraph!, 99);
    doc.package.document.comments = [];

    const out = await repackDocx(doc, { updateModifiedDate: false });
    const info = await inspectZip(out);
    expect(markerIdsFromXml(info.docXml)).toEqual(new Set());
    expect(info.docXml).not.toContain('<w:commentRangeStart');
    expect(info.docXml).not.toContain('<w:commentRangeEnd');
    expect(info.docXml).not.toContain('<w:commentReference');
    expect(info.commentsXml).toBeNull();
    expect(commentMarkerCounts(info.docXml).size).toBe(0);

    const parsed = await parseDocx(out, { preloadFonts: false });
    expect(parsed.package.document.comments ?? []).toEqual([]);
  });

  test('duplicate ranges + synthetic Unknown placeholder self-heal on save', async () => {
    const clean = await loadFixture('example-with-image.docx');
    const doc = await parseDocx(clean, { preloadFonts: false });
    const paragraphs = doc.package.document.content.filter(
      (block): block is Paragraph => block.type === 'paragraph' && block.paraId != null
    );
    expect(paragraphs.length).toBeGreaterThan(1);

    // id=1: valid real comment, but duplicated S/E/REF markers (old corruption).
    const p1 = paragraphs[0]!;
    p1.content = [
      { type: 'commentRangeStart', id: 1 },
      { type: 'commentRangeStart', id: 1 },
      ...p1.content,
      { type: 'commentRangeEnd', id: 1 },
      { type: 'commentRangeEnd', id: 1 },
    ];
    // id=2: markers wrapping text, definition is the old synthesized
    // author="Unknown" empty placeholder.
    const p2 = paragraphs[1]!;
    wrapParagraphWithComment(p2, 2);
    doc.package.document.comments = [
      makeComment(1, '真实批注', '合同助手'),
      { id: 2, author: 'Unknown', content: [] },
    ];

    const out = await repackDocx(doc, { updateModifiedDate: false });
    const info = await inspectZip(out);
    expect(markerIdsFromXml(info.docXml)).toEqual(new Set([1]));
    expect(commentMarkerCounts(info.docXml).get(1)).toEqual({
      start: 1,
      end: 1,
      reference: 1,
    });
    expect(info.commentsXml).not.toBeNull();
    expect(info.commentsXml!).toContain('<w:comment w:id="1"');
    expect(info.commentsXml!).not.toContain('<w:comment w:id="2"');
    expect(info.commentsXml!).not.toContain('w:author="Unknown"');

    const parsed = await parseDocx(out, { preloadFonts: false });
    const comments = parsed.package.document.comments ?? [];
    expect(comments.map((c) => c.id)).toEqual([1]);
    expect(commentText(comments[0]!)).toBe('真实批注');
  });

  test('real empty comment from a named author is preserved', async () => {
    const clean = await loadFixture('example-with-image.docx');
    const doc = await parseDocx(clean, { preloadFonts: false });
    const paragraph = findParagraphWithText(doc.package.document.content);
    expect(paragraph).not.toBeNull();
    wrapParagraphWithComment(paragraph!, 8);
    doc.package.document.comments = [{ id: 8, author: 'Alice', content: [] }];

    const out = await repackDocx(doc, { updateModifiedDate: false });
    const info = await inspectZip(out);
    expect(markerIdsFromXml(info.docXml)).toEqual(new Set([8]));
    expect(info.commentsXml).not.toBeNull();
    expect(info.commentsXml!).toContain('<w:comment w:id="8"');
    const parsed = await parseDocx(out, { preloadFonts: false });
    expect((parsed.package.document.comments ?? []).map((c) => c.id)).toEqual([8]);
  });

  test('selective save refuses output with anchor but missing definition (falls back to full save)', async () => {
    const clean = await loadFixture('example-with-image.docx');
    const doc = await parseDocx(clean, { preloadFonts: false });
    const paragraph = findParagraphWithText(doc.package.document.content);
    expect(paragraph).not.toBeNull();
    wrapParagraphWithComment(paragraph!, 40);
    doc.package.document.comments = [makeComment(40, '批注40', 'Author')];
    const baseWithComment = await repackDocx(doc, { updateModifiedDate: false });

    // Now remove only the comment definition while leaving the body marker in
    // the original document.xml; selective save with no changed paragraph
    // would otherwise produce an orphan marker.
    const doc2: Document = await parseDocx(baseWithComment, { preloadFonts: false });
    doc2.package.document.comments = [];
    // Body in the model still has marker 40 (reconciliation sees it), so guard
    // only triggers if model loses both marker and definition while the
    // on-disk document.xml still has the marker. Simulate that mismatch by
    // asking selective save against a patched model whose paragraph is not in
    // changedParaIds.
    stripCommentMarkers(doc2.package.document.content);
    const selective = await attemptSelectiveSave(doc2, baseWithComment, {
      changedParaIds: new Set(),
      structuralChange: false,
      hasUntrackedChanges: false,
    });
    expect(selective).toBeNull();
  });
});
