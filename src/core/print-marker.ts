/**
 * Reads the marker print-presence (a 3D-printer Discord status) keeps while a
 * print is on screen. The file holds the Unix time until which it is valid, so
 * a crashed writer can't hide the presence for good.
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

export function printMarkerPath(): string {
  return join(os.homedir(), '.cache', 'print-presence-busy');
}

/** True while the marker exists and has not expired at `now` (epoch ms). */
export function isPrinting(now: number, path = printMarkerPath()): boolean {
  try {
    return Number(readFileSync(path, 'utf8')) * 1000 > now;
  } catch {
    return false;
  }
}
