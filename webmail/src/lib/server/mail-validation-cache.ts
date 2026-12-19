import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { maildirRoot } from './config';

const VALIDATION_CACHE_VERSION = 2;
const VALIDATION_CACHE_DIR = '.nanomail-cache';

export type SavedGroupEntry =
  | { base: string; signature: string; valid: false }
  | { base: string; signature: string; valid: true; unread: boolean; dateMs: number };

function validationCachePath(dir: string): string {
  const key = createHash('sha256').update(dir).digest('hex');
  return path.join(maildirRoot(), VALIDATION_CACHE_DIR, `validation-${key}.json`);
}

export async function readSavedValidation(
  dir: string,
  validationKey: string
): Promise<Map<string, SavedGroupEntry> | null> {
  try {
    const raw = await fs.readFile(validationCachePath(dir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const cache = parsed as {
      version?: unknown;
      validationKey?: unknown;
      entries?: unknown;
    };
    if (
      cache.version !== VALIDATION_CACHE_VERSION ||
      cache.validationKey !== validationKey ||
      !Array.isArray(cache.entries)
    ) {
      return null;
    }
    const validation = new Map<string, SavedGroupEntry>();
    for (const item of cache.entries) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as {
        base?: unknown;
        signature?: unknown;
        valid?: unknown;
        unread?: unknown;
        dateMs?: unknown;
      };
      if (
        typeof entry.base !== 'string' ||
        entry.base.length === 0 ||
        entry.base.length > 255 ||
        typeof entry.signature !== 'string' ||
        entry.signature.length === 0
      ) {
        continue;
      }
      if (entry.valid === true) {
        if (
          typeof entry.unread !== 'boolean' ||
          typeof entry.dateMs !== 'number' ||
          !Number.isFinite(entry.dateMs) ||
          !Number.isFinite(new Date(entry.dateMs).getTime())
        ) {
          continue;
        }
        validation.set(entry.base, {
          base: entry.base,
          signature: entry.signature,
          valid: true,
          unread: entry.unread,
          dateMs: entry.dateMs
        });
      } else if (entry.valid === false) {
        validation.set(entry.base, {
          base: entry.base,
          signature: entry.signature,
          valid: false
        });
      }
    }
    return validation;
  } catch {
    return null;
  }
}

export async function saveMailboxValidation(
  dir: string,
  validationKey: string,
  groups: { base: string; signature: string }[],
  validation: Map<string, SavedGroupEntry>
): Promise<void> {
  const savedEntries: SavedGroupEntry[] = [];
  for (const group of groups) {
    const entry = validation.get(group.base);
    if (entry?.signature === group.signature) savedEntries.push(entry);
  }
  const payload = JSON.stringify({
    version: VALIDATION_CACHE_VERSION,
    validationKey,
    entries: savedEntries
  });
  const filePath = validationCachePath(dir);
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await fs.writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tempPath, filePath);
  } catch {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}
