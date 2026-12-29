/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Regression: adding a new comment on a paragraph that already carries a
 * comment (loaded via save → reload) must replace the old comment definition
 * and its explicit `commentAnchor` range nodes, leaving exactly one
 * range start/end/reference pair per comment ID.
 */

import { test, expect } from '@playwright/test';
import JSZip from 'jszip';
import { EditorPage } from '../helpers/editor-page';

test.describe('re-annotating a commented paragraph', () => {
  let ed: EditorPage;

  test.beforeEach(async ({ page }) => {
    ed = new EditorPage(page);
    await ed.goto();
    await ed.waitForReady();
    await ed.loadDocxFile('fixtures/example-with-image.docx');
    await ed.page.waitForSelector('.layout-page .layout-paragraph', { timeout: 15000 });
    await ed.page.waitForFunction(
      () =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        Boolean((window as any).__editorRef?.current?.addComment),
      undefined,
      { timeout: 10000 }
    );
    await ed.page.waitForTimeout(300);
  });

  test('replaces the previous comment range and definition after save+reload', async ({ page }) => {
    const paraId = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const view = (window as any).__editorRef.current.getEditorRef().getView();
      let found: string | null = null;
      view.state.doc.descendants(
        (node: { type: { name: string }; attrs: Record<string, unknown>; textContent: string }) => {
          if (found) return false;
          if (node.type.name === 'paragraph' && node.attrs.paraId && node.textContent.length > 40) {
            found = String(node.attrs.paraId);
            return false;
          }
          return true;
        }
      );
      return found;
    });
    test.skip(!paraId, 'Fixture has no paragraph with paraId + text');

    const firstId = await page.evaluate(
      ([id]) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (window as any).__editorRef?.current?.addComment({
          paraId: id,
          text: 'first annotation on this paragraph',
          author: '合同助手',
        }) ?? null,
      [paraId]
    );
    expect(typeof firstId).toBe('number');
    await page.waitForTimeout(300);

    // Save and reload through the editor's own in-memory buffer.
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const handle = (window as any).__editorRef.current;
      const buf: ArrayBuffer = await handle.save({ selective: false });
      await handle.loadDocumentBuffer(buf);
    });
    await page.waitForSelector('.layout-page .layout-paragraph', { timeout: 15000 });
    await page.waitForTimeout(400);

    const secondId = await page.evaluate(
      ([id]) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (window as any).__editorRef?.current?.addComment({
          paraId: id,
          text: 'second annotation replacing the first',
          author: '合同助手',
        }) ?? null,
      [paraId]
    );
    expect(typeof secondId).toBe('number');
    expect(secondId).not.toBe(firstId);
    await page.waitForTimeout(300);

    const liveIds = await page.evaluate(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((window as any).__editorRef.current.getComments() as { id: number }[]).map((c) => c.id)
    );
    expect(liveIds).toEqual([secondId]);

    const base64 = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const buf: ArrayBuffer = await (window as any).__editorRef.current.save({
        selective: false,
      });
      const bytes = new Uint8Array(buf);
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return btoa(s);
    });
    const zip = await JSZip.loadAsync(Buffer.from(base64, 'base64'));
    const docXml = await zip.file('word/document.xml')!.async('string');
    const commentsXml = await zip.file('word/comments.xml')!.async('string');
    const count = (xml: string, tag: string, id: number) =>
      [...xml.matchAll(new RegExp(`<w:${tag}\\b[^>]*\\bw:id="${id}"`, 'g'))].length;

    for (const id of [firstId as number, secondId as number]) {
      const expected = id === secondId ? 1 : 0;
      expect(count(docXml, 'commentRangeStart', id)).toBe(expected);
      expect(count(docXml, 'commentRangeEnd', id)).toBe(expected);
      expect(count(docXml, 'commentReference', id)).toBe(expected);
      expect(count(commentsXml, 'comment', id)).toBe(expected);
    }
  });
});
