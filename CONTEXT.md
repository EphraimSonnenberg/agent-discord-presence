# Vibecoder Discord Presence

Shows a person's live AI coding session on Discord as Rich Presence. A tool-side
provider observes the coding tool and records what the session is doing; a
background daemon turns that record into a themed Discord card and keeps it
current. Privacy is a property of the theme: the default reveals nothing about
the work.

## Language

### Sessions

**Session**:
One live run of a supported coding tool (Claude Code, Codex, Gemini CLI,
OpenCode or Antigravity), identified by the tool's own session id.
_Avoid_: connection, instance

**Root session**:
A session started directly by the user. Nested child-session activity belongs
to this session's presence and does not increase the session count.
_Avoid_: parent session, main session

**Child session**:
A nested session started by a root session to perform delegated work. Its latest
activity updates the root session's marker instead of creating another marker.
_Avoid_: sub-session, nested marker

**Session marker**:
The per-session record a provider writes each time the session does something.
It carries provider identity, the tool's session id, start time, heartbeat,
activity and any facts the provider knows (project, file, transcript location).
The tool's session id is unique only within its provider.
_Avoid_: state file, event file

**Heartbeat**:
The moment a session's marker was last touched. Freshness of the heartbeat is
the only evidence that a session is alive.

**Activity timestamp**:
The moment the session's visible activity last changed. It selects the current
session but does not determine whether that session is live.

**Live session**:
A session whose heartbeat is fresher than the stale threshold. Only live
sessions contribute to the presence.

**Stale session**:
A session whose heartbeat has aged past the stale threshold. It is excluded from
the presence but its marker is kept, because a briefly idle session may resume.
_Avoid_: dead session, expired session

**Abandoned marker**:
A marker whose heartbeat has aged far past the stale threshold. The session
ended without saying so (a crash), and the marker is pruned from disk.
_Avoid_: orphan, zombie

**Current session**:
Among the live sessions, the one with the newest activity timestamp, using the
heartbeat as a deterministic tie-breaker. Its activity is what the presence
shows.
_Avoid_: active session (overloaded with "live")

**Aggregated state**:
The single view the daemon renders from: the total live root-session count plus
the current session's start time, provider and enrichment identity, and facts.
_Avoid_: snapshot (reserved for the operation that produces it), global state

**Session store**:
The module that owns session markers: records provider updates, ends sessions,
prunes abandoned markers and produces the aggregated state.

### Activity

**Activity state**:
The machine keyword for what the current session is doing: `idle`, `thinking`,
`editing`, `running`, `searching`, `browsing`, `delegating`, `waiting`. Drives
the status badge image.
_Avoid_: status, state (bare), mode

**Activity**:
The human-facing sentence for what the current session is doing ("Editing
index.ts", "Waiting for permission").
_Avoid_: activity text, message

**Hook event**:
One notification from the coding tool that something happened (session start,
prompt submitted, tool about to run, notification, stop, session end). The
provider translates hook events into marker updates.
_Avoid_: hook (bare; that is the installed command), trigger

**Provider**:
The tool-specific part of the system: it knows a coding tool's hook events and
transcript format and translates them into session markers. One provider per
supported tool.
_Avoid_: plugin, integration, adapter (reserved for the architecture vocabulary)

**Provider identity**:
The stable identity of the coding tool represented by a provider. It distinguishes
sessions from different tools and selects the provider's enrichment rules.
_Avoid_: model, session id

**Grok Build**:
The official xAI coding-agent CLI represented by the Grok Build provider. Its
executable is `grok`; another package that installs a `grok` command is not Grok
Build.

**Enrichment**:
Facts about the current session the provider cannot cheaply know at hook time
(model, git branch, tokens generated) that the daemon fills in from the session's
transcript before rendering. Provider-supplied facts win over enriched ones.
_Avoid_: metadata, side-channel data

**Transcript**:
The coding tool's own log of a session, read only by the daemon for enrichment.

### Presence

**Presence**:
What Discord shows for the user: the card and the compact status line.
_Avoid_: rich presence (Discord's product name), activity (already taken)

**Presence payload**:
The rendered presence mapped onto Discord's fixed slots, ready to send.
_Avoid_: activity object, RPC payload

**Slot**:
One of the fixed positions on the card: details line, state line, large image,
small badge, timer, buttons, compact status.
_Avoid_: field

**Theme**:
A bundle of slot templates plus which image assets to use. Every string slot is
a template.
_Avoid_: preset, skin, layout

**Built-in theme**:
A theme that ships with the tool and is listed in the theme manifest.

**Custom theme**:
The user's own theme, produced by editing every slot; stored as overrides on top
of a built-in theme.

**Overrides**:
Slot values in the user config that replace the corresponding slots of the
chosen built-in theme, whole slot at a time.
_Avoid_: patches, customizations

**Theme manifest**:
The catalog of built-in themes with the one-line description the picker shows.
The single place a built-in theme is declared.
_Avoid_: registry

**Placeholder**:
A `{name}` token in a template (`{project}`, `{branch}`, `{model}`,
`{provider}`, `{providerKey}`, `{providerIcon}`, `{activity}`, `{file}`, `{tokens}`, `{cost}`, `{elapsed}`,
`{sessionCount}`, `{state}`) filled from the aggregated state. An empty
placeholder collapses so no litter is left behind.
_Avoid_: variable, token (clashes with `{tokens}`)

**Asset key**:
The name of an image uploaded to the Discord application (`logo`,
`status-editing`). Discord silently renders nothing for an unknown key. The
empty key means "no image in this slot". An `https://` URL, or the
`{providerIcon}` placeholder that renders to one, is an external image, not an
asset key.
_Avoid_: image id, icon name

**Status badge**:
The small image in the card's corner; built-in themes bind it to the activity
state via the `status-{state}` asset family.
_Avoid_: small icon

**Compact status**:
The one line Discord shows in the member list; a theme chooses whether it shows
the application name, the state line or the details line.
_Avoid_: status (bare), member-list status, StatusDisplayType

**Privacy-safe theme**:
A theme whose templates never use `{project}`, `{branch}` or `{file}`.

**Presence sink**:
Where a rendered presence payload goes. In production that is the Discord
desktop client; tests record payloads instead.
_Avoid_: Discord layer, output

**Discord application**:
The registered Discord app the presence is published under, identified by a
public client id; it owns the asset keys.
_Avoid_: app id, bot

### Daemon

**Daemon**:
The single background process that reconciles session markers into a presence
on a fixed cadence and exits on its own once no session has been live for the
idle grace period.
_Avoid_: service, background worker, server

**Reconcile tick**:
One pass of the daemon: take the aggregated state, enrich it, render the active
theme, push the payload to the presence sink, record daemon status, decide
whether to keep running.
_Avoid_: loop iteration, poll, refresh

**Idle grace**:
How long the daemon keeps running with zero live sessions before clearing the
presence and exiting.
_Avoid_: timeout

**Lock**:
The single-daemon guarantee: a file holding the running daemon's pid. A lock
whose pid is dead is stale and may be taken over.
_Avoid_: pidfile, mutex

**Daemon status**:
The small health record the daemon writes each tick (connected, session count,
current activity) so `vdp status` can report without touching Discord.
_Avoid_: state file, telemetry

**Hot reload**:
The daemon re-reads the user config every tick, so a saved theme change reaches
the live card without a restart. The client id is fixed for the daemon's life.

**User config**:
The user's saved choice: a theme name, optional overrides, optional client id.
_Avoid_: settings (reserved for the coding tool's own settings file)
