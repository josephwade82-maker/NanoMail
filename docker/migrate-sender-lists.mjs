#!/usr/bin/env node
// Convert legacy global sender-list entries (bare sender addresses) into
// mailbox-scoped entries for every existing mailbox.
import fs from 'node:fs/promises';
import path from 'node:path';

const envValue = (name, fallback = '') => {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : fallback;
};

const log = (message) => console.log(`[sender-lists-migration] ${message}`);

const SENDER_LISTS_DIR = envValue('SENDER_LISTS_DIR', '/var/lib/rspamd-maps/user');
const MAILDIR_ROOT = envValue('MAILDIR_ROOT', '/var/mail/vmail');
const MAIL_DOMAIN = (envValue('MAIL_DOMAIN', 'example.com') || 'example.com').toLowerCase();
const MAIL_USERS = process.env.MAIL_USERS ?? 'postmaster';
const VUSERS_FILE = envValue('MAIL_VUSERS_FILE', '/etc/smtpd/vusers');
const MAP_FILES = ['user-blacklist.map', 'user-greylist.map', 'user-whitelist.map'];
const LOCAL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ADDRESS_RE =
  /^[a-z0-9.!$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function addLocal(locals, value) {
  const local = value.trim().toLowerCase();
  if (LOCAL_RE.test(local)) locals.add(local);
}

async function collectMailboxes() {
  const locals = new Set();

  try {
    const entries = await fs.readdir(MAILDIR_ROOT, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) addLocal(locals, entry.name);
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      throw new Error(`could not list ${MAILDIR_ROOT}: ${err.message}`);
    }
  }

  try {
    const raw = await fs.readFile(VUSERS_FILE, 'utf8');
    const suffix = `@${MAIL_DOMAIN}`;
    for (const line of raw.split(/\r?\n/)) {
      const address = (line.trim().split(/\s+/)[0] || '').toLowerCase();
      if (!address.endsWith(suffix)) continue;
      addLocal(locals, address.slice(0, -suffix.length));
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      throw new Error(`could not read ${VUSERS_FILE}: ${err.message}`);
    }
  }

  for (const item of MAIL_USERS.split(',')) {
    addLocal(locals, item.replace(/\s+/g, ''));
  }

  return [...locals].sort().map((local) => `${local}@${MAIL_DOMAIN}`);
}

function strippedValue(line) {
  const hash = line.indexOf('#');
  return (hash >= 0 ? line.slice(0, hash) : line).trim().toLowerCase();
}

function validAddress(value) {
  if (!value || value.length > 254 || !ADDRESS_RE.test(value)) return null;
  return value;
}

function classifyLine(line) {
  const value = strippedValue(line);
  if (!value) return { line, kind: 'other' };
  const separator = value.indexOf('|');
  if (separator > 0) {
    const mailbox = value.slice(0, separator);
    const sender = value.slice(separator + 1);
    if (validAddress(mailbox)) {
      return validAddress(sender)
        ? { line, kind: 'composite', key: `${mailbox}|${sender}` }
        : { line, kind: 'other' };
    }
  }
  const sender = validAddress(value);
  return sender ? { line, kind: 'legacy', sender } : { line, kind: 'other' };
}

async function atomicWrite(file, content, meta) {
  const dir = path.dirname(file);
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    await fs.writeFile(tmp, content, { mode: meta.mode });
    await fs.chmod(tmp, meta.mode);
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      await fs.chown(tmp, meta.uid, meta.gid);
    }
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function migrateMap(file, mailboxes) {
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { legacy: 0, changed: false };
    throw err;
  }

  const lines = raw === '' ? [] : raw.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const parsed = lines.map(classifyLine);
  const seen = new Set();
  for (const item of parsed) {
    if (item.kind === 'composite') seen.add(item.key);
  }

  const next = [];
  let legacy = 0;
  for (const item of parsed) {
    if (item.kind !== 'legacy') {
      next.push(item.line);
      continue;
    }
    legacy += 1;
    if (mailboxes.length === 0) continue;
    for (const mailbox of mailboxes) {
      const key = `${mailbox}|${item.sender}`;
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(key);
    }
  }

  if (legacy === 0 || mailboxes.length === 0) {
    return { legacy, changed: false };
  }

  const stat = await fs.stat(file);
  const meta = {
    mode: stat.mode & 0o777,
    uid: stat.uid,
    gid: stat.gid
  };
  const content = next.length ? `${next.join('\n')}\n` : '';
  const backup = `${file}.pre-mailbox-migration.bak`;
  await atomicWrite(backup, raw, meta);
  await atomicWrite(file, content, meta);
  return { legacy, changed: true, backup };
}

async function main() {
  const mailboxes = await collectMailboxes();
  const maps = MAP_FILES.map((name) => path.join(SENDER_LISTS_DIR, name));
  let skippedLegacy = 0;

  for (const file of maps) {
    const result = await migrateMap(file, mailboxes);
    if (result.legacy === 0) continue;
    if (!result.changed) {
      skippedLegacy += result.legacy;
      continue;
    }
    log(
      `migrated ${result.legacy} legacy entry(ies) in ${path.basename(file)} ` +
        `to ${mailboxes.length} mailbox(es); backup: ${path.basename(result.backup)}`
    );
  }

  if (skippedLegacy > 0) {
    log(
      `kept ${skippedLegacy} legacy entry(ies): no mailbox found; ` +
        'the migration will run again on the next start'
    );
  }
  return 0;
}

main()
  .then((code) => {
    if (code) process.exitCode = code;
  })
  .catch((err) => {
    console.error(
      `[sender-lists-migration] error: ${err instanceof Error ? err.message : err}`
    );
    process.exitCode = 1;
  });
