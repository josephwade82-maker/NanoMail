// Shared mailbox mapping rules for webmail OAuth and forgejo-sync.
// Keep this file plain ESM so Node and the SvelteKit build can import it.

export const LOCAL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const OWNER_MAP_VERSION = 1;

/**
 * @typedef {Record<string, string>} MailboxOwners
 */

/**
 * @typedef {object} SkippedUser
 * @property {string | null} userId
 * @property {string} login
 * @property {string | null} local
 * @property {'invalid-id' | 'duplicate-id' | 'invalid-name' | 'reserved' | 'owned' | 'existing' | 'collision'} code
 * @property {string} reason
 */

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeForgejoUserId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? String(number) : null;
  }
  return null;
}

/**
 * @param {string} raw
 * @returns {Set<string>}
 */
export function parseStaticLocals(raw) {
  const locals = new Set();
  for (const item of String(raw || '').split(',')) {
    const local = item.replace(/\s+/g, '').toLowerCase();
    if (local && LOCAL_RE.test(local)) locals.add(local);
  }
  return locals;
}

/**
 * @param {unknown} user
 * @returns {boolean}
 */
export function isActiveForgejoUser(user) {
  if (!user || typeof user !== 'object') return false;
  const record = /** @type {{ active?: unknown, is_active?: unknown, prohibit_login?: unknown }} */ (user);
  if (record.active === false || record.is_active === false) return false;
  if (record.prohibit_login === true) return false;
  return true;
}

/**
 * Preferred mailbox name for a new Forgejo user. This name is only a
 * candidate: callers must check reserved names, ownership and collisions.
 *
 * @param {unknown} user
 * @param {string} domain
 * @returns {{ local: string | null, error: string | null }}
 */
export function candidateLocalForUser(user, domain) {
  if (!user || typeof user !== 'object') {
    return { local: null, error: 'invalid user record' };
  }
  const record = /** @type {{ login?: unknown, email?: unknown }} */ (user);
  if (typeof record.login !== 'string' || !record.login.trim()) {
    return { local: null, error: 'missing login' };
  }
  const login = record.login.trim().toLowerCase();
  const email = typeof record.email === 'string' ? record.email.trim().toLowerCase() : '';
  const normalizedDomain = String(domain || '').trim().toLowerCase();
  let local = login;
  const match = /^([^@]+)@([^@]+)$/.exec(email);
  if (match && match[2] === normalizedDomain && match[1]) {
    local = match[1];
  }
  if (!LOCAL_RE.test(local)) {
    return { local: null, error: `invalid mailbox name ${JSON.stringify(local)}` };
  }
  return { local, error: null };
}

/**
 * @param {string} raw
 * @returns {MailboxOwners}
 */
export function parseMailboxOwners(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('mailbox owner map is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('mailbox owner map has an invalid format');
  }
  const record = /** @type {{ version?: unknown, owners?: unknown }} */ (parsed);
  if (
    record.version !== OWNER_MAP_VERSION ||
    !record.owners ||
    typeof record.owners !== 'object' ||
    Array.isArray(record.owners)
  ) {
    throw new Error('mailbox owner map has an invalid version or owners table');
  }
  /** @type {MailboxOwners} */
  const owners = {};
  const locals = new Set();
  for (const [rawId, value] of Object.entries(record.owners)) {
    const id = normalizeForgejoUserId(rawId);
    if (!id || id !== rawId) {
      throw new Error(`mailbox owner map has an invalid Forgejo user ID: ${rawId}`);
    }
    if (typeof value !== 'string' || !LOCAL_RE.test(value)) {
      throw new Error(`mailbox owner map has an invalid mailbox name for Forgejo user ${id}`);
    }
    if (locals.has(value)) {
      throw new Error(`mailbox ${value} has more than one owner in the mailbox owner map`);
    }
    locals.add(value);
    owners[id] = value;
  }
  return owners;
}

/**
 * @param {MailboxOwners} owners
 * @returns {string}
 */
export function serializeMailboxOwners(owners) {
  /** @type {MailboxOwners} */
  const sorted = {};
  const ids = Object.keys(owners).sort((a, b) => Number(a) - Number(b));
  for (const id of ids) {
    sorted[id] = owners[id];
  }
  return JSON.stringify({ version: OWNER_MAP_VERSION, owners: sorted }, null, 2) + '\n';
}

/**
 * @param {MailboxOwners} owners
 * @param {string} local
 * @returns {string | null}
 */
export function getMailboxOwnerId(owners, local) {
  for (const [id, ownedLocal] of Object.entries(owners)) {
    if (ownedLocal === local) return id;
  }
  return null;
}

/**
 * Resolve the mailbox for an already mapped Forgejo user. The webmail uses
 * this instead of deriving a name from the login or email address.
 *
 * @param {unknown} userId
 * @param {MailboxOwners} owners
 * @param {Set<string>} staticLocals
 * @returns {{ local: string | null, error: string | null }}
 */
export function resolveOwnedMailbox(userId, owners, staticLocals) {
  const id = normalizeForgejoUserId(userId);
  if (!id) return { local: null, error: 'invalid Forgejo user ID' };
  if (!Object.prototype.hasOwnProperty.call(owners, id)) {
    return { local: null, error: 'Forgejo user has no mapped mailbox' };
  }
  const local = owners[id];
  if (!LOCAL_RE.test(local)) {
    return { local: null, error: 'mapped mailbox name is invalid' };
  }
  if (staticLocals.has(local)) {
    return { local: null, error: `mailbox ${local} is reserved by MAIL_USERS` };
  }
  return { local, error: null };
}

/**
 * Plan Forgejo mailbox assignments. Existing owners keep their mailbox for
 * their stable Forgejo user ID. New users cannot take static, existing or
 * already owned mailboxes, and colliding active users are all skipped.
 *
 * @param {object} params
 * @param {unknown[]} params.users
 * @param {MailboxOwners} params.owners
 * @param {Set<string>} params.staticLocals
 * @param {Set<string>} params.occupiedLocals
 * @param {string} params.domain
 * @returns {{ owners: MailboxOwners, assigned: Map<string, string>, skipped: SkippedUser[] }}
 */
export function planMailboxAssignments({ users, owners, staticLocals, occupiedLocals, domain }) {
  /** @type {MailboxOwners} */
  const nextOwners = { ...owners };
  /** @type {Map<string, string>} */
  const assigned = new Map();
  /** @type {SkippedUser[]} */
  const skipped = [];
  /** @type {{ id: string, login: string, user: unknown }[]} */
  const active = [];
  const seenIds = new Set();

  for (const user of users) {
    if (!isActiveForgejoUser(user)) continue;
    const record = /** @type {{ id?: unknown, login?: unknown }} */ (user);
    const login = typeof record.login === 'string' ? record.login.trim() : '';
    const id = normalizeForgejoUserId(record.id);
    if (!id) {
      skipped.push({
        userId: null,
        login,
        local: null,
        code: 'invalid-id',
        reason: 'missing or invalid Forgejo user ID'
      });
      continue;
    }
    if (seenIds.has(id)) {
      skipped.push({
        userId: id,
        login,
        local: null,
        code: 'duplicate-id',
        reason: 'duplicate Forgejo user ID'
      });
      continue;
    }
    seenIds.add(id);
    active.push({ id, login, user });
  }

  /** @type {{ id: string, login: string, local: string }[]} */
  const pending = [];

  for (const entry of active) {
    if (Object.prototype.hasOwnProperty.call(nextOwners, entry.id)) {
      const local = nextOwners[entry.id];
      if (!LOCAL_RE.test(local)) {
        skipped.push({
          userId: entry.id,
          login: entry.login,
          local,
          code: 'invalid-name',
          reason: `invalid mapped mailbox name ${JSON.stringify(local)}`
        });
        continue;
      }
      if (staticLocals.has(local)) {
        skipped.push({
          userId: entry.id,
          login: entry.login,
          local,
          code: 'reserved',
          reason: `mailbox ${local}@${domain} is reserved by MAIL_USERS`
        });
        continue;
      }
      assigned.set(entry.id, local);
      continue;
    }

    const candidate = candidateLocalForUser(entry.user, domain);
    if (candidate.error || !candidate.local) {
      skipped.push({
        userId: entry.id,
        login: entry.login,
        local: null,
        code: 'invalid-name',
        reason: candidate.error || 'invalid mailbox name'
      });
      continue;
    }
    const local = candidate.local;
    if (staticLocals.has(local)) {
      skipped.push({
        userId: entry.id,
        login: entry.login,
        local,
        code: 'reserved',
        reason: `mailbox ${local}@${domain} is reserved by MAIL_USERS`
      });
      continue;
    }
    pending.push({ id: entry.id, login: entry.login, local });
  }

  /** @type {{ id: string, login: string, local: string }[]} */
  const available = [];
  for (const item of pending) {
    const ownerId = getMailboxOwnerId(nextOwners, item.local);
    if (ownerId && ownerId !== item.id) {
      skipped.push({
        userId: item.id,
        login: item.login,
        local: item.local,
        code: 'owned',
        reason: `mailbox ${item.local}@${domain} is already mapped to another Forgejo user`
      });
      continue;
    }
    if (ownerId === item.id) {
      assigned.set(item.id, item.local);
      continue;
    }
    if (occupiedLocals.has(item.local)) {
      skipped.push({
        userId: item.id,
        login: item.login,
        local: item.local,
        code: 'existing',
        reason: `mailbox ${item.local}@${domain} already exists and is not mapped to this Forgejo user`
      });
      continue;
    }
    available.push(item);
  }

  /** @type {Map<string, { id: string, login: string, local: string }[]>} */
  const byLocal = new Map();
  for (const item of available) {
    const list = byLocal.get(item.local) || [];
    list.push(item);
    byLocal.set(item.local, list);
  }

  for (const [local, items] of byLocal.entries()) {
    if (items.length > 1) {
      const logins = items.map((item) => item.login || item.id).sort();
      for (const item of items) {
        skipped.push({
          userId: item.id,
          login: item.login,
          local,
          code: 'collision',
          reason: `multiple active Forgejo users map to ${local}@${domain}: ${logins.join(', ')}`
        });
      }
      continue;
    }
    const item = items[0];
    nextOwners[item.id] = local;
    assigned.set(item.id, local);
  }

  return { owners: nextOwners, assigned, skipped };
}
