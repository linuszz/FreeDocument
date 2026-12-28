/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

/**
 * UnifiedSidebar
 *
 * Renders sidebar items from any source (comments, template tags, plugins)
 * in a single column with shared collision avoidance and positioning.
 */

import React, { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import type { ReactSidebarItem, RenderedDomContext } from '../plugin-api/types';
import {
  SIDEBAR_WIDTH,
  SIDEBAR_PAGE_GAP,
  SIDEBAR_DOCUMENT_SHIFT,
  MIN_CARD_GAP,
} from './sidebar/constants';
import { resolveItemPositions } from './sidebar/resolveItemPositions';
import { PanelState } from './ui/PanelState';
import { useTranslation } from '../i18n';

export { SIDEBAR_WIDTH, SIDEBAR_PAGE_GAP, SIDEBAR_DOCUMENT_SHIFT } from './sidebar/constants';

export interface UnifiedSidebarProps {
  items: ReactSidebarItem[];
  anchorPositions: Map<string, number>;
  renderedDomContext: RenderedDomContext | null;
  pageWidth: number;
  zoom: number;
  editorContainerRef: React.RefObject<HTMLDivElement | null>;
  onExpandedItemChange?: (itemId: string | null) => void;
  /** Controlled: sidebar item to expand based on cursor position. */
  activeItemId?: string | null;
  /**
   * Whether the comments panel is explicitly open. When there are no items,
   * an open panel shows a designed empty state; a closed one stays collapsed
   * (renders nothing). Defaults to false so a document with zero comments
   * never pops the rail open unbidden.
   */
  open?: boolean;
}

export function UnifiedSidebar({
  items,
  anchorPositions,
  renderedDomContext,
  pageWidth,
  zoom,
  editorContainerRef,
  onExpandedItemChange,
  activeItemId,
  open = false,
}: UnifiedSidebarProps) {
  const { t } = useTranslation();
  // Fully controlled: parent owns expansion state via activeItemId
  const expandedItem = activeItemId ?? null;
  // Ref keeps toggleExpand stable so card children don't re-render on every cursor move
  const expandedItemRef = useRef(expandedItem);
  expandedItemRef.current = expandedItem;

  const [initialPositionsDone, setInitialPositionsDone] = useState(false);
  const cardHeightsRef = useRef<Map<string, number>>(new Map());
  const lastKnownRef = useRef<Map<string, number>>(new Map());
  const knownCardsRef = useRef<Set<string>>(new Set());
  const sidebarRef = useRef<HTMLDivElement>(null);
  const cardElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  // Stable ref callbacks per item ID — avoids creating new closures on every render
  const measureRefsRef = useRef<Map<string, (el: HTMLDivElement | null) => void>>(new Map());

  const [positionVersion, setPositionVersion] = useState(0);

  const resolved = useMemo(
    () =>
      resolveItemPositions(
        items,
        anchorPositions,
        renderedDomContext,
        zoom,
        cardHeightsRef.current,
        lastKnownRef.current
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, anchorPositions, renderedDomContext, zoom, positionVersion]
  );

  const hasPositions = resolved.length > 0;

  // Build position map for O(1) lookup by item ID
  const positionMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of resolved) {
      map.set(r.item.id, r.y);
    }
    return map;
  }, [resolved]);

  // Anchorless items (empty point comments, nested/non-text comment ranges)
  // still need a visible slot instead of being hidden with visibility:hidden /
  // opacity:0. Find the first free vertical gap (starting from the top of the
  // document) so fallback cards stay near the visible first page rather than
  // being pushed past the end of a long document.
  const fallbackPositions = useMemo(() => {
    const fallback = new Map<string, number>();
    const occupied: Array<{ start: number; end: number }> = resolved.map((pos) => {
      const height = cardHeightsRef.current.get(pos.item.id) ?? pos.item.estimatedHeight ?? 80;
      return { start: pos.y, end: pos.y + height };
    });
    occupied.sort((a, b) => a.start - b.start);

    for (const item of items) {
      if (positionMap.has(item.id)) continue;
      const height = cardHeightsRef.current.get(item.id) ?? item.estimatedHeight ?? 80;
      let candidate = 0;
      for (const span of occupied) {
        if (candidate + height + MIN_CARD_GAP <= span.start) break;
        if (candidate < span.end + MIN_CARD_GAP) {
          candidate = span.end + MIN_CARD_GAP;
        }
      }
      fallback.set(item.id, candidate);
      occupied.push({ start: candidate, end: candidate + height });
      occupied.sort((a, b) => a.start - b.start);
    }
    return fallback;
    // positionVersion/items/positionMap are the reactive inputs; cardHeightsRef
    // is a ref read intentionally re-run when positionVersion bumps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, positionMap, resolved, positionVersion]);

  // Track newly positioned cards in an effect (not during render)
  useEffect(() => {
    for (const r of resolved) {
      knownCardsRef.current.add(r.item.id);
    }
  }, [resolved]);

  // Re-measure card heights and bump positionVersion only if anything
  // changed, so the collision-avoidance useMemo re-runs with real sizes.
  // Reads are batched in a single rAF to avoid forced sync layout.
  const remeasureAll = useCallback(() => {
    let changed = false;
    for (const [id, el] of cardElsRef.current) {
      const h = el.offsetHeight;
      if (cardHeightsRef.current.get(id) !== h) {
        cardHeightsRef.current.set(id, h);
        changed = true;
      }
    }
    if (changed) setPositionVersion((v) => v + 1);
  }, []);

  // Items added/removed (incl. programmatic add via agent ref). The ref
  // callback captures heights only on mount, so re-measure once they've
  // committed (rAF) and again after layout settles (400ms).
  useEffect(() => {
    const raf = requestAnimationFrame(remeasureAll);
    const timerFull = setTimeout(() => {
      remeasureAll();
      setInitialPositionsDone(true);
    }, 400);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timerFull);
    };
  }, [items.length, remeasureAll]);

  useEffect(() => {
    const container = editorContainerRef?.current;
    if (!container) return;

    const observer = new ResizeObserver(() => {
      requestAnimationFrame(() => setPositionVersion((v) => v + 1));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [editorContainerRef]);

  // Re-measure on expand/collapse so collision avoidance uses up-to-date sizes.
  useEffect(() => {
    const raf = requestAnimationFrame(remeasureAll);
    return () => cancelAnimationFrame(raf);
  }, [expandedItem, remeasureAll]);

  // Watch expanded card for ongoing size changes (e.g. typing in reply input)
  useEffect(() => {
    if (!expandedItem) return;
    const el = cardElsRef.current.get(expandedItem);
    if (!el) {
      // Card just expanded but element not measured yet — trigger one recalc
      const raf = requestAnimationFrame(() => setPositionVersion((v) => v + 1));
      return () => cancelAnimationFrame(raf);
    }

    let rafId: number;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        cardHeightsRef.current.set(expandedItem, el.offsetHeight);
        setPositionVersion((v) => v + 1);
      });
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [expandedItem]);

  const getMeasureRef = useCallback((itemId: string): ((el: HTMLDivElement | null) => void) => {
    let fn = measureRefsRef.current.get(itemId);
    if (!fn) {
      fn = (el: HTMLDivElement | null) => {
        if (el) {
          cardElsRef.current.set(itemId, el);
          cardHeightsRef.current.set(itemId, el.offsetHeight);
        } else {
          cardElsRef.current.delete(itemId);
          cardHeightsRef.current.delete(itemId);
        }
      };
      measureRefsRef.current.set(itemId, fn);
    }
    return fn;
  }, []);

  const toggleExpand = useCallback(
    (itemId: string) => {
      onExpandedItemChange?.(expandedItemRef.current === itemId ? null : itemId);
    },
    [onExpandedItemChange]
  );

  if (items.length === 0) {
    // Parent keeps the sidebar mounted with zero items only when the user has
    // explicitly opened the comments panel. In that case render a designed
    // empty state instead of a blank rail. When the panel is closed we still
    // return null so a doc with no comments never pops the rail open unbidden.
    if (!open) return null;

    return (
      <aside
        ref={sidebarRef}
        className="docx-unified-sidebar"
        role="complementary"
        aria-label={t('sidebar.ariaLabel')}
        data-testid="comments-empty-state"
        style={{
          position: 'absolute',
          top: 0,
          left: `calc(50% - ${SIDEBAR_DOCUMENT_SHIFT}px + ${(pageWidth * zoom) / 2 + SIDEBAR_PAGE_GAP}px)`,
          width: SIDEBAR_WIDTH,
          fontFamily: "'Google Sans', Roboto, Arial, sans-serif",
          zIndex: 40,
          backgroundColor: 'transparent',
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <PanelState
          kind="empty"
          icon="chat_bubble_outline"
          message={t('sidebar.commentsEmptyTitle')}
          hint={t('sidebar.commentsEmptyHint')}
        />
      </aside>
    );
  }

  return (
    <aside
      ref={sidebarRef}
      className="docx-unified-sidebar"
      role="complementary"
      aria-label={t('sidebar.ariaLabel')}
      style={{
        position: 'absolute',
        top: 0,
        left: `calc(50% - ${SIDEBAR_DOCUMENT_SHIFT}px + ${(pageWidth * zoom) / 2 + SIDEBAR_PAGE_GAP}px)`,
        width: SIDEBAR_WIDTH,
        fontFamily: "'Google Sans', Roboto, Arial, sans-serif",
        zIndex: 40,
        backgroundColor: 'transparent',
        overflowY: 'visible',
        overflowX: 'visible',
        opacity: 1,
        transition: 'opacity var(--doc-anim-base)',
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div style={{ position: 'relative' }}>
        {items.map((item) => {
          const anchoredY = positionMap.get(item.id);
          const yPos = anchoredY ?? fallbackPositions.get(item.id);
          const isExpanded = expandedItem === item.id;
          const isKnown = knownCardsRef.current.has(item.id);
          const isNewCard = !isKnown && yPos !== undefined;
          const noPosition = anchoredY === undefined;

          const style: React.CSSProperties = hasPositions
            ? { position: 'absolute', top: yPos ?? 0, left: 0, right: 0, opacity: 1 }
            : { marginBottom: 6 };

          const transition = noPosition
            ? 'none'
            : isNewCard || item.isTemporary
              ? 'opacity 0.2s ease'
              : initialPositionsDone
                ? 'opacity 0.2s ease, top 0.15s ease'
                : 'none';

          return (
            <div key={item.id} style={{ ...style, transition }}>
              {item.render({
                isExpanded,
                onToggleExpand: () => toggleExpand(item.id),
                measureRef: getMeasureRef(item.id),
              })}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
