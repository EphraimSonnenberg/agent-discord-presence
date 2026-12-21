<div align="center">
  <img src="assets/logo.jpg" alt="" width="160" height="160" align="middle" />
  <h1>
    Vibecoder Discord Presence
  </h1>
  <p><strong>Your AI coding sessions, live on Discord.</strong></p>

<img src="assets/demo.gif" alt="demo" width="480" />

</div>

A live Discord status for your AI coding sessions — thinking, editing, running
tests, as it happens. Theme it however you like (or build your own from scratch),
and it stays private unless you choose to share more.

## Supported tools

| Tool        | Status       |
| ----------- | ------------ |
| Claude Code | ✅ supported |
| Codex       | ✅ supported |
| Gemini CLI  | ✅ supported |
| OpenCode    | ✅ supported |
| Antigravity | ✅ supported |

> Built on a provider model — adding a tool only changes how events are read, not
> the rest. PRs welcome.

## Install

```sh
npm i -g vibecoder-discord-presence
```

## Setup

```sh
vdp install
```

`vdp install` sets up every supported tool it finds. **Codex** runs new hooks only
after you approve them, so open Codex once and review them with `/hooks`.
**Gemini CLI** runs hooks only in folders you trust, so your presence stays off in
untrusted folders. **OpenCode** gets one global plugin (OpenCode 1.15.11 or newer)
and picks it up the next time it starts. **Antigravity** (the `agy` CLI, the app
and the IDE) gets one global hook entry in `~/.gemini/config/hooks.json`.
Antigravity blocks a tool when that hook fails, so run `vdp uninstall` before you
move or delete vdp. On Windows, vdp must live in a path without spaces.

Open your AI coding tool with the Discord **desktop** app running — your status
shows up on its own. That's the whole setup.

> Needs Node 18+ and the Discord desktop app.

## Themes

Seven built-ins, from privacy-safe to maximum vibes.

<p align="center">
  <img src="assets/profile.png" alt="Discord rich presence" width="320"/>
</p>

| Theme       | Vibe                                                             |
| ----------- | ---------------------------------------------------------------- |
| `minimal`   | Privacy-safe — nothing about your work (default)                 |
| `developer` | Project, branch, file, model                                     |
| `focus`     | Deep-work timer                                                  |
| `playful`   | Vibey and casual                                                 |
| `chaos`     | 🚀 Every stat, all the emojis, peak vibes                        |
| `terminal`  | `>` Retro hacker prompt — privacy-safe, never leaks your project |
| `shipper`   | 🚢 Momentum & ship-it energy                                     |

## Customize

```sh
vdp config
```

Pick a theme or build your own — every line, image, and button — with a live
preview as you go.

Custom theme templates can use `{provider}`, `{project}`, `{branch}`, `{model}`,
`{activity}`, `{file}`, `{tokens}`, `{cost}`, `{elapsed}`, `{sessionCount}`, and
`{state}`. The optional `{provider}` placeholder uses the coding tool's display
name, `{providerKey}` its id (such as `claude-code`), and `{providerIcon}` its
logo as an image; built-in themes reveal none of them. An image can also be any
`https://` URL.

Session and agent counts: `{busyCount}` (sessions that are not idle),
`{idleCount}`, and `{sessionsWord}` ("session" / "sessions").

Claude Code usage placeholders are opt-in: nothing below runs unless your theme
uses it. `{sessionPct}`, `{sessionReset}`, `{weekPct}` and `{weekReset}` show
your 5-hour and weekly plan usage (read in the background every few minutes
with `claude -p /usage`, which makes no model call; set `VDP_CLAUDE_BIN` to use
a different `claude` binary). `{todayTokens}`, `{todayIn}` and `{todayReplies}`
total today's output tokens, input tokens and replies across every Claude Code
session on the machine (from `~/.claude/projects`). `{subagents}` and
`{subagentsText}` ("3 subagents") count subagents running right now.

## Commands

| Command                    | What it does                                   |
| -------------------------- | ---------------------------------------------- |
| `vdp install`              | Set it up for every supported tool it finds    |
| `vdp config`               | Customize the card                             |
| `vdp status`               | See what's running                             |
| `vdp stop` / `vdp restart` | Control the background process                 |
| `vdp uninstall [--purge]`  | Remove it (`--purge` also deletes your config) |

`vdp install` only adds its own hook entries: your other settings keep their
exact formatting, and the original file is backed up (`settings.json.<time>.bak`)
before it's changed. For OpenCode it adds a single file of its own,
`plugins/vibecoder-discord-presence.js` in OpenCode's global config folder, and
never touches `opencode.json`. If a tool's settings can't be safely edited, that tool is
skipped with an error and the command exits non-zero. `--purge` only deletes
your data once every hook has been removed.

## Privacy

The default `minimal` theme shares nothing about your work — no project names,
paths, or filenames. Anything more is opt-in, and there's no telemetry.

## How it works

A small hook fires on each event (for OpenCode, a plugin hands it the events in
order) and writes a marker file. A lightweight
background process reads it, updates Discord, and exits once you're idle — no
always-on daemon, no manual start/stop.

## License

[MIT](LICENSE) © [younesfdj](https://github.com/younesfdj)
