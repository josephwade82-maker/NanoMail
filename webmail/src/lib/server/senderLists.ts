import fs from 'node:fs/promises';
import path from 'node:path';
import { isValidLocalPart, mailDomain, senderListsDir } from './config';

export type SenderList = 'blacklist' | 'greylist' | 'whitelist';
export type SenderLists = Record<SenderList, string[]>;

const SENDER_LISTS: SenderList[] = ['blacklist', 'greylist', 'whitelist'];

const FILES: Record<SenderList, string> = {
  blacklist: 'user-blacklist.map',
  greylist: 'user-greylist.map',
  whitelist: 'user-whitelist.map'
};

const ADDRESS_RE =
  /^[a-z0-9.!$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function isAddress(value: string): boolean {
  return value.length > 0 && value.length <= 254 && ADDRESS_RE.test(value);
}

export function normalizeSenderAddress(input: string): string | null {
  const addr = input.trim().toLowerCase();
  if (!isAddress(addr)) return null;
  return addr;
}

export function isSenderList(value: string): value is SenderList {
  return (SENDER_LISTS as string[]).includes(value);
}

function normalizeMailbox(input: string): string | null {
  const local = input.trim().toLowerCase();
  if (!isValidLocalPart(local)) return null;
  return `${local}@${mailDomain()}`;
}

function mapPath(list: SenderList): string {
  return path.join(senderListsDir(), FILES[list]);
}

interface StoredEntry {
  mailbox: string;
  sender: string;
}

type StoredLists = Record<SenderList, StoredEntry[]>;

function entryKey(entry: StoredEntry): string {
  return `${entry.mailbox}|${entry.sender}`;
}

async function readEntries(list: SenderList): Promise<StoredEntry[]> {
  let raw: string;
  try {
    raw = await fs.readFile(mapPath(list), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const seen = new Set<string>();
  const entries: StoredEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const value = line.replace(/#.*$/, '').trim().toLowerCase();
    if (!value) continue;
    const separator = value.indexOf('|');
    if (separator <= 0) continue;
    const mailbox = value.slice(0, separator);
    const sender = value.slice(separator + 1);
    if (!isAddress(mailbox) || !isAddress(sender)) continue;
    const key = `${mailbox}|${sender}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ mailbox, sender });
  }
  return entries;
}

async function writeEntries(list: SenderList, entries: StoredEntry[]): Promise<void> {
  const dir = senderListsDir();
  await fs.mkdir(dir, { recursive: true });
  const target = mapPath(list);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const header = `# User-managed sender ${list} (written by the NanoMail webmail). Format: mailbox@domain|sender@domain, one entry per line.\n`;
  const body = entries.length ? `${entries.map(entryKey).join('\n')}\n` : '';
  try {
    await fs.writeFile(tmp, header + body);
    await fs.chmod(tmp, 0o640);
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function readAllLists(): Promise<StoredLists> {
  const lists = {} as StoredLists;
  for (const list of SENDER_LISTS) {
    lists[list] = await readEntries(list);
  }
  return lists;
}

function listsForMailbox(all: StoredLists, mailbox: string): SenderLists {
  const lists = {} as SenderLists;
  for (const list of SENDER_LISTS) {
    lists[list] = all[list]
      .filter((entry) => entry.mailbox === mailbox)
      .map((entry) => entry.sender);
  }
  return lists;
}

function sameEntries(a: StoredEntry[], b: StoredEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => entryKey(entry) === entryKey(b[index]));
}

async function writeChangedLists(before: StoredLists, after: StoredLists): Promise<void> {
  for (const list of SENDER_LISTS) {
    if (!sameEntries(before[list], after[list])) {
      await writeEntries(list, after[list]);
    }
  }
}

let queue: Promise<unknown> = Promise.resolve();

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

function findEntryList(lists: StoredLists, mailbox: string, sender: string): SenderList | null {
  return (
    SENDER_LISTS.find((list) =>
      lists[list].some((entry) => entry.mailbox === mailbox && entry.sender === sender)
    ) ?? null
  );
}

export function getSenderList(mailboxInput: string, address: string): Promise<SenderList | null> {
  const mailbox = normalizeMailbox(mailboxInput);
  const addr = normalizeSenderAddress(address);
  if (!mailbox || !addr) return Promise.resolve(null);
  return serialize(async () => {
    const lists = await readAllLists();
    return findEntryList(lists, mailbox, addr);
  });
}

export function getSenderLists(mailboxInput: string): Promise<SenderLists> {
  const mailbox = normalizeMailbox(mailboxInput);
  if (!mailbox) {
    return Promise.resolve({ blacklist: [], greylist: [], whitelist: [] });
  }
  return serialize(async () => listsForMailbox(await readAllLists(), mailbox));
}

function withAddressOnList(
  before: StoredLists,
  mailbox: string,
  addr: string,
  list: SenderList
): StoredLists {
  const key = `${mailbox}|${addr}`;
  const after = {} as StoredLists;
  for (const current of SENDER_LISTS) {
    const existing = before[current].filter((entry) => entryKey(entry) === key);
    const others = before[current].filter((entry) => entryKey(entry) !== key);
    if (current === list) {
      after[current] = existing.length ? before[current] : [...others, { mailbox, sender: addr }];
    } else {
      after[current] = others;
    }
  }
  return after;
}

/** Put the address on one list for this mailbox, or remove it from all its lists when list is null. */
export async function setSenderList(
  mailboxInput: string,
  address: string,
  list: SenderList | null
): Promise<void> {
  const mailbox = normalizeMailbox(mailboxInput);
  if (!mailbox) throw new Error('Invalid mailbox');
  const addr = normalizeSenderAddress(address);
  if (!addr) throw new Error('Invalid email address');
  if (list === null) {
    await removeSenderEntry(mailboxInput, addr);
    return;
  }
  if (!isSenderList(list)) throw new Error('Invalid sender list');

  await serialize(async () => {
    const before = await readAllLists();
    const after = withAddressOnList(before, mailbox, addr, list);
    await writeChangedLists(before, after);
  });
}

/** Remove an address from all lists for this mailbox. Returns the list it was on, or null. */
export function removeSenderEntry(
  mailboxInput: string,
  address: string
): Promise<SenderList | null> {
  const mailbox = normalizeMailbox(mailboxInput);
  const addr = normalizeSenderAddress(address);
  if (!mailbox || !addr) return Promise.resolve(null);
  return serialize(async () => {
    const before = await readAllLists();
    const foundList = findEntryList(before, mailbox, addr);
    if (!foundList) return null;
    const after = {} as StoredLists;
    for (const list of SENDER_LISTS) {
      after[list] = before[list].filter(
        (entry) => !(entry.mailbox === mailbox && entry.sender === addr)
      );
    }
    await writeChangedLists(before, after);
    return foundList;
  });
}

type AddSenderResult =
  | { status: 'added'; list: SenderList }
  | { status: 'moved'; list: SenderList; from: SenderList }
  | { status: 'already-listed'; list: SenderList };

/** Add an address for this mailbox to a list, using the same single-list rules as setSenderList. */
export async function addSenderEntry(
  mailboxInput: string,
  addressInput: string,
  list: SenderList
): Promise<AddSenderResult> {
  const mailbox = normalizeMailbox(mailboxInput);
  if (!mailbox) throw new Error('Invalid mailbox');
  const addr = normalizeSenderAddress(addressInput);
  if (!addr) throw new Error('Invalid email address');
  if (!isSenderList(list)) throw new Error('Invalid sender list');

  return serialize(async () => {
    const before = await readAllLists();
    const existing = findEntryList(before, mailbox, addr);
    if (existing === list) return { status: 'already-listed', list };

    const after = withAddressOnList(before, mailbox, addr, list);
    await writeChangedLists(before, after);
    return existing ? { status: 'moved', list, from: existing } : { status: 'added', list };
  });
}

type EditSenderResult = 'updated' | 'missing';

/** Change an address and/or move it to another list for this mailbox. */
export async function editSenderEntry(
  mailboxInput: string,
  oldAddressInput: string,
  newAddressInput: string,
  targetList: SenderList
): Promise<EditSenderResult> {
  const mailbox = normalizeMailbox(mailboxInput);
  if (!mailbox) throw new Error('Invalid mailbox');
  const oldAddr = normalizeSenderAddress(oldAddressInput);
  if (!oldAddr) throw new Error('Invalid email address');
  const newAddr = normalizeSenderAddress(newAddressInput);
  if (!newAddr) throw new Error('Invalid email address');
  if (!isSenderList(targetList)) throw new Error('Invalid sender list');

  return serialize(async () => {
    const before = await readAllLists();
    const foundList = findEntryList(before, mailbox, oldAddr);
    if (!foundList) return 'missing';

    const after = {} as StoredLists;
    if (foundList === targetList) {
      for (const list of SENDER_LISTS) {
        if (list === targetList) {
          const seen = new Set<string>();
          after[list] = before[list]
            .map((entry) =>
              entry.mailbox === mailbox && entry.sender === oldAddr
                ? { mailbox, sender: newAddr }
                : entry
            )
            .filter((entry) => {
              const key = entryKey(entry);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
        } else {
          after[list] = before[list].filter(
            (entry) => !(entry.mailbox === mailbox && entry.sender === newAddr)
          );
        }
      }
    } else {
      for (const list of SENDER_LISTS) {
        after[list] = before[list].filter(
          (entry) =>
            !(
              entry.mailbox === mailbox &&
              (entry.sender === oldAddr || entry.sender === newAddr)
            )
        );
      }
      after[targetList].push({ mailbox, sender: newAddr });
    }
    await writeChangedLists(before, after);
    return 'updated';
  });
}
