/**
 * Claude Code plan usage, today's token totals and running-subagent count for
 * the presence card.
 *
 * Everything here is opt-in: a source only runs while the active theme uses one
 * of its placeholders (see `usageNeeds`), so the default themes spawn nothing
 * and read no transcripts.
 *
 * - Plan limits come from Claude Code's own `claude -p /usage` (no model call,
 *   ~2 s), run every few minutes in the background. Its child Claude process
 *   gets VDP_SKIP=1 so our own hooks ignore it (no extra "session" on the card).
 * - Today's totals are added up from Claude Code's session transcripts
 *   (~/.claude/projects/**.jsonl), read incrementally, every session on this
 *   PC included (interactive, `claude -p`, voice agents, subagents).
 *
 * Nothing here ever throws or blocks a tick for long: a failed refresh keeps the
 * last good values.
 */
import { execFile } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonlTail } from './jsonl-tail';
import { claudeDir } from './paths';
import type { Theme } from '../types';

export interface UsageNeeds {
  limits: boolean;
  tokens: boolean;
  subagents: boolean;
}

/** Which usage sources the theme's templates actually reference. */
export function usageNeeds(theme: Theme): UsageNeeds {
  const text = JSON.stringify([
    theme.details,
    theme.state,
    theme.largeImage,
    theme.smallImage,
    theme.buttons,
  ]);
  return {
    limits: /\{(sessionPct|sessionReset|weekPct|weekReset)\}/.test(text),
    tokens: /\{(todayTokens|todayIn|todayReplies)\}/.test(text),
    subagents: /\{(subagents|subagentsText)\}/.test(text),
  };
}

export interface UsageInfo {
  sessionPct?: number; // 5-hour window, % used
  sessionReset?: string; // e.g. "9:20pm"
  weekPct?: number; // all models, % used
  weekReset?: string; // e.g. "Dec 25, 3am"
  todayOut?: number; // output tokens written today, all sessions
  todayIn?: number; // input tokens today (fresh + cache writes + cache reads)
  todayReplies?: number; // model replies today
  subagents?: number; // subagents (Agent tool, workflows) running right now, all sessions
}

const LIMITS_EVERY_MS = 3 * 60 * 1000;
const TOKENS_EVERY_MS = 60 * 1000;
const SUBAGENTS_EVERY_MS = 15 * 1000;
/** A subagent whose transcript was written this recently counts as running. */
const SUBAGENT_FRESH_MS = 3 * 60 * 1000;

interface DayFold {
  seen: Set<string>;
  // per local-day key "YYYY-MM-DD" -> totals
  days: Map<string, { out: number; in: number; replies: number }>;
}

function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function fold(state: DayFold, line: string): void {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  try {
    const d = JSON.parse(line) as {
      type?: string;
      timestamp?: string;
      message?: { id?: string; model?: string; usage?: Record<string, number> };
    };
    const m = d.message;
    const u = m?.usage;
    if (d.type !== 'assistant' || !u || !d.timestamp || m?.model === '<synthetic>') return;
    if (m?.id) {
      if (state.seen.has(m.id)) return; // one reply can span several lines
      state.seen.add(m.id);
    }
    const key = dayKey(Date.parse(d.timestamp));
    const day = state.days.get(key) ?? { out: 0, in: 0, replies: 0 };
    day.out += u.output_tokens || 0;
    day.in +=
      (u.input_tokens || 0) +
      (u.cache_creation_input_tokens || 0) +
      (u.cache_read_input_tokens || 0);
    day.replies += 1;
    state.days.set(key, day);
  } catch {
    // a half-written or odd line: skip it
  }
}

/** Every .jsonl under the projects dir changed since `since` (depth-limited walk). */
function transcriptsSince(root: string, since: number, depth = 4): string[] {
  const found: string[] = [];
  const walk = (dir: string, left: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const p = path.join(dir, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (left > 0) walk(p, left - 1);
      } else if (name.endsWith('.jsonl') && st.mtimeMs >= since) {
        found.push(p);
      }
    }
  };
  walk(root, depth);
  return found;
}

const LIMIT_RE = /^(Current session|Current week \(([^)]+)\)):\s*(\d+)% used(.*)$/gm;

export function parseUsage(text: string): Partial<UsageInfo> {
  const out: Partial<UsageInfo> = {};
  for (const m of text.matchAll(LIMIT_RE)) {
    const pct = Number(m[3]);
    const reset = /resets ([^(·]+)/.exec(m[4] ?? '')?.[1]?.trim();
    if (m[1] === 'Current session') {
      out.sessionPct = pct;
      // "Dec 21, 9:20pm" -> "9:20pm" (the 5-hour window always resets within the day)
      out.sessionReset = reset?.replace(/^[A-Z][a-z]{2} \d+, /, '');
    } else if ((m[2] ?? '').trim() === 'all models') {
      out.weekPct = pct;
      out.weekReset = reset;
    }
  }
  return out;
}

export class UsageFeed {
  private info: UsageInfo = {};
  private limitsAt = 0;
  private tokensAt = 0;
  private limitsRunning = false;
  private subagentsAt = 0;
  private readonly tail = new JsonlTail<DayFold>(
    () => ({ seen: new Set(), days: new Map() }),
    fold,
    4096,
  );

  /** Latest values; kicks off refreshes that are due (never waits for them). */
  current(now: number, needs: UsageNeeds): UsageInfo {
    if (needs.tokens && now - this.tokensAt >= TOKENS_EVERY_MS) {
      this.tokensAt = now;
      this.refreshTokens(now);
    }
    if (needs.subagents && now - this.subagentsAt >= SUBAGENTS_EVERY_MS) {
      this.subagentsAt = now;
      this.refreshSubagents(now);
    }
    if (needs.limits && !this.limitsRunning && now - this.limitsAt >= LIMITS_EVERY_MS) {
      this.limitsAt = now;
      this.refreshLimits();
    }
    return this.info;
  }

  private refreshTokens(now: number): void {
    try {
      const midnight = new Date(now);
      midnight.setHours(0, 0, 0, 0);
      const today = dayKey(now);
      let out = 0;
      let inp = 0;
      let replies = 0;
      for (const file of transcriptsSince(path.join(claudeDir(), 'projects'), midnight.getTime())) {
        const day = this.tail.read(file, file)?.days.get(today);
        if (!day) continue;
        out += day.out;
        inp += day.in;
        replies += day.replies;
      }
      this.info = { ...this.info, todayOut: out, todayIn: inp, todayReplies: replies };
    } catch {
      // keep the last values
    }
  }

  /** Subagent transcripts live in projects/<dir>/<session>/subagents/agent-*.jsonl. */
  private refreshSubagents(now: number): void {
    try {
      const n = transcriptsSince(
        path.join(claudeDir(), 'projects'),
        now - SUBAGENT_FRESH_MS,
      ).filter((f) => path.basename(path.dirname(f)) === 'subagents').length;
      this.info = { ...this.info, subagents: n };
    } catch {
      // keep the last value
    }
  }

  private refreshLimits(): void {
    this.limitsRunning = true;
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!/^(CLAUDE|ANTHROPIC_|MCP_)/.test(k)) env[k] = v;
    }
    env.VDP_SKIP = '1'; // our own hooks ignore this child, so it never shows as a session
    try {
      const child = execFile(
        process.env.VDP_CLAUDE_BIN || 'claude',
        ['-p', '/usage', '--no-session-persistence'],
        { cwd: os.homedir(), env, timeout: 40_000, maxBuffer: 1 << 20 },
        (_err, stdout, stderr) => {
          this.limitsRunning = false;
          const parsed = parseUsage(`${stdout ?? ''}\n${stderr ?? ''}`);
          if (parsed.sessionPct != null || parsed.weekPct != null) {
            this.info = { ...this.info, ...parsed };
          }
        },
      );
      child.stdin?.end();
    } catch {
      this.limitsRunning = false;
    }
  }
}
