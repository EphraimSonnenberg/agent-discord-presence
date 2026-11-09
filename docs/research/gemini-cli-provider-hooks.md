# Gemini CLI provider hook research

Research date: 2026-09-18  
Upstream source revision: [`09e048fd61bc56df18676211f65703e7f0075f3a`](https://github.com/google-gemini/gemini-cli/tree/09e048fd61bc56df18676211f65703e7f0075f3a)

## Decision summary

Gemini CLI has a documented command-hook API that is sufficient for a `vdp` provider. Install `vdp` hooks in user scope (`~/.gemini/settings.json`), not project scope: user hooks apply across workspaces and avoid project-hook trust prompts. Route every generated command explicitly as Gemini, for example `vdp hook gemini <event>`.

Use `SessionStart`, `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent`, `Notification`, and `SessionEnd` for session and activity updates. Do not install `BeforeModel` or `AfterModel` merely for presence enrichment: they are synchronous, carry large request/response objects, and `AfterModel` fires for every streamed response chunk. Instead, keep the hook path lean and pass the documented `transcript_path` into the session marker. The daemon can read model and token data from the transcript on a best-effort basis. Resolve the Git branch from `cwd` with Git; Gemini exposes no branch field.

The public hook contract is documented, but only the normalized model request/response structures are explicitly called a **Stable Model API**. The on-disk JSONL transcript shape is source-level implementation detail. Enrichment must therefore tolerate missing, partial, changing, and concurrently appended records.

## Hook events and exact input fields

Every event receives these base fields on JSON `stdin`: `session_id: string`, `transcript_path: string`, `cwd: string`, `hook_event_name: string`, and `timestamp: string` (ISO 8601). The current source declares eleven event names: `BeforeTool`, `AfterTool`, `BeforeAgent`, `Notification`, `AfterAgent`, `SessionStart`, `SessionEnd`, `PreCompress`, `BeforeModel`, `AfterModel`, and `BeforeToolSelection`. [Official hook reference](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/reference.md#base-input-schema) · [source types](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/hooks/types.ts)

Event-specific fields and timing:

| Event | Additional input fields | Timing and semantics relevant to `vdp` |
| --- | --- | --- |
| `SessionStart` | `source: "startup" \| "resume" \| "clear"` | Fires at application startup, resume, and after `/clear`. It is advisory; flow-control output is ignored. Record/start the session as `idle`. |
| `BeforeAgent` | `prompt: string` | Fires after prompt submission and before planning. Mark `thinking`. |
| `BeforeToolSelection` | `llm_request` | Fires before the LLM chooses tools. It is synchronous and intended for tool filtering. No presence-only hook is needed. |
| `BeforeTool` | `tool_name: string`, `tool_input: object`, optional `mcp_context`, optional `original_request_name` | Fires immediately before tool execution. Map tool name and arguments to `editing`, `running`, `searching`, `browsing`, or `delegating`. |
| `AfterTool` | `tool_name: string`, `tool_input: object`, `tool_response: object`, optional `mcp_context`, optional `original_request_name` | Fires after tool completion. Mark `thinking`; optionally retain the last file/activity derived from the tool input. |
| `BeforeModel` | `llm_request` | Fires before every LLM request. `llm_request.model` is a direct model source, but using this hook adds synchronous work and transfers the message history. |
| `AfterModel` | `llm_request`, `llm_response` | Fires immediately after each streamed response chunk, not once per turn. The response has `usageMetadata.totalTokenCount`, but chunk frequency makes this a poor presence hook. |
| `AfterAgent` | `prompt: string`, `prompt_response: string`, `stop_hook_active: boolean` | Fires once per turn after the final response. Mark `waiting` (or `idle`, depending on the shared activity policy). |
| `Notification` | `notification_type: "ToolPermission"`, `message: string`, `details: object` | Observability-only system alert. Mark `waiting` for permission notifications. It cannot grant permission or block. |
| `PreCompress` | `trigger: "auto" \| "manual"` | Fires asynchronously before history compression. It cannot block or modify compression. Presence does not need it. |
| `SessionEnd` | `reason: "exit" \| "clear" \| "logout" \| "prompt_input_exit" \| "other"` | Fires on exit or clear. It is best effort: Gemini does not wait for completion and ignores flow-control fields. End the marker, but retain heartbeat-based stale cleanup for missed exits. |

The event payloads and semantics above come from the [official hook reference](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/reference.md) and match the [current TypeScript input interfaces](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/hooks/types.ts).

`mcp_context`, when present, contains `server_name`, the MCP server's original `tool_name`, and transport identity: optional `command`, `args`, and `cwd` for stdio; `url` for SSE/HTTP; or `tcp` for WebSocket. `tool_response` is an object whose documented contents include `llmContent`, `returnDisplay`, and optional `error`. [Source types](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/hooks/types.ts) · [official reference](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/reference.md#aftertool)

## Configuration, scopes, and merging

Hooks live under the top-level `hooks` object in `settings.json`. Each event contains an array of definitions shaped as `{ matcher?, sequential?, hooks: [...] }`. Each command hook is `{ type: "command", command, name?, timeout?, description? }`; current public configuration supports only the `command` execution type. The default timeout is 60,000 ms. [Official hook reference](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/reference.md#configuration-schema)

Configuration sources are project (`.gemini/settings.json`), user (`~/.gemini/settings.json`), system, and installed extensions (`hooks/hooks.json`). Official hook docs describe effective hook precedence as project, user, system, then extensions. Project hooks are fingerprinted and require trust when their name or command changes. [Official hooks overview](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/index.md#configuration) · [extension hook location](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/extensions/reference.md#hooks)

Settings merge scalar values in this order, with later sources winning: schema defaults, system defaults, user, trusted workspace, system overrides. Hook event arrays use `CONCAT`, so hooks from layers accumulate rather than one array replacing another. Untrusted workspace settings are excluded. `hooksConfig.enabled` globally enables hooks; `hooksConfig.disabled` is a union of disabled hook names; `hooksConfig.notifications` controls UI indicators. [Settings merge source](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/cli/src/config/settings.ts#L255-L280) · [hook schema source](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/cli/src/config/settingsSchema.ts#L2548-L2742)

For `vdp`, user scope is the least surprising install target. Installation must perform a structural JSON edit: preserve unrelated settings and existing hook definitions, then append one named `vdp` hook definition per selected event. Uninstall must remove only entries owned by `vdp`, not replace event arrays. This is an inference from the merge contract and `vdp`'s all-workspaces purpose.

## Command execution and timeout behavior

Gemini executes hooks synchronously as part of the agent loop and waits for all matching hooks, except where an event explicitly documents asynchronous or best-effort behavior (`PreCompress`, `SessionEnd`). Hook groups can run sequentially or in parallel; sequential hooks can feed supported modifications into the next hook's input. [Official hooks overview](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/index.md#what-are-hooks) · [runner source](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/hooks/hookRunner.ts)

Command hooks run through the platform shell with `cwd` set to the hook input's `cwd`. Gemini writes the compact JSON payload to child `stdin`, collects `stdout` and `stderr`, and supplies a sanitized environment plus `GEMINI_PROJECT_DIR`, `GEMINI_PLANS_DIR`, `GEMINI_CWD`, `GEMINI_SESSION_ID`, and compatibility alias `CLAUDE_PROJECT_DIR`. [Runner source](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/hooks/hookRunner.ts#L304-L431)

At timeout, the default is 60 seconds unless overridden. On Windows Gemini kills the process tree with `taskkill /f /t`; elsewhere it sends `SIGTERM`, then attempts `SIGKILL` after five seconds. The execution result is a non-success with `Hook timed out after <n>ms`. [Runner source](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/hooks/hookRunner.ts#L313-L399)

Exit `0` parses JSON output. Exit `1` is a non-blocking warning. Other nonzero exits, including `2`, become denial when output is plain text; official docs reserve `2` as the system-block convention. Hook `stdout` must contain only the final JSON, while logs belong on `stderr`. [Runner source](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/hooks/hookRunner.ts#L451-L559) · [official mechanics](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/index.md#global-mechanics)

`vdp` should configure a short timeout, return `{}` on `stdout`, never block, never throw outward, and keep daemon startup detached. A 3,000 ms timeout matches the existing provider policy; Gemini's 60-second default is unsafe for presence-only work. This timeout choice is a `vdp` design recommendation, not a Gemini requirement.

## Session, transcript, model, token, and branch sources

- **Session identity:** use base input `session_id`; it is present on every hook. Use `SessionStart` to establish start time when available, otherwise use the first hook's `timestamp`. [Base schema](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/reference.md#base-input-schema)
- **Transcript pointer:** use base input `transcript_path`; Gemini documents it as the absolute session transcript path. Do not reconstruct the storage path. [Base schema](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/reference.md#base-input-schema)
- **Storage fallback:** official session docs locate project-specific histories under `~/.gemini/tmp/<project_hash>/chats/`. Current source writes main sessions as `session-<minute timestamp>-<first 8 session-id chars>.jsonl`; legacy `.json` is migrated to JSONL. [Session management docs](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/cli/session-management.md#automatic-saving) · [recording source](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/services/chatRecordingService.ts#L476-L539)
- **Model:** the stable `llm_request.model` field is available to `BeforeModel` and `AfterModel`. Current JSONL Gemini message records also carry optional `model`. Prefer transcript enrichment to avoid extra synchronous model hooks. [Stable Model API](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/reference.md#stable-model-api) · [record types](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/services/chatRecordingTypes.ts)
- **Tokens:** stable hook output exposes only `llm_response.usageMetadata.totalTokenCount`. Current JSONL message records are richer: `input`, `output`, `cached`, optional `thoughts`, optional `tool`, and `total`. The recorder derives them from Gemini response usage metadata. Treat all transcript token parsing as best effort. [Stable Model API](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/reference.md#stable-model-api) · [record types](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/services/chatRecordingTypes.ts) · [recording source](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/services/chatRecordingService.ts#L744-L770)
- **Start time:** transcript metadata contains `startTime` and `lastUpdated`. The file is append-only JSONL during normal recording, beginning with metadata followed by message/update records. [Record types](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/services/chatRecordingTypes.ts) · [recording source](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/services/chatRecordingService.ts#L530-L564)
- **Git branch:** no hook input or transcript record field contains a branch. Resolve it from `cwd` with the existing best-effort Git enrichment. This absence is verified against the current [hook input types](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/hooks/types.ts) and [conversation record types](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/packages/core/src/services/chatRecordingTypes.ts).

## Stability boundary and gaps

The normalized `LLMRequest`/`LLMResponse` hook structures are explicitly stable. The hook event names, base schema, configuration, and execution semantics are public documented APIs, but the docs make no broader semantic-versioning promise for them. The JSONL transcript record schema is not presented as a stable API even though session persistence and its directory are documented. [Official hook reference](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/hooks/reference.md#stable-model-api) · [session docs](https://github.com/google-gemini/gemini-cli/blob/09e048fd61bc56df18676211f65703e7f0075f3a/docs/cli/session-management.md#automatic-saving)

Not verified in this research run:

- No local Gemini CLI was installed or executed, so event ordering, actual payload samples, Windows shell quoting, and `SessionEnd` delivery were not observed end to end.
- `SessionStart` delivery on startup/resume/clear was accepted from current official docs and source contracts, not runtime-probed.
- Exact built-in tool names can grow over time. The provider should use conservative known-name mappings with a safe fallback (`running` or `thinking`) rather than an exhaustive closed enum.
- Concurrent transcript reads were not runtime-tested. The daemon parser must ignore an incomplete final JSONL line and preserve the last successful enrichment.
