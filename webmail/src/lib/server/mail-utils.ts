import { promises as fs } from 'node:fs';
import { mailConcurrency } from './config';

const TRANSIENT_READ_ATTEMPTS = 3;
const TRANSIENT_READ_RETRY_MS = 10;

const TRANSIENT_FILE_ERROR_CODES = new Set([
  'EAGAIN',
  'EBUSY',
  'EINTR',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOBUFS',
  'ENOMEM',
  'ESTALE',
  'ETIMEDOUT'
]);

export function isMissingFileError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export function isFileExistsError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'EEXIST';
}

export function isTransientFileError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && TRANSIENT_FILE_ERROR_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retryTransientRead<T>(fn: () => Promise<T>): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      if (!isTransientFileError(err) || attempt >= TRANSIENT_READ_ATTEMPTS) throw err;
      await sleep(TRANSIENT_READ_RETRY_MS * attempt);
    }
  }
}

// Bound the number of messages and attachments read or parsed at the same time.
let activeMailReads = 0;
const mailReadWaiters: (() => void)[] = [];

function drainMailReadWaiters(): void {
  const limit = mailConcurrency();
  while (activeMailReads < limit && mailReadWaiters.length > 0) {
    const wake = mailReadWaiters.shift();
    if (!wake) break;
    activeMailReads += 1;
    wake();
  }
}

export async function withMailReadSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeMailReads < mailConcurrency()) {
    activeMailReads += 1;
  } else {
    await new Promise<void>((resolve) => mailReadWaiters.push(resolve));
  }
  try {
    return await fn();
  } finally {
    activeMailReads -= 1;
    drainMailReadWaiters();
  }
}

export function baseName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(0, colon);
}

export function flagsOf(name: string): string {
  const colon = name.indexOf(':2,');
  return colon === -1 ? '' : name.slice(colon + 3);
}

export async function listFileNames(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name);
  } catch (err) {
    if (isMissingFileError(err)) return [];
    throw err;
  }
}
