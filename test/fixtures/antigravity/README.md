# Antigravity runtime fixtures

Captured from the real Antigravity CLI so the Antigravity provider is built and
tested against what Antigravity actually does. The documentation
(<https://antigravity.google/docs/hooks/>) and the runtime disagree in places;
where they do, the provider follows the runtime and accepts both.

## Provenance (`1.5.3/`)

- **Runtime:** `agy 1.5.3` on Windows 11, model `gemini-3.8-flash-high`.
- **Captured:** 2026-11-08 with `agy -p "<prompt>" --output-format json`, from
  a throwaway workspace. A global `~/.gemini/config/hooks.json` registered a
  logger for SessionStart, PreInvocation, PreToolUse, PostToolUse and Stop.
  The logger wrote its stdin and printed `{"decision":"allow"}` for PreToolUse
  and `{}` otherwise.
- **Sanitized:** the user's home is `C:\Users\me` and the workspace is
  `C:\Users\me\work\my-app`. Model thinking text in the transcript is
  `[trimmed]`. Record order and every other field are as written.

| File                    | Run                                                                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hooks-subagent.jsonl`  | `agy -p "Use a subagent (invoke_subagent tool) to read a.txt …" --dangerously-skip-permissions`: one `{ event, payload }` per hook call, root and subagent interleaved. |
| `transcript_full.jsonl` | The `transcriptPath` of a run that read a file and ran `echo done`.                                                                                                     |

## What the captures established

- **Payload:** camelCase. Every event carries `conversationId`,
  `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName` and
  `lastUserInput`. PreToolUse and PostToolUse add `toolCall: { name, args }`
  and `stepIdx`; PostToolUse adds `error`. PreInvocation adds `invocationNum`
  and `initialNumSteps`. Stop adds `executionNum`, `terminationReason`,
  `error` and `fullyIdle`. The hook process also gets
  `ANTIGRAVITY_CONVERSATION_ID`.
- **Working directory:** hooks run in `~/.gemini/config`, never in the
  workspace, so the project comes from `workspacePaths[0]`.
- **Tool names:** the runtime reads files with `read_file { Path }`; the
  documentation names `view_file { AbsolutePath }`.
- **Fail-closed PreToolUse:** a PreToolUse hook that exits non-zero, exceeds
  its `timeout`, or prints `{}` (no `decision`) blocks the tool.
  `{"decision":"allow"}` lets the tool through and still applies Antigravity's
  permission rules: in headless mode without
  `--dangerously-skip-permissions`, a `run_command` was still auto-denied with
  the hook answering `allow`, exactly as with no hook.
- **Other events fail open:** a failed SessionStart hook is logged and the
  session continues. A Stop hook printing `{}` lets the run stop.
- **Windows command line:** the command runs through `cmd /c` with every
  double quote escaped as `\"`, so no quoting style survives. `node "C:\…"`,
  `node 'C:\…'` and `"node" …` all failed; an unquoted path without spaces
  works.
- **Subagents:** `invoke_subagent` starts a separate conversation with its own
  `conversationId` and SessionStart. Nothing in its payload names the parent,
  and every one of its events has `lastUserInput: ""`; the root's events
  always carry the user's prompt. PostToolUse for `invoke_subagent` fires
  right away, and the root polls the subagent's transcript with `read_file`
  until the subagent reports back with `send_message`.
- **No session-end event:** the run ends with Stop (`fullyIdle: true`,
  `terminationReason: "NO_TOOL_CALL"`).
- **Transcript:** one JSON record per step. `PLANNER_RESPONSE` steps carry
  `input_tokens`, `output_tokens` and `cache_read_tokens`; the model is not
  recorded there.
