/**
 * Presence rendering: turn (resolved theme + aggregated state) into the
 * payload the Discord layer sends.
 *
 * Fills `{placeholder}` tokens from state, collapses ones that resolve to empty
 * so we never ship "Coding ()" or a dangling " · ", resolves image asset keys
 * (e.g. `status-{state}` -> `status-editing`), and maps everything onto
 * Discord's fixed slots. Pure and deterministic — `now` is passed in, not read.
 */
import { PROVIDER_DISPLAY_NAMES, PROVIDER_ICONS } from '../types';
import type { AggregatedState, PresencePayload, Theme } from '../types';

type Values = Record<string, string>;

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${total}s`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function buildValues(state: AggregatedState, now: number): Values {
  return {
    provider: PROVIDER_DISPLAY_NAMES[state.provider],
    providerKey: state.provider,
    providerIcon: PROVIDER_ICONS[state.provider],
    project: state.project ?? '',
    branch: state.branch ?? '',
    model: state.model ?? '',
    activity: state.activity ?? '',
    file: state.file ?? '',
    tokens: state.tokens != null ? formatTokens(state.tokens) : '',
    cost: state.cost != null ? `$${state.cost.toFixed(2)}` : '',
    elapsed: formatElapsed(now - state.startedAt),
    sessionCount: String(state.sessionCount),
    // Drives the `status-{state}` badge; also available as a text token.
    state: state.state ?? 'idle',
    // Claude Code plan usage and today's totals (empty unless the theme asks for them).
    sessionPct: state.usage?.sessionPct != null ? `${state.usage.sessionPct}%` : '',
    sessionReset: state.usage?.sessionReset ?? '',
    weekPct: state.usage?.weekPct != null ? `${state.usage.weekPct}%` : '',
    weekReset: state.usage?.weekReset ?? '',
    todayTokens: state.usage?.todayOut != null ? formatTokens(state.usage.todayOut) : '',
    todayIn: state.usage?.todayIn != null ? formatTokens(state.usage.todayIn) : '',
    todayReplies: state.usage?.todayReplies != null ? String(state.usage.todayReplies) : '',
    sessionsWord: state.sessionCount === 1 ? 'session' : 'sessions',
    busyCount: String(state.busyCount ?? 0),
    idleCount: String(Math.max(0, state.sessionCount - (state.busyCount ?? 0))),
    subagents: String(state.usage?.subagents ?? 0),
    // "3 subagents" / "1 subagent"; empty when none, so a separator collapses.
    subagentsText: state.usage?.subagents
      ? `${state.usage.subagents} ${state.usage.subagents === 1 ? 'subagent' : 'subagents'}`
      : '',
  };
}

/**
 * Tidy a template after substitution so collapsed placeholders don't leave
 * litter: empty `()`, doubled or dangling `·` separators, and runs of spaces.
 */
function tidy(s: string): string {
  return s
    .replace(/\(\s*\)/g, '') // "()"
    .replace(/\[\s*\]/g, '') // "[]"
    .replace(/\s+/g, ' ') // collapse whitespace runs
    .replace(/·(\s*·)+/g, '·') // "· ·" -> "·"
    .replace(/^\s*·\s*/, '') // leading separator
    .replace(/\s*·\s*$/, '') // trailing separator
    .trim();
}

function interpolate(template: string, values: Values): string {
  return tidy(template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? ''));
}

export function renderPresence(theme: Theme, state: AggregatedState, now: number): PresencePayload {
  const values = buildValues(state, now);
  const payload: PresencePayload = {};

  const details = interpolate(theme.details, values);
  if (details) payload.details = details;

  const stateLine = interpolate(theme.state, values);
  if (stateLine) payload.state = stateLine;

  const largeKey = interpolate(theme.largeImage.key, values);
  if (largeKey) {
    payload.largeImageKey = largeKey;
    const largeText = interpolate(theme.largeImage.text, values);
    if (largeText) payload.largeImageText = largeText;
  }

  const smallKey = interpolate(theme.smallImage.key, values);
  if (smallKey) {
    payload.smallImageKey = smallKey;
    const smallText = interpolate(theme.smallImage.text, values);
    if (smallText) payload.smallImageText = smallText;
  }

  if (theme.timer) payload.startTimestamp = state.startedAt;

  // Choose what the compact member-list status shows. Only switch away from the
  // app name when the target line actually rendered something — otherwise the
  // compact status would go blank.
  if (theme.statusDisplay === 'state' && payload.state) payload.statusDisplayType = 1;
  else if (theme.statusDisplay === 'details' && payload.details) payload.statusDisplayType = 2;

  const buttons = theme.buttons
    .map((b) => ({ label: interpolate(b.label, values), url: b.url }))
    .filter((b) => b.label && b.url)
    .slice(0, 2); // Discord allows at most two buttons
  if (buttons.length > 0) payload.buttons = buttons;

  return payload;
}
