import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { isValidLocalPart, maildirRoot, storageLowSpacePercent, storageTotalBytes } from './config';
import type {
  MailAttachment,
  MailFolder,
  MailMessage,
  MailSummary,
  StorageInfo
} from '$lib/types';

const HOSTNAME = os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'nanomail';

interface RawHeader {
  name: string;
  value: string;
}

export interface ParsedAttachment extends MailAttachment {
  data: Buffer;
}

export interface ParsedMail {
  headers: RawHeader[];
  text: string;
  html: string;
  attachments: ParsedAttachment[];
}

function boxDir(local: string, folder: MailFolder): string {
  if (!isValidLocalPart(local)) throw new Error('Invalid mailbox');
  const root = maildirRoot();
  if (folder === 'sent') return path.join(root, local, '.Sent');
  if (folder === 'junk') return path.join(root, local, '.Junk');
  return path.join(root, local);
}

export async function mailboxExists(local: string): Promise<boolean> {
  if (!isValidLocalPart(local)) return false;
  try {
    const stat = await fs.stat(path.join(maildirRoot(), local));
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function baseName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(0, colon);
}

function flagsOf(name: string): string {
  const colon = name.indexOf(':2,');
  return colon === -1 ? '' : name.slice(colon + 3);
}

function isValidId(id: string): boolean {
  return (
    id.length > 0 &&
    id.length <= 255 &&
    !id.startsWith('.') &&
    !id.includes('/') &&
    !id.includes('\\') &&
    !id.includes('\0') &&
    !id.includes('..')
  );
}

// ---------------------------------------------------------------------------
// MIME parsing
// ---------------------------------------------------------------------------

function getHeader(headers: RawHeader[], name: string): string {
  return headers.find((h) => h.name === name)?.value || '';
}

function parseHeaderBlock(block: string): RawHeader[] {
  const lines = block.replace(/\r\n/g, '\n').split('\n');
  const out: RawHeader[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && out.length > 0) {
      out[out.length - 1].value += ' ' + line.trim();
      continue;
    }
    const colon = line.indexOf(':');
    if (colon > 0) {
      out.push({
        name: line.slice(0, colon).trim().toLowerCase(),
        value: line.slice(colon + 1).trim()
      });
    }
  }
  return out;
}

function splitHeaders(raw: string): { headers: RawHeader[]; body: string } {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  let index = -1;
  let sepLen = 0;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    index = crlf;
    sepLen = 4;
  } else if (lf !== -1) {
    index = lf;
    sepLen = 2;
  }
  if (index === -1) return { headers: parseHeaderBlock(raw), body: '' };
  return {
    headers: parseHeaderBlock(raw.slice(0, index)),
    body: raw.slice(index + sepLen)
  };
}

function parseParams(headerValue: string): Map<string, string> {
  const params = new Map<string, string>();
  const parts = headerValue.split(';');
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    if (key) params.set(key, value);
  }
  return params;
}

function qpToBuffer(input: string): Buffer {
  const bytes = Buffer.from(input, 'latin1');
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 61) {
      if (bytes[i + 1] === 13 && bytes[i + 2] === 10) {
        i += 2;
        continue;
      }
      if (bytes[i + 1] === 10) {
        i += 1;
        continue;
      }
      const hex = String.fromCharCode(bytes[i + 1] ?? 0, bytes[i + 2] ?? 0);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out.push(b);
  }
  return Buffer.from(out);
}

function normalizeCharset(charset: string): string {
  const c = charset.trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (!c || c === 'us-ascii' || c === 'ascii' || c === 'ansi_x3.4-1968') return 'utf-8';
  if (c === 'iso-8859-1' || c === 'latin1' || c === 'latin-1') return 'windows-1252';
  return c;
}

function decodeCharset(buf: Buffer, charset: string): string {
  try {
    return new TextDecoder(normalizeCharset(charset), { fatal: false }).decode(buf);
  } catch {
    try {
      return new TextDecoder('utf-8').decode(buf);
    } catch {
      return buf.toString('latin1');
    }
  }
}

function decodeLatin1Bytes(latin1: string): string {
  if (!/[\x80-\xff]/.test(latin1)) return latin1;
  return decodeCharset(Buffer.from(latin1, 'latin1'), 'utf-8');
}

function decodeWords(input: string): string {
  const prepared = input.replace(/\?=\s+=\?/g, '?==?');
  const re = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g;
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(prepared))) {
    out += decodeLatin1Bytes(prepared.slice(last, match.index));
    try {
      const charset = match[1].split('*')[0];
      const buf =
        match[2].toUpperCase() === 'B'
          ? Buffer.from(match[3], 'base64')
          : qpToBuffer(match[3].replace(/_/g, ' '));
      out += decodeCharset(buf, charset);
    } catch {
      out += match[0];
    }
    last = match.index + match[0].length;
  }
  out += decodeLatin1Bytes(prepared.slice(last));
  return out;
}

function decodeTransfer(body: string, encoding: string): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (enc === 'base64') {
    return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  }
  if (enc === 'quoted-printable') return qpToBuffer(body);
  return Buffer.from(body, 'latin1');
}

function splitMultipart(body: string, boundary: string): string[] {
  const delim = '--' + boundary;
  const parts: string[] = [];
  let current: string[] | null = null;
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith(delim)) {
      if (line.startsWith(delim + '--')) {
        if (current) parts.push(current.join('\r\n'));
        break;
      }
      if (current) parts.push(current.join('\r\n'));
      current = [];
    } else if (current) {
      current.push(line);
    }
  }
  return parts;
}

function parseEntity(raw: string, acc: ParsedMail, depth: number, includeAttachments: boolean): void {
  const { headers, body } = splitHeaders(raw);
  if (depth === 0) acc.headers = headers;

  const contentType = getHeader(headers, 'content-type') || 'text/plain; charset=utf-8';
  const type = contentType.split(';')[0].trim().toLowerCase() || 'text/plain';
  const params = parseParams(contentType);
  const disposition = getHeader(headers, 'content-disposition') || '';
  const dispType = disposition.split(';')[0].trim().toLowerCase();
  const dispParams = parseParams(disposition);
  const cte = getHeader(headers, 'content-transfer-encoding') || '7bit';
  const filename = decodeWords(dispParams.get('filename') || params.get('name') || '');

  if (type.startsWith('multipart/') && params.get('boundary') && depth < 8) {
    const parts = splitMultipart(body, params.get('boundary') as string);
    for (const part of parts) parseEntity(part, acc, depth + 1, includeAttachments);
    return;
  }

  if (dispType === 'attachment' || filename) {
    if (!includeAttachments) return;
    const data = decodeTransfer(body, cte);
    acc.attachments.push({
      filename: filename || `attachment-${acc.attachments.length + 1}`,
      contentType: type,
      size: data.length,
      index: acc.attachments.length,
      data
    });
    return;
  }

  if (type === 'text/plain' && !acc.text) {
    acc.text = decodeCharset(decodeTransfer(body, cte), params.get('charset') || 'utf-8');
  } else if (type === 'text/html' && !acc.html) {
    acc.html = decodeCharset(decodeTransfer(body, cte), params.get('charset') || 'utf-8');
  } else if (!type.startsWith('text/') && !type.startsWith('multipart/')) {
    if (!includeAttachments) return;
    const data = decodeTransfer(body, cte);
    acc.attachments.push({
      filename: filename || `part-${acc.attachments.length + 1}`,
      contentType: type,
      size: data.length,
      index: acc.attachments.length,
      data
    });
  }
}

function parseMail(raw: Buffer, includeAttachments = true): ParsedMail {
  const acc: ParsedMail = { headers: [], text: '', html: '', attachments: [] };
  parseEntity(raw.toString('latin1'), acc, 0, includeAttachments);
  return acc;
}

function codePoint(value: number): string {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > 0x10ffff ||
    (value >= 0xd800 && value <= 0xdfff)
  ) {
    return '\uFFFD';
  }
  return String.fromCodePoint(value);
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => codePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => codePoint(parseInt(code, 16)));
}

function stripHtml(html: string): string {
  return decodeEntities(
    html
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<head[\s\S]*?<\/head>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
}

export function sanitizeHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*("|')\s*(?:javascript|vbscript|data:text\/html):[^"']*\2/gi, '$1="#"');
}

function makeSnippet(parsed: ParsedMail): string {
  const source = parsed.text || (parsed.html ? stripHtml(parsed.html) : '');
  return source.replace(/\s+/g, ' ').trim().slice(0, 160);
}

function summarize(
  id: string,
  rawLength: number,
  parsed: ParsedMail,
  unread: boolean,
  fallbackTime: number
): MailSummary {
  const headers = parsed.headers;
  let dateMs = Date.parse(getHeader(headers, 'date'));
  if (Number.isNaN(dateMs)) dateMs = fallbackTime;
  return {
    id,
    from: decodeWords(getHeader(headers, 'from') || '(unknown sender)').replace(/\s+/g, ' ').trim(),
    to: decodeWords(getHeader(headers, 'to') || '').replace(/\s+/g, ' ').trim(),
    subject: decodeWords(getHeader(headers, 'subject') || '(no subject)').replace(/\s+/g, ' ').trim(),
    date: new Date(dateMs).toISOString(),
    snippet: makeSnippet(parsed),
    unread,
    size: rawLength
  };
}

// ---------------------------------------------------------------------------
// Maildir access
// ---------------------------------------------------------------------------

async function listFileNames(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

interface LocatedFile {
  dir: string;
  name: string;
  base: string;
  filePath: string;
  inNew: boolean;
}

async function locate(local: string, folder: MailFolder, id: string): Promise<LocatedFile | null> {
  if (!isValidId(id)) return null;
  const dir = boxDir(local, folder);
  for (const sub of ['new', 'cur'] as const) {
    const names = await listFileNames(path.join(dir, sub));
    const name = names.find((n) => baseName(n) === id);
    if (name) {
      return {
        dir,
        name,
        base: id,
        filePath: path.join(dir, sub, name),
        inNew: sub === 'new'
      };
    }
  }
  return null;
}

async function markSeen(file: LocatedFile): Promise<void> {
  if (!file.inNew && flagsOf(file.name).includes('S')) return;
  const flags = Array.from(new Set((flagsOf(file.name) + 'S').split(''))).sort().join('');
  const target = path.join(file.dir, 'cur', `${file.base}:2,${flags}`);
  try {
    await fs.rename(file.filePath, target);
  } catch {
    // Leave the message where it is if the rename fails.
  }
}

export async function listMessages(local: string, folder: MailFolder): Promise<MailSummary[]> {
  const dir = boxDir(local, folder);
  const files: { name: string; inNew: boolean; filePath: string }[] = [];
  for (const name of await listFileNames(path.join(dir, 'new'))) {
    files.push({ name, inNew: true, filePath: path.join(dir, 'new', name) });
  }
  for (const name of await listFileNames(path.join(dir, 'cur'))) {
    files.push({ name, inNew: false, filePath: path.join(dir, 'cur', name) });
  }

  const seenBases = new Set<string>();
  const messages: MailSummary[] = [];

  await Promise.all(
    files.map(async (file) => {
      const base = baseName(file.name);
      if (seenBases.has(base)) return;
      seenBases.add(base);
      try {
        const [raw, stat] = await Promise.all([fs.readFile(file.filePath), fs.stat(file.filePath)]);
        const parsed = parseMail(raw, false);
        const unread = file.inNew || !flagsOf(file.name).includes('S');
        messages.push(summarize(base, raw.length, parsed, unread, stat.mtimeMs));
      } catch {
        // Skip files that disappear or cannot be read.
      }
    })
  );

  messages.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return messages.slice(0, 300);
}

export async function getMessage(
  local: string,
  folder: MailFolder,
  id: string
): Promise<MailMessage | null> {
  const file = await locate(local, folder, id);
  if (!file) return null;
  const [raw, stat] = await Promise.all([fs.readFile(file.filePath), fs.stat(file.filePath)]);
  const parsed = parseMail(raw);
  await markSeen(file);
  const summary = summarize(id, raw.length, parsed, false, stat.mtimeMs);
  return {
    ...summary,
    folder,
    cc: decodeWords(getHeader(parsed.headers, 'cc') || '').replace(/\s+/g, ' ').trim(),
    messageId: getHeader(parsed.headers, 'message-id') || '',
    textBody: parsed.text,
    htmlBody: parsed.html ? sanitizeHtml(parsed.html) : '',
    attachments: parsed.attachments.map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
      index: a.index
    }))
  };
}

export async function deleteMessage(local: string, folder: MailFolder, id: string): Promise<boolean> {
  const file = await locate(local, folder, id);
  if (!file) return false;
  try {
    await fs.unlink(file.filePath);
    return true;
  } catch {
    return false;
  }
}

type MoveResult = 'moved' | 'missing' | 'error';

// Move a message between .Junk and the inbox. Cur/new state and Maildir flags
// (for example S read and F flagged) are kept.
async function moveMessage(
  local: string,
  id: string,
  from: 'inbox' | 'junk',
  to: 'inbox' | 'junk'
): Promise<MoveResult> {
  const file = await locate(local, from, id);
  if (!file) return 'missing';
  const destDir = boxDir(local, to);
  const sub = file.inNew ? 'new' : 'cur';
  const destSubDir = path.join(destDir, sub);
  try {
    await fs.mkdir(destSubDir, { recursive: true });
    const flags = flagsOf(file.name);
    const suffix = file.inNew ? '' : `:2,${flags}`;
    let name = file.inNew ? file.name : `${file.base}${suffix}`;
    let target = path.join(destSubDir, name);
    try {
      await fs.access(target);
      // Do not overwrite an existing message in the target folder.
      name = `${Date.now()}.${process.pid}.${randomBytes(4).toString('hex')}.${HOSTNAME}${suffix}`;
      target = path.join(destSubDir, name);
    } catch {
      // Target name is free.
    }
    await fs.rename(file.filePath, target);
    return 'moved';
  } catch (err) {
    console.error(`[mail] move from ${from} to ${to} failed:`, err);
    return 'error';
  }
}

export function moveMessageToInbox(local: string, id: string): Promise<MoveResult> {
  return moveMessage(local, id, 'junk', 'inbox');
}

export function moveMessageToJunk(local: string, id: string): Promise<MoveResult> {
  return moveMessage(local, id, 'inbox', 'junk');
}

export async function readMessageRaw(
  local: string,
  folder: MailFolder,
  id: string
): Promise<Buffer | null> {
  const file = await locate(local, folder, id);
  if (!file) return null;
  try {
    return await fs.readFile(file.filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function getAttachment(
  local: string,
  folder: MailFolder,
  id: string,
  index: number
): Promise<ParsedAttachment | null> {
  const file = await locate(local, folder, id);
  if (!file) return null;
  const raw = await fs.readFile(file.filePath);
  const parsed = parseMail(raw);
  return parsed.attachments.find((a) => a.index === index) ?? null;
}

export async function saveToSent(local: string, rawMessage: string): Promise<void> {
  const dir = boxDir(local, 'sent');
  const tmpDir = path.join(dir, 'tmp');
  const curDir = path.join(dir, 'cur');
  await fs.mkdir(tmpDir, { recursive: true });
  await fs.mkdir(curDir, { recursive: true });
  const unique = `${Date.now()}.${process.pid}.${randomBytes(4).toString('hex')}.${HOSTNAME}`;
  const tmpPath = path.join(tmpDir, unique);
  await fs.writeFile(tmpPath, rawMessage, 'utf8');
  await fs.rename(tmpPath, path.join(curDir, `${unique}:2,S`));
}

export async function getStorageInfo(): Promise<StorageInfo> {
  const configured = storageTotalBytes();
  const threshold = storageLowSpacePercent();
  try {
    const stats = await fs.statfs(maildirRoot());
    const total = Number(stats.blocks) * Number(stats.bsize) || configured;
    const free = Math.max(0, Number(stats.bavail) * Number(stats.bsize));
    const used = Math.max(0, total - free);
    const percent = Math.min(100, Math.round((used / Math.max(1, total)) * 1000) / 10);
    const lowSpace = total > 0 && free * 100 <= total * threshold;
    return { used, total, free, percent, lowSpace };
  } catch {
    return { used: 0, total: configured, free: configured, percent: 0, lowSpace: false };
  }
}
