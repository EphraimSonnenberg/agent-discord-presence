import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionStore, STALE_AFTER_MS } from '../src/core/session-store';
import {
  ANTIGRAVITY_HOOK_EVENTS,
  NEUTRAL_OUTPUT,
  PRE_TOOL_USE_OUTPUT,
  hookOutput,
  runHook,
  toolCall,
  translate,
  type AntigravityHookPayload,
  type AntigravityHookRuntime,
} from '../src/provider/antigravity';
import { readAntigravityTranscript } from '../src/provider/antigravity-transcript';
import { resolveHookRoute } from '../src/provider/dispatch';
import { ENRICHMENT_READERS } from '../src/provider/enrichment-readers';
import type { LedgerHookStore } from '../src/provider/hook-runner';
import type { TranslateEnv } from '../src/provider/types';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures/antigravity/1.5.3');

const NOW = 1_700_000_000_000;
// The hook runs in Antigravity's config folder, never in the workspace.
const ENV: TranslateEnv = { cwd: 'C:\\Users\\me\\.gemini\\config' };
const ID = { provider: 'antigravity', sessionId: 'conv-1' } as const;
const TRANSCRIPT =
  'C:/Users/me/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript_full.jsonl';
const BASE: AntigravityHookPayload = {
  conversationId: 'conv-1',
  workspacePaths: ['C:/Users/me/work/my-app'],
  transcriptPath: TRANSCRIPT,
  modelName: 'gemini-3.8-flash-high',
  lastUserInput: 'fix the tests',
};
const ARG_FOR = new Map(ANTIGRAVITY_HOOK_EVENTS.map(({ name, arg }) => [name, arg]));

const tool = (name: string, args: unknown = {}): Partial<AntigravityHookPayload> => ({
  toolCall: { name, args },
  stepIdx: 2,
});
const command = (line = 'npm test') => tool('run_command', { CommandLine: line, Cwd: 'C:/x' });
const readFile = (file: string) =>
  tool('read_file', { Path: `C:\\Users\\me\\work\\my-app\\${file}` });
const writeFile = (file: string) =>
  tool('write_to_file', { TargetFile: `C:/Users/me/work/my-app/${file}`, CodeContent: 'hi' });

/** Feed events through the translator, threading the ledger like the hook does. */
function session(start: unknown = null) {
  let ledger = start;
  return (event: string, extra: Partial<AntigravityHookPayload> = {}, now = NOW) => {
    const { translation, ledger: next } = translate(event, { ...BASE, ...extra }, now, ENV, ledger);
    ledger = next;
    return translation;
  };
}

function activities(steps: Array<[string, Partial<AntigravityHookPayload>?]>): string[] {
  const step = session();
  return steps.map(([event, extra]) => {
    const t = step(event, extra);
    return t?.kind === 'update' ? (t.patch.activity ?? '-') : (t?.kind ?? 'null');
  });
}

test('the installed events and their routes', () => {
  assert.deepEqual(
    ANTIGRAVITY_HOOK_EVENTS.map((e) => [e.name, e.arg, e.tool]),
    [
      ['SessionStart', 'session-start', false],
      ['PreInvocation', 'pre-invocation', false],
      ['PreToolUse', 'pre-tool-use', true],
      ['PostToolUse', 'post-tool-use', true],
      ['Stop', 'stop', false],
    ],
  );
  assert.deepEqual(resolveHookRoute(['antigravity', 'stop']), {
    provider: 'antigravity',
    args: ['stop'],
  });
});

test('PreToolUse answers allow, every other event the neutral {}', () => {
  assert.equal(hookOutput('pre-tool-use'), PRE_TOOL_USE_OUTPUT);
  assert.deepEqual(JSON.parse(PRE_TOOL_USE_OUTPUT), { decision: 'allow' });
  for (const arg of [
    'session-start',
    'pre-invocation',
    'post-tool-use',
    'stop',
    'bogus',
    undefined,
  ]) {
    assert.equal(hookOutput(arg), NEUTRAL_OUTPUT);
  }
});

test('session start resets the timer and reports workspace, model and transcript', () => {
  const t = session()('session-start', {}, NOW + 5);
  assert.deepEqual(t, {
    kind: 'update',
    identity: ID,
    patch: {
      cwd: 'C:/Users/me/work/my-app',
      project: 'my-app',
      enrichmentRef: TRANSCRIPT,
      model: 'gemini-3.8-flash-high',
      state: 'idle',
      activity: 'Starting a session',
      file: undefined,
      startedAt: NOW + 5,
    },
    activityChanged: true,
  });
});

test('a turn: model calls, a tool, and the run going fully idle', () => {
  assert.deepEqual(
    activities([
      ['session-start'],
      ['pre-invocation'],
      ['pre-tool-use', readFile('a.txt')],
      ['post-tool-use', readFile('a.txt')],
      ['pre-invocation'],
      ['pre-tool-use', command()],
      ['post-tool-use', command()],
      ['pre-invocation'],
      ['stop', { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }],
    ]),
    [
      'Starting a session',
      'Thinking',
      'Reading a.txt',
      'Thinking',
      'Thinking',
      'Running a command',
      'Thinking',
      'Thinking',
      'Idle',
    ],
  );
});

test('a Stop with work still running only proves liveness', () => {
  const step = session();
  step('pre-invocation');
  const t = step('stop', { fullyIdle: false });
  assert.equal(t?.kind, 'update');
  if (t?.kind !== 'update') return;
  assert.equal(t.activityChanged, false);
  assert.equal(t.patch.activity, undefined);
});

test('tool families map to activities, accepting documented and runtime names', () => {
  const cases: Array<[string, unknown, string, string?]> = [
    ['read_file', { Path: 'C:\\w\\src\\app.ts' }, 'Reading app.ts', 'app.ts'],
    ['view_file', { AbsolutePath: '/w/src/app.ts' }, 'Reading app.ts', 'app.ts'],
    ['write_to_file', { TargetFile: 'C:/w/notes.md' }, 'Editing notes.md', 'notes.md'],
    ['replace_file_content', { TargetFile: 'C:/w/a.ts' }, 'Editing a.ts', 'a.ts'],
    ['multi_replace_file_content', {}, 'Editing'],
    ['grep_search', { SearchPath: 'C:/w', Query: 'x' }, 'Searching the codebase'],
    ['list_dir', { DirectoryPath: 'C:/w' }, 'Searching the codebase'],
    ['find_by_name', {}, 'Searching the codebase'],
    ['run_command', { CommandLine: 'echo secret' }, 'Running a command'],
    ['search_web', { query: 'x' }, 'Browsing the web'],
    ['read_url_content', { Url: 'https://x' }, 'Browsing the web'],
    ['browser_click', {}, 'Browsing the web'],
    ['invoke_subagent', {}, 'Running a subagent'],
    ['send_message', {}, 'Running a subagent'],
    ['ask_question', {}, 'Waiting for your answer'],
    ['ask_permission', {}, 'Waiting for permission'],
    ['schedule', {}, 'Planning'],
    ['generate_image', {}, 'Using generate_image'],
    ['', {}, 'Working'],
  ];
  for (const [name, args, activity, file] of cases) {
    const call = toolCall(name, args);
    assert.equal(call.activity.activity, activity, name);
    assert.equal(call.activity.file, file, name);
  }
});

test('filenames come only from explicit path arguments, never from a command line', () => {
  assert.equal(toolCall('run_command', { CommandLine: 'cat secret.env' }).activity.file, undefined);
  assert.equal(toolCall('read_file', { Path: 42 }).activity.file, undefined);
  assert.equal(toolCall('read_file', null).activity.file, undefined);
});

test('overlapping tools keep the newest running family visible', () => {
  assert.deepEqual(
    activities([
      ['pre-invocation'],
      ['pre-tool-use', command()],
      ['pre-tool-use', writeFile('a.ts')],
      ['post-tool-use', writeFile('a.ts')],
      ['post-tool-use', command()],
    ]),
    ['Thinking', 'Running a command', 'Editing a.ts', 'Running a command', 'Thinking'],
  );
});

test('a subagent conversation is ignored: empty lastUserInput', () => {
  const t = translate(
    'session-start',
    { ...BASE, conversationId: 'child', lastUserInput: '' },
    NOW,
    ENV,
  );
  assert.deepEqual(t, { translation: null, ledger: null });
});

test('a missing conversation id falls back to the environment, or is ignored', () => {
  const env = { ...ENV, sessionId: 'from-env' };
  const t = translate('pre-invocation', { workspacePaths: ['C:/w/app'] }, NOW, env).translation;
  assert.deepEqual(t?.kind === 'update' && t.identity, {
    provider: 'antigravity',
    sessionId: 'from-env',
  });
  assert.equal(translate('pre-invocation', {}, NOW, ENV).translation, null);
});

test('without workspacePaths the hook folder is never reported as the project', () => {
  const t = translate('pre-invocation', { conversationId: 'c' }, NOW, ENV).translation;
  assert.equal(t?.kind, 'update');
  if (t?.kind !== 'update') return;
  assert.equal(t.patch.cwd, undefined);
  assert.equal(t.patch.project, undefined);
});

function fixtureEvents(): Array<{ event: string; payload: AntigravityHookPayload }> {
  return readFileSync(join(FIXTURES, 'hooks-subagent.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('captured run: a subagent never becomes a second session', () => {
  const ledgers = new Map<string, unknown>();
  const sessions = new Set<string>();
  const shown: string[] = [];
  for (const { event, payload } of fixtureEvents()) {
    const arg = ARG_FOR.get(event);
    assert.ok(arg, event);
    const id = payload.conversationId ?? '';
    const { translation, ledger } = translate(arg, payload, NOW, ENV, ledgers.get(id) ?? null);
    ledgers.set(id, ledger);
    if (translation?.kind !== 'update') continue;
    sessions.add(translation.identity.sessionId);
    assert.equal(translation.patch.project, 'my-app');
    assert.equal(translation.patch.model, 'gemini-3.8-flash-high');
    if (translation.activityChanged) shown.push(translation.patch.activity ?? '');
  }
  assert.deepEqual([...sessions], ['0c13dccd-fc48-44e6-b942-357f4c9369c8']);
  assert.ok(shown.includes('Running a subagent'));
  assert.equal(shown.at(-1), 'Idle');
});

test('transcript: output tokens summed once per model step', () => {
  const facts = readAntigravityTranscript(join(FIXTURES, 'transcript_full.jsonl'), ID);
  assert.deepEqual(facts, { tokens: 321 + 73 + 30 });
  assert.deepEqual(readAntigravityTranscript(join(FIXTURES, 'missing.jsonl'), ID), {});
  assert.deepEqual(readAntigravityTranscript(undefined, ID), {});
  assert.ok(ENRICHMENT_READERS.antigravity, 'the daemon reads Antigravity transcripts');
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vdp-antigravity-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runtime(
  input: string,
  daemons: { count: number },
  output: string[] = [],
): AntigravityHookRuntime {
  return {
    readInput: () => input,
    now: () => NOW,
    environment: () => ENV,
    root: () => root,
    createStore: (r) => new SessionStore(r),
    ensureDaemon: () => {
      daemons.count++;
    },
    writeOutput: (text) => {
      output.push(text);
    },
  };
}

test('every installed event records the session and answers what Antigravity needs', async () => {
  const daemons = { count: 0 };
  const output: string[] = [];
  for (const { name, arg } of ANTIGRAVITY_HOOK_EVENTS) {
    const payload = { ...BASE, ...command(), fullyIdle: name === 'Stop' };
    await runHook([arg], runtime(JSON.stringify(payload), daemons, output));
  }
  assert.equal(daemons.count, ANTIGRAVITY_HOOK_EVENTS.length);
  const live = new SessionStore(root).snapshot(NOW);
  assert.equal(live?.provider, 'antigravity');
  assert.equal(live?.model, 'gemini-3.8-flash-high');
  assert.equal(live?.activity, 'Idle');
  assert.deepEqual(
    output,
    ANTIGRAVITY_HOOK_EVENTS.map((e) => hookOutput(e.arg)),
  );
});

test('a conversation with no end event goes stale by heartbeat', async () => {
  await runHook(['pre-invocation'], runtime(JSON.stringify(BASE), { count: 0 }));
  const store = new SessionStore(root);
  assert.equal(store.snapshot(NOW + STALE_AFTER_MS)?.activity, 'Thinking');
  assert.equal(store.snapshot(NOW + STALE_AFTER_MS + 1), null);
});

test('PreToolUse still answers allow on malformed input and internal errors', async () => {
  const output: string[] = [];
  const broken: AntigravityHookRuntime = {
    readInput: () => '{broken',
    now: () => NOW,
    environment: () => ENV,
    root: () => '/presence',
    createStore: () => {
      throw new Error('unavailable');
    },
    ensureDaemon: () => {
      throw new Error('unavailable');
    },
    writeOutput: (text) => {
      output.push(text);
    },
  };
  await assert.doesNotReject(() => runHook(['pre-tool-use'], broken));
  const locked: AntigravityHookRuntime = {
    ...broken,
    readInput: () => JSON.stringify(BASE),
    createStore: (): LedgerHookStore => ({
      record: () => assert.fail('must not write without the lock'),
      end: () => assert.fail('must not write without the lock'),
      withLock: () => {
        throw new Error('timed out');
      },
      readLedger: () => null,
      writeLedger: () => assert.fail('must not write without the lock'),
    }),
  };
  await assert.doesNotReject(() => runHook(['pre-tool-use'], locked));
  await assert.doesNotReject(() => runHook(['stop'], locked));
  await assert.doesNotReject(() =>
    runHook(['pre-tool-use'], {
      ...locked,
      writeOutput: () => {
        throw new Error('EPIPE');
      },
    }),
  );
  assert.deepEqual(output, [PRE_TOOL_USE_OUTPUT, PRE_TOOL_USE_OUTPUT, NEUTRAL_OUTPUT]);
});
