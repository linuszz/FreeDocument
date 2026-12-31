/*
 * Copyright (c) 2026 FreeDocument. All rights reserved.
 */

import { describe, expect, test } from 'bun:test';
import { resolveFontFamily } from '../fontResolver';

describe('CJK font single-line metrics', () => {
  test('SimSun/SimHei and their Chinese localized names use the 1.30 Word/WPS ratio', () => {
    for (const name of ['SimSun', '宋体', 'SimHei', '黑体']) {
      expect(resolveFontFamily(name).singleLineRatio).toBe(1.3);
    }
  });

  test('Chinese localized names resolve to their metric-compatible CJK families', () => {
    const song = resolveFontFamily('宋体');
    expect(song.cssFallback.startsWith('SimSun')).toBe(true);
    expect(song.googleFont).toBe('Noto Serif SC');

    const hei = resolveFontFamily('黑体');
    expect(hei.cssFallback.startsWith('SimHei')).toBe(true);
    expect(hei.googleFont).toBe('Noto Sans SC');
  });
});
