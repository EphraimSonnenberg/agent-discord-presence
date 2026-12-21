import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUsage, usageNeeds } from '../src/core/usage-feed';
import { renderPresence } from '../src/core/presence';
import { aggregate } from '../src/core/session-store';
import { THEMES } from '../src/themes/index';
import type { AggregatedState, SessionMarker, Theme } from '../src/types';

const NOW = 1_700_000_000_000;

const USAGE_TEXT = `Current session: 42% used · resets Dec 21, 9:20pm (America/Chicago)
Current week (all models): 17% used · resets Dec 25, 3am (America/Chicago)
Current week (Sonnet only): 3% used · resets Dec 25, 3am (America/Chicago)`;

test('parseUsage reads the 5-hour and weekly (all models) windows', () => {
  assert.deepEqual(parseUsage(USAGE_TEXT), {
    sessionPct: 42,
    sessionReset: '9:20pm',
    weekPct: 17,
    weekReset: 'Dec 25, 3am',
  });
});

test('parseUsage returns nothing for unrelated output', () => {
  assert.deepEqual(parseUsage('Not logged in'), {});
});

test('usageNeeds is all-false for the built-in themes and follows the placeholders used', () => {
  for (const theme of Object.values(THEMES)) {
    assert.deepEqual(usageNeeds(theme), { limits: false, tokens: false, subagents: false });
  }
  const custom: Theme = {
    ...THEMES.minimal!,
    details: '5h {sessionPct}',
    state: '{todayTokens} · {subagentsText}',
  };
  assert.deepEqual(usageNeeds(custom), { limits: true, tokens: true, subagents: true });
});

test('renderPresence fills the usage and agent-count placeholders', () => {
  const state: AggregatedState = {
    provider: 'claude-code',
    sessionId: 's1',
    sessionCount: 3,
    busyCount: 2,
    startedAt: NOW - 60_000,
    usage: { sessionPct: 42, weekPct: 17, todayOut: 12_345, todayReplies: 9, subagents: 1 },
  };
  const theme: Theme = {
    ...THEMES.minimal!,
    details: '{sessionCount} {sessionsWord} · {busyCount} working · {idleCount} idle',
    state: '{sessionPct} · {weekPct} · {todayTokens} · {todayReplies} · {subagentsText}',
  };
  const p = renderPresence(theme, state, NOW);
  assert.equal(p.details, '3 sessions · 2 working · 1 idle');
  assert.equal(p.state, '42% · 17% · 12.3k · 9 · 1 subagent');
});

test('usage placeholders collapse when no usage is known', () => {
  const state: AggregatedState = {
    provider: 'claude-code',
    sessionId: 's1',
    sessionCount: 1,
    startedAt: NOW,
  };
  const theme: Theme = {
    ...THEMES.minimal!,
    details: 'x · {sessionPct} · {subagentsText}',
    state: '',
  };
  assert.equal(renderPresence(theme, state, NOW).details, 'x');
});

test('aggregate counts the sessions that are not idle', () => {
  const marker = (id: string, state?: SessionMarker['state']): SessionMarker => ({
    provider: 'claude-code',
    sessionId: id,
    startedAt: NOW - 1000,
    heartbeat: NOW,
    lastActivityAt: NOW,
    state,
  });
  const agg = aggregate([marker('a', 'editing'), marker('b', 'idle'), marker('c')], NOW);
  assert.equal(agg?.sessionCount, 3);
  assert.equal(agg?.busyCount, 1);
});
