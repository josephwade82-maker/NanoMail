#!/bin/sh
# NanoMail mail-server integration tests.
# Run from the repository root against a running Compose stack:
#   ./scripts/integration-test.sh
# The test body runs as root inside the mailserver container using Node.
set -eu

if [ "${NANOMAIL_TEST_IN_CONTAINER:-}" != "1" ] && [ ! -f /etc/smtpd/smtpd.conf ]; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "error: docker is required to reach the mailserver container" >&2
    exit 2
  fi
  SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
  SELF="$SCRIPT_DIR/$(basename -- "$0")"
  exec docker compose exec -T mailserver env NANOMAIL_TEST_IN_CONTAINER=1 sh -s -- "$@" < "$SELF"
fi

exec node --input-type=module - "$@" <<'NODE'
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const waitTimeout = Number(process.env.NANOMAIL_TEST_TIMEOUT_MS) || 15000;
const mapTimeout = Math.max(waitTimeout, 15000);
const healthUrl = process.env.NANOMAIL_TEST_HEALTH_URL || 'http://127.0.0.1:3000/healthz';
const smtpHost = process.env.NANOMAIL_TEST_SMTP_HOST || '127.0.0.1';
const smtpPort = Number(process.env.NANOMAIL_TEST_SMTP_PORT) || 25;
const relayPort = Number(process.env.NANOMAIL_TEST_RELAY_PORT) || 10025;
const checkv2Url = process.env.NANOMAIL_TEST_CHECKV2_URL || 'http://127.0.0.1:11333/checkv2';
const redisHost = process.env.NANOMAIL_TEST_REDIS_HOST || '127.0.0.1';
const redisPort = Number(process.env.NANOMAIL_TEST_REDIS_PORT) || 6379;
const vusersFile = process.env.MAIL_VUSERS_FILE || '/etc/smtpd/vusers';
const maildirRoot = path.resolve(process.env.MAILDIR_ROOT || '/var/mail/vmail');
const senderListsDir = path.resolve(process.env.SENDER_LISTS_DIR || '/var/lib/rspamd-maps/user');
const dkimDir = path.resolve(process.env.NANOMAIL_TEST_DKIM_DIR || '/var/lib/rspamd/dkim');
const migrationScript = process.env.NANOMAIL_TEST_MIGRATION_SCRIPT || '/usr/local/bin/migrate-sender-lists.mjs';
const syncScript = process.env.NANOMAIL_TEST_SYNC_SCRIPT || '/usr/local/bin/forgejo-sync.mjs';
const mappingModule = process.env.NANOMAIL_TEST_MAPPING_MODULE || '/usr/local/webmail/src/lib/server/forgejoMailboxMap.mjs';
const webmailBuild = process.env.NANOMAIL_TEST_WEBMAIL_BUILD || '/app/build';
const testExternalIp = process.env.NANOMAIL_TEST_EXTERNAL_IP || '203.0.113.2';

let passed = 0;
let failed = 0;

function check(ok, label, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`PASS ${label}`);
  } else {
    failed += 1;
    console.log(`FAIL ${label}${detail ? ` :: ${detail}` : ''}`);
  }
  return ok;
}

function formatDetail(value, limit = 400) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeoutMs, label, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const reason = lastError ? `: ${lastError.message}` : last ? `: ${formatDetail(last)}` : '';
  throw new Error(`${label} did not complete within ${Math.round(timeoutMs / 1000)}s${reason}`);
}

function randomToken() {
  return crypto.randomBytes(6).toString('hex');
}

async function readFirstLine(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const line = raw.split(/\r?\n/).map((item) => item.trim()).find(Boolean);
    return line || '';
  } catch {
    return '';
  }
}

async function resolveRecipient(domain) {
  const explicit = (process.env.NANOMAIL_TEST_RECIPIENT || '').trim().toLowerCase();
  if (explicit) return explicit;
  try {
    const raw = await fs.readFile(vusersFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const address = (line.trim().split(/\s+/)[0] || '').toLowerCase();
      if (address.endsWith(`@${domain}`)) return address;
    }
  } catch {
    // The fallback below gives a clear failure if the static user is missing.
  }
  return `postmaster@${domain}`;
}

// ---------------------------------------------------------------------------
// SMTP client
// ---------------------------------------------------------------------------
class ReplyReader {
  constructor(socket) {
    this.buffer = '';
    this.lines = [];
    this.waiters = [];
    this.ended = false;
    this.error = null;
    socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let index;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        let line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        this.push(line);
      }
    });
    socket.on('error', (err) => {
      this.error = err;
      this.flush();
    });
    socket.on('close', () => {
      this.ended = true;
      this.flush();
    });
  }

  push(line) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(line);
    else this.lines.push(line);
  }

  flush() {
    while (this.waiters.length) {
      const waiter = this.waiters.shift();
      if (this.error) waiter.reject(this.error);
      else if (this.lines.length) waiter.resolve(this.lines.shift());
      else if (this.ended) waiter.reject(new Error('SMTP connection closed'));
      else {
        this.waiters.unshift(waiter);
        break;
      }
    }
  }

  nextLine() {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.reject(new Error('SMTP connection closed'));
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async reply() {
    const first = await this.nextLine();
    const match = /^(\d{3})([ -])/.exec(first);
    if (!match) throw new Error(`bad SMTP reply: ${first}`);
    const lines = [first];
    let separator = match[2];
    while (separator === '-') {
      const line = await this.nextLine();
      const continuation = /^(\d{3})([ -])/.exec(line);
      if (!continuation) throw new Error(`bad SMTP reply: ${line}`);
      lines.push(line);
      separator = continuation[2];
    }
    return {
      code: Number(match[1]),
      text: lines.map((line) => line.slice(4)).join('\n')
    };
  }
}

async function smtpSend({ port, helo, from, to, message, timeoutMs = 15000 }) {
  const socket = net.createConnection({ host: smtpHost, port });
  const reader = new ReplyReader(socket);
  socket.setNoDelay(true);
  socket.setTimeout(timeoutMs);
  socket.on('timeout', () => socket.destroy(new Error('SMTP timeout')));

  const send = async (command, expected) => {
    socket.write(`${command}\r\n`);
    const reply = await reader.reply();
    if (!expected.includes(reply.code)) {
      throw new Error(`SMTP ${command.split(' ')[0]} returned ${reply.code}: ${reply.text}`);
    }
    return reply;
  };

  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const greeting = await reader.reply();
    if (greeting.code !== 220) {
      throw new Error(`SMTP greeting returned ${greeting.code}: ${greeting.text}`);
    }
    await send(`EHLO ${helo}`, [250]);
    await send(`MAIL FROM:<${from}>`, [250]);
    await send(`RCPT TO:<${to}>`, [250, 251]);
    await send('DATA', [354]);

    const normalized = message.replace(/\r?\n/g, '\r\n');
    const withEnd = normalized.endsWith('\r\n') ? normalized : `${normalized}\r\n`;
    const stuffed = withEnd.replace(/^\./gm, '..');
    socket.write(`${stuffed}.\r\n`);

    const final = await reader.reply();
    try {
      socket.write('QUIT\r\n');
      socket.end();
    } catch {
      // The server may already close the connection after a rejection.
    }
    return {
      accepted: final.code >= 200 && final.code < 300,
      code: final.code,
      text: final.text
    };
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

function buildMessage({ from, to, subject, id, body }) {
  return [
    `From: NanoMail Integration <${from}>`,
    `To: <${to}>`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${id}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    body,
    ''
  ].join('\r\n');
}

// ---------------------------------------------------------------------------
// Maildir helpers
// ---------------------------------------------------------------------------
function folderDirs(local, folder) {
  const base = path.join(maildirRoot, local);
  const dirs = folder === 'junk'
    ? [path.join(base, '.Junk', 'new'), path.join(base, '.Junk', 'cur')]
    : folder === 'sent'
      ? [path.join(base, '.Sent', 'new'), path.join(base, '.Sent', 'cur')]
      : [path.join(base, 'new'), path.join(base, 'cur')];
  return dirs;
}

async function findMessages(local, folder, subject) {
  const matches = [];
  for (const dir of folderDirs(local, folder)) {
    let names;
    try {
      names = await fs.readdir(dir);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    for (const name of names.sort()) {
      const file = path.join(dir, name);
      let text;
      try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) continue;
        text = await fs.readFile(file, 'utf8');
      } catch {
        continue;
      }
      const separator = text.search(/\r?\n\r?\n/);
      const headers = separator >= 0 ? text.slice(0, separator) : text;
      const match = /^subject:[ \t]*(.*)$/im.exec(headers);
      if (match && match[1].trim() === subject) {
        matches.push({ file, text });
      }
    }
  }
  return matches;
}

async function waitForMessage(local, folder, subject) {
  return waitFor(async () => {
    const matches = await findMessages(local, folder, subject);
    return matches.length ? matches[0] : null;
  }, waitTimeout, `delivery of "${subject}" to ${folder}`);
}

// ---------------------------------------------------------------------------
// Sender-list maps
// ---------------------------------------------------------------------------
const mapBackups = new Map();

async function backupMap(file) {
  if (mapBackups.has(file)) return;
  const stat = await fs.stat(file);
  mapBackups.set(file, {
    content: await fs.readFile(file),
    mode: stat.mode & 0o7777,
    uid: stat.uid,
    gid: stat.gid
  });
}

async function atomicWriteMap(file, content, meta) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomToken()}.tmp`);
  try {
    await fs.writeFile(tmp, content);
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

async function addMapEntry(file, mailbox, address) {
  await backupMap(file);
  const current = await fs.readFile(file, 'utf8');
  const normalized = current.replace(/\r\n/g, '\n');
  const entry = `${mailbox.trim().toLowerCase()}|${address.trim().toLowerCase()}`;
  const exists = normalized
    .split('\n')
    .map((line) => line.replace(/#.*$/, '').trim().toLowerCase())
    .includes(entry);
  if (exists) return;
  const next = `${normalized}${normalized === '' || normalized.endsWith('\n') ? '' : '\n'}${entry}\n`;
  await atomicWriteMap(file, next, mapBackups.get(file));
}

async function restoreMaps() {
  const errors = [];
  for (const [file, meta] of mapBackups) {
    try {
      await atomicWriteMap(file, meta.content, meta);
    } catch (err) {
      errors.push(`${path.basename(file)}: ${err.message}`);
    }
  }
  mapBackups.clear();
  return errors;
}

// ---------------------------------------------------------------------------
// RSPAMD /checkv2 client
// ---------------------------------------------------------------------------
async function scanMessage({ raw, ip, from, to, helo, queueId, settingsId }) {
  const headers = new Headers({
    Pass: 'All',
    Ip: ip,
    Hostname: helo,
    Helo: helo,
    'MTA-Name': helo,
    'Queue-Id': queueId,
    From: from,
    'Content-Type': 'application/octet-stream'
  });
  for (const recipient of Array.isArray(to) ? to : [to]) {
    if (recipient) headers.append('Rcpt', recipient);
  }
  if (settingsId) headers.set('Settings-ID', settingsId);
  const response = await fetch(checkv2Url, {
    method: 'POST',
    headers,
    body: raw,
    signal: AbortSignal.timeout(waitTimeout)
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`RSPAMD /checkv2 returned HTTP ${response.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`RSPAMD /checkv2 returned invalid JSON: ${text.slice(0, 200)}`);
  }
}

function getSymbol(result, name) {
  const value = result?.symbols?.[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function symbolScore(symbol) {
  if (typeof symbol === 'number') return symbol;
  if (Array.isArray(symbol)) return symbol.length ? symbolScore(symbol[0]) : NaN;
  if (symbol && typeof symbol === 'object') {
    if (typeof symbol.score === 'number') return symbol.score;
    if (typeof symbol.weight === 'number') return symbol.weight;
  }
  return NaN;
}

async function waitForSymbol(args, symbolName) {
  return waitFor(async () => {
    const result = await scanMessage(args);
    return getSymbol(result, symbolName) ? result : null;
  }, mapTimeout, `RSPAMD map symbol ${symbolName}`);
}

// ---------------------------------------------------------------------------
// Redis client (greylisting state)
// ---------------------------------------------------------------------------
function encodeRedis(args) {
  let output = `*${args.length}\r\n`;
  for (const arg of args) {
    const value = Buffer.from(String(arg));
    output += `$${value.length}\r\n${value}\r\n`;
  }
  return Buffer.from(output);
}

function parseRedis(buffer, offset = 0) {
  if (offset >= buffer.length) return undefined;
  const type = String.fromCharCode(buffer[offset]);
  let pos = offset + 1;
  const lineEnd = (start) => {
    const end = buffer.indexOf('\r\n', start);
    return end < 0 ? -1 : end;
  };
  if (type === '+' || type === '-' || type === ':') {
    const end = lineEnd(pos);
    if (end < 0) return undefined;
    const text = buffer.slice(pos, end).toString('utf8');
    if (type === '-') throw new Error(`Redis error: ${text}`);
    const value = type === ':' ? Number(text) : text;
    return { value, next: end + 2 };
  }
  if (type === '$') {
    const end = lineEnd(pos);
    if (end < 0) return undefined;
    const length = Number(buffer.slice(pos, end).toString('utf8'));
    if (length < 0) return { value: null, next: end + 2 };
    const start = end + 2;
    if (buffer.length < start + length + 2) return undefined;
    return {
      value: buffer.slice(start, start + length).toString('utf8'),
      next: start + length + 2
    };
  }
  if (type === '*') {
    const end = lineEnd(pos);
    if (end < 0) return undefined;
    const count = Number(buffer.slice(pos, end).toString('utf8'));
    if (count < 0) return { value: null, next: end + 2 };
    const items = [];
    pos = end + 2;
    for (let i = 0; i < count; i += 1) {
      const item = parseRedis(buffer, pos);
      if (!item) return undefined;
      items.push(item.value);
      pos = item.next;
    }
    return { value: items, next: pos };
  }
  throw new Error(`invalid Redis response type: ${type}`);
}

function redisCommand(...args) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: redisHost, port: redisPort });
    let buffer = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      socket.destroy();
      reject(new Error('Redis timeout'));
    }, 5000);
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    socket.on('connect', () => socket.write(encodeRedis(args)));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        const parsed = parseRedis(buffer);
        if (parsed) finish(null, parsed.value);
      } catch (err) {
        finish(err);
      }
    });
    socket.on('error', (err) => finish(err));
    socket.on('close', () => finish(new Error('Redis connection closed')));
  });
}

// ---------------------------------------------------------------------------
// DKIM parsing and verification
// ---------------------------------------------------------------------------
function normalizeCrlf(text) {
  return text.replace(/\r?\n/g, '\r\n');
}

function parseMessage(text) {
  const raw = normalizeCrlf(text);
  const split = raw.indexOf('\r\n\r\n');
  if (split < 0) throw new Error('message has no header/body separator');
  const fields = [];
  for (const line of raw.slice(0, split).split('\r\n')) {
    if (/^[ \t]/.test(line) && fields.length) fields[fields.length - 1] += `\r\n${line}`;
    else fields.push(line);
  }
  return { fields, body: raw.slice(split + 4) };
}

function headerName(field) {
  const index = field.indexOf(':');
  if (index < 0) return '';
  return field.slice(0, index).trim().toLowerCase();
}

function canonicalHeader(field) {
  const index = field.indexOf(':');
  if (index < 0) throw new Error('invalid header field');
  const name = field.slice(0, index).trim().toLowerCase();
  const value = field
    .slice(index + 1)
    .replace(/\r\n(?=[ \t])/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return `${name}:${value}`;
}

function canonicalBody(body) {
  const lines = body.split('\r\n').map((line) =>
    line.replace(/[ \t]+/g, ' ').replace(/[ \t]+$/, '')
  );
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.length ? `${lines.join('\r\n')}\r\n` : '';
}

function parseDkimHeader(dkField) {
  const unfolded = dkField.replace(/\r\n(?=[ \t])/g, '');
  const colon = unfolded.indexOf(':');
  if (colon < 0) throw new Error('invalid DKIM-Signature header');
  const value = unfolded.slice(colon + 1);
  const tags = {};
  for (const part of value.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const tag = part.slice(0, eq).trim().toLowerCase();
    let tagValue = part.slice(eq + 1).trim();
    if (tag === 'b' || tag === 'bh') tagValue = tagValue.replace(/\s+/g, '');
    tags[tag] = tagValue;
  }
  return { value, tags };
}

async function verifyDkim(messageText, domain) {
  const { fields, body } = parseMessage(messageText);
  const dkField = fields.find((field) => headerName(field) === 'dkim-signature');
  if (!dkField) throw new Error('DKIM-Signature header missing');
  const { value: dkimValue, tags } = parseDkimHeader(dkField);

  const required = ['v', 'a', 'd', 's', 'h', 'bh', 'b'];
  for (const tag of required) {
    if (!tags[tag]) throw new Error(`DKIM-Signature is missing ${tag}=`);
  }
  if (tags.v !== '1') throw new Error(`unsupported DKIM version ${tags.v}`);
  if (tags.a !== 'rsa-sha256') throw new Error(`unexpected DKIM algorithm ${tags.a}`);
  if (tags.d.toLowerCase() !== domain) throw new Error(`DKIM domain is ${tags.d}, expected ${domain}`);
  if (tags.s !== 'mail') throw new Error(`DKIM selector is ${tags.s}, expected mail`);
  if (tags.c && tags.c.toLowerCase() !== 'relaxed/relaxed') {
    throw new Error(`unexpected DKIM canonicalization ${tags.c}`);
  }

  const hNames = tags.h.split(':').map((name) => name.trim().toLowerCase()).filter(Boolean);
  for (const expected of ['from', 'to', 'subject']) {
    if (!hNames.includes(expected)) throw new Error(`DKIM h= does not cover ${expected}`);
  }

  const bodyHash = crypto.createHash('sha256').update(canonicalBody(body)).digest('base64');
  if (bodyHash !== tags.bh) throw new Error(`DKIM body hash mismatch (got ${bodyHash}, signed ${tags.bh})`);

  const used = new Set();
  const pieces = [];
  for (const name of hNames) {
    let found = -1;
    for (let i = fields.length - 1; i >= 0; i -= 1) {
      if (used.has(i) || headerName(fields[i]) !== name) continue;
      found = i;
      break;
    }
    if (found >= 0) {
      used.add(found);
      pieces.push(canonicalHeader(fields[found]));
    }
  }
  const emptyB = dkimValue.replace(/(^|;)([ \t]*b[ \t]*=[ \t]*)[^;]*/i, '$1$2');
  const dkimCanonical = canonicalHeader(`dkim-signature:${emptyB}`);
  const signingInput = `${pieces.map((piece) => `${piece}\r\n`).join('')}${dkimCanonical}`;

  const recordPath = path.join(dkimDir, 'dkim-value.txt');
  const record = (await fs.readFile(recordPath, 'utf8')).trim();
  if (!/^v=DKIM1\b/i.test(record)) throw new Error('dkim-value.txt is not a DKIM1 record');
  const keyMatch = /(?:^|;)\s*p\s*=\s*([^;]+)/i.exec(record);
  if (!keyMatch) throw new Error('dkim-value.txt has no p= public key');
  const publicKeyB64 = keyMatch[1].replace(/\s+/g, '');
  const pem = `-----BEGIN PUBLIC KEY-----\n${publicKeyB64.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----\n`;
  const publicKey = crypto.createPublicKey(pem);
  const signature = Buffer.from(tags.b, 'base64');
  if (!crypto.verify('RSA-SHA256', Buffer.from(signingInput, 'utf8'), publicKey, signature)) {
    throw new Error('DKIM RSA-SHA256 signature verification failed');
  }
  return { tags };
}

// ---------------------------------------------------------------------------
// Test cleanup
// ---------------------------------------------------------------------------
const testMessages = [];
const agedRedisKeys = new Set();

async function cleanup() {
  const errors = [];

  await sleep(300);
  for (const entry of testMessages) {
    for (const folder of ['inbox', 'junk']) {
      try {
        const matches = await findMessages(entry.local, folder, entry.subject);
        for (const match of matches) await fs.rm(match.file, { force: true });
      } catch (err) {
        errors.push(`message ${entry.subject}: ${err.message}`);
      }
    }
  }
  testMessages.length = 0;

  for (const key of agedRedisKeys) {
    try {
      await redisCommand('DEL', key);
    } catch (err) {
      errors.push(`redis ${key}: ${err.message}`);
    }
  }
  agedRedisKeys.clear();

  errors.push(...await restoreMaps());
  if (errors.length) check(false, 'cleanup restored sender maps, test messages and Redis state', errors.join('; '));
}

async function runSection(label, fn) {
  console.log(`\n== ${label}`);
  try {
    await fn();
  } catch (err) {
    check(false, `${label} (unexpected error)`, err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
async function main() {
  const runId = randomToken();
  const domain = ((process.env.MAIL_DOMAIN || await readFirstLine('/etc/smtpd/vdomains') || 'example.com').trim().toLowerCase());
  const recipient = await resolveRecipient(domain);
  const at = recipient.indexOf('@');
  const local = at > 0 ? recipient.slice(0, at) : '';
  const recipientDomain = at > 0 ? recipient.slice(at + 1).toLowerCase() : '';

  console.log(`NanoMail integration tests (run ${runId})`);
  console.log(`Domain: ${domain}; recipient: ${recipient || '(none)'}`);

  if (!local || recipientDomain !== domain || recipient.includes('..')) {
    check(false, 'test setup', `recipient "${recipient}" must be an address at ${domain}`);
    await cleanup();
    process.exitCode = 1;
    return;
  }
  const recipientDir = path.join(maildirRoot, local);
  const dirOk = await fs.stat(recipientDir).then((stat) => stat.isDirectory()).catch(() => false);
  if (!dirOk) {
    check(false, 'test setup', `Maildir folder ${recipientDir} does not exist`);
    await cleanup();
    process.exitCode = 1;
    return;
  }

  const blacklistMap = path.join(senderListsDir, 'user-blacklist.map');
  const greylistMap = path.join(senderListsDir, 'user-greylist.map');
  const whitelistMap = path.join(senderListsDir, 'user-whitelist.map');
  const inboxAddress = `nanomail-inbox-${runId}@inbox.invalid`;
  const blacklistAddress = `nanomail-black-${runId}@blacklist.invalid`;
  const whitelistAddress = `nanomail-white-${runId}@whitelist.invalid`;
  const greylistAddress = `nanomail-grey-${runId}@greylist.invalid`;
  const multiRecipient = `nanomail-multi-${runId}@${domain}`;
  const helo = `mx.${domain}`;

  await runSection('Health endpoint', async () => {
    const deadline = Date.now() + waitTimeout;
    let lastError = 'no response';
    let healthy = false;
    while (true) {
      try {
        const response = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
        const text = await response.text();
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {
          // Keep the raw body as the error detail.
        }
        const required = ['webmail', 'maildir', 'redis', 'rspamd', 'smtpd'];
        const allChecks = required.every((name) => body?.checks?.[name] === 'ok');
        if (response.status === 200 && body?.status === 'ok' && allChecks) {
          healthy = true;
          break;
        }
        lastError = `HTTP ${response.status}: ${formatDetail(text.trim(), 240)}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (Date.now() >= deadline) break;
      await sleep(500);
    }
    check(healthy, 'health endpoint returns 200 with all service checks ok', healthy ? '' : lastError);
  });

  await runSection('Inbox delivery', async () => {
    const subject = `NanoMail integration inbox ${runId}`;
    const message = buildMessage({
      from: inboxAddress,
      to: recipient,
      subject,
      id: `nanomail-${runId}-inbox@${domain}`,
      body: 'Integration test message for normal Inbox delivery.\r\n'
    });
    testMessages.push({ local, subject });
    const sent = await smtpSend({ port: smtpPort, helo, from: inboxAddress, to: recipient, message });
    check(sent.accepted, 'SMTP accepts a normal inbound message', `SMTP ${sent.code}: ${sent.text}`);
    if (sent.accepted) {
      const delivered = await waitForMessage(local, 'inbox', subject);
      check(Boolean(delivered), 'normal inbound message is delivered to Inbox');
      check(!/^x-spam:[ \t]*yes[ \t]*$/im.test(delivered.text), 'Inbox message has no X-Spam: yes header', formatDetail(delivered.text.slice(0, 200)));
      const junk = await findMessages(local, 'junk', subject);
      check(junk.length === 0, 'Inbox message is not in Junk', `${junk.length} Junk match(es)`);
    }
  });

  await runSection('Junk routing and sender blacklist', async () => {
    const subject = `NanoMail integration junk ${runId}`;
    const message = buildMessage({
      from: blacklistAddress,
      to: recipient,
      subject,
      id: `nanomail-${runId}-junk@${domain}`,
      body: 'Integration test message for Junk routing and the sender blacklist.\r\n'
    });
    const args = {
      raw: message,
      ip: '127.0.0.1',
      from: blacklistAddress,
      to: recipient,
      helo,
      queueId: `int-${runId}-black`
    };
    await addMapEntry(blacklistMap, recipient, blacklistAddress);
    await addMapEntry(blacklistMap, multiRecipient, blacklistAddress);
    await waitForSymbol(
      { ...args, to: multiRecipient, queueId: `int-${runId}-black-multi-ready` },
      'NANOMAIL_USER_BLACKLIST'
    );
    const scan = await waitForSymbol(args, 'NANOMAIL_USER_BLACKLIST');
    const blacklistScore = symbolScore(getSymbol(scan, 'NANOMAIL_USER_BLACKLIST'));
    check(Math.abs(blacklistScore - 8) < 0.01, 'sender blacklist map adds NANOMAIL_USER_BLACKLIST with score 8', `score=${blacklistScore}`);
    const multiScan = await waitForSymbol(
      { ...args, to: [recipient, multiRecipient], queueId: `int-${runId}-black-multi` },
      'NANOMAIL_USER_BLACKLIST'
    );
    const multiBlacklistScore = symbolScore(getSymbol(multiScan, 'NANOMAIL_USER_BLACKLIST'));
    check(
      Math.abs(multiBlacklistScore - 8) < 0.01 && String(multiScan.action || '').toLowerCase() !== 'reject',
      'sender blacklist applies once to multiple matching recipients',
      `score=${multiBlacklistScore} action=${formatDetail(multiScan.action)}`
    );
    const otherRecipient = local === 'postmaster' ? `nanomail-other-${runId}@${domain}` : `postmaster@${domain}`;
    const otherScan = await scanMessage({ ...args, to: otherRecipient, queueId: `int-${runId}-black-other` });
    check(!getSymbol(otherScan, 'NANOMAIL_USER_BLACKLIST'), 'sender blacklist entry applies only to its mailbox');

    testMessages.push({ local, subject });
    const sent = await smtpSend({ port: smtpPort, helo, from: blacklistAddress, to: recipient, message });
    check(sent.accepted, 'SMTP accepts blacklisted message for inbound delivery', `SMTP ${sent.code}: ${sent.text}`);
    if (sent.accepted) {
      const delivered = await waitForMessage(local, 'junk', subject);
      check(Boolean(delivered), 'blacklisted message is delivered to .Junk');
      check(/^x-spam:[ \t]*yes[ \t]*$/im.test(delivered.text), 'Junk message carries X-Spam: yes', formatDetail(delivered.text.slice(0, 200)));
      const inbox = await findMessages(local, 'inbox', subject);
      check(inbox.length === 0, 'blacklisted message is not in Inbox', `${inbox.length} inbox match(es)`);
    }
  });

  await runSection('Sender whitelist', async () => {
    const subject = `NanoMail integration whitelist ${runId}`;
    const message = buildMessage({
      from: whitelistAddress,
      to: recipient,
      subject,
      id: `nanomail-${runId}-white@${domain}`,
      body: 'Integration test message for the sender whitelist.\r\n'
    });
    const args = {
      raw: message,
      ip: '127.0.0.1',
      from: whitelistAddress,
      to: recipient,
      helo,
      queueId: `int-${runId}-white`
    };
    await addMapEntry(whitelistMap, recipient, whitelistAddress);
    await addMapEntry(whitelistMap, multiRecipient, whitelistAddress);
    await waitForSymbol(
      { ...args, to: multiRecipient, queueId: `int-${runId}-white-multi-ready` },
      'NANOMAIL_USER_WHITELIST'
    );
    const scan = await waitForSymbol(args, 'NANOMAIL_USER_WHITELIST');
    const whitelistScore = symbolScore(getSymbol(scan, 'NANOMAIL_USER_WHITELIST'));
    check(Math.abs(whitelistScore + 8) < 0.01, 'sender whitelist map adds NANOMAIL_USER_WHITELIST with score -8', `score=${whitelistScore}`);
    check(String(scan.action || '').toLowerCase() === 'no action', 'whitelisted sender is not routed to Junk', `action=${formatDetail(scan.action)}`);
    const multiScan = await waitForSymbol(
      { ...args, to: [recipient, multiRecipient], queueId: `int-${runId}-white-multi` },
      'NANOMAIL_USER_WHITELIST'
    );
    const multiWhitelistScore = symbolScore(getSymbol(multiScan, 'NANOMAIL_USER_WHITELIST'));
    check(
      Math.abs(multiWhitelistScore + 8) < 0.01,
      'sender whitelist applies once to multiple matching recipients',
      `score=${multiWhitelistScore}`
    );

    testMessages.push({ local, subject });
    const sent = await smtpSend({ port: smtpPort, helo, from: whitelistAddress, to: recipient, message });
    check(sent.accepted, 'SMTP accepts whitelisted message', `SMTP ${sent.code}: ${sent.text}`);
    if (sent.accepted) {
      const delivered = await waitForMessage(local, 'inbox', subject);
      check(Boolean(delivered), 'whitelisted message is delivered to Inbox');
      check(!/^x-spam:[ \t]*yes[ \t]*$/im.test(delivered.text), 'whitelisted message has no X-Spam: yes header', formatDetail(delivered.text.slice(0, 200)));
      const junk = await findMessages(local, 'junk', subject);
      check(junk.length === 0, 'whitelisted message is not in Junk', `${junk.length} Junk match(es)`);
    }
  });

  await runSection('Greylisting', async () => {
    const subject = `NanoMail integration greylist ${runId}`;
    const message = buildMessage({
      from: greylistAddress,
      to: recipient,
      subject,
      id: `nanomail-${runId}-grey@${domain}`,
      body: 'Integration test message for greylisting.\r\n'
    });
    const scanArgs = {
      raw: message,
      from: greylistAddress,
      to: recipient,
      helo: `mx.greylist.invalid`,
      queueId: `int-${runId}-grey`
    };
    await addMapEntry(greylistMap, recipient, greylistAddress);
    await addMapEntry(greylistMap, multiRecipient, greylistAddress);
    await waitForSymbol(
      { ...scanArgs, ip: '127.0.0.1', to: multiRecipient, queueId: `int-${runId}-grey-multi-ready` },
      'NANOMAIL_USER_GREYLIST'
    );
    const localScan = await waitForSymbol({ ...scanArgs, ip: '127.0.0.1' }, 'NANOMAIL_USER_GREYLIST');
    const greylistScore = symbolScore(getSymbol(localScan, 'NANOMAIL_USER_GREYLIST'));
    check(Math.abs(greylistScore - 4.5) < 0.01, 'sender greylist map adds NANOMAIL_USER_GREYLIST with score 4.5', `score=${greylistScore}`);
    const multiScan = await waitForSymbol(
      { ...scanArgs, ip: '127.0.0.1', to: [recipient, multiRecipient], queueId: `int-${runId}-grey-multi` },
      'NANOMAIL_USER_GREYLIST'
    );
    const multiGreylistScore = symbolScore(getSymbol(multiScan, 'NANOMAIL_USER_GREYLIST'));
    check(
      Math.abs(multiGreylistScore - 4.5) < 0.01,
      'sender greylist applies once to multiple matching recipients',
      `score=${multiGreylistScore}`
    );

    const existingKeys = await redisCommand('KEYS', '*');
    const before = new Set(Array.isArray(existingKeys) ? existingKeys : []);
    const first = await scanMessage({ ...scanArgs, ip: testExternalIp });
    const firstAction = String(first.action || '').toLowerCase();
    const smtpMessage = String(first.messages?.smtp_message || '');
    const firstGreylisted = firstAction.includes('soft reject')
      || firstAction.includes('greylist')
      || /greylist|try again/i.test(smtpMessage);
    check(firstGreylisted, 'first contact from a new external sender is greylisted', `action=${formatDetail(first.action)} smtp=${formatDetail(smtpMessage)}`);

    const freshKeys = await waitFor(async () => {
      const keys = await redisCommand('KEYS', '*');
      const list = (Array.isArray(keys) ? keys : [])
        .filter((key) => !before.has(key) && /^rg[bm][a-z0-9]{20}$/.test(key));
      return list.length ? list : null;
    }, 5000, 'greylist Redis record');
    const agedAt = String(Math.floor(Date.now() / 1000) - 600);
    for (const key of freshKeys) {
      const value = await redisCommand('GET', key);
      if (typeof value === 'string' && /^\d+$/.test(value) && Number(value) > 1000000000) {
        await redisCommand('SETEX', key, '86400', agedAt);
        agedRedisKeys.add(key);
      }
    }
    check(agedRedisKeys.size > 0, 'greylist record is stored in Redis', `keys=${freshKeys.join(',')}`);

    const retry = await scanMessage({ ...scanArgs, ip: testExternalIp });
    const retryAction = String(retry.action || '').toLowerCase();
    const retrySmtp = String(retry.messages?.smtp_message || '');
    const retryAllowed = !retryAction.includes('soft reject')
      && !retryAction.includes('reject')
      && !/greylist|try again/i.test(retrySmtp);
    check(retryAllowed, 'greylisted sender is accepted after the timeout', `action=${formatDetail(retry.action)} smtp=${formatDetail(retrySmtp)}`);
    check(Boolean(getSymbol(retry, 'GREYLIST')), 'retry carries the GREYLIST pass symbol', formatDetail(Object.keys(retry.symbols || {}).filter((key) => key.includes('GREY'))));
  });

  await runSection('Legacy sender-list migration', async () => {
    const migrationRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-sender-migration-'));
    try {
      const tempMaildir = path.join(migrationRoot, 'maildir');
      const tempMaps = path.join(migrationRoot, 'maps');
      const tempVusers = path.join(migrationRoot, 'vusers');
      await fs.mkdir(tempMaps, { recursive: true });
      await fs.mkdir(path.join(tempMaildir, 'alice', 'new'), { recursive: true });
      await fs.mkdir(path.join(tempMaildir, 'bob', 'new'), { recursive: true });
      await fs.writeFile(tempVusers, `carol@${domain}\tvmail\noutsider@other.invalid\tvmail\n`);
      const mailboxes = ['alice', 'bob', 'carol', 'dave'].map((name) => `${name}@${domain}`);
      const fixtures = [
        ['user-blacklist.map', `legacy|black-${runId}@legacy.invalid`],
        ['user-greylist.map', `legacy-grey-${runId}@legacy.invalid`],
        ['user-whitelist.map', `legacy-white-${runId}@legacy.invalid`]
      ].map(([name, sender]) => ({
        name,
        sender,
        path: path.join(tempMaps, name),
        original: `# Legacy fixture\n${sender}\n`
      }));
      for (const fixture of fixtures) await fs.writeFile(fixture.path, fixture.original);
      const migrationEnv = {
        ...process.env,
        SENDER_LISTS_DIR: tempMaps,
        MAILDIR_ROOT: tempMaildir,
        MAIL_DOMAIN: domain,
        MAIL_USERS: 'dave',
        MAIL_VUSERS_FILE: tempVusers
      };
      const runMigration = () => execFileAsync(process.execPath, [migrationScript], {
        env: migrationEnv,
        timeout: waitTimeout
      });
      await runMigration();

      const migrated = [];
      for (const fixture of fixtures) {
        const mapText = await fs.readFile(fixture.path, 'utf8');
        migrated.push({ fixture, mapText });
        const entries = mapText
          .split(/\r?\n/)
          .map((line) => line.replace(/#.*$/, '').trim().toLowerCase())
          .filter(Boolean)
          .sort();
        const expected = mailboxes
          .map((mailbox) => `${mailbox}|${fixture.sender}`)
          .sort();
        const exact = entries.length === expected.length
          && entries.every((entry, index) => entry === expected[index]);
        check(
          exact,
          `legacy sender in ${fixture.name} migrates to every mailbox`,
          exact ? '' : `got ${formatDetail(entries)}; expected ${formatDetail(expected)}`
        );

        const backupPath = `${fixture.path}.pre-mailbox-migration.bak`;
        const backupText = await fs.readFile(backupPath, 'utf8').catch(() => null);
        check(
          backupText === fixture.original,
          `${fixture.name} backup keeps the old map`,
          backupText === null
            ? `missing ${path.basename(backupPath)}`
            : 'backup content differs from the old map'
        );
      }

      await runMigration();
      let rerunUnchanged = true;
      for (const { fixture, mapText } of migrated) {
        const backupText = await fs.readFile(`${fixture.path}.pre-mailbox-migration.bak`, 'utf8').catch(() => null);
        if (await fs.readFile(fixture.path, 'utf8') !== mapText || backupText !== fixture.original) {
          rerunUnchanged = false;
        }
      }
      check(rerunUnchanged, 'sender-list migration rerun keeps maps and backups unchanged');
    } finally {
      await fs.rm(migrationRoot, { recursive: true, force: true });
    }
  });

  await runSection('Forgejo mailbox mapping', async () => {
    const mapping = await import(pathToFileURL(mappingModule).href);
    const mock = { user: null, users: [] };
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'integration-test-token' }));
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/user') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(mock.user));
          return;
        }
        if (
          req.method === 'GET' &&
          (url.pathname === '/api/v1/admin/users' || url.pathname === '/api/v1/users/search')
        ) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify(
              url.pathname === '/api/v1/admin/users' ? mock.users : { data: mock.users }
            )
          );
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'not found' }));
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const mockAddress = server.address();
    const mockPort = typeof mockAddress === 'object' && mockAddress ? mockAddress.port : 0;
    const mockUrl = `http://127.0.0.1:${mockPort}`;
    const roots = [];
    const syncHasDir = async (root, name) =>
      fs.stat(path.join(root, name)).then((stat) => stat.isDirectory()).catch(() => false);

    try {
      const staticLocals = mapping.parseStaticLocals('postmaster, Admin ');
      let plan = mapping.planMailboxAssignments({
        users: [{ id: 1, login: 'alice', email: `alice@${domain}`, active: true }],
        owners: {},
        staticLocals,
        occupiedLocals: new Set(),
        domain
      });
      check(
        plan.assigned.get('1') === 'alice' &&
          plan.owners['1'] === 'alice' &&
          plan.skipped.length === 0,
        'mapper assigns a new valid Forgejo mailbox',
        formatDetail({ assigned: [...plan.assigned], skipped: plan.skipped })
      );

      plan = mapping.planMailboxAssignments({
        users: [
          { id: 2, login: 'postmaster', email: 'other@other.invalid', active: true },
          { id: 3, login: 'bob', email: `postmaster@${domain}`, active: true }
        ],
        owners: {},
        staticLocals,
        occupiedLocals: new Set(['postmaster']),
        domain
      });
      check(
        plan.assigned.size === 0 &&
          Object.keys(plan.owners).length === 0 &&
          plan.skipped.length === 2 &&
          plan.skipped.every((item) => item.code === 'reserved'),
        'mapper refuses static MAIL_USERS names chosen by login or email',
        formatDetail(plan.skipped)
      );

      plan = mapping.planMailboxAssignments({
        users: [
          { id: 4, login: 'carol', email: `shared@${domain}`, active: true },
          { id: 5, login: 'shared', email: '', active: true }
        ],
        owners: {},
        staticLocals,
        occupiedLocals: new Set(),
        domain
      });
      check(
        plan.assigned.size === 0 &&
          plan.skipped.length === 2 &&
          plan.skipped.every((item) => item.code === 'collision'),
        'two active Forgejo users that map to one mailbox are both skipped',
        formatDetail(plan.skipped)
      );

      plan = mapping.planMailboxAssignments({
        users: [
          { id: 1, login: 'renamed', email: `renamed@${domain}`, active: true },
          { id: 6, login: 'alice', email: `alice@${domain}`, active: true }
        ],
        owners: { 1: 'alice' },
        staticLocals,
        occupiedLocals: new Set(['alice']),
        domain
      });
      check(
        plan.assigned.get('1') === 'alice' &&
          !plan.assigned.has('6') &&
          plan.skipped.some((item) => item.userId === '6' && item.code === 'owned'),
        'an existing owner keeps the mailbox and another user cannot claim it',
        formatDetail({ assigned: [...plan.assigned], skipped: plan.skipped })
      );

      plan = mapping.planMailboxAssignments({
        users: [{ id: 7, login: 'taken', email: `taken@${domain}`, active: true }],
        owners: {},
        staticLocals,
        occupiedLocals: new Set(['taken']),
        domain
      });
      check(
        plan.assigned.size === 0 && plan.skipped[0]?.code === 'existing',
        'mapper refuses an existing mailbox that has no owner entry',
        formatDetail(plan.skipped)
      );

      const reservedResolved = mapping.resolveOwnedMailbox(
        1,
        { 1: 'postmaster' },
        staticLocals
      );
      check(
        reservedResolved.local === null,
        'OAuth mailbox lookup rejects a static mailbox even if it appears in the owner map',
        formatDetail(reservedResolved)
      );

      const syncRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-forgejo-sync-'));
      roots.push(syncRoot);
      const syncMaildir = path.join(syncRoot, 'maildir');
      const syncVusers = path.join(syncRoot, 'vusers');
      const syncMap = path.join(syncRoot, 'forgejo-mailboxes.json');
      await fs.mkdir(path.join(syncMaildir, 'taken', 'new'), { recursive: true });
      await fs.writeFile(syncVusers, `postmaster@${domain}\tvmail\n`);
      const syncEnv = {
        ...process.env,
        FORGEJO_URL: mockUrl,
        FORGEJO_ADMIN_TOKEN: 'integration-test-admin-token',
        FORGEJO_SYNC_ENABLED: 'true',
        FORGEJO_SYNC_INTERVAL: '300',
        MAIL_DOMAIN: domain,
        MAILDIR_ROOT: syncMaildir,
        MAIL_VUSERS_FILE: syncVusers,
        MAIL_USERS: 'postmaster',
        FORGEJO_MAILBOX_MAP: syncMap,
        SUPERVISOR_CONF: path.join(syncRoot, 'supervisord.conf')
      };
      const runSync = async () => {
        const result = await execFileAsync(process.execPath, [syncScript, '--once'], {
          env: syncEnv,
          timeout: Math.max(waitTimeout, 15000)
        });
        return `${result.stdout || ''}${result.stderr || ''}`;
      };
      const readSyncVusers = async () => {
        const raw = await fs.readFile(syncVusers, 'utf8');
        return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).sort();
      };
      const readSyncOwners = async () => {
        const parsed = JSON.parse(await fs.readFile(syncMap, 'utf8'));
        return parsed.owners;
      };

      mock.users = [
        { id: 1, login: 'alice', email: `alice@${domain}`, active: true },
        { id: 2, login: 'postmaster', email: `postmaster@${domain}`, active: true },
        { id: 3, login: 'taken', email: `taken@${domain}`, active: true }
      ];
      const firstLog = await runSync();
      const firstOwners = await readSyncOwners();
      const firstVusers = await readSyncVusers();
      check(
        JSON.stringify(firstOwners) === JSON.stringify({ 1: 'alice' }),
        'forgejo-sync maps only the allowed new Forgejo user',
        formatDetail(firstOwners)
      );
      check(
        firstVusers.join('\n') ===
          [`alice@${domain}\tvmail`, `postmaster@${domain}\tvmail`].join('\n'),
        'forgejo-sync keeps reserved and existing mailboxes unchanged',
        formatDetail(firstVusers)
      );
      check(
        /reserved by MAIL_USERS/.test(firstLog) &&
          /already exists and is not mapped/.test(firstLog),
        'forgejo-sync logs reserved and existing mailbox collisions',
        formatDetail(firstLog, 500)
      );

      mock.users = [
        { id: 1, login: 'renamed', email: `renamed@${domain}`, active: true },
        { id: 2, login: 'alice', email: `alice@${domain}`, active: true },
        { id: 3, login: 'dupe', email: `shared@${domain}`, active: true },
        { id: 4, login: 'shared', email: 'other@other.invalid', active: true },
        { id: 5, login: 'postmaster', email: `postmaster@${domain}`, active: true },
        { id: 6, login: 'taken', email: `taken@${domain}`, active: true }
      ];
      const secondLog = await runSync();
      const secondOwners = await readSyncOwners();
      const secondVusers = await readSyncVusers();
      check(
        JSON.stringify(secondOwners) === JSON.stringify({ 1: 'alice' }),
        'forgejo-sync keeps stored mailbox ownership after login and email changes',
        formatDetail(secondOwners)
      );
      check(
        secondVusers.join('\n') ===
          [`alice@${domain}\tvmail`, `postmaster@${domain}\tvmail`].join('\n') &&
          !(await syncHasDir(syncMaildir, 'shared')) &&
          !(await syncHasDir(syncMaildir, 'renamed')),
        'forgejo-sync does not provision colliding or renamed candidates',
        formatDetail({ vusers: secondVusers, log: secondLog.slice(0, 500) })
      );
      check(
        /already mapped to another Forgejo user/.test(secondLog) &&
          /multiple active Forgejo users map to shared/.test(secondLog),
        'forgejo-sync logs owners and active-user collisions',
        formatDetail(secondLog, 500)
      );

      const webmailRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'nanomail-forgejo-oauth-'));
      roots.push(webmailRoot);
      const oauthMaildir = path.join(webmailRoot, 'maildir');
      const oauthVusers = path.join(webmailRoot, 'vusers');
      const oauthMap = path.join(webmailRoot, 'forgejo-mailboxes.json');
      await fs.mkdir(path.join(oauthMaildir, 'postmaster', 'cur'), { recursive: true });
      await fs.mkdir(path.join(oauthMaildir, 'alice', 'cur'), { recursive: true });
      await fs.writeFile(
        oauthVusers,
        `postmaster@${domain}\tvmail\nalice@${domain}\tvmail\n`
      );
      await fs.writeFile(oauthMap, mapping.serializeMailboxOwners({ 1: 'alice' }));
      const webmailPort = await new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
          const address = probe.address();
          const port = typeof address === 'object' && address ? address.port : 0;
          probe.close(() => resolve(port));
        });
      });
      let webmailLog = '';
      const webmail = spawn(process.execPath, [webmailBuild], {
        env: {
          ...process.env,
          PORT: String(webmailPort),
          HOST: '127.0.0.1',
          NODE_ENV: 'production',
          ORIGIN: `http://127.0.0.1:${webmailPort}`,
          FORGEJO_URL: mockUrl,
          FORGEJO_CLIENT_ID: 'integration-test-client',
          FORGEJO_CLIENT_SECRET: 'integration-test-secret',
          SESSION_SECRET: 'integration-test-session-secret-not-for-production',
          MAIL_DOMAIN: domain,
          MAIL_USERS: 'postmaster',
          MAIL_VUSERS_FILE: oauthVusers,
          MAILDIR_ROOT: oauthMaildir,
          FORGEJO_MAILBOX_MAP: oauthMap,
          RSPAMD_URL: 'http://127.0.0.1:1',
          SENDER_LISTS_DIR: path.join(webmailRoot, 'maps')
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      webmail.stdout.on('data', (chunk) => {
        webmailLog = `${webmailLog}${chunk}`.slice(-4000);
      });
      webmail.stderr.on('data', (chunk) => {
        webmailLog = `${webmailLog}${chunk}`.slice(-4000);
      });
      try {
        await waitFor(async () => {
          try {
            const response = await fetch(`http://127.0.0.1:${webmailPort}/login`, {
              signal: AbortSignal.timeout(1000)
            });
            return response.ok;
          } catch {
            return false;
          }
        }, 15000, 'OAuth test webmail process');
        const oauthCallback = async (user) => {
          mock.user = user;
          const login = await fetch(`http://127.0.0.1:${webmailPort}/auth/login`, {
            redirect: 'manual'
          });
          const location = login.headers.get('location') || '';
          const state = new URL(location).searchParams.get('state') || '';
          const setCookies = typeof login.headers.getSetCookie === 'function'
            ? login.headers.getSetCookie()
            : [login.headers.get('set-cookie') || ''];
          const cookieFor = (name) => {
            for (const header of setCookies) {
              const match = header.match(new RegExp(`(?:^|[;, ])${name}=([^;]*)`));
              if (match) return `${name}=${match[1]}`;
            }
            return '';
          };
          const cookie = [cookieFor('oauth_state'), cookieFor('oauth_verifier')]
            .filter(Boolean)
            .join('; ');
          const callback = await fetch(
            `http://127.0.0.1:${webmailPort}/auth/callback?code=test-code&state=${encodeURIComponent(state)}`,
            { redirect: 'manual', headers: { cookie } }
          );
          const callbackCookies = typeof callback.headers.getSetCookie === 'function'
            ? callback.headers.getSetCookie()
            : [callback.headers.get('set-cookie') || ''];
          return {
            location: callback.headers.get('location') || '',
            hasSession: callbackCookies.some((header) => header.startsWith('nanomail_session='))
          };
        };

        const reserved = await oauthCallback({
          id: 99,
          login: 'postmaster',
          email: `postmaster@${domain}`,
          active: true
        });
        check(
          reserved.location === '/login?error=no_mailbox' && !reserved.hasSession,
          'OAuth rejects a Forgejo user that chooses a reserved static mailbox name',
          formatDetail({ reserved, log: webmailLog }, 500)
        );

        const claimed = await oauthCallback({
          id: 2,
          login: 'alice',
          email: `alice@${domain}`,
          active: true
        });
        check(
          claimed.location === '/login?error=no_mailbox' && !claimed.hasSession,
          'OAuth rejects an unmapped Forgejo user that chooses an existing mailbox name',
          formatDetail({ claimed, log: webmailLog }, 500)
        );

        const owner = await oauthCallback({
          id: 1,
          login: 'renamed',
          email: `renamed@${domain}`,
          active: true
        });
        check(
          owner.location === '/inbox' && owner.hasSession,
          'OAuth signs in the mapped owner by Forgejo user ID after login and email changes',
          formatDetail({ owner, log: webmailLog }, 500)
        );
      } finally {
        const exited = new Promise((resolve) => webmail.once('exit', resolve));
        if (webmail.exitCode === null && webmail.signalCode === null) webmail.kill('SIGTERM');
        await Promise.race([exited, sleep(2000)]);
        if (webmail.exitCode === null && webmail.signalCode === null) {
          webmail.kill('SIGKILL');
          await Promise.race([exited, sleep(1000)]);
        }
      }
    } finally {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      for (const root of roots) {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  });

  await runSection('DKIM signing', async () => {
    const keyPath = path.join(dkimDir, `${domain}.mail.key`);
    const keyExists = await fs.access(keyPath).then(() => true).catch(() => false);
    check(keyExists, 'DKIM signing key exists for MAIL_DOMAIN', keyPath);

    const subject = `NanoMail integration dkim ${runId}`;
    const message = buildMessage({
      from: recipient,
      to: recipient,
      subject,
      id: `nanomail-${runId}-dkim@${domain}`,
      body: 'Integration test message for DKIM signing.\r\n'
    });
    testMessages.push({ local, subject });
    const sent = await smtpSend({ port: relayPort, helo: 'webmail', from: recipient, to: recipient, message });
    check(sent.accepted, 'internal relay accepts outgoing message for DKIM signing', `SMTP ${sent.code}: ${sent.text}`);
    if (sent.accepted) {
      const delivered = await waitForMessage(local, 'inbox', subject);
      check(/^dkim-signature:/im.test(delivered.text), 'delivered outgoing message has DKIM-Signature header');
      const result = await verifyDkim(delivered.text, domain);
      check(true, `DKIM signature verifies for d=${result.tags.d} s=${result.tags.s} a=${result.tags.a}`, `bh=${formatDetail(result.tags.bh)}`);
    }
  });

  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

await main();
NODE
