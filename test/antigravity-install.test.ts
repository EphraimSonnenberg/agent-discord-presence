import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANTIGRAVITY_HOOK_NAME,
  ANTIGRAVITY_HOOK_TIMEOUT_SEC,
  AntigravityInstaller,
  antigravityHookCommand,
  type AntigravityInstallerOptions,
} from '../src/provider/antigravity-install';
import { ANTIGRAVITY_HOOK_EVENTS } from '../src/provider/antigravity';

const ENTRY = 'C:\\Projects\\vdp\\dist\\vdp.js';
const CONTEXT = { entryPath: ENTRY };

let base: string;
let configDir: string;
let hooksPath: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'vdp-antigravity-'));
  configDir = join(base, 'config');
  hooksPath = join(configDir, 'hooks.json');
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function installer(options: AntigravityInstallerOptions = {}): AntigravityInstaller {
  return new AntigravityInstaller({
    configDir,
    cliDir: join(base, 'antigravity-cli'),
    findExecutable: () => null,
    platform: 'win32',
    now: () => new Date('2026-11-08T12:00:00Z'),
    ...options,
  });
}

const read = () => JSON.parse(readFileSync(hooksPath, 'utf8'));

test('detect: ready from agy on PATH, from Antigravity data, else absent', async () => {
  assert.deepEqual(
    await installer({ findExecutable: () => 'C:/agy.exe', probeVersion: () => '1.5.3' }).detect(),
    { status: 'ready', version: '1.5.3' },
  );
  assert.equal((await installer().detect()).status, 'absent');
  mkdirSync(join(base, 'antigravity-cli'));
  assert.deepEqual(await installer().detect(), { status: 'ready' });
});

test('install writes one named entry with every event, in Antigravity’s shape', async () => {
  const result = await installer().install(CONTEXT);
  assert.deepEqual(result.written, [hooksPath]);
  assert.deepEqual(
    result.registered,
    ANTIGRAVITY_HOOK_EVENTS.map((e) => e.name),
  );
  const handler = (arg: string) => ({
    type: 'command',
    command: `node ${ENTRY} hook antigravity ${arg}`,
    timeout: ANTIGRAVITY_HOOK_TIMEOUT_SEC,
  });
  assert.deepEqual(read(), {
    [ANTIGRAVITY_HOOK_NAME]: {
      SessionStart: [handler('session-start')],
      PreInvocation: [handler('pre-invocation')],
      PreToolUse: [{ matcher: '*', hooks: [handler('pre-tool-use')] }],
      PostToolUse: [{ matcher: '*', hooks: [handler('post-tool-use')] }],
      Stop: [handler('stop')],
    },
  });
  assert.deepEqual(await installer().inspect(), { present: 5, expected: 5 });
});

test('reinstall is idempotent and keeps foreign named hooks byte-for-byte', async () => {
  mkdirSync(configDir, { recursive: true });
  const foreign =
    '{\n  "lint": { "PostToolUse": [ { "matcher": "write_to_file", "hooks": [ { "command": "./lint.sh" } ] } ] }\n}\n';
  writeFileSync(hooksPath, foreign);
  const first = await installer().install(CONTEXT);
  assert.equal(first.backups.length, 1, 'the foreign file is backed up before the change');
  const after = readFileSync(hooksPath, 'utf8');
  const again = await installer().install(CONTEXT);
  assert.deepEqual(again.written, []);
  assert.equal(readFileSync(hooksPath, 'utf8'), after);

  const removed = await installer().uninstall();
  assert.equal(removed.removed, 1);
  assert.equal(readFileSync(hooksPath, 'utf8'), foreign);
});

test('uninstall removes a hooks.json that only held our entry', async () => {
  await installer().install(CONTEXT);
  assert.equal((await installer().uninstall()).removed, 1);
  assert.equal(existsSync(hooksPath), false);
  assert.deepEqual(await installer().uninstall(), { removed: 0, backups: [], surviving: [] });
});

test('a foreign command under our name is never overwritten or removed', async () => {
  mkdirSync(configDir, { recursive: true });
  const text = JSON.stringify({ [ANTIGRAVITY_HOOK_NAME]: { Stop: [{ command: 'mine.sh' }] } });
  writeFileSync(hooksPath, text);
  await assert.rejects(() => installer().install(CONTEXT), /did not write/);
  const result = await installer().uninstall();
  assert.equal(result.removed, 0);
  assert.equal(result.surviving.length, 1);
  assert.equal(readFileSync(hooksPath, 'utf8'), text);
});

test('malformed hooks.json fails install without writing', async () => {
  mkdirSync(configDir, { recursive: true });
  for (const text of ['{ broken', '[]', '{ "x": 1 }']) {
    writeFileSync(hooksPath, text);
    await assert.rejects(() => installer().install(CONTEXT));
    assert.equal(readFileSync(hooksPath, 'utf8'), text);
  }
});

test('Windows commands are unquoted, so a path cmd would split is refused', () => {
  assert.equal(
    antigravityHookCommand('C:\\a\\vdp.js', 'stop', 'win32'),
    'node C:\\a\\vdp.js hook antigravity stop',
  );
  for (const bad of ['C:\\Program Files\\vdp.js', 'C:\\a&b\\vdp.js', 'C:\\100%\\vdp.js']) {
    assert.throws(() => antigravityHookCommand(bad, 'stop', 'win32'), /cmd\.exe/);
  }
  assert.equal(
    antigravityHookCommand("/home/o'neil/vdp.js", 'stop', 'linux'),
    "node '/home/o'\\''neil/vdp.js' hook antigravity stop",
  );
});
