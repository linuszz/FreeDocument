/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as React from 'react';
import zhCN from '../../i18n/zh-CN.json';
import { LocaleProvider, useTranslation } from '../i18n';
import { DefaultLoadingIndicator, DefaultPlaceholder, ParseError } from './DocxEditorHelpers';
import { DocxEditor } from './DocxEditor';

let createRoot: typeof import('react-dom/client').createRoot;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  ({ createRoot } = await import('react-dom/client'));
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

async function mount(el: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await React.act(async () => {
    root.render(el);
  });
  return {
    container,
    unmount: async () => {
      await React.act(async () => root.unmount());
      container.remove();
    },
  };
}

function LoadingLocaleProbe(): React.ReactElement {
  const { t } = useTranslation();
  return React.createElement(
    'div',
    { 'data-testid': 'loading-probe' },
    t('errors.loadingDocument')
  );
}

function LocaleProbe(): React.ReactElement {
  const { t } = useTranslation();
  return React.createElement(
    'div',
    { 'data-testid': 'locale-probe' },
    [
      t('trackedChanges.previous'),
      t('trackedChanges.next'),
      t('trackedChanges.acceptAll'),
      t('trackedChanges.rejectAll'),
    ].join('|')
  );
}

describe('localized loading / error / placeholder states', () => {
  test('DefaultLoadingIndicator renders zh-CN main label, phase, and elapsed timer', async () => {
    const realNow = Date.now;
    const base = realNow();
    let now = base;
    Date.now = () => now;
    try {
      const { container, unmount } = await mount(
        React.createElement(LocaleProvider, {
          i18n: zhCN,
          children: React.createElement(DefaultLoadingIndicator),
        })
      );

      const indicator = container.querySelector('[data-testid="loading-indicator"]');
      expect(indicator).not.toBeNull();
      const text = indicator!.textContent ?? '';
      expect(text).toContain(zhCN.errors.loadingDocument);
      expect(text).toContain(zhCN.loading.reading);
      expect(text).not.toContain('Loading document');
      expect(text).not.toContain('Reading document');

      // Advance past the elapsed timer threshold; interval ticks every 100ms.
      now = base + 1600;
      await React.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 130));
      });
      const later = indicator!.textContent ?? '';
      expect(later).toContain(zhCN.loading.elapsed.replace('{seconds}', '1.6'));

      await unmount();
    } finally {
      Date.now = realNow;
    }
  });

  test('ParseError renders localized title and retry button', async () => {
    const { container, unmount } = await mount(
      React.createElement(LocaleProvider, {
        i18n: zhCN,
        children: React.createElement(ParseError, { message: 'bad zip' }),
      })
    );
    const text = container.textContent ?? '';
    expect(text).toContain(zhCN.errors.failedToLoad);
    expect(text).toContain(zhCN.errors.tryAgain);
    await unmount();
  });

  test('DefaultPlaceholder renders localized empty-state text', async () => {
    const { container, unmount } = await mount(
      React.createElement(LocaleProvider, {
        i18n: zhCN,
        children: React.createElement(DefaultPlaceholder),
      })
    );
    expect(container.textContent ?? '').toContain(zhCN.errors.noDocumentLoaded);
    await unmount();
  });

  test('LocaleProvider supplies zh-CN tracked-change labels used by the action bar', async () => {
    const { container, unmount } = await mount(
      React.createElement(LocaleProvider, {
        i18n: zhCN,
        children: React.createElement(LocaleProbe),
      })
    );
    const probe = container.querySelector('[data-testid="locale-probe"]');
    expect(probe?.textContent).toBe(
      [
        zhCN.trackedChanges.previous,
        zhCN.trackedChanges.next,
        zhCN.trackedChanges.acceptAll,
        zhCN.trackedChanges.rejectAll,
      ].join('|')
    );
    await unmount();
  });

  test('DocxEditor empty early-return renders inside the i18n provider', async () => {
    const { container, unmount } = await mount(React.createElement(DocxEditor, { i18n: zhCN }));
    expect(container.textContent ?? '').toContain(zhCN.errors.noDocumentLoaded);
    expect(container.textContent ?? '').not.toContain('No document loaded');
    await unmount();
  });

  test('DocxEditor loading early-return renders inside the i18n provider', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    // Render synchronously without flushing async document-loading effects so
    // the initial loading early-return is captured before parsing starts.
    await React.act(async () => {
      root.render(
        React.createElement(DocxEditor, {
          i18n: zhCN,
          documentBuffer: new ArrayBuffer(8),
          loadingIndicator: React.createElement(LoadingLocaleProbe),
        })
      );
    });
    const text = container.textContent ?? '';
    // Parsing may already have failed on the empty buffer; either the loading
    // probe or the localized parse-error screen must be localized.
    if (container.querySelector('[data-testid="loading-probe"]')) {
      expect(text).toContain(zhCN.errors.loadingDocument);
    } else {
      expect(text).toContain(zhCN.errors.failedToLoad);
    }
    expect(text).not.toContain('Loading document...');
    expect(text).not.toContain('Failed to Load Document');
    await React.act(async () => root.unmount());
    container.remove();
  });
});
