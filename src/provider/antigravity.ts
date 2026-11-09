/**
 * Antigravity provider.
 *
 * Antigravity (the CLI `agy`, the desktop app and the IDE) loads global hooks
 * from `~/.gemini/config/hooks.json`. VDP's named hook there runs
 * `vdp hook antigravity <event>` with Antigravity's JSON payload on stdin.
 * Every payload carries `conversationId`, `workspacePaths`, `transcriptPath`,
 * `artifactDirectoryPath`, `modelName` and `lastUserInput` (camelCase);
 * PreToolUse and PostToolUse add `toolCall: { name, args }` and `stepIdx`, and
 * Stop adds `terminationReason` and `fullyIdle`. The process also gets
 * `ANTIGRAVITY_CONVERSATION_ID`, and runs in `~/.gemini/config`, never in the
 * workspace (verified against Antigravity CLI 1.5.3, test/fixtures/antigravity/).
 *
 * Antigravity fails closed: a PreToolUse hook that exits non-zero, times out
 * or prints no `decision` blocks the tool. So every hook exits 0 and prints a
 * response whatever happens inside, and PreToolUse answers `allow`, which
 * leaves Antigravity's own permission rules in charge (it does not approve
 * anything). Every other event answers the neutral `{}`.
 *
 * There is no session-end event: a closed conversation goes stale by
 * heartbeat. A Stop with `fullyIdle` ends the turn and shows idle.
 *
 * A subagent runs as its own conversation with its own id and SessionStart,
 * and nothing in its payload names the parent. Its events carry an empty
 * `lastUserInput` (a root conversation's always holds the user's prompt), so
 * those events are ignored instead of counted as another session; the parent
 * keeps reporting its own activity while it waits.
 *
 * The model comes straight from `modelName`; output tokens come from the
 * transcript the payload names (antigravity-transcript.ts). Overlapping tools
 * are counted in the session's ledger, shared with Gemini CLI
 * (gemini-cli-ledger.ts), and updated under the session lock (runLedgerHook).
 */
import { basename } from 'node:path';
import type { SessionIdentity, SessionMarkerPatch } from '../types';
import {
  applyEvent,
  parseLedger,
  visibleActivity,
  type Activity,
  type LedgerEvent,
  type ToolCall,
} from './gemini-cli-ledger';
import {
  defaultHookRuntime,
  parsePayload,
  runLedgerHook,
  type HookRuntime,
  type LedgerHookStore,
  type LedgerStep,
} from './hook-runner';
import type { TranslateEnv } from './types';

/**
 * Antigravity event name and the normalized event argument passed to VDP.
 * PostInvocation is left out: it fires after every model call and says nothing
 * the next PreInvocation, PreToolUse or Stop does not.
 */
export const ANTIGRAVITY_HOOK_EVENTS: ReadonlyArray<{ name: string; arg: string; tool: boolean }> =
  [
    { name: 'SessionStart', arg: 'session-start', tool: false },
    { name: 'PreInvocation', arg: 'pre-invocation', tool: false },
    { name: 'PreToolUse', arg: 'pre-tool-use', tool: true },
    { name: 'PostToolUse', arg: 'post-tool-use', tool: true },
    { name: 'Stop', arg: 'stop', tool: false },
  ];

/** PreToolUse must decide; `allow` defers to Antigravity's own permission rules. */
export const PRE_TOOL_USE_OUTPUT = '{"decision":"allow"}';
/** The neutral response for every other event. */
export const NEUTRAL_OUTPUT = '{}';

/** The response Antigravity needs for an event so the hook changes nothing. */
export function hookOutput(event: string | undefined): string {
  return event === 'pre-tool-use' ? PRE_TOOL_USE_OUTPUT : NEUTRAL_OUTPUT;
}

/** What Antigravity writes to the hook's stdin. Every field is treated as optional. */
export interface AntigravityHookPayload {
  conversationId?: string;
  workspacePaths?: unknown;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  toolCall?: { name?: unknown; args?: unknown };
  stepIdx?: number;
  /** Stop: whether the conversation has nothing left running. */
  fullyIdle?: boolean;
  terminationReason?: string;
}

// Tool names seen at runtime (1.5.3) and in the documentation, which differ:
// the runtime reads files with `read_file { Path }`, the docs say
// `view_file { AbsolutePath }`.
const EDIT_TOOLS = new Set(['write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const READ_TOOLS = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item']);
const SEARCH_TOOLS = new Set(['list_dir', 'find_by_name', 'grep_search', 'codebase_search']);
const WEB_TOOLS = new Set(['search_web', 'read_url_content', 'view_content_chunk']);
const COMMAND_TOOLS = new Set(['run_command', 'manage_task']);
const AGENT_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'send_message',
  'manage_subagents',
]);
const PLAN_TOOLS = new Set(['schedule']);
const BROWSER_PREFIX = 'browser_';
/** Argument names that hold the file a tool works on. */
const FILE_ARGS = ['TargetFile', 'AbsolutePath', 'Path'];

const EDITING: Activity = { state: 'editing', activity: 'Editing' };
const READING: Activity = { state: 'searching', activity: 'Reading files' };
const SEARCHING: Activity = { state: 'searching', activity: 'Searching the codebase' };
const RUNNING: Activity = { state: 'running', activity: 'Running a command' };
const BROWSING: Activity = { state: 'browsing', activity: 'Browsing the web' };
const DELEGATING: Activity = { state: 'delegating', activity: 'Running a subagent' };
const PLANNING: Activity = { state: 'thinking', activity: 'Planning' };
const ASKING: Activity = { state: 'waiting', activity: 'Waiting for your answer' };
const PERMISSION: Activity = { state: 'waiting', activity: 'Waiting for permission' };

/** The value when it is a non-empty string; payload fields are untrusted. */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A filename only from an explicit path argument, never parsed out of other text. */
function explicitFile(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  for (const key of FILE_ARGS) {
    const path = nonEmpty((args as Record<string, unknown>)[key]);
    // Antigravity on Windows sends backslash paths; basename splits both.
    if (path) return basename(path.replace(/\\/g, '/'));
  }
  return undefined;
}

/** A tool call's family and what it is visibly doing, with an open-ended fallback. */
export function toolCall(toolName: unknown, args: unknown): ToolCall {
  const tool = nonEmpty(toolName) ?? '';
  const family = (name: string, activity: Activity, generic = activity): ToolCall => ({
    family: name,
    activity,
    generic,
  });
  const withFile = (base: Activity, verb: string): Activity => {
    const file = explicitFile(args);
    return file ? { ...base, activity: `${verb} ${file}`, file } : base;
  };
  if (EDIT_TOOLS.has(tool)) return family('edit', withFile(EDITING, 'Editing'), EDITING);
  if (READ_TOOLS.has(tool)) return family('search', withFile(READING, 'Reading'), SEARCHING);
  if (SEARCH_TOOLS.has(tool)) return family('search', SEARCHING);
  if (WEB_TOOLS.has(tool) || tool.startsWith(BROWSER_PREFIX)) return family('web', BROWSING);
  if (COMMAND_TOOLS.has(tool)) return family('command', RUNNING);
  if (AGENT_TOOLS.has(tool)) return family('agent', DELEGATING);
  if (PLAN_TOOLS.has(tool)) return family('plan', PLANNING);
  if (tool === 'ask_question') return family('ask', ASKING);
  if (tool === 'ask_permission') return family('ask', PERMISSION);
  // MCP tools and anything new each count as their own family, shown by name.
  return family(`tool:${tool}`, { state: 'running', activity: tool ? `Using ${tool}` : 'Working' });
}

/** The ledger event a hook event implies, or null when it only proves liveness. */
function ledgerEvent(event: string, payload: AntigravityHookPayload): LedgerEvent | null {
  switch (event) {
    case 'session-start':
      return { kind: 'session-start' };
    case 'pre-invocation':
      // Each model call starts after the previous call's tools returned.
      return { kind: 'prompt' };
    case 'pre-tool-use':
      return { kind: 'before-tool', ...toolCall(payload.toolCall?.name, payload.toolCall?.args) };
    case 'post-tool-use':
      return { kind: 'after-tool', ...toolCall(payload.toolCall?.name, payload.toolCall?.args) };
    case 'stop':
      // A Stop with work still running (a background subagent) is not the end.
      return payload.fullyIdle === true ? { kind: 'turn-end' } : null;
    default:
      return null;
  }
}

/** True for a subagent's conversation: its events carry an empty `lastUserInput`. */
export function isSubagent(payload: AntigravityHookPayload | null): boolean {
  return payload?.lastUserInput === '';
}

/** The session an event belongs to, or null when it can't be attributed. */
export function antigravityIdentity(
  payload: AntigravityHookPayload | null,
  env: TranslateEnv,
): SessionIdentity | null {
  if (isSubagent(payload)) return null;
  const id = nonEmpty(payload?.conversationId) ?? env.sessionId;
  return id ? { provider: 'antigravity', sessionId: id } : null;
}

/** The first workspace, which Antigravity mounts as the project. */
function workspace(payload: AntigravityHookPayload): string | undefined {
  const paths = payload.workspacePaths;
  return Array.isArray(paths) ? nonEmpty(paths[0]) : undefined;
}

/**
 * Translate one Antigravity hook event against the session's previous ledger.
 * Pure: `now`, the environment and the ledger are passed in, and a malformed
 * (null) payload is treated as empty so the fallbacks decide. The hook's own
 * working directory is Antigravity's config folder, so it is never used as the
 * project.
 */
export function translate(
  event: string,
  payload: AntigravityHookPayload | null,
  now: number,
  env: TranslateEnv,
  previous: unknown = null,
): LedgerStep {
  const p = payload ?? {};
  const identity = antigravityIdentity(payload, env);
  if (!identity) return { translation: null, ledger: previous }; // can't attribute it

  const patch: SessionMarkerPatch = {};
  const cwd = workspace(p);
  if (cwd) {
    patch.cwd = cwd;
    patch.project = basename(cwd.replace(/\\/g, '/'));
  }
  const transcript = nonEmpty(p.transcriptPath);
  if (transcript) patch.enrichmentRef = transcript;
  const model = nonEmpty(p.modelName);
  if (model) patch.model = model;

  let ledger = parseLedger(previous);
  const change = ledgerEvent(event, p);
  if (change) {
    ledger = applyEvent(ledger, change);
    const activity = visibleActivity(ledger);
    patch.state = activity.state;
    patch.activity = activity.activity;
    patch.file = activity.file;
  }
  if (change?.kind === 'session-start') patch.startedAt = now;
  return {
    translation: { kind: 'update', identity, patch, activityChanged: change !== null },
    ledger,
  };
}

/** The hook process boundary, plus where the response goes. */
export interface AntigravityHookRuntime extends HookRuntime<LedgerHookStore> {
  writeOutput: (text: string) => void;
}

const DEFAULT_HOOK_RUNTIME: AntigravityHookRuntime = {
  ...defaultHookRuntime(() => ({
    sessionId: process.env.ANTIGRAVITY_CONVERSATION_ID,
    cwd: process.cwd(),
  })),
  writeOutput: (text) => {
    process.stdout.write(text);
  },
};

/** Hook entry for `vdp hook antigravity <event>`: never throws, always answers. */
export async function runHook(
  args: string[] = [],
  runtime: AntigravityHookRuntime = DEFAULT_HOOK_RUNTIME,
): Promise<void> {
  try {
    await runLedgerHook(
      args,
      (event, raw, now, env) => {
        const payload = parsePayload<AntigravityHookPayload>(raw);
        const identity = antigravityIdentity(payload, env);
        if (!identity) return null;
        return { identity, step: (ledger) => translate(event, payload, now, env, ledger) };
      },
      runtime,
    );
  } finally {
    try {
      runtime.writeOutput(hookOutput(args[0]));
    } catch {
      // Nothing left to tell Antigravity.
    }
  }
}
