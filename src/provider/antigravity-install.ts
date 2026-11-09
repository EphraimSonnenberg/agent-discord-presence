/**
 * Antigravity installer adapter.
 *
 * Antigravity loads global hooks from `~/.gemini/config/hooks.json` for the
 * CLI, the desktop app and the IDE alike. The file maps hook names to their
 * events, `{ "<name>": { enabled?, "<Event>": [...] } }`, so VDP owns exactly
 * one name, `vibecoder-discord-presence`, and never touches any other. The
 * file is shared with the user and other tools, so it goes through
 * SharedJsonFile: malformed content and ownership collisions fail without
 * writing, the original is backed up before a change, and untouched entries
 * keep their exact bytes.
 *
 * Our entry registers SessionStart, PreInvocation and Stop as flat handler
 * lists, and PreToolUse and PostToolUse as one group matching every tool, each
 * with one command and a ten-second timeout. Antigravity blocks the tool when
 * a PreToolUse hook fails or times out, so the timeout is generous; the hook
 * itself finishes in well under a second (antigravity.ts).
 *
 * Antigravity runs the command through `cmd /c` on Windows, escaping every
 * double quote, so no quoting survives: the entry path is written unquoted
 * and must hold no spaces or cmd special characters, or install refuses. On
 * other platforms the path is single-quoted for the POSIX shell.
 *
 * Detection is `ready` when `agy` resolves on PATH, or when Antigravity's
 * config directory or the CLI's data directory exists (the desktop app and
 * IDE ship no `agy`, and `agy install` may not have put it on PATH yet).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { findExecutable, probeVersion } from '../core/executable';
import { HookConfigError, isPlainObject } from '../core/hook-groups';
import { antigravityCliDir, antigravityConfigDir } from '../core/paths';
import { SharedJsonFile } from '../core/shared-json-file';
import { ANTIGRAVITY_HOOK_EVENTS } from './antigravity';
import type {
  Detection,
  HookInventory,
  InstallContext,
  InstallResult,
  ProviderInstaller,
  UninstallResult,
} from './installer';

/** Seconds, Antigravity's unit; its default is 30. */
export const ANTIGRAVITY_HOOK_TIMEOUT_SEC = 10;

/** The hook name VDP owns in `hooks.json`; Antigravity shows it in `/hooks`. */
export const ANTIGRAVITY_HOOK_NAME = 'vibecoder-discord-presence';

export const ANTIGRAVITY_NOTE =
  'Antigravity blocks a tool when a PreToolUse hook fails, so run `vdp uninstall` before you move or delete vdp.';

const OUR_COMMAND = /vdp\.js'?\s+hook\s+antigravity(\s|$)/;

/** Characters cmd.exe would interpret, or that need quoting nobody can write. */
const CMD_UNSAFE = /[\s"&|<>^%!()]/;

type HooksFile = Record<string, unknown>;

interface Handler {
  type: 'command';
  command: string;
  timeout: number;
}

function parseHooksFile(value: unknown): HooksFile {
  if (value === null) return {}; // a missing or empty file
  if (!isPlainObject(value)) throw new HookConfigError('hooks.json is not a JSON object');
  for (const [name, entry] of Object.entries(value)) {
    if (!isPlainObject(entry)) {
      throw new HookConfigError(`hooks.json "${name}" is not an object`);
    }
  }
  return value;
}

/** Our command: `node <entry> hook antigravity <event>`, written for the platform's shell. */
export function antigravityHookCommand(
  entryPath: string,
  event: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    if (CMD_UNSAFE.test(entryPath)) {
      throw new HookConfigError(
        `Antigravity runs hooks through cmd.exe without quoting, so the vdp path cannot contain spaces or any of "&|<>^%!(): ${entryPath}`,
      );
    }
    return `node ${entryPath} hook antigravity ${event}`;
  }
  return `node '${entryPath.replace(/'/g, `'\\''`)}' hook antigravity ${event}`;
}

/** The whole named entry VDP owns. */
export function buildAntigravityEntry(
  entryPath: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  for (const e of ANTIGRAVITY_HOOK_EVENTS) {
    const handler: Handler = {
      type: 'command',
      command: antigravityHookCommand(entryPath, e.arg, platform),
      timeout: ANTIGRAVITY_HOOK_TIMEOUT_SEC,
    };
    entry[e.name] = e.tool ? [{ matcher: '*', hooks: [handler] }] : [handler];
  }
  return entry;
}

/** Every command string anywhere in a named entry. */
function commandsIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(commandsIn);
  if (!isPlainObject(value)) return [];
  const own = typeof value.command === 'string' ? [value.command] : [];
  return [...own, ...Object.values(value).flatMap(commandsIn)];
}

/** Our entry, after checking it holds nothing but our commands. */
function ownedEntry(file: HooksFile): Record<string, unknown> | undefined {
  const entry = file[ANTIGRAVITY_HOOK_NAME];
  if (entry === undefined) return undefined;
  const commands = commandsIn(entry);
  if (commands.some((c) => !OUR_COMMAND.test(c))) {
    throw new HookConfigError(
      `hooks.json "${ANTIGRAVITY_HOOK_NAME}" holds a command vdp did not write; rename or remove that entry by hand`,
    );
  }
  return entry as Record<string, unknown>;
}

export interface AntigravityInstallerOptions {
  /** Antigravity's config directory (~/.gemini/config). */
  configDir?: string;
  /** Antigravity CLI's data directory (~/.gemini/antigravity-cli). */
  cliDir?: string;
  findExecutable?: () => string | null;
  probeVersion?: (executable: string) => string | undefined;
  platform?: NodeJS.Platform;
  now?: () => Date;
}

export class AntigravityInstaller implements ProviderInstaller {
  readonly provider = 'antigravity' as const;
  readonly hooksPath: string;
  private readonly configDir: string;
  private readonly cliDir: string;
  private readonly file: SharedJsonFile<HooksFile>;
  private readonly find: () => string | null;
  private readonly version: (executable: string) => string | undefined;
  private readonly platform: NodeJS.Platform;

  constructor(options: AntigravityInstallerOptions = {}) {
    this.configDir = options.configDir ?? antigravityConfigDir();
    this.cliDir = options.cliDir ?? antigravityCliDir();
    this.hooksPath = join(this.configDir, 'hooks.json');
    this.file = new SharedJsonFile(this.hooksPath, parseHooksFile, options.now);
    this.find = options.findExecutable ?? (() => findExecutable('agy'));
    this.version = options.probeVersion ?? ((exe) => probeVersion(exe));
    this.platform = options.platform ?? process.platform;
  }

  locations(): string[] {
    return [this.hooksPath];
  }

  async detect(): Promise<Detection> {
    const executable = this.find();
    if (executable) return { status: 'ready', version: this.version(executable) };
    if (existsSync(this.configDir) || existsSync(this.cliDir)) return { status: 'ready' };
    return {
      status: 'absent',
      reason: `no \`agy\` executable on PATH and no Antigravity data in ${this.configDir}`,
    };
  }

  async install(context: InstallContext): Promise<InstallResult> {
    const snapshot = this.file.read();
    ownedEntry(snapshot.value); // refuse to overwrite a foreign entry under our name
    const entry = buildAntigravityEntry(context.entryPath, this.platform);
    const outcome = this.file.write(snapshot, {
      ...snapshot.value,
      [ANTIGRAVITY_HOOK_NAME]: entry,
    });
    return {
      ...outcome,
      registered: ANTIGRAVITY_HOOK_EVENTS.map((e) => e.name),
      notes: [ANTIGRAVITY_NOTE],
    };
  }

  async inspect(): Promise<HookInventory> {
    const expected = ANTIGRAVITY_HOOK_EVENTS.length;
    try {
      const entry = ownedEntry(this.file.read().value);
      const present = ANTIGRAVITY_HOOK_EVENTS.filter(
        (e) => commandsIn(entry?.[e.name]).length > 0,
      ).length;
      return { present, expected };
    } catch (err) {
      return { present: 0, expected, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async uninstall(): Promise<UninstallResult> {
    let snapshot;
    try {
      snapshot = this.file.read();
      if (!ownedEntry(snapshot.value)) return { removed: 0, backups: [], surviving: [] };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { removed: 0, backups: [], surviving: [{ location: this.hooksPath, reason }] };
    }
    const next: HooksFile = { ...snapshot.value };
    delete next[ANTIGRAVITY_HOOK_NAME];
    // A file holding nothing but our entry goes away with it.
    const { backups } = this.file.write(snapshot, next, { removeIfEmpty: true });
    return { removed: 1, backups, surviving: [] };
  }
}
