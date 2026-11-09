/**
 * Antigravity transcript reader (daemon-side enrichment).
 *
 * Every hook payload names the conversation's transcript,
 * `<app_data_dir>/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`.
 * The model already arrives in each payload (`modelName`), so the transcript
 * is read only for output tokens.
 *
 * Supported format, as written by Antigravity CLI 1.5.3 (fixture in
 * test/fixtures/antigravity/): append-only JSONL with one record per step,
 * `{ step_index, source, type, status, created_at, ... }`. Steps of type
 * `PLANNER_RESPONSE` are model responses and carry `input_tokens`,
 * `output_tokens` and `cache_read_tokens`.
 *
 * Output tokens are summed over unique step indexes, each counted once with
 * the latest value recorded for it, so a step written again is never counted
 * twice. Other step types, unknown records and malformed lines are ignored,
 * and a missing file yields no facts.
 */
import { JsonlTail } from '../core/jsonl-tail';
import type { SessionIdentity } from '../types';

export interface AntigravityTranscriptFacts {
  tokens?: number;
}

interface TranscriptState {
  /** Latest recorded output tokens per step index. */
  outputs: Map<number, number>;
}

function consume(state: TranscriptState, line: string): void {
  if (line.trim() === '') return;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof record !== 'object' || record === null) return;
  const step = record as Record<string, unknown>;
  if (step.type !== 'PLANNER_RESPONSE' || !Number.isInteger(step.step_index)) return;
  const output = step.output_tokens;
  if (typeof output === 'number' && Number.isFinite(output) && output >= 0) {
    state.outputs.set(step.step_index as number, output);
  }
}

const tail = new JsonlTail<TranscriptState>(() => ({ outputs: new Map() }), consume);

/** Cache per session identity, so facts never carry across sessions. */
function cacheKey(path: string, identity?: SessionIdentity): string {
  return JSON.stringify(identity ? [identity.provider, identity.sessionId] : [path]);
}

/** The output tokens recorded in a transcript, or none when there are none. */
export function readAntigravityTranscript(
  transcriptPath?: string,
  identity?: SessionIdentity,
): AntigravityTranscriptFacts {
  if (!transcriptPath) return {};
  const state = tail.read(transcriptPath, cacheKey(transcriptPath, identity));
  if (!state || state.outputs.size === 0) return {};
  let tokens = 0;
  for (const output of state.outputs.values()) tokens += output;
  return { tokens };
}
