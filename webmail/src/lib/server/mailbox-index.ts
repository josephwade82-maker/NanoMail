import { promises as fs } from 'node:fs';
import path from 'node:path';
import { mailConcurrency, maxMessageBytes, maxMimeParts } from './config';
import { compareGroupOrder } from './mail-paging';
import {
  baseName,
  flagsOf,
  isMissingFileError,
  isTransientFileError,
  listFileNames,
  retryTransientRead,
  withMailReadSlot
} from './mail-utils';
import {
  readSavedValidation,
  saveMailboxValidation,
  type SavedGroupEntry
} from './mail-validation-cache';

const LIST_CACHE_MAX_ENTRIES = 64;
const PARSER_REVISION = 1;

export type CopyValidation = { valid: true; dateMs: number } | { valid: false };
export type ValidateMessageCopy = (filePath: string) => Promise<CopyValidation>;

export interface MessageCopy {
  name: string;
  inNew: boolean;
  filePath: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

export interface MessageGroup {
  base: string;
  copies: MessageCopy[];
  dateMs: number;
}

export interface IndexedMessageGroup extends MessageGroup {
  signature: string;
}

export interface MailboxIndex {
  fingerprint: string;
  validationKey: string;
  groups: IndexedMessageGroup[];
  validation: Map<string, SavedGroupEntry>;
}

export function isUnreadCopy(file: MessageCopy): boolean {
  return file.inNew || !flagsOf(file.name).includes('S');
}

export function isGroupInvalid(
  group: IndexedMessageGroup,
  validation: Map<string, SavedGroupEntry>
): boolean {
  const entry = validation.get(group.base);
  return entry?.signature === group.signature && !entry.valid;
}

function groupNeedsValidation(
  group: IndexedMessageGroup,
  validation: Map<string, SavedGroupEntry>
): boolean {
  return validation.get(group.base)?.signature !== group.signature;
}

interface MailboxListing {
  newNames: string[];
  curNames: string[];
  fingerprint: string;
}

function copyKey(inNew: boolean, name: string): string {
  return `${inNew ? 'new' : 'cur'}:${name}`;
}

function mailboxFingerprint(newNames: string[], curNames: string[]): string {
  return JSON.stringify({ new: [...newNames].sort(), cur: [...curNames].sort() });
}

async function readMailboxListing(dir: string): Promise<MailboxListing> {
  const [newNames, curNames] = await Promise.all([
    retryTransientRead(() => listFileNames(path.join(dir, 'new'))),
    retryTransientRead(() => listFileNames(path.join(dir, 'cur')))
  ]);
  return {
    newNames,
    curNames,
    fingerprint: mailboxFingerprint(newNames, curNames)
  };
}

function previousCopies(previous: MailboxIndex | undefined): Map<string, MessageCopy> {
  const copies = new Map<string, MessageCopy>();
  if (!previous) return copies;
  for (const group of previous.groups) {
    for (const copy of group.copies) {
      copies.set(copyKey(copy.inNew, copy.name), copy);
    }
  }
  return copies;
}

async function collectMailboxFiles(
  dir: string,
  listing: MailboxListing,
  previous: MailboxIndex | undefined
): Promise<MessageCopy[]> {
  const reused = previousCopies(previous);
  const copies = new Map<string, MessageCopy>();
  const sources = [
    { names: listing.newNames, inNew: true, sub: 'new' },
    { names: listing.curNames, inNew: false, sub: 'cur' }
  ];
  const pendingStats: { name: string; inNew: boolean; sub: string }[] = [];

  for (const source of sources) {
    for (const name of source.names) {
      const key = copyKey(source.inNew, name);
      const existing = reused.get(key);
      if (existing) {
        copies.set(key, existing);
      } else {
        pendingStats.push({ name, inNew: source.inNew, sub: source.sub });
      }
    }
  }

  await Promise.all(
    pendingStats.map(async ({ name, inNew, sub }) => {
      const filePath = path.join(dir, sub, name);
      try {
        const stat = await retryTransientRead(() => fs.stat(filePath));
        copies.set(copyKey(inNew, name), {
          name,
          inNew,
          filePath,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          size: stat.size
        });
      } catch (err) {
        if (!isMissingFileError(err)) throw err;
      }
    })
  );

  const files: MessageCopy[] = [];
  for (const source of sources) {
    for (const name of source.names) {
      const copy = copies.get(copyKey(source.inNew, name));
      if (copy) files.push(copy);
    }
  }
  return files;
}

function groupSignature(group: MessageGroup): string {
  return group.copies
    .map((file) => `${file.name}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`)
    .sort()
    .join('|');
}

async function validateMailboxGroups(
  groups: IndexedMessageGroup[],
  validation: Map<string, SavedGroupEntry>,
  maxBytes: number,
  validateCopy: ValidateMessageCopy
): Promise<void> {
  let next = 0;
  const workerCount = Math.min(groups.length, mailConcurrency());
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= groups.length) return;
      const group = groups[index];
      if (!group) return;
      const eligible = group.copies.filter((copy) => copy.size <= maxBytes);
      let matched: { unread: boolean; dateMs: number } | null = null;
      let transientFailure = false;
      for (const copy of eligible) {
        try {
          const checked = await retryTransientRead(() =>
            withMailReadSlot(() => validateCopy(copy.filePath))
          );
          if (checked.valid) {
            matched = { unread: isUnreadCopy(copy), dateMs: checked.dateMs };
            break;
          }
        } catch (err) {
          if (isTransientFileError(err)) transientFailure = true;
          // Try another copy with the same base name.
        }
      }
      if (!matched) {
        if (transientFailure) {
          validation.delete(group.base);
        } else {
          validation.set(group.base, {
            base: group.base,
            signature: group.signature,
            valid: false
          });
        }
      } else {
        group.dateMs = matched.dateMs;
        validation.set(group.base, {
          base: group.base,
          signature: group.signature,
          valid: true,
          unread: matched.unread,
          dateMs: matched.dateMs
        });
      }
    }
  });
  await Promise.all(workers);
}

async function readMailboxIndex(
  dir: string,
  listing: MailboxListing,
  validationKey: string,
  previous: MailboxIndex | undefined,
  saved: Map<string, SavedGroupEntry> | null,
  validateCopy: ValidateMessageCopy
): Promise<MailboxIndex> {
  const files = await collectMailboxFiles(dir, listing, previous);
  const groups = new Map<string, MessageGroup>();
  for (const file of files) {
    const base = baseName(file.name);
    const group = groups.get(base);
    if (group) {
      group.copies.push(file);
      if (file.mtimeMs > group.dateMs) group.dateMs = file.mtimeMs;
    } else {
      groups.set(base, { base, copies: [file], dateMs: file.mtimeMs });
    }
  }
  const indexedGroups: IndexedMessageGroup[] = [...groups.values()].map((group) => ({
    ...group,
    signature: groupSignature(group)
  }));
  const validation = new Map<string, SavedGroupEntry>();
  const seed = previous && previous.validationKey === validationKey ? previous.validation : saved;
  if (seed) {
    for (const group of indexedGroups) {
      const entry = seed.get(group.base);
      if (entry?.signature === group.signature) {
        validation.set(group.base, entry);
        if (entry.valid) group.dateMs = entry.dateMs;
      }
    }
  }
  const pending = indexedGroups.filter((group) => groupNeedsValidation(group, validation));
  await validateMailboxGroups(pending, validation, maxMessageBytes(), validateCopy);
  indexedGroups.sort(compareGroupOrder);
  await saveMailboxValidation(dir, validationKey, indexedGroups, validation);
  return {
    fingerprint: listing.fingerprint,
    validationKey,
    groups: indexedGroups,
    validation
  };
}

export function createMailboxIndexLoader(validateCopy: ValidateMessageCopy) {
  const cache = new Map<string, MailboxIndex>();

  function store(dir: string, entry: MailboxIndex): void {
    cache.delete(dir);
    while (cache.size >= LIST_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(dir, entry);
  }

  return async function getMailboxIndex(dir: string): Promise<MailboxIndex> {
    const listing = await readMailboxListing(dir);
    const validationKey = `${PARSER_REVISION}:${maxMessageBytes()}:${maxMimeParts()}`;
    const cached = cache.get(dir);
    if (
      cached &&
      cached.fingerprint === listing.fingerprint &&
      cached.validationKey === validationKey &&
      !cached.groups.some((group) => groupNeedsValidation(group, cached.validation))
    ) {
      cache.delete(dir);
      cache.set(dir, cached);
      return cached;
    }
    const saved = cached ? null : await readSavedValidation(dir, validationKey);
    const entry = await readMailboxIndex(
      dir,
      listing,
      validationKey,
      cached,
      saved,
      validateCopy
    );
    store(dir, entry);
    return entry;
  };
}
