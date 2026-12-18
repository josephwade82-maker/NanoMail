import fs from 'node:fs/promises';
import path from 'node:path';
import { senderListsDir } from './config';

export type SenderList = 'blacklist' | 'greylist' | 'whitelist';

const SENDER_LISTS: SenderList[] = ['blacklist', 'greylist', 'whitelist'];

const FILES: Record<SenderList, string> = {
  blacklist: 'user-blacklist.map',
  greylist: 'user-greylist.map',
  whitelist: 'user-whitelist.map'
};

const ADDRESS_RE =
  /^[a-z0-9.!$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function normalizeSenderAddress(input: string): string | null {
  const addr = input.trim().toLowerCase();
  if (!addr || addr.length > 254 || !ADDRESS_RE.test(addr)) return null;
  return addr;
}

export function isSenderList(value: string): value is SenderList {
  return (SENDER_LISTS as string[]).includes(value);
}

function mapPath(list: SenderList): string {
  return path.join(senderListsDir(), FILES[list]);
}

async function readEntries(list: SenderList): Promise<string[]> {
  let raw: string;
  try {
    raw = await fs.readFile(mapPath(list), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const value = line.replace(/#.*$/, '').trim().toLowerCase();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    entries.push(value);
  }
  return entries;
}

async function writeEntries(list: SenderList, entries: string[]): Promise<void> {
  const dir = senderListsDir();
  await fs.mkdir(dir, { recursive: true });
  const target = mapPath(list);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const header = `# User-managed sender ${list} (written by the NanoMail webmail). One email address per line.\n`;
  const body = entries.length ? `${entries.join('\n')}\n` : '';
  try {
    await fs.writeFile(tmp, header + body);
    await fs.chmod(tmp, 0o640);
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

type SenderLists = Record<SenderList, string[]>;

async function readAllLists(): Promise<SenderLists> {
  const lists = {} as SenderLists;
  for (const list of SENDER_LISTS) {
    lists[list] = await readEntries(list);
  }
  return lists;
}

function sameEntries(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

async function writeChangedLists(before: SenderLists, after: SenderLists): Promise<void> {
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

export function getSenderList(address: string): Promise<SenderList | null> {
  const addr = normalizeSenderAddress(address);
  if (!addr) return Promise.resolve(null);
  return serialize(async () => {
    const lists = await readAllLists();
    return SENDER_LISTS.find((list) => lists[list].includes(addr)) ?? null;
  });
}

export function getSenderLists(): Promise<SenderLists> {
  return serialize(readAllLists);
}

function withAddressOnList(before: SenderLists, addr: string, list: SenderList): SenderLists {
  const after = {} as SenderLists;
  for (const current of SENDER_LISTS) {
    if (current === list) {
      after[current] = before[current].includes(addr)
        ? [...before[current]]
        : [...before[current].filter((entry) => entry !== addr), addr];
    } else {
      after[current] = before[current].filter((entry) => entry !== addr);
    }
  }
  return after;
}

/** Put the address on one list, or remove it from all lists when list is null. */
export async function setSenderList(address: string, list: SenderList | null): Promise<void> {
  const addr = normalizeSenderAddress(address);
  if (!addr) throw new Error('Invalid email address');
  if (list === null) {
    await removeSenderEntry(addr);
    return;
  }
  if (!isSenderList(list)) throw new Error('Invalid sender list');

  await serialize(async () => {
    const before = await readAllLists();
    const after = withAddressOnList(before, addr, list);
    await writeChangedLists(before, after);
  });
}

/** Remove an address from all lists. Returns the list it was on, or null. */
export function removeSenderEntry(address: string): Promise<SenderList | null> {
  const addr = normalizeSenderAddress(address);
  if (!addr) return Promise.resolve(null);
  return serialize(async () => {
    const before = await readAllLists();
    const foundList = SENDER_LISTS.find((list) => before[list].includes(addr)) ?? null;
    if (!foundList) return null;
    const after = {} as SenderLists;
    for (const list of SENDER_LISTS) {
      after[list] = before[list].filter((entry) => entry !== addr);
    }
    await writeChangedLists(before, after);
    return foundList;
  });
}

type AddSenderResult =
  | { status: 'added'; list: SenderList }
  | { status: 'moved'; list: SenderList; from: SenderList }
  | { status: 'already-listed'; list: SenderList };

/** Add an address to a list, using the same single-list rules as setSenderList. */
export async function addSenderEntry(
  addressInput: string,
  list: SenderList
): Promise<AddSenderResult> {
  const addr = normalizeSenderAddress(addressInput);
  if (!addr) throw new Error('Invalid email address');
  if (!isSenderList(list)) throw new Error('Invalid sender list');

  return serialize(async () => {
    const before = await readAllLists();
    const existing = SENDER_LISTS.find((current) => before[current].includes(addr));
    if (existing === list) return { status: 'already-listed', list };

    const after = withAddressOnList(before, addr, list);
    await writeChangedLists(before, after);
    return existing ? { status: 'moved', list, from: existing } : { status: 'added', list };
  });
}

type EditSenderResult = 'updated' | 'missing';

/** Change an address and/or move it to another list. */
export async function editSenderEntry(
  oldAddressInput: string,
  newAddressInput: string,
  targetList: SenderList
): Promise<EditSenderResult> {
  const oldAddr = normalizeSenderAddress(oldAddressInput);
  if (!oldAddr) throw new Error('Invalid email address');
  const newAddr = normalizeSenderAddress(newAddressInput);
  if (!newAddr) throw new Error('Invalid email address');
  if (!isSenderList(targetList)) throw new Error('Invalid sender list');

  return serialize(async () => {
    const before = await readAllLists();
    const foundList = SENDER_LISTS.find((list) => before[list].includes(oldAddr));
    if (!foundList) return 'missing';

    const after = {} as SenderLists;
    if (foundList === targetList) {
      const seen = new Set<string>();
      after[targetList] = before[targetList]
        .map((entry) => (entry === oldAddr ? newAddr : entry))
        .filter((entry) => {
          if (entry !== newAddr) return true;
          if (seen.has(entry)) return false;
          seen.add(entry);
          return true;
        });
      for (const list of SENDER_LISTS) {
        if (list !== targetList) {
          after[list] = before[list].filter((entry) => entry !== newAddr);
        }
      }
    } else {
      for (const list of SENDER_LISTS) {
        after[list] = before[list].filter((entry) => entry !== oldAddr && entry !== newAddr);
      }
      after[targetList].push(newAddr);
    }
    await writeChangedLists(before, after);
    return 'updated';
  });
}
