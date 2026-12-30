import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPrinting } from '../src/core/print-marker';
import { UserConfigFile } from '../src/core/user-config';

const NOW = 1_700_000_000_000;

test('the marker counts only until the time written in it', () => {
  const root = mkdtempSync(join(tmpdir(), 'vdp-print-'));
  const path = join(root, 'busy');
  try {
    assert.equal(isPrinting(NOW, path), false, 'missing');
    for (const [text, expected] of [
      [String(NOW / 1000 + 40), true],
      [String(NOW / 1000 - 1), false],
      ['', false],
      ['junk', false],
    ] as const) {
      writeFileSync(path, text);
      assert.equal(isPrinting(NOW, path), expected, text);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hideWhilePrinting is kept by load only when true', () => {
  const root = mkdtempSync(join(tmpdir(), 'vdp-print-'));
  const file = new UserConfigFile(root);
  try {
    assert.equal(file.load().config.hideWhilePrinting, undefined);
    file.save({ theme: 'minimal', hideWhilePrinting: true });
    assert.equal(file.load().config.hideWhilePrinting, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
