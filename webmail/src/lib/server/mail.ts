import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import {
  isValidLocalPart,
  mailConcurrency,
  maildirRoot,
  maxAttachmentBytes,
  maxMessageBytes,
  maxMimeParts,
  storageLowSpacePercent,
  storageTotalBytes
} from './config';
import { sanitizeHtml } from '#lib/sanitizeHtml.mjs';
import type {
  MailAttachment,
  MailboxPage,
  MailFolder,
  MailMessage,
  MailSummary,
  StorageInfo
} from '#lib/types';

export { sanitizeHtml };

const HOSTNAME = os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'nanomail';
const EMPTY_BUFFER = Buffer.alloc(0);
const LIST_LIMIT = 300;
const LIST_CACHE_TTL_MS = 5_000;
const LIST_CACHE_MAX_ENTRIES = 64;
const HEADER_CHUNK_SIZE = 256;
const MEDIA_TYPE_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/i;

type FileHandle = Awaited<ReturnType<typeof fs.open>>;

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

export type MailLimitCode = 'message_too_large' | 'too_many_parts' | 'attachment_too_large';

export class MailLimitError extends Error {
  readonly code: MailLimitCode;

  constructor(code: MailLimitCode, message: string) {
    super(message);
    this.name = 'MailLimitError';
    this.code = code;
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

async function withMailReadSlot<T>(fn: () => Promise<T>): Promise<T> {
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

function messageTooLarge(limit: number): MailLimitError {
  return new MailLimitError('message_too_large', `Message is larger than the ${limit} byte limit`);
}

function attachmentTooLarge(limit: number): MailLimitError {
  return new MailLimitError(
    'attachment_too_large',
    `Attachment is larger than the ${limit} byte limit`
  );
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
  const out: RawHeader[] = [];
  let start = 0;
  while (start <= block.length) {
    let end = block.indexOf('\n', start);
    if (end === -1) end = block.length;
    let contentEnd = end;
    if (contentEnd > start && block.charCodeAt(contentEnd - 1) === 13) contentEnd -= 1;
    const line = block.slice(start, contentEnd);
    if (/^[ \t]/.test(line) && out.length > 0) {
      out[out.length - 1].value += ' ' + line.trim();
    } else {
      const colon = line.indexOf(':');
      if (colon > 0) {
        out.push({
          name: line.slice(0, colon).trim().toLowerCase(),
          value: line.slice(colon + 1).trim()
        });
      }
    }
    if (end === block.length) break;
    start = end + 1;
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

function safeContentType(type: string): string {
  return MEDIA_TYPE_RE.test(type) ? type : 'application/octet-stream';
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  return code - 87;
}

function transferLength(body: string, encoding: string): number {
  const enc = encoding.trim().toLowerCase();
  if (enc === 'base64') {
    let chars = 0;
    for (let i = 0; i < body.length; i += 1) {
      const code = body.charCodeAt(i);
      if (code === 61) break;
      if (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 43 ||
        code === 47
      ) {
        chars += 1;
      }
    }
    return Math.floor((chars * 3) / 4);
  }
  if (enc === 'quoted-printable') {
    let bytes = 0;
    for (let i = 0; i < body.length; i += 1) {
      const code = body.charCodeAt(i);
      if (code === 61) {
        const next = body.charCodeAt(i + 1);
        if (next === 13 && body.charCodeAt(i + 2) === 10) {
          i += 2;
          continue;
        }
        if (next === 10) {
          i += 1;
          continue;
        }
        if (isHexDigit(next) && isHexDigit(body.charCodeAt(i + 2))) {
          bytes += 1;
          i += 2;
          continue;
        }
      }
      bytes += 1;
    }
    return bytes;
  }
  return body.length;
}

function qpToBuffer(
  input: string,
  limit?: { maxBytes: number; tooLarge: () => MailLimitError }
): Buffer {
  const expected = transferLength(input, 'quoted-printable');
  if (limit && expected > limit.maxBytes) throw limit.tooLarge();
  const bytes = Buffer.from(input, 'latin1');
  const out = Buffer.allocUnsafe(expected);
  let offset = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === 61) {
      const next = bytes[i + 1] ?? 0;
      const after = bytes[i + 2] ?? 0;
      if (next === 13 && after === 10) {
        i += 2;
        continue;
      }
      if (next === 10) {
        i += 1;
        continue;
      }
      if (isHexDigit(next) && isHexDigit(after)) {
        out[offset] = hexValue(next) * 16 + hexValue(after);
        offset += 1;
        i += 2;
        continue;
      }
    }
    out[offset] = b;
    offset += 1;
  }
  return offset === expected ? out : out.subarray(0, offset);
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

function decodeTransfer(
  body: string,
  encoding: string,
  maxBytes: number,
  tooLarge: () => MailLimitError
): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (enc === 'base64') {
    if (transferLength(body, enc) > maxBytes) throw tooLarge();
    const clean = body.replace(/[^A-Za-z0-9+/=]/g, '');
    const data = Buffer.from(clean, 'base64');
    if (data.length > maxBytes) throw tooLarge();
    return data;
  }
  if (enc === 'quoted-printable') return qpToBuffer(body, { maxBytes, tooLarge });
  if (body.length > maxBytes) throw tooLarge();
  return Buffer.from(body, 'latin1');
}

function normalizeNewlines(text: string): string {
  if (!text.includes('\n')) return text;
  let last = 0;
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10 && (i === 0 || text.charCodeAt(i - 1) !== 13)) {
      out += text.slice(last, i) + '\r\n';
      last = i + 1;
    }
  }
  return last === 0 ? text : out + text.slice(last);
}

type BoundaryKind = 'part' | 'close' | null;

function boundaryKindAt(line: string, delimiter: string): BoundaryKind {
  if (!line.startsWith(delimiter)) return null;
  const rest = line.slice(delimiter.length);
  if (rest.startsWith('--')) {
    return /^[ \t]*$/.test(rest.slice(2)) ? 'close' : null;
  }
  return /^[ \t]*$/.test(rest) ? 'part' : null;
}

function* splitMultipart(body: string, boundary: string): Generator<string> {
  const delimiter = '--' + boundary;
  let lineStart = 0;
  let partStart = -1;
  let partEnd = -1;
  while (lineStart <= body.length) {
    const lineEnd = body.indexOf('\n', lineStart);
    const nextStart = lineEnd === -1 ? body.length + 1 : lineEnd + 1;
    let contentEnd = lineEnd === -1 ? body.length : lineEnd;
    if (contentEnd > lineStart && body.charCodeAt(contentEnd - 1) === 13) contentEnd -= 1;
    const kind = boundaryKindAt(body.slice(lineStart, contentEnd), delimiter);
    if (kind) {
      if (partStart !== -1) yield normalizeNewlines(body.slice(partStart, partEnd));
      if (kind === 'close') return;
      partStart = nextStart;
      partEnd = nextStart;
    } else if (partStart !== -1) {
      partEnd = contentEnd;
    }
    if (lineEnd === -1) break;
    lineStart = nextStart;
  }
  if (partStart !== -1) yield normalizeNewlines(body.slice(partStart, partEnd));
}

type ParseMode = 'summary' | 'metadata' | 'attachment';

interface ParseState {
  mode: ParseMode;
  attachmentIndex: number;
  maxParts: number;
  maxAttachmentBytes: number;
  maxMessageBytes: number;
  parts: number;
}

function addAttachment(
  filename: string,
  contentType: string,
  body: string,
  cte: string,
  acc: ParsedMail,
  state: ParseState
): void {
  const index = acc.attachments.length;
  if (state.mode === 'attachment' && state.attachmentIndex === index) {
    const data = decodeTransfer(body, cte, state.maxAttachmentBytes, () =>
      attachmentTooLarge(state.maxAttachmentBytes)
    );
    acc.attachments.push({ filename, contentType, size: data.length, index, data });
    return;
  }
  acc.attachments.push({
    filename,
    contentType,
    size: transferLength(body, cte),
    index,
    data: EMPTY_BUFFER
  });
}

function parseEntity(raw: string, acc: ParsedMail, depth: number, state: ParseState): void {
  const { headers, body } = splitHeaders(raw);
  if (depth === 0) acc.headers = headers;

  const contentType = getHeader(headers, 'content-type') || 'text/plain; charset=utf-8';
  const rawType = contentType.split(';')[0].trim().toLowerCase();
  const type = rawType ? safeContentType(rawType) : 'text/plain';
  const params = parseParams(contentType);
  const disposition = getHeader(headers, 'content-disposition') || '';
  const dispType = disposition.split(';')[0].trim().toLowerCase();
  const dispParams = parseParams(disposition);
  const cte = getHeader(headers, 'content-transfer-encoding') || '7bit';
  const filename = decodeWords(dispParams.get('filename') || params.get('name') || '');

  if (type.startsWith('multipart/') && params.get('boundary') && depth < 8) {
    for (const part of splitMultipart(body, params.get('boundary') as string)) {
      state.parts += 1;
      if (state.parts > state.maxParts) {
        throw new MailLimitError(
          'too_many_parts',
          `Message has more than ${state.maxParts} MIME parts`
        );
      }
      parseEntity(part, acc, depth + 1, state);
    }
    return;
  }

  if (dispType === 'attachment' || filename) {
    if (state.mode === 'summary') return;
    addAttachment(
      filename || `attachment-${acc.attachments.length + 1}`,
      type,
      body,
      cte,
      acc,
      state
    );
    return;
  }

  if (type === 'text/plain' && !acc.text) {
    if (state.mode === 'attachment') return;
    acc.text = decodeCharset(
      decodeTransfer(body, cte, state.maxMessageBytes, () =>
        messageTooLarge(state.maxMessageBytes)
      ),
      params.get('charset') || 'utf-8'
    );
  } else if (type === 'text/html' && !acc.html) {
    if (state.mode === 'attachment') return;
    acc.html = decodeCharset(
      decodeTransfer(body, cte, state.maxMessageBytes, () =>
        messageTooLarge(state.maxMessageBytes)
      ),
      params.get('charset') || 'utf-8'
    );
  } else if (!type.startsWith('text/') && !type.startsWith('multipart/')) {
    if (state.mode === 'summary') return;
    addAttachment(
      filename || `part-${acc.attachments.length + 1}`,
      type,
      body,
      cte,
      acc,
      state
    );
  }
}

function parseMail(raw: Buffer, mode: ParseMode, attachmentIndex = -1): ParsedMail {
  const limit = maxMessageBytes();
  if (raw.length > limit) throw messageTooLarge(limit);
  const acc: ParsedMail = { headers: [], text: '', html: '', attachments: [] };
  const state: ParseState = {
    mode,
    attachmentIndex,
    maxParts: maxMimeParts(),
    maxAttachmentBytes: maxAttachmentBytes(),
    maxMessageBytes: limit,
    parts: 0
  };
  parseEntity(raw.toString('latin1'), acc, 0, state);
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

function isMissingFileError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

async function listFileNames(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name);
  } catch (err) {
    if (isMissingFileError(err)) return [];
    throw err;
  }
}

interface ListedFile {
  name: string;
  filePath: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

async function listFilesWithMtime(dir: string): Promise<ListedFile[]> {
  const names = await listFileNames(dir);
  const files = await Promise.all(
    names.map(async (name) => {
      const filePath = path.join(dir, name);
      try {
        const stat = await fs.stat(filePath);
        return { name, filePath, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size };
      } catch (err) {
        if (isMissingFileError(err)) return null;
        throw err;
      }
    })
  );
  return files.filter((file): file is ListedFile => file !== null);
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

async function readMessageFile(filePath: string) {
  const limit = maxMessageBytes();
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size > limit) throw messageTooLarge(limit);
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset === buffer.length) {
      const extra = Buffer.allocUnsafe(1);
      const { bytesRead } = await handle.read(extra, 0, 1, offset);
      if (bytesRead > 0) throw messageTooLarge(limit);
    }
    return { raw: offset === buffer.length ? buffer : buffer.subarray(0, offset), stat };
  } finally {
    await handle.close();
  }
}

async function readHeaderBlock(handle: FileHandle, size: number): Promise<Buffer> {
  let header = EMPTY_BUFFER;
  let offset = 0;
  while (offset < size) {
    const chunk = Buffer.allocUnsafe(Math.min(HEADER_CHUNK_SIZE, size - offset));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
    const part = chunk.subarray(0, bytesRead);
    header = header.length === 0 ? part : Buffer.concat([header, part]);
    if (header.indexOf('\r\n\r\n') !== -1 || header.indexOf('\n\n') !== -1) break;
  }
  return header;
}

function isMultipartHeader(header: Buffer): boolean {
  const { headers } = splitHeaders(header.toString('latin1'));
  const contentType = getHeader(headers, 'content-type') || 'text/plain; charset=utf-8';
  const rawType = contentType.split(';')[0].trim().toLowerCase();
  const type = rawType ? safeContentType(rawType) : 'text/plain';
  return type.startsWith('multipart/') && Boolean(parseParams(contentType).get('boundary'));
}

// Single-part messages can be checked from their headers without reading the
// body. Multipart messages need their full structure checked for part limits.
async function validateMessageCopy(filePath: string): Promise<boolean> {
  const limit = maxMessageBytes();
  const handle = await fs.open(filePath, 'r');
  let multipart = false;
  try {
    const stat = await handle.stat();
    if (stat.size > limit) return false;
    const header = await readHeaderBlock(handle, stat.size);
    multipart = isMultipartHeader(header);
  } finally {
    await handle.close();
  }
  if (!multipart) return true;
  try {
    const { raw } = await readMessageFile(filePath);
    parseMail(raw, 'summary');
    return true;
  } catch {
    return false;
  }
}

interface MessageCopy {
  name: string;
  inNew: boolean;
  filePath: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

interface MessageGroup {
  base: string;
  copies: MessageCopy[];
  newestMtime: number;
}

interface IndexedMessageGroup extends MessageGroup {
  signature: string;
}

interface GroupUnreadOverride {
  signature: string;
  unread: boolean;
}

interface MailboxIndex {
  expiresAt: number;
  fingerprint: string;
  validationKey: string;
  groups: IndexedMessageGroup[];
  invalid: Map<string, string>;
  unreadOverrides: Map<string, GroupUnreadOverride>;
}

const mailboxIndexCache = new Map<string, MailboxIndex>();

export function parsePageParam(value: string | null): number {
  if (!value || !/^[1-9]\d*$/.test(value)) return 1;
  const page = Number(value);
  return Number.isSafeInteger(page) ? page : 1;
}

function isUnreadCopy(file: MessageCopy): boolean {
  return file.inNew || !flagsOf(file.name).includes('S');
}

async function directoryFingerprint(dir: string): Promise<string> {
  try {
    const stat = await fs.stat(dir, { bigint: true });
    return `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (err) {
    if (isMissingFileError(err)) return 'missing';
    throw err;
  }
}

async function mailboxFingerprint(dir: string): Promise<string> {
  const [newDir, curDir] = await Promise.all([
    directoryFingerprint(path.join(dir, 'new')),
    directoryFingerprint(path.join(dir, 'cur'))
  ]);
  return `${newDir}|${curDir}`;
}

function groupSignature(group: MessageGroup): string {
  return group.copies
    .map((file) => `${file.name}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`)
    .sort()
    .join('|');
}

async function validateMailboxGroups(
  groups: IndexedMessageGroup[],
  invalid: Map<string, string>,
  unreadOverrides: Map<string, GroupUnreadOverride>,
  maxBytes: number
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
      let unread: boolean | null = null;
      for (const copy of eligible) {
        try {
          const valid = await withMailReadSlot(() => validateMessageCopy(copy.filePath));
          if (valid) {
            unread = isUnreadCopy(copy);
            break;
          }
        } catch {
          // Try another copy with the same base name.
        }
      }
      if (unread === null) {
        invalid.set(group.base, group.signature);
        unreadOverrides.delete(group.base);
      } else {
        invalid.delete(group.base);
        unreadOverrides.set(group.base, { signature: group.signature, unread });
      }
    }
  });
  await Promise.all(workers);
}

async function readMailboxIndex(
  dir: string,
  fingerprint: string,
  validationKey: string,
  previous: MailboxIndex | undefined
): Promise<MailboxIndex> {
  const files: MessageCopy[] = [];
  for (const file of await listFilesWithMtime(path.join(dir, 'new'))) {
    files.push({
      name: file.name,
      inNew: true,
      filePath: file.filePath,
      mtimeMs: file.mtimeMs,
      ctimeMs: file.ctimeMs,
      size: file.size
    });
  }
  for (const file of await listFilesWithMtime(path.join(dir, 'cur'))) {
    files.push({
      name: file.name,
      inNew: false,
      filePath: file.filePath,
      mtimeMs: file.mtimeMs,
      ctimeMs: file.ctimeMs,
      size: file.size
    });
  }

  const groups = new Map<string, MessageGroup>();
  for (const file of files) {
    const base = baseName(file.name);
    const group = groups.get(base);
    if (group) {
      group.copies.push(file);
      if (file.mtimeMs > group.newestMtime) group.newestMtime = file.mtimeMs;
    } else {
      groups.set(base, { base, copies: [file], newestMtime: file.mtimeMs });
    }
  }
  const sortedGroups: IndexedMessageGroup[] = [...groups.values()]
    .map((group) => ({ ...group, signature: groupSignature(group) }))
    .sort((a, b) => b.newestMtime - a.newestMtime || b.base.localeCompare(a.base));
  const invalid = new Map<string, string>();
  const unreadOverrides = new Map<string, GroupUnreadOverride>();
  if (previous && previous.validationKey === validationKey) {
    for (const group of sortedGroups) {
      if (previous.invalid.get(group.base) === group.signature) {
        invalid.set(group.base, group.signature);
      }
      const override = previous.unreadOverrides.get(group.base);
      if (override?.signature === group.signature) {
        unreadOverrides.set(group.base, override);
      }
    }
  }
  const pending = sortedGroups.filter((group) => {
    if (invalid.get(group.base) === group.signature) return false;
    return unreadOverrides.get(group.base)?.signature !== group.signature;
  });
  await validateMailboxGroups(pending, invalid, unreadOverrides, maxMessageBytes());
  return {
    fingerprint,
    validationKey,
    expiresAt: Date.now() + LIST_CACHE_TTL_MS,
    groups: sortedGroups,
    invalid,
    unreadOverrides
  };
}

function storeMailboxIndex(dir: string, entry: MailboxIndex): void {
  const now = Date.now();
  for (const [key, cached] of mailboxIndexCache) {
    if (cached.expiresAt <= now) mailboxIndexCache.delete(key);
  }
  mailboxIndexCache.delete(dir);
  while (mailboxIndexCache.size >= LIST_CACHE_MAX_ENTRIES) {
    const oldest = mailboxIndexCache.keys().next().value;
    if (oldest === undefined) break;
    mailboxIndexCache.delete(oldest);
  }
  mailboxIndexCache.set(dir, entry);
}

async function getMailboxIndex(dir: string): Promise<MailboxIndex> {
  const fingerprint = await mailboxFingerprint(dir);
  const validationKey = `${maxMessageBytes()}:${maxMimeParts()}`;
  const now = Date.now();
  const cached = mailboxIndexCache.get(dir);
  if (
    cached &&
    cached.expiresAt > now &&
    cached.fingerprint === fingerprint &&
    cached.validationKey === validationKey
  ) {
    return cached;
  }
  if (cached) mailboxIndexCache.delete(dir);
  const entry = await readMailboxIndex(dir, fingerprint, validationKey, cached);
  storeMailboxIndex(dir, entry);
  return entry;
}

export async function listMailboxPage(
  local: string,
  folder: MailFolder,
  requestedPage = 1
): Promise<MailboxPage> {
  const dir = boxDir(local, folder);
  const index = await getMailboxIndex(dir);
  const maxBytes = maxMessageBytes();
  const sortedGroups = index.groups.filter(
    (group) =>
      group.copies.some((copy) => copy.size <= maxBytes) &&
      index.invalid.get(group.base) !== group.signature
  );
  const knownTotal = sortedGroups.length;
  const knownTotalPages = Math.max(1, Math.ceil(knownTotal / LIST_LIMIT));
  const page = Math.min(
    Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1,
    knownTotalPages
  );
  let next = (page - 1) * LIST_LIMIT;

  const messages: MailSummary[] = [];
  const skippedBases = new Set<string>();

  async function readBatch(batch: IndexedMessageGroup[]): Promise<void> {
    let batchNext = 0;
    const workerCount = Math.min(batch.length, mailConcurrency());
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const batchIndex = batchNext;
        batchNext += 1;
        if (batchIndex >= batch.length) return;
        const candidate = batch[batchIndex];
        if (!candidate) return;
        let summary: MailSummary | null = null;
        for (const file of candidate.copies) {
          try {
            summary = await withMailReadSlot(async () => {
              const { raw, stat } = await readMessageFile(file.filePath);
              const parsed = parseMail(raw, 'summary');
              const unread = isUnreadCopy(file);
              return summarize(candidate.base, raw.length, parsed, unread, stat.mtimeMs);
            });
            break;
          } catch {
            // Try another copy with the same base name.
          }
        }
        if (!summary) {
          skippedBases.add(candidate.base);
          index.invalid.set(candidate.base, candidate.signature);
          index.unreadOverrides.delete(candidate.base);
          continue;
        }
        messages.push(summary);
        index.invalid.delete(candidate.base);
        index.unreadOverrides.set(candidate.base, {
          signature: candidate.signature,
          unread: summary.unread
        });
      }
    });
    await Promise.all(workers);
  }

  // Read only the candidates needed to fill this page. If a file group has no
  // readable copy, continue to older candidates so skipped files do not leave
  // holes in pages or block access to older mail.
  while (messages.length < LIST_LIMIT && next < sortedGroups.length) {
    const batch = sortedGroups.slice(next, next + LIST_LIMIT - messages.length);
    next += batch.length;
    await readBatch(batch);
  }

  const total = Math.max(0, knownTotal - skippedBases.size);
  const totalPages = Math.max(1, Math.ceil(total / LIST_LIMIT));
  let totalUnread = 0;
  for (const group of sortedGroups) {
    if (skippedBases.has(group.base) || index.invalid.get(group.base) === group.signature) {
      continue;
    }
    const override = index.unreadOverrides.get(group.base);
    if (override?.signature === group.signature) {
      if (override.unread) totalUnread += 1;
    } else if (group.copies.some((copy) => copy.size <= maxBytes && isUnreadCopy(copy))) {
      totalUnread += 1;
    }
  }

  messages.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return {
    messages,
    total,
    unread: totalUnread,
    page,
    pageSize: LIST_LIMIT,
    totalPages
  };
}

export async function listMessages(local: string, folder: MailFolder): Promise<MailSummary[]> {
  return (await listMailboxPage(local, folder, 1)).messages;
}

export async function getMessage(
  local: string,
  folder: MailFolder,
  id: string
): Promise<MailMessage | null> {
  const file = await locate(local, folder, id);
  if (!file) return null;
  const loaded = await withMailReadSlot(async () => {
    const { raw, stat } = await readMessageFile(file.filePath);
    const parsed = parseMail(raw, 'metadata');
    return { raw, stat, parsed };
  }).catch((err) => {
    if (isMissingFileError(err)) return null;
    throw err;
  });
  if (!loaded) return null;
  const { raw, stat, parsed } = loaded;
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
    return await withMailReadSlot(async () => (await readMessageFile(file.filePath)).raw);
  } catch (err) {
    if (isMissingFileError(err)) return null;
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
  try {
    return await withMailReadSlot(async () => {
      const { raw } = await readMessageFile(file.filePath);
      const parsed = parseMail(raw, 'attachment', index);
      return parsed.attachments.find((a) => a.index === index) ?? null;
    });
  } catch (err) {
    if (isMissingFileError(err)) return null;
    throw err;
  }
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
