#!/usr/bin/env node
// Provisions NanoMail mailboxes for active Forgejo users and removes access
// from users that Forgejo disables, prohibits from login, or deletes.
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  LOCAL_RE,
  parseStaticLocals,
  parseMailboxOwners,
  serializeMailboxOwners,
  planMailboxAssignments
} from '../webmail/src/lib/server/forgejoMailboxMap.mjs';

function envValue(name, fallback = '') {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : fallback;
}

const log = (message) => {
  console.log(`[forgejo-sync] ${new Date().toISOString()} ${message}`);
};

const FORGEJO_URL = envValue('FORGEJO_URL').replace(/\/+$/, '');
const ADMIN_TOKEN = (
  envValue('FORGEJO_ADMIN_TOKEN') ||
  envValue('FORGEJO_TOKEN') ||
  envValue('FORGEJO_API_TOKEN')
).trim();
const MAIL_DOMAIN = (envValue('MAIL_DOMAIN', 'example.com') || 'example.com').toLowerCase();
const MAILDIR_ROOT = (
  envValue('MAILDIR_ROOT') || `${envValue('MAIL_MOUNT') || '/var/mail'}/vmail`
).replace(/\/+$/, '');
const VUSERS_FILE = envValue('MAIL_VUSERS_FILE') || '/etc/smtpd/vusers';
const MAILBOX_MAP_FILE =
  envValue('FORGEJO_MAILBOX_MAP') || '/var/lib/mailserver/forgejo-mailboxes.json';
const SUPERVISOR_CONF = envValue('SUPERVISOR_CONF') || '/etc/supervisord.conf';
const SYNC_ENABLED = envValue('FORGEJO_SYNC_ENABLED').toLowerCase();
const RUN_ONCE = process.argv.includes('--once');

const FETCH_TIMEOUT_MS = 10_000;
const PAGE_LIMIT = 50;
const MAX_PAGES = 1000;

let usersEndpoint = '/api/v1/admin/users';
let reloadPending = false;
let vmailIds;

function disabledReason() {
  if (['0', 'false', 'no', 'off'].includes(SYNC_ENABLED)) {
    return 'FORGEJO_SYNC_ENABLED is false';
  }
  if (!FORGEJO_URL) return 'FORGEJO_URL is not set';
  if (!ADMIN_TOKEN) return 'FORGEJO_ADMIN_TOKEN is not set';
  try {
    const url = new URL(FORGEJO_URL);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return 'FORGEJO_URL must use http:// or https://';
    }
  } catch {
    return 'FORGEJO_URL is not a valid URL';
  }
  return null;
}

function syncIntervalMs() {
  const raw = envValue('FORGEJO_SYNC_INTERVAL');
  if (!/^\d+$/.test(raw)) return 300_000;
  const seconds = Number(raw);
  return seconds > 0 ? seconds * 1000 : 300_000;
}

function staticLocals() {
  const raw = process.env.MAIL_USERS || 'postmaster';
  const locals = parseStaticLocals(raw);
  for (const item of raw.split(',')) {
    const trimmed = item.trim();
    const local = trimmed.replace(/\s+/g, '').toLowerCase();
    if (trimmed && !LOCAL_RE.test(local)) {
      log(`ignoring invalid MAIL_USERS entry: ${JSON.stringify(trimmed)}`);
    }
  }
  return locals;
}

function readOwners() {
  let raw;
  try {
    raw = readFileSync(MAILBOX_MAP_FILE, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return {};
    throw new Error(
      `could not read ${MAILBOX_MAP_FILE}: ${err instanceof Error ? err.message : err}`
    );
  }
  try {
    return parseMailboxOwners(raw);
  } catch (err) {
    throw new Error(`invalid ${MAILBOX_MAP_FILE}: ${err instanceof Error ? err.message : err}`);
  }
}

function writeOwners(content) {
  const dir = path.dirname(MAILBOX_MAP_FILE);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(MAILBOX_MAP_FILE)}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o644 });
    chmodSync(tmp, 0o644);
    renameSync(tmp, MAILBOX_MAP_FILE);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing to remove.
    }
    throw err;
  }
}

function listExistingLocals() {
  const locals = new Set();
  try {
    for (const entry of readdirSync(MAILDIR_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && LOCAL_RE.test(entry.name)) locals.add(entry.name);
    }
  } catch (err) {
    if (
      !err ||
      typeof err !== 'object' ||
      (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')
    ) {
      throw new Error(
        `could not list ${MAILDIR_ROOT}: ${err instanceof Error ? err.message : err}`
      );
    }
  }
  try {
    const raw = readFileSync(VUSERS_FILE, 'utf8');
    for (const local of parseVusersContent(raw)) locals.add(local);
  } catch (err) {
    if (
      !err ||
      typeof err !== 'object' ||
      (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')
    ) {
      throw new Error(`could not read ${VUSERS_FILE}: ${err instanceof Error ? err.message : err}`);
    }
  }
  return locals;
}

async function fetchUsersPage(page) {
  const target = `${FORGEJO_URL}${usersEndpoint}?page=${page}&limit=${PAGE_LIMIT}`;
  let res;
  try {
    res = await fetch(target, {
      headers: {
        Accept: 'application/json',
        Authorization: `token ${ADMIN_TOKEN}`,
        'User-Agent': 'nanomail-forgejo-sync'
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
  } catch (err) {
    throw new Error(
      `request to ${FORGEJO_URL}${usersEndpoint} failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  if (res.status === 404 && usersEndpoint === '/api/v1/admin/users') {
    usersEndpoint = '/api/v1/users/search';
    return fetchUsersPage(page);
  }

  if (!res.ok) {
    const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 240);
    const hint =
      res.status === 401 || res.status === 403
        ? ' (check that FORGEJO_ADMIN_TOKEN belongs to a Forgejo site administrator and has the read:admin scope)'
        : '';
    throw new Error(`Forgejo user list failed with HTTP ${res.status}${hint}${body ? `: ${body}` : ''}`);
  }

  let json;
  try {
    json = await res.json();
  } catch {
    throw new Error('Forgejo user list returned invalid JSON');
  }
  let items;
  if (Array.isArray(json)) {
    items = json;
  } else if (json && typeof json === 'object' && Array.isArray(json.data)) {
    items = json.data;
  } else if (json && typeof json === 'object' && Array.isArray(json.users)) {
    items = json.users;
  } else {
    throw new Error('Forgejo user list returned an unexpected response');
  }
  const link = res.headers.get('link') || '';
  return { items, hasNext: /\brel="?next"?/i.test(link) };
}

async function fetchForgejoUsers() {
  const users = [];
  const seen = new Set();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { items, hasNext } = await fetchUsersPage(page);
    let added = 0;
    for (const user of items) {
      const key =
        user && typeof user === 'object' && user.id !== undefined && user.id !== null
          ? `id:${String(user.id)}`
          : user && typeof user === 'object' && typeof user.login === 'string'
            ? `login:${user.login.trim().toLowerCase()}`
            : '';
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      users.push(user);
      added++;
    }
    if (hasNext) continue;
    if (items.length === 0 || items.length < PAGE_LIMIT || added === 0) return users;
  }
  throw new Error(`Forgejo returned more than ${MAX_PAGES * PAGE_LIMIT} users`);
}

function getVmailIds() {
  if (vmailIds !== undefined) return vmailIds;
  try {
    const passwdLine = readFileSync('/etc/passwd', 'utf8')
      .split('\n')
      .find((line) => line.split(':')[0] === 'vmail');
    if (!passwdLine) {
      vmailIds = null;
      return null;
    }
    const parts = passwdLine.split(':');
    const groupLine = readFileSync('/etc/group', 'utf8')
      .split('\n')
      .find((line) => line.split(':')[0] === 'vmail');
    const uid = Number(parts[2]);
    const gid = groupLine ? Number(groupLine.split(':')[2]) : Number(parts[3]);
    vmailIds = Number.isInteger(uid) && Number.isInteger(gid) ? { uid, gid } : null;
  } catch {
    vmailIds = null;
  }
  return vmailIds;
}

function chownNewDir(target) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  const ids = getVmailIds();
  if (!ids) return;
  try {
    chownSync(target, ids.uid, ids.gid);
  } catch (err) {
    log(`warning: could not change owner of ${target}: ${err instanceof Error ? err.message : err}`);
  }
}

function ensureDir(dir) {
  const missing = [];
  let current = path.resolve(dir);
  while (!existsSync(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const item of missing.reverse()) {
    mkdirSync(item, { mode: 0o755 });
    chownNewDir(item);
  }
}

function ensureMailbox(local) {
  const base = path.join(MAILDIR_ROOT, local);
  try {
    ensureDir(base);
    for (const box of ['', '.Sent', '.Junk']) {
      for (const sub of ['tmp', 'new', 'cur']) {
        ensureDir(path.join(base, box, sub));
      }
    }
    return true;
  } catch (err) {
    log(
      `warning: could not create mailbox ${local}@${MAIL_DOMAIN}: ${
        err instanceof Error ? err.message : err
      }`
    );
    return false;
  }
}

function parseVusersContent(content) {
  const locals = new Set();
  const suffix = `@${MAIL_DOMAIN}`;
  for (const line of content.split('\n')) {
    const address = (line.trim().split(/\s+/)[0] || '').toLowerCase();
    if (!address.endsWith(suffix)) continue;
    const local = address.slice(0, -suffix.length);
    if (LOCAL_RE.test(local)) locals.add(local);
  }
  return locals;
}

function renderVusers(locals) {
  const lines = [...locals].sort().map((local) => `${local}@${MAIL_DOMAIN}\tvmail`);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function writeVusers(content) {
  const dir = path.dirname(VUSERS_FILE);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.vusers.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o644 });
    chmodSync(tmp, 0o644);
    renameSync(tmp, VUSERS_FILE);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing to remove.
    }
    throw err;
  }
}

function reloadOpenSmtpd() {
  if (VUSERS_FILE !== '/etc/smtpd/vusers') {
    log(`skipping OpenSMTPD reload for custom vusers file ${VUSERS_FILE}`);
    return true;
  }
  const smtpctl = existsSync('/usr/sbin/smtpctl') ? '/usr/sbin/smtpctl' : 'smtpctl';
  let result = spawnSync(smtpctl, ['update', 'table', 'vusers'], {
    encoding: 'utf8',
    timeout: 5000
  });
  if (result.status === 0) {
    log('reloaded OpenSMTPD vusers table');
    return true;
  }
  const firstError = result.error
    ? result.error.message
    : (result.stderr || '').trim() || `exit ${result.status}`;
  log(`smtpctl update table vusers failed (${firstError})`);

  result = spawnSync('supervisorctl', ['-c', SUPERVISOR_CONF, 'restart', 'smtpd'], {
    encoding: 'utf8',
    timeout: 15000
  });
  if (result.status === 0) {
    log('restarted OpenSMTPD to apply the vusers table');
    return true;
  }
  const secondError = result.error
    ? result.error.message
    : (result.stderr || '').trim() || `exit ${result.status}`;
  log(`warning: could not reload OpenSMTPD (${secondError}); smtpd may not accept new mailboxes until restart`);
  return false;
}

async function syncOnce() {
  const users = await fetchForgejoUsers();
  const owners = readOwners();
  const previousOwners = serializeMailboxOwners(owners);
  const reserved = staticLocals();
  const plan = planMailboxAssignments({
    users,
    owners,
    staticLocals: reserved,
    occupiedLocals: listExistingLocals(),
    domain: MAIL_DOMAIN
  });

  for (const skipped of plan.skipped) {
    const label = skipped.login || skipped.userId || '?';
    log(`skipping Forgejo user ${JSON.stringify(label)}: ${skipped.reason}`);
  }

  const nextOwners = serializeMailboxOwners(plan.owners);
  if (nextOwners !== previousOwners) {
    writeOwners(nextOwners);
    log(`updated ${MAILBOX_MAP_FILE}: ${Object.keys(plan.owners).length} mailbox owner(s)`);
  }

  const desired = new Set(reserved);
  for (const local of plan.assigned.values()) desired.add(local);
  const kept = new Set();
  for (const local of [...desired].sort()) {
    if (ensureMailbox(local)) kept.add(local);
  }

  const content = renderVusers(kept);
  let previous = '';
  let previousExists = false;
  try {
    previous = readFileSync(VUSERS_FILE, 'utf8');
    previousExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`could not read ${VUSERS_FILE}: ${err instanceof Error ? err.message : err}`);
    }
  }

  const changed = !previousExists || previous !== content;
  if (changed) {
    writeVusers(content);
    const oldLocals = parseVusersContent(previous);
    const newLocals = parseVusersContent(content);
    const added = [...newLocals].filter((item) => !oldLocals.has(item));
    const removed = [...oldLocals].filter((item) => !newLocals.has(item));
    log(
      `updated ${VUSERS_FILE}: ${kept.size} mailbox(es)` +
        (added.length ? `; added: ${added.join(', ')}` : '') +
        (removed.length ? `; removed: ${removed.join(', ')}` : '')
    );
  } else {
    log(`mailboxes are up to date: ${kept.size} mailbox(es)`);
  }

  if (changed || reloadPending) {
    reloadPending = !reloadOpenSmtpd();
  }
  return { changed, count: kept.size };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const reason = disabledReason();
  if (reason) {
    log(`disabled: ${reason}`);
    return 0;
  }

  const intervalMs = syncIntervalMs();
  if (RUN_ONCE) {
    try {
      const result = await syncOnce();
      log(`one-time sync finished: ${result.count} mailbox(es)`);
      return 0;
    } catch (err) {
      log(`sync failed: ${err instanceof Error ? err.message : err}`);
      return 1;
    }
  }

  log(`starting Forgejo mailbox sync for @${MAIL_DOMAIN} every ${Math.round(intervalMs / 1000)}s`);
  while (true) {
    try {
      await syncOnce();
    } catch (err) {
      log(`sync failed: ${err instanceof Error ? err.message : err}; keeping current mailboxes`);
    }
    await sleep(intervalMs);
  }
}

main()
  .then((code) => {
    if (code !== undefined) process.exit(code);
  })
  .catch((err) => {
    log(`fatal: ${err instanceof Error ? err.stack || err.message : err}`);
    process.exit(1);
  });
