/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as React from 'react';
import zhCN from '../../i18n/zh-CN.json';
import { LocaleProvider } from '../i18n';
import { UnifiedSidebar } from './UnifiedSidebar';
import type { ReactSidebarItem } from '../plugin-api/types';

let createRoot: typeof import('react-dom/client').createRoot;
let originalResizeObserver: typeof ResizeObserver | undefined;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  originalResizeObserver = globalThis.ResizeObserver;
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = NoopResizeObserver;
  ({ createRoot } = await import('react-dom/client'));
});

afterAll(() => {
  if (originalResizeObserver) {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = originalResizeObserver;
  }
  GlobalRegistrator.unregister();
});

describe('UnifiedSidebar anchorless comment fallback', () => {
  test('renders anchorless cards visibly instead of visibility:hidden/opacity:0', async () => {
    const items: ReactSidebarItem[] = [
      {
        id: 'comment-1',
        anchorPos: 0,
        anchorKey: 'comment-1',
        estimatedHeight: 80,
        render: ({ measureRef }) =>
          React.createElement('div', { ref: measureRef, 'data-testid': 'card-1' }, 'anchored'),
      },
      {
        id: 'comment-11',
        anchorPos: 0,
        anchorKey: 'comment-11',
        estimatedHeight: 80,
        render: ({ measureRef }) =>
          React.createElement('div', { ref: measureRef, 'data-testid': 'card-11' }, 'anchorless'),
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => {
      root.render(
        React.createElement(LocaleProvider, {
          i18n: zhCN,
          children: React.createElement(UnifiedSidebar, {
            items,
            anchorPositions: new Map([['comment-1', 100]]),
            renderedDomContext: null,
            pageWidth: 800,
            zoom: 1,
            editorContainerRef: {
              current: document.createElement('div'),
            },
            open: true,
          }),
        })
      );
    });

    const card1 = container.querySelector('[data-testid="card-1"]');
    const card11 = container.querySelector('[data-testid="card-11"]');
    expect(card1?.textContent).toBe('anchored');
    expect(card11?.textContent).toBe('anchorless');

    const wrappers = Array.from(
      container.querySelectorAll<HTMLElement>('.docx-unified-sidebar > div > div')
    );
    expect(wrappers.length).toBe(2);
    for (const wrapper of wrappers) {
      const style = wrapper.style;
      expect(style.visibility).not.toBe('hidden');
      expect(style.opacity).toBe('1');
      expect(style.position).toBe('absolute');
      expect(style.top).not.toBe('');
    }

    await React.act(async () => root.unmount());
    container.remove();
  });
});
