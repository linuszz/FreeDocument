/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Layout Engine - Main Entry Point
 *
 * Converts blocks + measures into positioned fragments on pages.
 *
 * @experimental Stable enough for the first-party React adapter, but the
 * API may change in minor releases until a third-party adapter validates
 * it. Pin a version range if you depend on this directly.
 */

import type {
  FlowBlock,
  Measure,
  Layout,
  LayoutOptions,
  Page,
  PageMargins,
  ColumnLayout,
  ParagraphBlock,
  ParagraphMeasure,
  ParagraphFragment,
  TableBlock,
  TableMeasure,
  TableFragment,
  ImageBlock,
  ImageMeasure,
  ImageFragment,
  TextBoxBlock,
  TextBoxMeasure,
  TextBoxFragment,
  SectionBreakBlock,
  HeaderFooterRefs,
} from './types';

import { createPaginator } from './paginator';
import {
  computeKeepNextChains,
  calculateChainHeight,
  getMidChainIndices,
  hasPageBreakBefore,
} from './keep-together';
import { resolveAnchorX, resolveAnchorY, type AnchorGeometry } from './anchorGeometry';
import {
  canSplitTableRow,
  computeTableRowCutHeight,
  type ResolvedTableRowSlice,
} from './tableRowSlices';
import { pixelsToEmu } from '../utils/units';

// Default page size (US Letter in pixels at 96 DPI)
const DEFAULT_PAGE_SIZE = { w: 816, h: 1056 };

// Default margins (1 inch = 96 pixels)
const DEFAULT_MARGINS: PageMargins = {
  top: 96,
  right: 96,
  bottom: 96,
  left: 96,
};

/**
 * Page-flow geometry resolved from a single section's properties.
 * Exported so the React paged editor can reuse the same shape when
 * measuring blocks per section width — keeping pagination and
 * measurement consistent.
 */
export type SectionLayoutConfig = {
  pageSize: { w: number; h: number };
  margins: PageMargins;
  /** Optional. Sections without explicit columns inherit `{ count: 1 }`. */
  columns?: ColumnLayout;
  /** This section's header/footer refs — inherited from the previous section per ECMA-376 §17.6.21 if omitted. */
  headerFooterRefs?: HeaderFooterRefs;
  /** Different first-page header/footer for this section (w:titlePg) — also inherited if omitted. */
  titlePg?: boolean;
};

const DEFAULT_COLUMNS: ColumnLayout = { count: 1, gap: 0 };

/**
 * Walk `blocks` once and collect per-section geometry. `configs` has one
 * entry per section break plus a trailing `finalConfig`. `breakIndices` is
 * 1-to-1 with the inner break entries (same length as `configs.length - 1`).
 * Callers that need the break `type` can read it from
 * `(blocks[breakIndices[i]] as SectionBreakBlock).type`.
 *
 * @internal
 */
export function collectSectionConfigs(
  blocks: FlowBlock[],
  initialConfig: SectionLayoutConfig,
  finalConfig: SectionLayoutConfig
): {
  configs: SectionLayoutConfig[];
  breakIndices: number[];
} {
  const configs: SectionLayoutConfig[] = [];
  const breakIndices: number[] = [];
  let previousConfig = initialConfig;
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].kind !== 'sectionBreak') continue;
    const sb = blocks[i] as SectionBreakBlock;
    const config: SectionLayoutConfig = {
      pageSize: sb.pageSize ?? previousConfig.pageSize,
      margins: sb.margins ?? previousConfig.margins,
      columns: sb.columns,
      headerFooterRefs: sb.headerFooterRefs ?? previousConfig.headerFooterRefs,
      titlePg: sb.titlePg ?? previousConfig.titlePg,
    };
    configs.push(config);
    breakIndices.push(i);
    previousConfig = config;
  }
  configs.push(finalConfig);
  return { configs, breakIndices };
}

/**
 * Measured height a single block contributes to a column's running height.
 * Mirrors what the per-kind layout helpers consume from the cursor (paragraph
 * line stack, image/table/text-box box height); breaks and section markers add
 * nothing.
 */
function blockFlowHeight(block: FlowBlock, measure: Measure): number {
  switch (measure.kind) {
    case 'paragraph':
      return measure.totalHeight;
    case 'image':
      return measure.height;
    case 'table':
      return measure.totalHeight;
    case 'textBox':
      // Anchored text boxes float and don't consume column height; inline ones do.
      return (block as TextBoxBlock).anchor ? 0 : measure.height;
    default:
      return 0;
  }
}

/**
 * Estimate the height of the multi-column region beginning at the section break
 * `startIdx` (its tallest column), walking to the next section break.
 *
 * Distributes blocks across `columnCount` columns the way the paginator does:
 * accumulate into the current column, jump to the next column on an explicit
 * `columnBreak`, collapse adjacent paragraph spacing to the larger side. The
 * region's height is the deepest column. Used only to decide whether a short
 * region should be pushed whole to the next page (see
 * `paginator.ensureColumnRegionFits`); it is an estimate, so it caps the column
 * index at the last column and ignores in-column overflow (the paginator still
 * owns real pagination).
 */
function computeColumnRegionHeight(
  blocks: FlowBlock[],
  measures: Measure[],
  startIdx: number,
  columnCount: number
): number {
  const colHeights = new Array<number>(columnCount).fill(0);
  const colTrailing = new Array<number>(columnCount).fill(0);
  let col = 0;
  for (let i = startIdx + 1; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.kind === 'sectionBreak') break;
    if (block.kind === 'pageBreak') break; // a hard page break ends the region's single-page extent
    if (block.kind === 'columnBreak') {
      if (col < columnCount - 1) col += 1;
      continue;
    }
    const height = blockFlowHeight(block, measures[i]);
    if (height <= 0) continue;
    let spaceBefore = 0;
    let spaceAfter = 0;
    if (block.kind === 'paragraph') {
      spaceBefore = getSpacingBefore(block as ParagraphBlock);
      spaceAfter = getSpacingAfter(block as ParagraphBlock);
    }
    // Sum prev-after + this-before (Word/LibreOffice behavior), matching the
    // paginator's addFragment — see the note there. Must stay in sync or the
    // region-height estimate disagrees with the painted layout.
    const effectiveBefore = spaceBefore + colTrailing[col];
    colHeights[col] += effectiveBefore + height;
    colTrailing[col] = spaceAfter;
  }
  return Math.max(0, ...colHeights);
}

/**
 * Empty paragraphs keep their inherited before/after spacing — Word and
 * LibreOffice both render an empty separator paragraph at full height
 * (line + before + after). Previously we zeroed style-inherited spacing on
 * empty paragraphs, which compressed every empty-line separator by its
 * inherited spacing (e.g. the 6 blank lines in a business letter each lost
 * 6pt, ~1 line of drift). The narrow "trailing empty paragraph after a
 * table is zero-height" case (#381) is handled separately in the
 * header/footer normalization path, not here.
 */
function getSpacingBefore(block: ParagraphBlock): number {
  return block.attrs?.spacing?.before ?? 0;
}

function getSpacingAfter(block: ParagraphBlock): number {
  return block.attrs?.spacing?.after ?? 0;
}

/**
 * Apply contextual spacing suppression (OOXML §17.3.1.9).
 *
 * When two consecutive paragraph blocks both have `contextualSpacing: true`
 * and share the same `styleId`, the spaceAfter of the first paragraph and
 * the spaceBefore of the second paragraph are suppressed (set to 0).
 *
 * This mutates the block attrs in-place before layout runs.
 */
function applyContextualSpacing(blocks: FlowBlock[]): void {
  for (let i = 0; i < blocks.length - 1; i++) {
    const curr = blocks[i];
    const next = blocks[i + 1];

    if (curr.kind !== 'paragraph' || next.kind !== 'paragraph') continue;

    const currAttrs = curr.attrs;
    const nextAttrs = next.attrs;

    if (
      currAttrs?.contextualSpacing &&
      nextAttrs?.contextualSpacing &&
      currAttrs.styleId &&
      currAttrs.styleId === nextAttrs.styleId
    ) {
      // Suppress spaceAfter on current paragraph
      if (currAttrs.spacing) {
        currAttrs.spacing = { ...currAttrs.spacing, after: 0 };
      }
      // Suppress spaceBefore on next paragraph
      if (nextAttrs.spacing) {
        nextAttrs.spacing = { ...nextAttrs.spacing, before: 0 };
      }
    }
  }
}

/**
 * Word/WPS default HTML auto paragraph spacing: between consecutive paragraph
 * blocks with both a positive after and before, keep only the larger gap
 * (matching `w:doNotUseHTMLParagraphAutoSpacing` absent/false), instead of
 * summing them. The larger side is kept on its original paragraph so page-break
 * handling continues to see the spacing on the correct side.
 */
function applyHtmlAutoParagraphSpacing(blocks: FlowBlock[]): void {
  for (let i = 0; i < blocks.length - 1; i++) {
    const curr = blocks[i];
    const next = blocks[i + 1];
    if (curr.kind !== 'paragraph' || next.kind !== 'paragraph') continue;
    const currAfter = getSpacingAfter(curr);
    const nextBefore = getSpacingBefore(next);
    if (currAfter <= 0 || nextBefore <= 0) continue;
    if (currAfter >= nextBefore) {
      if (next.attrs?.spacing) {
        next.attrs.spacing = { ...next.attrs.spacing, before: 0 };
      }
    } else if (curr.attrs?.spacing) {
      curr.attrs.spacing = { ...curr.attrs.spacing, after: 0 };
    }
  }
}

/**
 * Layout a document: convert blocks + measures into pages with positioned fragments.
 *
 * Algorithm:
 * 1. Walk blocks in order with their corresponding measures
 * 2. For each block, create appropriate fragment(s)
 * 3. Use paginator to manage page/column state
 * 4. Handle page breaks, section breaks, and keepNext chains
 */
export function layoutDocument(
  blocks: FlowBlock[],
  measures: Measure[],
  options: LayoutOptions = {} as LayoutOptions
): Layout {
  // Validate input
  if (blocks.length !== measures.length) {
    throw new Error(
      `layoutDocument: expected one measure per block (blocks=${blocks.length}, measures=${measures.length})`
    );
  }

  // Set up options with defaults
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const baseMargins = {
    top: options.margins?.top ?? DEFAULT_MARGINS.top,
    right: options.margins?.right ?? DEFAULT_MARGINS.right,
    bottom: options.margins?.bottom ?? DEFAULT_MARGINS.bottom,
    left: options.margins?.left ?? DEFAULT_MARGINS.left,
    header: options.margins?.header ?? options.margins?.top ?? DEFAULT_MARGINS.top,
    footer: options.margins?.footer ?? options.margins?.bottom ?? DEFAULT_MARGINS.bottom,
  };

  // Use document margins directly for WYSIWYG fidelity
  // Word uses fixed margins from the document - body content always starts at marginTop
  // If header content extends below marginTop, it overlaps (this matches Word behavior)
  // Note: headerContentHeights are still available for future use (e.g., warnings)
  void options.headerContentHeights;
  void options.footerContentHeights;
  void options.evenAndOddHeaders;

  const margins = { ...baseMargins };
  const finalPageSize = options.finalPageSize ?? pageSize;
  const finalMargins = options.finalMargins ?? margins;

  // Calculate content width
  const contentWidth = pageSize.w - margins.left - margins.right;
  if (contentWidth <= 0) {
    throw new Error('layoutDocument: page size and margins yield no content area');
  }

  // ECMA-376 §17.6.22: each section break carries the CURRENT section's
  // properties; `w:type` describes how that section starts relative to the
  // previous one.
  const bodyConfig: SectionLayoutConfig = {
    pageSize,
    margins,
    columns: options.columns,
    headerFooterRefs: options.headerFooterRefs,
    titlePg: options.titlePage,
  };
  const finalConfig: SectionLayoutConfig = {
    pageSize: finalPageSize,
    margins: finalMargins,
    columns: options.columns,
    headerFooterRefs: options.finalHeaderFooterRefs ?? options.headerFooterRefs,
    titlePg: options.finalTitlePage ?? options.titlePage,
  };
  const { configs: sectionConfigs, breakIndices } = collectSectionConfigs(
    blocks,
    bodyConfig,
    finalConfig
  );
  const sectionBreakTypes = [
    ...breakIndices.map((i) => (blocks[i] as SectionBreakBlock).type),
    options.bodyBreakType,
  ];

  const initialConfig = sectionConfigs[0] ?? bodyConfig;

  // Create paginator with first section geometry
  const paginator = createPaginator({
    pageSize: initialConfig.pageSize,
    margins: initialConfig.margins,
    columns: initialConfig.columns ?? DEFAULT_COLUMNS,
    footnoteReservedHeights: options.footnoteReservedHeights,
    sectionIndex: 0,
    headerFooterRefs: initialConfig.headerFooterRefs,
    titlePg: initialConfig.titlePg,
  });

  // Apply contextual spacing: suppress spaceBefore/spaceAfter between
  // consecutive paragraphs that both have contextualSpacing=true and share
  // the same styleId (OOXML spec 17.3.1.9 / ECMA-376 §17.3.1.9).
  applyContextualSpacing(blocks);
  if (options.collapseParagraphSpacing) applyHtmlAutoParagraphSpacing(blocks);

  // Pre-compute keepNext chains for pagination decisions
  const keepNextChains = computeKeepNextChains(blocks);
  const midChainIndices = getMidChainIndices(keepNextChains);

  // Process each block, tracking section break index with a counter (O(1) per break)
  let sectionIdx = 0;
  // Top Y (page-absolute) of the most recently laid-out paragraph's first
  // fragment. A `relFromV="paragraph"`/`"line"` anchored textbox (e.g. the
  // letterhead "Powered by:" box, extracted by `convertParagraphWithTextBoxes`
  // into a sibling block immediately after its source paragraph) must anchor to
  // that paragraph's TOP — exactly like the float-image path uses the anchor
  // paragraph's `fragment.y`. Using the post-paragraph `cursorY` instead placed
  // the box a paragraph-height too low, flipping it below a sibling image that
  // correctly anchored to the paragraph top. Undefined until the first
  // paragraph lays out.
  let lastParagraphTopY: number | undefined;

  // Floating tables with `w:tblpPr/@w:vertAnchor="text"` are anchored to the
  // paragraph that FOLLOWS the table (ECMA-376 floating table anchor), not to
  // the current flow cursor where the table happens to be encountered. Word /
  // WPS lay that following paragraph first and place the table at
  // `paragraphTop + tblpY`; placing it at `marginTop + tblpY` on the cursor's
  // current page pulled signature tables onto an earlier page and made them
  // overlap body text (template-383). Defer these tables until their anchor
  // paragraph is laid out.
  const deferredFloatingTables = new Map<number, number[]>();
  const deferredTableIndices = new Set<number>();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind !== 'table' || !b.floating || b.floating.vertAnchor !== 'text') continue;
    let anchorIndex = i + 1;
    while (anchorIndex < blocks.length && blocks[anchorIndex].kind !== 'paragraph') {
      anchorIndex++;
    }
    if (anchorIndex < blocks.length) {
      const list = deferredFloatingTables.get(anchorIndex);
      if (list) list.push(i);
      else deferredFloatingTables.set(anchorIndex, [i]);
      deferredTableIndices.add(i);
    }
  }

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const measure = measures[i];

    // Handle pageBreakBefore on paragraphs
    if (hasPageBreakBefore(block)) {
      paginator.forcePageBreak();
    }

    // Handle keepNext chains - if this is a chain start, check if chain fits
    const chain = keepNextChains.get(i);
    if (chain && !midChainIndices.has(i)) {
      const chainHeight = calculateChainHeight(chain, blocks, measures);
      const state = paginator.getCurrentState();
      const availableHeight = paginator.getAvailableHeight();
      const pageContentHeight = state.contentBottom - state.topMargin;

      // Only move to new page if:
      // 1. Chain fits on a blank page (avoid infinite loop for oversized chains)
      // 2. Chain doesn't fit in current available space
      // 3. Current page already has content
      if (
        chainHeight <= pageContentHeight &&
        chainHeight > availableHeight &&
        state.page.fragments.length > 0
      ) {
        paginator.forcePageBreak();
      }
    }

    switch (block.kind) {
      case 'paragraph': {
        const pageBefore = paginator.getCurrentState().page;
        const pageIndexBefore = paginator.pages.indexOf(pageBefore);
        layoutParagraph(
          block,
          measure as ParagraphMeasure,
          paginator,
          paginator.getCurrentColumnContentWidth()
        );
        // Find the paragraph's first fragment (fromLine 0). It can land on a
        // page after `pageBefore` when the whole paragraph is pushed by
        // keepLines / widow control / an internal page break.
        let anchorPage = paginator.getCurrentState().page;
        let anchorY: number | undefined;
        for (let pi = Math.max(0, pageIndexBefore); pi < paginator.pages.length; pi++) {
          const pg = paginator.pages[pi];
          const frag = pg.fragments.find(
            (f) =>
              f.kind === 'paragraph' &&
              f.blockId === block.id &&
              (f as ParagraphFragment).fromLine === 0
          ) as ParagraphFragment | undefined;
          if (frag) {
            anchorPage = pg;
            anchorY = frag.y;
            break;
          }
        }
        // Fallback for an empty paragraph that produced no fromLine-0 fragment.
        if (anchorY === undefined) {
          const currentPage = paginator.getCurrentState().page;
          if (currentPage === pageBefore) {
            const frag = currentPage.fragments.find(
              (f) => f.kind === 'paragraph' && f.blockId === block.id
            ) as ParagraphFragment | undefined;
            if (frag) {
              anchorPage = currentPage;
              anchorY = frag.y;
            }
          }
        }
        if (anchorY !== undefined) lastParagraphTopY = anchorY;

        // Place floating tables anchored to this paragraph (they float, so
        // they do not advance the cursor for blocks that follow).
        const anchoredTables = deferredFloatingTables.get(i);
        if (anchoredTables && anchorY !== undefined) {
          for (const ti of anchoredTables) {
            layoutFloatingTable(
              blocks[ti] as TableBlock,
              measures[ti] as TableMeasure,
              paginator,
              paginator.getContentWidth(),
              { page: anchorPage, y: anchorY }
            );
          }
        }
        break;
      }

      case 'table':
        if (deferredTableIndices.has(i)) {
          // Laid out after its anchor paragraph is placed.
          break;
        }
        if (block.floating) {
          layoutFloatingTable(
            block,
            measure as TableMeasure,
            paginator,
            paginator.getContentWidth()
          );
        } else {
          layoutTable(block, measure as TableMeasure, paginator);
        }
        break;

      case 'image':
        layoutImage(block, measure as ImageMeasure, paginator);
        break;

      case 'textBox': {
        const tb = block as TextBoxBlock;
        // A textBox carries an `anchor` only when it came from a genuinely
        // positioned source (DrawingML `wp:anchor` or VML `position:absolute`)
        // — those float and must NOT reserve in-flow space (Word flows text
        // independently). Inline textboxes (no anchor) keep the in-flow
        // reservation, which is the d8b85d1 regression guard.
        if (tb.anchor) {
          // A behind-doc shape anchored relative to a PARAGRAPH (not the page —
          // page-relative behind-doc is a watermark and must never reserve)
          // occupies a vertical band the flow must leave empty, even though the
          // box paints behind the text. A VML `<v:group>` expands into several
          // sibling anchored textboxes (the SDS hazard box = border + label +
          // value + statement), so reserve ONCE for the whole consecutive
          // cluster — the band from the shallowest child top to the deepest
          // child bottom — rather than per child (which would over-reserve).
          if (reservesBehindDocBand(tb)) {
            const cluster = collectBehindDocCluster(blocks, i);
            for (let k = i; k <= cluster.endIndex; k++) {
              layoutAnchoredTextBox(
                blocks[k] as TextBoxBlock,
                measures[k] as TextBoxMeasure,
                paginator,
                lastParagraphTopY
              );
            }
            paginator.reserveSpace(cluster.bandHeight);
            i = cluster.endIndex; // for-loop ++ advances past the cluster
            break;
          }
          layoutAnchoredTextBox(tb, measure as TextBoxMeasure, paginator, lastParagraphTopY);
        } else {
          layoutTextBox(tb, measure as TextBoxMeasure, paginator);
        }
        break;
      }

      case 'pageBreak':
        paginator.forcePageBreak();
        break;

      case 'columnBreak':
        paginator.forceColumnBreak();
        break;

      case 'sectionBreak': {
        // Use the NEXT section's columns; for break type, prefer next section's
        // type but fall back to current break's type (preserves explicit 'continuous')
        const nextType = sectionBreakTypes[sectionIdx + 1] ?? sectionBreakTypes[sectionIdx];
        const nextConfig = sectionConfigs[sectionIdx + 1] ?? initialConfig;
        handleSectionBreak(
          block as SectionBreakBlock,
          paginator,
          nextConfig,
          nextType,
          sectionIdx + 1
        );
        // A continuous break that enters a multi-column region: keep the whole
        // short region together rather than letting one column's overflow
        // spill as a stray narrow strip onto the next page (the SDS
        // label/value sections). handleSectionBreak has already set the
        // region's start Y via updateColumns; measure the region now (we have
        // the blocks + measures here) and push it whole if it won't fit.
        const nextCols = nextConfig.columns;
        if (nextType === 'continuous' && nextCols && nextCols.count > 1) {
          const regionHeight = computeColumnRegionHeight(blocks, measures, i, nextCols.count);
          paginator.ensureColumnRegionFits(regionHeight);
        }
        sectionIdx++;
        break;
      }
    }
  }

  // Ensure at least one page exists
  if (paginator.pages.length === 0) {
    paginator.getCurrentState();
  }

  return {
    pageSize,
    pages: paginator.pages,
    columns: options.columns,
    pageGap: options.pageGap,
  };
}

/**
 * Layout a paragraph block onto pages.
 */
function layoutParagraph(
  block: ParagraphBlock,
  measure: ParagraphMeasure,
  paginator: ReturnType<typeof createPaginator>,
  contentWidth: number
): void {
  if (measure.kind !== 'paragraph') {
    throw new Error(`layoutParagraph: expected paragraph measure`);
  }

  const lines = measure.lines;
  if (lines.length === 0) {
    // Empty paragraph - still takes up space based on spacing
    const spaceBefore = getSpacingBefore(block);
    const spaceAfter = getSpacingAfter(block);
    const state = paginator.getCurrentState();

    // Create minimal fragment
    const fragment: ParagraphFragment = {
      kind: 'paragraph',
      blockId: block.id,
      x: paginator.getColumnX(state.columnIndex),
      y: state.cursorY + spaceBefore,
      width: contentWidth,
      height: 0,
      fromLine: 0,
      toLine: 0,
      pmStart: block.pmStart,
      pmEnd: block.pmEnd,
    };

    paginator.addFragment(fragment, 0, spaceBefore, spaceAfter);
    return;
  }

  const spaceBefore = getSpacingBefore(block);
  const spaceAfter = getSpacingAfter(block);

  // A list marker that could not fit on the first line is painted on its own
  // row above the text (see measureParagraph / listMarker.ts). The line loop
  // below only sums `lines[]`, so reserve that row here too — otherwise the
  // fragment is one line short and every following block is painted on top of
  // it (CJK "第X条" headings, template-618).
  const markerLineHeight = measure.listMarkerOwnLine ? lines[0].lineHeight : 0;

  // Try to fit all lines on current page/column
  let currentLineIndex = 0;

  while (currentLineIndex < lines.length) {
    const state = paginator.getCurrentState();
    const availableHeight = paginator.getAvailableHeight();

    // Calculate how many lines fit
    let linesHeight = currentLineIndex === 0 ? markerLineHeight : 0;
    let fittingLines = 0;

    for (let j = currentLineIndex; j < lines.length; j++) {
      const lineHeight = lines[j].lineHeight;
      const totalWithLine = linesHeight + lineHeight;

      // Add space before only for first fragment
      const withSpacing =
        currentLineIndex === 0 && j === currentLineIndex
          ? totalWithLine + spaceBefore
          : totalWithLine;

      if (withSpacing <= availableHeight || fittingLines === 0) {
        linesHeight = totalWithLine;
        fittingLines++;
      } else {
        break;
      }
    }

    // Widow/orphan control (OOXML §17.3.1.44 `w:widowControl`, Word default ON):
    // keep at least two lines of a paragraph together on each side of a
    // page/column break. An explicit `w:widowControl w:val="0"` turns the guard
    // off — Word/WPS then let a lone line sit at the foot of a page (or start
    // one on the next page).
    if (lines.length >= 2 && fittingLines > 0 && block.attrs?.widowControl !== false) {
      const remainingAfter = lines.length - currentLineIndex - fittingLines;
      const st = paginator.getCurrentState();
      const atRegionTop = st.cursorY <= st.topMargin + 0.5;

      if (remainingAfter > 0 && currentLineIndex === 0 && fittingLines < 2 && !atRegionTop) {
        // Orphan: fewer than two opening lines would sit before the break.
        // Push the whole paragraph to the next page/column.
        paginator.forcePageBreak();
        continue;
      }
      if (remainingAfter === 1) {
        // Widow: exactly one line would be stranded after the break.
        const minThisSide = currentLineIndex === 0 ? 2 : 1;
        if (fittingLines - 1 >= minThisSide) {
          // Pull one line down so two travel together.
          fittingLines -= 1;
          linesHeight = currentLineIndex === 0 ? markerLineHeight : 0;
          for (let j = currentLineIndex; j < currentLineIndex + fittingLines; j++) {
            linesHeight += lines[j].lineHeight;
          }
        } else if (!atRegionTop) {
          // Reducing would orphan the opening — move the whole paragraph.
          paginator.forcePageBreak();
          continue;
        }
        // else: at region top and unsatisfiable (paragraph taller than the
        // page) — accept rather than loop forever.
      }
    }

    // Create fragment for these lines
    const isFirstFragment = currentLineIndex === 0;
    const isLastFragment = currentLineIndex + fittingLines >= lines.length;
    const effectiveSpaceBefore = isFirstFragment ? spaceBefore : 0;
    const effectiveSpaceAfter = isLastFragment ? spaceAfter : 0;

    const fragment: ParagraphFragment = {
      kind: 'paragraph',
      blockId: block.id,
      x: paginator.getColumnX(state.columnIndex),
      y: 0, // Will be set by addFragment
      width: contentWidth,
      height: linesHeight,
      fromLine: currentLineIndex,
      toLine: currentLineIndex + fittingLines,
      pmStart: block.pmStart,
      pmEnd: block.pmEnd,
      continuesFromPrev: !isFirstFragment,
      continuesOnNext: !isLastFragment,
    };

    const result = paginator.addFragment(
      fragment,
      linesHeight,
      effectiveSpaceBefore,
      effectiveSpaceAfter
    );
    fragment.y = result.y;

    currentLineIndex += fittingLines;

    // If more lines remain, advance to next column/page
    if (currentLineIndex < lines.length) {
      paginator.ensureFits(lines[currentLineIndex].lineHeight);
    }
  }
}

/**
 * Count consecutive header rows at the start of a table.
 * Header rows are marked with isHeader: true in the block data.
 */
function countHeaderRows(block: TableBlock): number {
  let count = 0;
  for (const row of block.rows) {
    if (row.isHeader) {
      count++;
    } else {
      break;
    }
  }
  return count;
}

/**
 * Calculate total height of header rows from their measures.
 */
export function getHeaderRowsHeight(measure: TableMeasure, headerRowCount: number): number {
  let height = 0;
  for (let i = 0; i < headerRowCount && i < measure.rows.length; i++) {
    height += measure.rows[i].height;
  }
  return height;
}

/**
 * Layout a table block onto pages.
 */
function layoutTable(
  block: TableBlock,
  measure: TableMeasure,
  paginator: ReturnType<typeof createPaginator>
): void {
  if (measure.kind !== 'table') {
    throw new Error(`layoutTable: expected table measure`);
  }

  const rows = measure.rows;
  if (rows.length === 0) {
    return;
  }

  // Detect header rows (consecutive rows at start with isHeader: true)
  const headerRowCount = countHeaderRows(block);
  const headerRowsHeight = getHeaderRowsHeight(measure, headerRowCount);

  let currentRowIndex = 0;
  // Vertical offset already placed within the current row (non-zero only when
  // a tall row is split across pages/columns).
  let currentRowOffset = 0;

  while (currentRowIndex < rows.length) {
    const state = paginator.getCurrentState();
    const rawAvailableHeight = paginator.getAvailableHeight();
    const isFirstFragment = currentRowIndex === 0 && currentRowOffset === 0;

    // Account for trailing spacing from the previous block that addFragment
    // will consume. We pass spaceBefore=0 for tables, so the overhead is just
    // trailingSpacing (paginator does max(spaceBefore, trailingSpacing)).
    const pendingSpacing = isFirstFragment ? state.trailingSpacing : 0;
    const availableHeight = rawAvailableHeight - pendingSpacing;

    // For continuation fragments, we need space for header rows + at least one content row
    const headerOverhead = !isFirstFragment && headerRowCount > 0 ? headerRowsHeight : 0;
    const usableHeight = availableHeight - headerOverhead;

    const slices: ResolvedTableRowSlice[] = [];
    let usedHeight = 0;
    let nextRowIndex = currentRowIndex;
    let nextRowOffset = currentRowOffset;

    while (nextRowIndex < rows.length) {
      const rowMeasure = rows[nextRowIndex]!;
      const sourceRow = block.rows[nextRowIndex];
      const rowStart = nextRowOffset;
      const remainingRowHeight = rowMeasure.height - rowStart;
      const spaceLeft = usableHeight - usedHeight;

      if (remainingRowHeight <= spaceLeft + 0.01) {
        slices.push({
          rowIndex: nextRowIndex,
          startOffset: rowStart,
          endOffset: rowMeasure.height,
          top: usedHeight,
          height: remainingRowHeight,
        });
        usedHeight += remainingRowHeight;
        nextRowIndex++;
        nextRowOffset = 0;
        continue;
      }

      // Row does not fit completely. If it is splittable, cut it at the
      // largest text-line boundary that fits in the remaining space.
      if (sourceRow && canSplitTableRow(sourceRow, rowMeasure) && spaceLeft > 0.5) {
        const cutOffset = computeTableRowCutHeight(
          sourceRow,
          rowMeasure,
          rowStart,
          rowStart + spaceLeft
        );
        if (cutOffset > rowStart + 0.5) {
          const sliceHeight = cutOffset - rowStart;
          slices.push({
            rowIndex: nextRowIndex,
            startOffset: rowStart,
            endOffset: cutOffset,
            top: usedHeight,
            height: sliceHeight,
          });
          usedHeight += sliceHeight;
          nextRowOffset = cutOffset;
        }
      }
      break;
    }

    if (slices.length === 0) {
      // Nothing from the current row position fits on this page. If the page
      // is already empty (or this is the first fragment), fall back to placing
      // the whole row with overflow — mirrors the old atomic-row behavior.
      if (isFirstFragment || state.cursorY <= state.topMargin + 0.01) {
        const rowHeight = rows[currentRowIndex]!.height - currentRowOffset;
        slices.push({
          rowIndex: currentRowIndex,
          startOffset: currentRowOffset,
          endOffset: rows[currentRowIndex]!.height,
          top: 0,
          height: rowHeight,
        });
        usedHeight = rowHeight;
        nextRowIndex = currentRowIndex + 1;
        nextRowOffset = 0;
      } else {
        paginator.ensureFits(rows[currentRowIndex]!.height - currentRowOffset + headerOverhead);
        continue;
      }
    }

    const firstSlice = slices[0]!;
    const lastSlice = slices[slices.length - 1]!;
    const fragmentHeight = usedHeight + headerOverhead;
    const continuesOnNext = nextRowIndex < rows.length;
    const allFullRows = slices.every(
      (slice) =>
        slice.startOffset <= 0.01 && slice.endOffset >= (rows[slice.rowIndex]?.height ?? 0) - 0.01
    );

    // Calculate x position based on table justification and indent
    let desiredX = paginator.getColumnX(state.columnIndex);
    if (block.justification === 'center') {
      desiredX = desiredX + (paginator.columnWidth - measure.totalWidth) / 2;
    } else if (block.justification === 'right') {
      desiredX = desiredX + paginator.columnWidth - measure.totalWidth;
    } else if (block.indent) {
      desiredX += block.indent;
    }

    const fragment: TableFragment = {
      kind: 'table',
      blockId: block.id,
      x: desiredX,
      y: 0, // Will be set by addFragment
      width: measure.totalWidth,
      height: fragmentHeight,
      fromRow: firstSlice.rowIndex,
      toRow: lastSlice.rowIndex + 1,
      pmStart: block.pmStart,
      pmEnd: block.pmEnd,
      continuesFromPrev: !isFirstFragment,
      continuesOnNext,
      headerRowCount: !isFirstFragment && headerRowCount > 0 ? headerRowCount : undefined,
      ...(allFullRows
        ? {}
        : {
            rowSlices: slices.map(({ rowIndex, startOffset, endOffset }) => ({
              rowIndex,
              startOffset,
              endOffset,
            })),
          }),
    };

    const result = paginator.addFragment(fragment, fragmentHeight, 0, 0);
    fragment.y = result.y;
    fragment.x = desiredX;

    currentRowIndex = nextRowIndex;
    currentRowOffset = nextRowOffset;

    // If more rows/remainder remain, advance to next column/page
    if (continuesOnNext) {
      // Need space for at least one content row plus repeated header rows
      const nextRowHeight =
        rows[currentRowIndex]!.height -
        currentRowOffset +
        (headerRowCount > 0 ? headerRowsHeight : 0);
      paginator.ensureFits(nextRowHeight);
    }
  }
}

/**
 * Layout a floating table (anchored) without advancing the cursor.
 */
function layoutFloatingTable(
  block: TableBlock,
  measure: TableMeasure,
  paginator: ReturnType<typeof createPaginator>,
  contentWidth: number,
  textAnchor?: { page: Page; y: number }
): void {
  if (measure.kind !== 'table') {
    throw new Error(`layoutFloatingTable: expected table measure`);
  }

  const state = paginator.getCurrentState();
  const floating = block.floating;
  const page = textAnchor?.page ?? state.page;
  const margins = page.margins;

  const tableWidth = measure.totalWidth;
  const tableHeight = measure.totalHeight;

  const contentHeight = page.size.h - margins.top - margins.bottom;

  // Default anchor base (content area)
  let baseX = margins.left;
  let baseY = margins.top;

  if (floating?.horzAnchor === 'page') baseX = 0;
  if (floating?.vertAnchor === 'page') baseY = 0;
  // `vertAnchor="text"` anchors to the top of the following paragraph.
  if (floating?.vertAnchor === 'text' && textAnchor) baseY = textAnchor.y;

  // Determine X position
  let x = paginator.getColumnX(state.columnIndex);
  if (floating?.tblpX !== undefined) {
    x = baseX + floating.tblpX;
  } else if (floating?.tblpXSpec) {
    const spec = floating.tblpXSpec;
    if (spec === 'left' || spec === 'inside') {
      x = baseX;
    } else if (spec === 'right' || spec === 'outside') {
      x = baseX + contentWidth - tableWidth;
    } else if (spec === 'center') {
      x = baseX + (contentWidth - tableWidth) / 2;
    }
  } else if (block.justification === 'center') {
    x = baseX + (contentWidth - tableWidth) / 2;
  } else if (block.justification === 'right') {
    x = baseX + contentWidth - tableWidth;
  }

  // Determine Y position
  let y = state.cursorY;
  let usedExplicitY = false;
  if (floating?.tblpY !== undefined) {
    y = baseY + floating.tblpY;
    usedExplicitY = true;
  } else if (floating?.tblpYSpec) {
    usedExplicitY = true;
    const spec = floating.tblpYSpec;
    if (spec === 'top') {
      y = baseY;
    } else if (spec === 'bottom') {
      y = baseY + contentHeight - tableHeight;
    } else if (spec === 'center') {
      y = baseY + (contentHeight - tableHeight) / 2;
    }
  }

  // If not explicitly positioned, ensure it fits on the current page
  if (!usedExplicitY) {
    const fitState = paginator.ensureFits(tableHeight);
    y = fitState.cursorY;
  }

  // Clamp within content area to avoid negative positions
  const minX = margins.left;
  const maxX = margins.left + contentWidth - tableWidth;
  if (Number.isFinite(maxX)) {
    x = Math.max(minX, Math.min(x, maxX));
  }

  const fragment: TableFragment = {
    kind: 'table',
    blockId: block.id,
    x,
    y,
    width: tableWidth,
    height: tableHeight,
    fromRow: 0,
    toRow: block.rows.length,
    pmStart: block.pmStart,
    pmEnd: block.pmEnd,
    isFloating: true,
  };

  // Add directly without advancing cursor (to the anchor paragraph's page for
  // deferred text-anchored tables, otherwise the current page).
  page.fragments.push(fragment);
}

/**
 * Layout an image block onto pages.
 */
function layoutImage(
  block: ImageBlock,
  measure: ImageMeasure,
  paginator: ReturnType<typeof createPaginator>
): void {
  if (measure.kind !== 'image') {
    throw new Error(`layoutImage: expected image measure`);
  }

  // Handle anchored images differently
  if (block.anchor?.isAnchored) {
    layoutAnchoredImage(block, measure, paginator);
    return;
  }

  // Inline image - ensure it fits
  const state = paginator.ensureFits(measure.height);

  const fragment: ImageFragment = {
    kind: 'image',
    blockId: block.id,
    x: paginator.getColumnX(state.columnIndex),
    y: 0, // Will be set by addFragment
    width: measure.width,
    height: measure.height,
    pmStart: block.pmStart,
    pmEnd: block.pmEnd,
  };

  const result = paginator.addFragment(fragment, measure.height, 0, 0);
  fragment.y = result.y;
}

/**
 * Layout an anchored (floating) image.
 */
function layoutAnchoredImage(
  block: ImageBlock,
  measure: ImageMeasure,
  paginator: ReturnType<typeof createPaginator>
): void {
  const state = paginator.getCurrentState();
  const anchor = block.anchor!;

  // Position based on anchor offsets
  const x = anchor.offsetH ?? paginator.getColumnX(state.columnIndex);
  const y = anchor.offsetV ?? state.cursorY;

  const fragment: ImageFragment = {
    kind: 'image',
    blockId: block.id,
    x,
    y,
    width: measure.width,
    height: measure.height,
    pmStart: block.pmStart,
    pmEnd: block.pmEnd,
    isAnchored: true,
    zIndex: anchor.behindDoc ? -1 : 1,
  };

  // Add directly to page without affecting cursor
  state.page.fragments.push(fragment);
}

/**
 * Layout a text box block onto pages.
 */
function layoutTextBox(
  block: TextBoxBlock,
  measure: TextBoxMeasure,
  paginator: ReturnType<typeof createPaginator>
): void {
  if (measure.kind !== 'textBox') {
    throw new Error(`layoutTextBox: expected textBox measure`);
  }

  const state = paginator.ensureFits(measure.height);

  const fragment: TextBoxFragment = {
    kind: 'textBox',
    blockId: block.id,
    x: paginator.getColumnX(state.columnIndex),
    y: 0,
    width: measure.width,
    height: measure.height,
    pmStart: block.pmStart,
    pmEnd: block.pmEnd,
  };

  const result = paginator.addFragment(fragment, measure.height, 0, 0);
  fragment.y = result.y;
}

/**
 * Does this anchored textbox reserve a vertical band in the flow?
 *
 * True only for behind-doc shapes anchored relative to a PARAGRAPH. The
 * paragraph-relative gate is the watermark guard: a page-relative behind-doc
 * shape (`relFromV === 'page'`) is a watermark / page-background and must NOT
 * push flow content. In-front floats also don't reserve (Word flows text
 * independently). See docs/internal/20 (B2).
 */
function reservesBehindDocBand(block: TextBoxBlock): boolean {
  const a = block.anchor;
  return !!a && a.behindDoc === true && a.relFromV === 'paragraph';
}

/**
 * Walk forward from `startIndex` over the run of CONSECUTIVE behind-doc,
 * paragraph-anchored textbox blocks (the expanded children of one VML
 * `<v:group>`). Returns the last index in the run and the height to reserve so
 * the flow resumes BELOW the cluster: the deepest child bottom,
 * `max(offsetV + height)`.
 *
 * Decorative hairline dividers (also behind-doc paragraph-anchored, but a lone
 * `height≈1` rect that merely overlays an existing border) must NOT push flow,
 * so a cluster whose tallest child is at or below a hairline threshold reserves
 * nothing. The SDS hazard group has real text children (heights 48/50/31) and
 * reserves ≈124px; an SDS divider (height 1) reserves 0.
 */
const HAIRLINE_RESERVE_FLOOR_PX = 4;
function collectBehindDocCluster(
  blocks: FlowBlock[],
  startIndex: number
): { endIndex: number; bandHeight: number } {
  let bottom = 0;
  let maxChildHeight = 0;
  let endIndex = startIndex;
  for (let k = startIndex; k < blocks.length; k++) {
    const b = blocks[k];
    if (b.kind !== 'textBox' || !reservesBehindDocBand(b as TextBoxBlock)) break;
    const tb = b as TextBoxBlock;
    const offsetV = tb.anchor?.offsetV ?? 0;
    const height = tb.height ?? 0;
    bottom = Math.max(bottom, offsetV + height);
    maxChildHeight = Math.max(maxChildHeight, height);
    endIndex = k;
  }
  const bandHeight = maxChildHeight > HAIRLINE_RESERVE_FLOOR_PX ? bottom : 0;
  return { endIndex, bandHeight };
}

/**
 * Layout an anchored (floating) text box: position absolutely from its
 * page/margin/column anchor and push WITHOUT advancing the cursor, so body
 * text flows independently (matching Word's wrap=none / behind-text shapes).
 * Mirrors `layoutAnchoredImage` but resolves the full `relativeFrom` band math.
 */
function layoutAnchoredTextBox(
  block: TextBoxBlock,
  measure: TextBoxMeasure,
  paginator: ReturnType<typeof createPaginator>,
  anchorParagraphTop?: number
): void {
  if (measure.kind !== 'textBox') {
    throw new Error(`layoutAnchoredTextBox: expected textBox measure`);
  }
  const state = paginator.getCurrentState();
  const page = state.page;
  const margins = page.margins;
  const anchor = block.anchor!;

  const contentWidth = page.size.w - margins.left - margins.right;
  const geom: AnchorGeometry = {
    pageWidth: page.size.w,
    pageHeight: page.size.h,
    marginLeft: margins.left,
    marginTop: margins.top,
    contentWidth,
    contentHeight: page.size.h - margins.top - margins.bottom,
    // Content-relative column origin (single-column ≈ 0).
    columnX: paginator.getColumnX(state.columnIndex) - margins.left,
    columnWidth: contentWidth,
  };

  // Block anchor offsets are PIXELS (converted in toProseDoc); resolveAnchor*
  // expects EMU (it converts internally), so round-trip back to EMU.
  const toEmu = (px: number | undefined) => (px != null ? pixelsToEmu(px) : undefined);
  const hSpec = {
    relativeTo: anchor.relFromH,
    align: anchor.alignH,
    posOffset: toEmu(anchor.offsetH),
  };
  const vSpec = {
    relativeTo: anchor.relFromV,
    align: anchor.alignV,
    posOffset: toEmu(anchor.offsetV),
  };

  // resolveAnchor* work in content-area coordinates; cursorY is page-absolute.
  // For a paragraph/line-relative anchor, the OOXML base is the TOP of the
  // anchoring paragraph (the run the drawing lives in), NOT the flow cursor —
  // which by now sits at that paragraph's BOTTOM. Use the recorded top of the
  // paragraph laid out immediately before this textbox (its source paragraph,
  // per `convertParagraphWithTextBoxes`) when available and on this page, so the
  // box shares the float-image path's anchor base. Other anchor frames
  // (page/margin) ignore the base, so the fallback is harmless for them.
  const isParaRelative = anchor.relFromV === 'paragraph' || anchor.relFromV === 'line';
  const paraTopOnThisPage =
    anchorParagraphTop !== undefined &&
    anchorParagraphTop >= margins.top &&
    anchorParagraphTop <= state.cursorY;
  const baseY =
    isParaRelative && paraTopOnThisPage ? (anchorParagraphTop as number) : state.cursorY;
  const contentBaseY = baseY - margins.top;
  const { x: cx } = resolveAnchorX(hSpec, measure.width, geom);
  const cy = resolveAnchorY(vSpec, measure.height, contentBaseY, geom);

  const fragment: TextBoxFragment = {
    kind: 'textBox',
    blockId: block.id,
    // applyFragmentStyles subtracts margins, so emit page-absolute coords.
    x: margins.left + cx,
    y: margins.top + cy,
    width: measure.width,
    height: measure.height,
    pmStart: block.pmStart,
    pmEnd: block.pmEnd,
    isAnchored: true,
    zIndex: anchor.behindDoc ? -1 : undefined,
  };
  page.fragments.push(fragment);
}

/**
 * Handle a section break block.
 * @param block - The section break block (current section's properties)
 * @param paginator - The paginator instance
 * @param nextSectionConfig - Page layout for the NEXT section
 * @param nextSectionType - Break type of the NEXT section (how it starts relative to current)
 */
function handleSectionBreak(
  _block: SectionBreakBlock,
  paginator: ReturnType<typeof createPaginator>,
  nextSectionConfig: SectionLayoutConfig,
  nextSectionType?: SectionBreakBlock['type'],
  nextSectionIndex?: number
): void {
  // ECMA-376 §17.6.22: w:type specifies how the NEXT section starts relative to this one.
  // Default is 'nextPage' when w:type is absent.
  const breakType = nextSectionType ?? 'nextPage';
  const sectionMeta = {
    sectionIndex: nextSectionIndex ?? 0,
    headerFooterRefs: nextSectionConfig.headerFooterRefs,
    titlePg: nextSectionConfig.titlePg,
  };

  switch (breakType) {
    case 'nextPage':
      paginator.updatePageLayout(
        nextSectionConfig.pageSize,
        nextSectionConfig.margins,
        true,
        sectionMeta
      );
      paginator.forcePageBreak();
      break;

    case 'evenPage': {
      paginator.updatePageLayout(
        nextSectionConfig.pageSize,
        nextSectionConfig.margins,
        true,
        sectionMeta
      );
      const state = paginator.forcePageBreak();
      // If landed on odd page, add another page
      if (state.page.number % 2 !== 0) {
        paginator.forcePageBreak();
      }
      break;
    }

    case 'oddPage': {
      paginator.updatePageLayout(
        nextSectionConfig.pageSize,
        nextSectionConfig.margins,
        true,
        sectionMeta
      );
      const state = paginator.forcePageBreak();
      // If landed on even page, add another page
      if (state.page.number % 2 === 0) {
        paginator.forcePageBreak();
      }
      break;
    }

    case 'continuous':
      // ECMA-376 §17.6.22: keep current page geometry; defer new size/margins
      // until the next natural page break. Columns apply immediately below.
      paginator.updatePageLayout(
        nextSectionConfig.pageSize,
        nextSectionConfig.margins,
        /* applyImmediately */ false,
        sectionMeta
      );
      break;
  }

  // Update column layout for the next section
  paginator.updateColumns(nextSectionConfig.columns ?? DEFAULT_COLUMNS);
}

// Re-export types
export * from './types';
export { createPaginator } from './paginator';
export type { PageState, PaginatorOptions, Paginator } from './paginator';
export {
  computeKeepNextChains,
  calculateChainHeight,
  getMidChainIndices,
  hasKeepLines,
  hasPageBreakBefore,
} from './keep-together';
export type { KeepNextChain } from './keep-together';
export {
  scheduleSectionBreak,
  applyPendingToActive,
  createInitialSectionState,
  getEffectiveMargins,
  getEffectivePageSize,
  getEffectiveColumns,
} from './section-breaks';
export type { SectionState, BreakDecision } from './section-breaks';
export type { FootnoteContent } from './types';
export { findPageIndexContainingPmPos } from './findPageIndexContainingPmPos';
export {
  getTableFragmentRowSlices,
  canSplitTableRow,
  computeTableRowCutHeight,
  tableCellBlockHeight,
} from './tableRowSlices';
export type { ResolvedTableRowSlice } from './tableRowSlices';
