/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * Table row slicing helpers.
 *
 * Word/WPS allow a tall table row (without `w:cantSplit`) to break across
 * pages: lines inside its cells flow onto the next page, and the page break
 * cuts between two text lines (never through a glyph). The paginator used to
 * keep every row atomic, which pushed tall rows wholly onto the next page and
 * shifted every following page in contract templates with form tables.
 */

import type {
  FlowBlock,
  Measure,
  ParagraphBlock,
  ParagraphMeasure,
  TableCell,
  TableCellMeasure,
  TableFragment,
  TableMeasure,
  TableRow,
  TableRowMeasure,
} from './types';

export interface ResolvedTableRowSlice {
  rowIndex: number;
  startOffset: number;
  endOffset: number;
  /** Top of this slice within the table fragment (excluding repeated header rows). */
  top: number;
  height: number;
}

/** Resolve the visible row slices of a table fragment, including full-row fragments. */
export function getTableFragmentRowSlices(
  fragment: TableFragment,
  measure: TableMeasure
): ResolvedTableRowSlice[] {
  const result: ResolvedTableRowSlice[] = [];
  if (fragment.rowSlices && fragment.rowSlices.length > 0) {
    let top = 0;
    for (const slice of fragment.rowSlices) {
      const rowHeight = measure.rows[slice.rowIndex]?.height ?? 0;
      const endOffset = Math.min(slice.endOffset, rowHeight);
      const startOffset = Math.min(slice.startOffset, endOffset);
      const height = Math.max(0, endOffset - startOffset);
      result.push({ ...slice, startOffset, endOffset, top, height });
      top += height;
    }
    return result;
  }

  let top = 0;
  for (let r = fragment.fromRow; r < fragment.toRow && r < measure.rows.length; r++) {
    const height = measure.rows[r]?.height ?? 0;
    result.push({ rowIndex: r, startOffset: 0, endOffset: height, top, height });
    top += height;
  }
  return result;
}

function visualBlockHeight(measure: Measure): number {
  if (measure.kind === 'paragraph' || measure.kind === 'table') {
    return measure.totalHeight ?? 0;
  }
  if ('height' in measure && typeof measure.height === 'number') return measure.height;
  return 0;
}

interface CellLineSpan {
  top: number;
  bottom: number;
  /** False for empty/whitespace-only lines — splitting there doesn't clip glyphs. */
  visible: boolean;
}

function lineHasVisibleContent(
  sourceBlock: FlowBlock | undefined,
  measure: ParagraphMeasure,
  lineIndex: number
): boolean {
  if (!sourceBlock || sourceBlock.kind !== 'paragraph') return true;
  const block = sourceBlock as ParagraphBlock;
  const line = measure.lines[lineIndex];
  if (!line) return false;
  for (let ri = line.fromRun; ri <= line.toRun && ri < block.runs.length; ri++) {
    const run = block.runs[ri];
    if (!run) continue;
    if (run.kind === 'text') {
      const text = run.text ?? '';
      const start = ri === line.fromRun ? line.fromChar : 0;
      const end = ri === line.toRun ? line.toChar : text.length;
      if (text.slice(start, end).trim().length > 0) return true;
    } else if (run.kind === 'image' || run.kind === 'lineBreak' || run.kind === 'tab') {
      return true;
    } else if (run.kind === 'field') {
      if ((run.fallback ?? '').trim().length > 0) return true;
    }
  }
  return false;
}

function collectCellLineSpans(
  sourceCell: TableCell | undefined,
  cellMeasure: TableCellMeasure,
  rowHeight: number
): CellLineSpan[] {
  let contentHeight = 0;
  for (const blockMeasure of cellMeasure.blocks) {
    contentHeight += visualBlockHeight(blockMeasure);
  }

  const padTop = sourceCell?.padding?.top ?? 0;
  const padBottom = sourceCell?.padding?.bottom ?? 0;
  const align = sourceCell?.verticalAlign;
  const available = Math.max(0, rowHeight - padTop - padBottom - contentHeight);

  let blockTop = padTop;
  if (align === 'center') blockTop += available / 2;
  else if (align === 'bottom') blockTop += available;

  const spans: CellLineSpan[] = [];
  for (let blockIndex = 0; blockIndex < cellMeasure.blocks.length; blockIndex++) {
    const blockMeasure = cellMeasure.blocks[blockIndex]!;
    if (blockMeasure.kind === 'paragraph') {
      const paragraphMeasure = blockMeasure as ParagraphMeasure;
      const sourceBlock = sourceCell?.blocks[blockIndex] as FlowBlock | undefined;
      let lineTop = blockTop;
      for (let li = 0; li < paragraphMeasure.lines.length; li++) {
        const line = paragraphMeasure.lines[li]!;
        spans.push({
          top: lineTop,
          bottom: lineTop + line.lineHeight,
          visible: lineHasVisibleContent(sourceBlock, paragraphMeasure, li),
        });
        lineTop += line.lineHeight;
      }
      blockTop += Math.max(paragraphMeasure.totalHeight, lineTop - blockTop);
    } else {
      blockTop += visualBlockHeight(blockMeasure);
    }
  }
  return spans;
}

/**
 * Rows can be split only when every cell holds plain paragraph content (the
 * common contract form-table shape); nested tables / vertical merges keep the
 * legacy atomic-row behavior.
 */
export function canSplitTableRow(sourceRow: TableRow, rowMeasure: TableRowMeasure): boolean {
  if (sourceRow.cantSplit) return false;
  if (sourceRow.heightRule === 'exact') return false;
  if (rowMeasure.cells.length !== sourceRow.cells.length) return false;
  for (const cell of sourceRow.cells) {
    if ((cell.rowSpan ?? 1) > 1) return false;
    for (const block of cell.blocks as FlowBlock[]) {
      if (block.kind !== 'paragraph') return false;
    }
  }
  return true;
}

/**
 * Largest row offset in `(startOffset, min(rowHeight, maxEndOffset)]` that
 * doesn't cut through any cell text line. Returns `startOffset` when no
 * progress is possible (caller should move to the next page).
 */
export function computeTableRowCutHeight(
  sourceRow: TableRow,
  rowMeasure: TableRowMeasure,
  startOffset: number,
  maxEndOffset: number
): number {
  const limit = Math.min(rowMeasure.height, maxEndOffset);
  if (limit <= startOffset + 0.5) return startOffset;

  const cellLines: CellLineSpan[][] = [];
  const allLines: CellLineSpan[] = [];
  for (let i = 0; i < rowMeasure.cells.length; i++) {
    const lines = collectCellLineSpans(sourceRow.cells[i], rowMeasure.cells[i]!, rowMeasure.height);
    cellLines.push(lines);
    allLines.push(...lines);
  }

  const candidates = new Set<number>([limit]);
  for (const line of allLines) {
    if (!line.visible) continue;
    if (line.top > startOffset && line.top <= limit) candidates.add(line.top);
    if (line.bottom > startOffset && line.bottom <= limit) candidates.add(line.bottom);
  }

  const crossesLine = (height: number): boolean => {
    for (const lines of cellLines) {
      for (const line of lines) {
        if (!line.visible) continue;
        if (height > line.top + 0.05 && height < line.bottom - 0.05) return true;
      }
    }
    return false;
  };

  const sorted = [...candidates].sort((a, b) => b - a);
  for (const candidate of sorted) {
    if (candidate <= startOffset + 0.5) continue;
    if (!crossesLine(candidate)) return candidate;
  }
  return startOffset;
}

/** Render helper: visual height of a cell block measure (used by slice renderer). */
export function tableCellBlockHeight(
  block: FlowBlock | undefined,
  blockMeasure: Measure | undefined
): number {
  if (!block || !blockMeasure) return 0;
  if (block.kind === 'paragraph' && blockMeasure.kind === 'paragraph') {
    const paragraphBlock = block as ParagraphBlock;
    const paragraphMeasure = blockMeasure as ParagraphMeasure;
    const nonEmptyRuns = paragraphBlock.runs.filter(
      (run) => run.kind !== 'text' || run.text.length > 0
    );
    const imageOnlySingleLine =
      paragraphMeasure.lines.length === 1 &&
      nonEmptyRuns.length > 0 &&
      nonEmptyRuns.every((run) => run.kind === 'image');
    if (imageOnlySingleLine) {
      const maxImageHeight = nonEmptyRuns.reduce(
        (maxHeight, run) => (run.kind === 'image' ? Math.max(maxHeight, run.height) : maxHeight),
        0
      );
      return (
        (paragraphBlock.attrs?.spacing?.before ?? 0) +
        maxImageHeight +
        (paragraphBlock.attrs?.spacing?.after ?? 0)
      );
    }
  }
  return visualBlockHeight(blockMeasure);
}
