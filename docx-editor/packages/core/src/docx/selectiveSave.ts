/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Selective Save Module
 *
 * Orchestrates selective XML patching for the save flow.
 * Serializes full document.xml, validates patch safety, builds patched XML,
 * and calls applyUpdatesToZip() to produce the final DOCX.
 *
 * Returns null on any failure, signaling the caller to fall back to full repack.
 */

import type { Document, BlockContent } from '../types/document';
import { serializeDocument } from './serializer/documentSerializer';
import { buildPatchedDocumentXml } from './selectiveXmlPatch';
import {
  applyUpdatesToZip,
  updateCoreProperties,
  collectHeaderFooterUpdates,
  reconcileCommentDefinitions,
  syncCommentPartsToZip,
} from './rezip';

function collectCommentMarkerIdsFromXml(xml: string): Set<number> {
  const ids = new Set<number>();
  for (const match of xml.matchAll(
    /<w:comment(?:RangeStart|RangeEnd|Reference)\b[^>]*\bw:id="(-?\d+)"/g
  )) {
    ids.add(parseInt(match[1]!, 10));
  }
  return ids;
}

/**
 * Check if document content has new images (data: URL without rId) or
 * new hyperlinks (href without rId). Combined into a single traversal
 * to avoid walking the block tree twice.
 */
function hasNewImagesOrHyperlinks(blocks: BlockContent[]): boolean {
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      for (const item of block.content) {
        if (item.type === 'run') {
          for (const c of item.content) {
            if (c.type === 'drawing' && c.image?.src?.startsWith('data:') && !c.image?.rId) {
              return true;
            }
          }
        } else if (item.type === 'hyperlink' && item.href && !item.rId && !item.anchor) {
          return true;
        }
      }
    } else if (block.type === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) {
          if (hasNewImagesOrHyperlinks(cell.content)) return true;
        }
      }
    }
  }
  return false;
}

export interface SelectiveSaveOptions {
  /** Changed paragraph IDs to selectively patch */
  changedParaIds: Set<string>;
  /** Whether structural changes occurred (paragraph add/delete) */
  structuralChange: boolean;
  /** Whether any changes affected paragraphs without paraId */
  hasUntrackedChanges: boolean;
}

/**
 * Attempt a selective save — patch only changed paragraphs in document.xml.
 * Also updates comments, headers/footers, and core properties so that
 * all document parts stay in sync even when only paragraphs are patched.
 *
 * Returns the saved ArrayBuffer, or null if selective save is not possible
 * (caller should fall back to full repack).
 */
export async function attemptSelectiveSave(
  doc: Document,
  originalBuffer: ArrayBuffer,
  options: SelectiveSaveOptions
): Promise<ArrayBuffer | null> {
  const { changedParaIds, structuralChange, hasUntrackedChanges } = options;

  // Bail out conditions — fall back to full repack
  if (structuralChange) return null;
  if (hasUntrackedChanges) return null;
  if (!originalBuffer) return null;

  // Check for new images/hyperlinks that need relationship management
  const content = doc.package.document.content;
  if (hasNewImagesOrHyperlinks(content)) return null;

  const headerFooterUpdates = collectHeaderFooterUpdates(doc);

  try {
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(originalBuffer);
    const updates = new Map<string, string>();

    // Recover/normalize comment definitions and body markers before
    // serialization so patched document.xml never carries duplicate or orphan
    // markers (and never synthesizes empty placeholder comments).
    await reconcileCommentDefinitions(doc, zip);

    // Patch document.xml if paragraphs changed
    if (changedParaIds.size > 0) {
      const docXmlFile = zip.file('word/document.xml');
      if (!docXmlFile) return null;
      const originalDocXml = await docXmlFile.async('text');

      const serializedDocXml = serializeDocument(doc);
      const patchedDocXml = buildPatchedDocumentXml(
        originalDocXml,
        serializedDocXml,
        changedParaIds
      );
      if (!patchedDocXml) return null;
      updates.set('word/document.xml', patchedDocXml);
    }

    // Serialize modified headers/footers
    for (const [path, xml] of headerFooterUpdates) {
      updates.set(path, xml);
    }

    // Update modification date in docProps/core.xml
    const corePropsFile = zip.file('docProps/core.xml');
    if (corePropsFile) {
      const corePropsXml = await corePropsFile.async('text');
      updates.set(
        'docProps/core.xml',
        updateCoreProperties(corePropsXml, { updateModifiedDate: true })
      );
    }

    // Rewrite/remove all comment parts and sync Content_Types + rels using the
    // reconciled comment state.
    await syncCommentPartsToZip(doc, zip, 6);

    // Never emit document.xml anchors/references without matching comments.xml
    // definitions. If selective patching couldn't update a paragraph whose
    // markers changed, fall back to full repack.
    const finalDocumentXml =
      updates.get('word/document.xml') ??
      (await zip.file('word/document.xml')?.async('text')) ??
      '';
    const definedCommentIds = new Set((doc.package.document.comments ?? []).map((c) => c.id));
    for (const markerId of collectCommentMarkerIdsFromXml(finalDocumentXml)) {
      if (!definedCommentIds.has(markerId)) {
        return null;
      }
    }

    // Use the already-loaded zip to avoid a redundant decompression pass
    return await applyUpdatesToZip(zip, updates);
  } catch {
    // Any error — fall back to full repack
    return null;
  }
}
