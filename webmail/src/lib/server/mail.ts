import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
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
const LIST_CACHE_MAX_ENTRIES = 64;
const SUMMARY_CACHE_MAX_ENTRIES = 4096;
const VALIDATION_CACHE_VERSION = 2;
const PARSER_REVISION = 1;
const VALIDATION_CACHE_DIR = '.nanomail-cache';
const HEADER_CHUNK_SIZE = 256;
const MIME_HEADER_LIMIT = 32 * 1024;
const MIME_LINE_LIMIT = 32 * 1024;
const MULTIPART_CHUNK_SIZE = 8 * 1024;
const TRANSIENT_READ_ATTEMPTS = 3;
const TRANSIENT_READ_RETRY_MS = 10;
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

interface HeaderSeparator {
  index: number;
  end: number;
}

function headerSeparator(raw: string): HeaderSeparator | null {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    return { index: crlf, end: crlf + 4 };
  }
  if (lf !== -1) return { index: lf, end: lf + 2 };
  return null;
}

function splitHeaders(raw: string): { headers: RawHeader[]; body: string } {
  const separator = headerSeparator(raw);
  if (!separator) return { headers: parseHeaderBlock(raw), body: '' };
  return {
    headers: parseHeaderBlock(raw.slice(0, separator.index)),
    body: raw.slice(separator.end)
  };
}

function splitParams(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (escaped) {
      escaped = false;
    } else if (char === '\\' && quoted) {
      escaped = true;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === ';' && !quoted) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function parseParams(headerValue: string): Map<string, string> {
  const params = new Map<string, string>();
  const parts = splitParams(headerValue);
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

interface MimePartNode {
  headers: RawHeader[];
  body: string;
  children: MimePartNode[] | null;
}

interface ContentTypeInfo {
  type: string;
  params: Map<string, string>;
}

function contentTypeInfo(headers: RawHeader[]): ContentTypeInfo {
  const contentType = getHeader(headers, 'content-type') || 'text/plain; charset=utf-8';
  const rawType = contentType.split(';')[0].trim().toLowerCase();
  const type = rawType ? safeContentType(rawType) : 'text/plain';
  return { type, params: parseParams(contentType) };
}

function multipartBoundaryFromHeaders(headers: RawHeader[]): string | null {
  const { type, params } = contentTypeInfo(headers);
  if (!type.startsWith('multipart/')) return null;
  return params.get('boundary') || null;
}

type ParseMode = 'summary' | 'metadata' | 'attachment';

interface ParseState {
  mode: ParseMode;
  attachmentIndex: number;
  maxParts: number;
  maxAttachmentBytes: number;
  maxMessageBytes: number;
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

function parseLeafEntity(
  headers: RawHeader[],
  body: string,
  acc: ParsedMail,
  state: ParseState
): void {
  const { type, params } = contentTypeInfo(headers);
  const disposition = getHeader(headers, 'content-disposition') || '';
  const dispType = disposition.split(';')[0].trim().toLowerCase();
  const dispParams = parseParams(disposition);
  const cte = getHeader(headers, 'content-transfer-encoding') || '7bit';
  const filename = decodeWords(dispParams.get('filename') || params.get('name') || '');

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

function parseMimeNode(node: MimePartNode, acc: ParsedMail, state: ParseState): void {
  if (node.children !== null) {
    for (const child of node.children) parseMimeNode(child, acc, state);
    return;
  }
  parseLeafEntity(node.headers, node.body, acc, state);
}

function headerBlockTooLarge(): MailLimitError {
  return new MailLimitError(
    'message_too_large',
    `Message header block is larger than the ${MIME_HEADER_LIMIT} byte limit`
  );
}

function lineTooLong(): MailLimitError {
  return new MailLimitError(
    'message_too_large',
    `Message line is longer than the ${MIME_LINE_LIMIT} byte limit`
  );
}

function readMimeTree(body: string, boundary: string, maxParts: number): MimePartNode[] {
  const reader = new MimePartReader(boundary, maxParts, true);
  let status = reader.feedText(body);
  if (status === 'continue') status = reader.end();
  if (status === 'exceeded') throw reader.toError();
  return reader.parts;
}

function parseMail(raw: Buffer, mode: ParseMode, attachmentIndex = -1): ParsedMail {
  const limit = maxMessageBytes();
  if (raw.length > limit) throw messageTooLarge(limit);
  const text = raw.toString('latin1');
  const separator = headerSeparator(text);
  if (
    (separator && separator.end > MIME_HEADER_LIMIT) ||
    (!separator && raw.length > MIME_HEADER_LIMIT)
  ) {
    throw headerBlockTooLarge();
  }
  const { headers, body } = splitHeaders(text);
  const acc: ParsedMail = { headers, text: '', html: '', attachments: [] };
  const state: ParseState = {
    mode,
    attachmentIndex,
    maxParts: maxMimeParts(),
    maxAttachmentBytes: maxAttachmentBytes(),
    maxMessageBytes: limit
  };
  const boundary = multipartBoundaryFromHeaders(headers);
  if (boundary) {
    for (const part of readMimeTree(body, boundary, state.maxParts)) {
      parseMimeNode(part, acc, state);
    }
    return acc;
  }
  parseLeafEntity(headers, body, acc, state);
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

function messageDateMs(headers: RawHeader[], fallbackTime: number): number {
  const dateMs = Date.parse(getHeader(headers, 'date'));
  return Number.isNaN(dateMs) ? fallbackTime : dateMs;
}

function summarize(
  id: string,
  rawLength: number,
  parsed: ParsedMail,
  unread: boolean,
  fallbackTime: number
): MailSummary {
  const headers = parsed.headers;
  const dateMs = messageDateMs(headers, fallbackTime);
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

function isFileExistsError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'EEXIST';
}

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

function isTransientFileError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && TRANSIENT_FILE_ERROR_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryTransientRead<T>(fn: () => Promise<T>): Promise<T> {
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

async function listFileNames(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name);
  } catch (err) {
    if (isMissingFileError(err)) return [];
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
    // Link first so an existing file in cur is never replaced by a rename.
    await fs.link(file.filePath, target);
  } catch {
    // Leave the message where it is if the target already exists or linking fails.
    return;
  }
  try {
    await fs.unlink(file.filePath);
  } catch {
    // The linked copy is safe; leave the old name if cleanup fails.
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

async function readHeaderBlock(handle: FileHandle, size: number): Promise<Buffer | null> {
  const limit = Math.min(size, MIME_HEADER_LIMIT);
  const chunks: Buffer[] = [];
  let offset = 0;
  let found = false;
  let tail = EMPTY_BUFFER;
  while (offset < limit) {
    const chunk = Buffer.allocUnsafe(Math.min(HEADER_CHUNK_SIZE, limit - offset));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
    const part = chunk.subarray(0, bytesRead);
    chunks.push(part);
    const search = tail.length === 0 ? part : Buffer.concat([tail, part]);
    if (search.indexOf('\r\n\r\n') !== -1 || search.indexOf('\n\n') !== -1) {
      found = true;
      break;
    }
    tail = search.length > 3 ? search.subarray(search.length - 3) : search;
  }
  if (!found && size > MIME_HEADER_LIMIT) return null;
  return chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks);
}

type ScanStatus = 'continue' | 'exceeded' | 'done';
type ScanFailure = 'too_many_parts' | 'header_too_large' | 'line_too_long';

interface ScanContext {
  delimiter: string;
  depth: number;
  readingHeaders: boolean;
  headerLines: string[];
  headerBytes: number;
  children: MimePartNode[];
  current: MimePartNode | null;
  raw: string[] | null;
}

class MimePartReader {
  readonly parts: MimePartNode[];
  private contexts: ScanContext[];
  private pending = '';
  private partCount = 0;
  private failure: ScanFailure | null = null;
  private readonly maxParts: number;
  private readonly captureParts: boolean;

  constructor(boundary: string, maxParts: number, captureParts: boolean) {
    this.maxParts = maxParts;
    this.captureParts = captureParts;
    this.parts = [];
    this.contexts = [this.createContext('--' + boundary, 0, this.parts)];
  }

  feed(chunk: Buffer): ScanStatus {
    return this.feedText(chunk.toString('latin1'));
  }

  feedText(text: string): ScanStatus {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf('\n', start);
      const end = newline === -1 ? text.length : newline;
      const segment = text.slice(start, end);
      if (this.pending.length + segment.length > MIME_LINE_LIMIT) {
        return this.reject('line_too_long');
      }
      if (newline === -1) {
        this.pending += segment;
        return 'continue';
      }
      const raw = this.pending + segment;
      this.pending = '';
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      const status = this.handleLine(line, raw + '\n');
      if (status !== 'continue') return status;
      start = newline + 1;
    }
    return 'continue';
  }

  end(): ScanStatus {
    if (this.pending) {
      let line = this.pending;
      this.pending = '';
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const status = this.handleLine(line, line);
      if (status !== 'continue') return status;
    }
    for (let i = this.contexts.length - 1; i >= 0; i -= 1) {
      const context = this.contexts[i];
      if (context) this.finalizePart(context, false);
    }
    return 'continue';
  }

  toError(): MailLimitError {
    if (this.failure === 'too_many_parts') {
      return new MailLimitError(
        'too_many_parts',
        `Message has more than ${this.maxParts} MIME parts`
      );
    }
    if (this.failure === 'header_too_large') return headerBlockTooLarge();
    return lineTooLong();
  }

  private createContext(
    delimiter: string,
    depth: number,
    children: MimePartNode[]
  ): ScanContext {
    return {
      delimiter,
      depth,
      readingHeaders: false,
      headerLines: [],
      headerBytes: 0,
      children,
      current: null,
      raw: null
    };
  }

  private reject(reason: ScanFailure): ScanStatus {
    if (!this.failure) this.failure = reason;
    return 'exceeded';
  }

  private handleLine(line: string, rawLine: string): ScanStatus {
    let matchedIndex = -1;
    let kind: BoundaryKind = null;
    for (let i = 0; i < this.contexts.length; i += 1) {
      const context = this.contexts[i];
      if (!context) continue;
      const candidate = boundaryKindAt(line, context.delimiter);
      if (candidate) {
        matchedIndex = i;
        kind = candidate;
        break;
      }
    }

    if (matchedIndex !== -1 && kind) {
      for (let i = this.contexts.length - 1; i > matchedIndex; i -= 1) {
        const deeper = this.contexts[i];
        if (deeper) this.finalizePart(deeper, true);
      }
      this.contexts.length = matchedIndex + 1;
      const context = this.contexts[matchedIndex];
      if (!context) return 'continue';
      this.finalizePart(context, true);
      if (kind === 'part') {
        this.partCount += 1;
        if (this.partCount > this.maxParts) return this.reject('too_many_parts');
        this.beginPart(context);
        return 'continue';
      }
      this.contexts.pop();
      return this.contexts.length === 0 ? 'done' : 'continue';
    }

    const context = this.contexts[this.contexts.length - 1];
    if (!context) return 'continue';
    if (context.readingHeaders) {
      if (line === '') {
        this.appendRaw(context, rawLine);
        this.finishPartHeaders(context);
        return 'continue';
      }
      if (context.headerBytes + line.length + 1 > MIME_HEADER_LIMIT) {
        return this.reject('header_too_large');
      }
      context.headerLines.push(line);
      context.headerBytes += line.length + 1;
      this.appendRaw(context, rawLine);
      return 'continue';
    }
    this.appendRaw(context, rawLine);
    return 'continue';
  }

  private appendRaw(context: ScanContext, rawLine: string): void {
    if (context.raw) context.raw.push(rawLine);
  }

  private beginPart(context: ScanContext): void {
    const node: MimePartNode = {
      headers: [],
      body: '',
      children: null
    };
    context.children.push(node);
    context.current = node;
    context.readingHeaders = true;
    context.headerLines.length = 0;
    context.headerBytes = 0;
    context.raw = this.captureParts ? [] : null;
  }

  private finishPartHeaders(context: ScanContext): void {
    const headers = splitHeaders(context.headerLines.join('\n')).headers;
    if (context.current) context.current.headers = headers;
    context.readingHeaders = false;
    context.headerLines.length = 0;
    context.headerBytes = 0;
    const partDepth = context.depth + 1;
    if (partDepth >= 8 || !context.current) return;
    const boundary = multipartBoundaryFromHeaders(headers);
    if (!boundary) return;
    const children: MimePartNode[] = [];
    context.current.children = children;
    context.raw = null;
    this.contexts.push(this.createContext('--' + boundary, partDepth, children));
  }

  private finalizePart(context: ScanContext, terminatedByBoundary: boolean): void {
    const current = context.current;
    if (current && context.raw) {
      let raw = context.raw.join('');
      if (terminatedByBoundary) {
        if (raw.endsWith('\r\n')) raw = raw.slice(0, -2);
        else if (raw.endsWith('\n')) raw = raw.slice(0, -1);
      }
      const parsed = splitHeaders(normalizeNewlines(raw));
      current.headers = parsed.headers;
      current.body = parsed.body;
    }
    context.current = null;
    context.raw = null;
    context.readingHeaders = false;
    context.headerLines.length = 0;
    context.headerBytes = 0;
  }
}

async function validateMultipartBody(
  handle: FileHandle,
  boundary: string,
  initial: Buffer,
  nextOffset: number,
  size: number
): Promise<boolean> {
  const reader = new MimePartReader(boundary, maxMimeParts(), false);
  let status = reader.feed(initial);
  if (status === 'exceeded') return false;
  if (status === 'done') return true;

  let position = nextOffset;
  const buffer = Buffer.allocUnsafe(MULTIPART_CHUNK_SIZE);
  while (position < size) {
    const length = Math.min(buffer.length, size - position);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    status = reader.feed(buffer.subarray(0, bytesRead));
    if (status === 'exceeded') return false;
    if (status === 'done') return true;
  }
  return reader.end() !== 'exceeded';
}

// Single-part messages can be checked from their headers without reading the
// body. Multipart messages scan boundary lines in chunks and stop when the part
// limit is exceeded, without loading the whole message into memory.
type CopyValidation = { valid: true; dateMs: number } | { valid: false };

async function validateMessageCopy(filePath: string): Promise<CopyValidation> {
  const limit = maxMessageBytes();
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size > limit) return { valid: false };
    const header = await readHeaderBlock(handle, stat.size);
    if (!header) return { valid: false };
    const headerText = header.toString('latin1');
    const separator = headerSeparator(headerText);
    const headers = parseHeaderBlock(separator ? headerText.slice(0, separator.index) : headerText);
    const dateMs = messageDateMs(headers, stat.mtimeMs);
    const boundary = multipartBoundaryFromHeaders(headers);
    if (!boundary) return { valid: true, dateMs };
    if (!separator) return { valid: true, dateMs };
    const valid = await validateMultipartBody(
      handle,
      boundary,
      header.subarray(separator.end),
      header.length,
      stat.size
    );
    return valid ? { valid: true, dateMs } : { valid: false };
  } finally {
    await handle.close();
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
  dateMs: number;
}

interface IndexedMessageGroup extends MessageGroup {
  signature: string;
}

interface GroupUnreadOverride {
  signature: string;
  unread: boolean;
  dateMs: number;
}

interface MailboxIndex {
  fingerprint: string;
  validationKey: string;
  groups: IndexedMessageGroup[];
  invalid: Map<string, string>;
  unreadOverrides: Map<string, GroupUnreadOverride>;
}

function groupNeedsValidation(
  invalid: Map<string, string>,
  unreadOverrides: Map<string, GroupUnreadOverride>,
  group: IndexedMessageGroup
): boolean {
  if (invalid.get(group.base) === group.signature) return false;
  return unreadOverrides.get(group.base)?.signature !== group.signature;
}

const mailboxIndexCache = new Map<string, MailboxIndex>();

interface SavedValidation {
  invalid: Map<string, string>;
  unreadOverrides: Map<string, GroupUnreadOverride>;
}

interface SavedValidationEntry {
  base: string;
  signature: string;
  valid: boolean;
  unread?: boolean;
  dateMs?: number;
}

function validationCachePath(dir: string): string {
  const key = createHash('sha256').update(dir).digest('hex');
  return path.join(maildirRoot(), VALIDATION_CACHE_DIR, `validation-${key}.json`);
}

async function readSavedValidation(
  dir: string,
  validationKey: string
): Promise<SavedValidation | null> {
  try {
    const raw = await fs.readFile(validationCachePath(dir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const cache = parsed as {
      version?: unknown;
      validationKey?: unknown;
      entries?: unknown;
    };
    if (
      cache.version !== VALIDATION_CACHE_VERSION ||
      cache.validationKey !== validationKey ||
      !Array.isArray(cache.entries)
    ) {
      return null;
    }
    const invalid = new Map<string, string>();
    const unreadOverrides = new Map<string, GroupUnreadOverride>();
    for (const item of cache.entries) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as {
        base?: unknown;
        signature?: unknown;
        valid?: unknown;
        unread?: unknown;
        dateMs?: unknown;
      };
      if (
        typeof entry.base !== 'string' ||
        entry.base.length === 0 ||
        entry.base.length > 255 ||
        typeof entry.signature !== 'string' ||
        entry.signature.length === 0
      ) {
        continue;
      }
      if (entry.valid === true) {
        if (
          typeof entry.unread !== 'boolean' ||
          typeof entry.dateMs !== 'number' ||
          !Number.isFinite(entry.dateMs) ||
          !Number.isFinite(new Date(entry.dateMs).getTime())
        ) {
          continue;
        }
        unreadOverrides.set(entry.base, {
          signature: entry.signature,
          unread: entry.unread,
          dateMs: entry.dateMs
        });
      } else if (entry.valid === false) {
        invalid.set(entry.base, entry.signature);
      }
    }
    return { invalid, unreadOverrides };
  } catch {
    return null;
  }
}

async function saveMailboxValidation(dir: string, entry: MailboxIndex): Promise<void> {
  const savedEntries: SavedValidationEntry[] = [];
  for (const group of entry.groups) {
    if (entry.invalid.get(group.base) === group.signature) {
      savedEntries.push({ base: group.base, signature: group.signature, valid: false });
      continue;
    }
    const override = entry.unreadOverrides.get(group.base);
    if (override?.signature === group.signature) {
      savedEntries.push({
        base: group.base,
        signature: group.signature,
        valid: true,
        unread: override.unread,
        dateMs: override.dateMs
      });
    }
  }
  const payload = JSON.stringify({
    version: VALIDATION_CACHE_VERSION,
    validationKey: entry.validationKey,
    entries: savedEntries
  });
  const filePath = validationCachePath(dir);
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await fs.writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tempPath, filePath);
  } catch {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

interface SummaryCacheEntry {
  sourceName: string;
  sourceInNew: boolean;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  summary: MailSummary;
}

const summaryCache = new Map<string, SummaryCacheEntry>();

function summaryCacheKey(
  dir: string,
  base: string,
  signature: string,
  validationKey: string
): string {
  return [dir, base, validationKey, signature].join('\0');
}

function touchSummaryCache(key: string): SummaryCacheEntry | undefined {
  const entry = summaryCache.get(key);
  if (!entry) return undefined;
  summaryCache.delete(key);
  summaryCache.set(key, entry);
  return entry;
}

function storeSummaryCache(key: string, entry: SummaryCacheEntry): void {
  if (summaryCache.has(key)) {
    summaryCache.delete(key);
  } else if (summaryCache.size >= SUMMARY_CACHE_MAX_ENTRIES) {
    const oldest = summaryCache.keys().next().value;
    if (oldest !== undefined) summaryCache.delete(oldest);
  }
  summaryCache.set(key, entry);
}

async function readCachedSummary(
  key: string,
  candidate: IndexedMessageGroup
): Promise<MailSummary | null> {
  const entry = touchSummaryCache(key);
  if (!entry) return null;
  const source = candidate.copies.find(
    (copy) => copy.name === entry.sourceName && copy.inNew === entry.sourceInNew
  );
  if (!source || entry.summary.unread !== isUnreadCopy(source)) {
    summaryCache.delete(key);
    return null;
  }
  try {
    const stat = await retryTransientRead(() => fs.lstat(source.filePath));
    if (
      !stat.isFile() ||
      stat.dev !== entry.dev ||
      stat.ino !== entry.ino ||
      stat.size !== entry.size ||
      stat.mtimeMs !== entry.mtimeMs ||
      stat.ctimeMs !== entry.ctimeMs
    ) {
      summaryCache.delete(key);
      return null;
    }
    return { ...entry.summary };
  } catch {
    summaryCache.delete(key);
    return null;
  }
}

export const MAX_MARKER_RANGES = 8;
export const MAX_MARKER_LENGTH = 2048;

export function parsePageParam(value: string | null): number {
  if (!value || !/^[1-9]\d*$/.test(value)) return 1;
  const page = Number(value);
  return Number.isSafeInteger(page) ? page : 1;
}

export interface PagePosition {
  dateMs: number;
  base: string;
}

export interface PageRange {
  first: PagePosition;
  last: PagePosition;
}

export interface PageMarker {
  page: number;
  ranges: PageRange[];
  live?: boolean;
  boundary?: PagePosition;
}

export function compareGroupOrder(a: PagePosition, b: PagePosition): number {
  if (a.dateMs !== b.dateMs) return b.dateMs - a.dateMs;
  return a.base === b.base ? 0 : a.base < b.base ? 1 : -1;
}

export function encodePagePosition(position: PagePosition): string {
  return Buffer.from(JSON.stringify([position.dateMs, position.base]), 'utf8').toString(
    'base64url'
  );
}

function encodeMarkerRanges(page: number, ranges: PageRange[]): string {
  return Buffer.from(
    JSON.stringify([
      page,
      ranges.map((range) => [
        range.first.dateMs,
        range.first.base,
        range.last.dateMs,
        range.last.base
      ])
    ]),
    'utf8'
  ).toString('base64url');
}

export function encodePageMarker(marker: PageMarker): string {
  if (marker.live) {
    const payload: unknown[] = [marker.page, [], 1];
    if (marker.boundary) {
      payload.push([marker.boundary.dateMs, marker.boundary.base]);
    }
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  }
  const ranges = marker.ranges.slice(-MAX_MARKER_RANGES);
  for (let count = ranges.length; count > 1; count -= 1) {
    const encoded = encodeMarkerRanges(marker.page, ranges.slice(-count));
    if (encoded.length <= MAX_MARKER_LENGTH) return encoded;
  }
  return encodeMarkerRanges(marker.page, ranges.slice(-1));
}

function parseMarkerParts(value: string | null): unknown[] | null {
  if (!value || value.length > 8192) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    // Ignore a malformed marker and use the live mailbox order.
    return null;
  }
}

function parsePositionAt(parts: unknown[], offset: number): PagePosition | null {
  const dateMs = parts[offset];
  const base = parts[offset + 1];
  if (
    typeof dateMs !== 'number' ||
    !Number.isFinite(dateMs) ||
    typeof base !== 'string' ||
    base.length === 0 ||
    base.length > 512
  ) {
    return null;
  }
  return { dateMs, base };
}

export function parsePagePosition(value: string | null): PagePosition | null {
  const parts = parseMarkerParts(value);
  return parts?.length === 2 ? parsePositionAt(parts, 0) : null;
}

function parsePageRanges(parts: unknown[]): PageRange[] | null {
  if (parts.length === 0 || !parts.every(Array.isArray)) return null;
  const ranges: PageRange[] = [];
  for (const item of parts) {
    if (!Array.isArray(item) || item.length !== 4) return null;
    const first = parsePositionAt(item, 0);
    const last = parsePositionAt(item, 2);
    if (!first || !last) return null;
    ranges.push({ first, last });
  }
  return ranges;
}

export function parsePageMarker(value: string | null): PageMarker | null {
  const parts = parseMarkerParts(value);
  if (!parts) return null;
  if (
    parts.length >= 2 &&
    parts.length <= 4 &&
    typeof parts[0] === 'number' &&
    Number.isSafeInteger(parts[0]) &&
    parts[0] > 0 &&
    Array.isArray(parts[1])
  ) {
    if (parts.length >= 3) {
      if (parts[2] !== 1 || parts[1].length !== 0) return null;
      let boundary: PagePosition | undefined;
      if (parts.length === 4) {
        if (!Array.isArray(parts[3])) return null;
        const parsed = parsePositionAt(parts[3], 0);
        if (!parsed) return null;
        boundary = parsed;
      }
      return boundary
        ? { page: parts[0], ranges: [], live: true, boundary }
        : { page: parts[0], ranges: [], live: true };
    }
    const ranges = parsePageRanges(parts[1]);
    return ranges && ranges.length > 0
      ? { page: parts[0], ranges: ranges.slice(-MAX_MARKER_RANGES) }
      : null;
  }
  return null;
}

function isUnreadCopy(file: MessageCopy): boolean {
  return file.inNew || !flagsOf(file.name).includes('S');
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
      let matched: { unread: boolean; dateMs: number } | null = null;
      let transientFailure = false;
      for (const copy of eligible) {
        try {
          const checked = await retryTransientRead(() =>
            withMailReadSlot(() => validateMessageCopy(copy.filePath))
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
          invalid.delete(group.base);
          unreadOverrides.delete(group.base);
        } else {
          invalid.set(group.base, group.signature);
          unreadOverrides.delete(group.base);
        }
      } else {
        group.dateMs = matched.dateMs;
        invalid.delete(group.base);
        unreadOverrides.set(group.base, {
          signature: group.signature,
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
  saved: SavedValidation | null = null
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
  const invalid = new Map<string, string>();
  const unreadOverrides = new Map<string, GroupUnreadOverride>();
  const seed = previous && previous.validationKey === validationKey ? previous : saved;
  if (seed) {
    for (const group of indexedGroups) {
      if (seed.invalid.get(group.base) === group.signature) {
        invalid.set(group.base, group.signature);
      }
      const override = seed.unreadOverrides.get(group.base);
      if (override?.signature === group.signature) {
        unreadOverrides.set(group.base, override);
        group.dateMs = override.dateMs;
      }
    }
  }
  const pending = indexedGroups.filter((group) =>
    groupNeedsValidation(invalid, unreadOverrides, group)
  );
  await validateMailboxGroups(pending, invalid, unreadOverrides, maxMessageBytes());
  indexedGroups.sort(compareGroupOrder);
  const entry: MailboxIndex = {
    fingerprint: listing.fingerprint,
    validationKey,
    groups: indexedGroups,
    invalid,
    unreadOverrides
  };
  await saveMailboxValidation(dir, entry);
  return entry;
}

function storeMailboxIndex(dir: string, entry: MailboxIndex): void {
  mailboxIndexCache.delete(dir);
  while (mailboxIndexCache.size >= LIST_CACHE_MAX_ENTRIES) {
    const oldest = mailboxIndexCache.keys().next().value;
    if (oldest === undefined) break;
    mailboxIndexCache.delete(oldest);
  }
  mailboxIndexCache.set(dir, entry);
}

async function getMailboxIndex(dir: string): Promise<MailboxIndex> {
  const listing = await readMailboxListing(dir);
  const validationKey = `${PARSER_REVISION}:${maxMessageBytes()}:${maxMimeParts()}`;
  const cached = mailboxIndexCache.get(dir);
  if (
    cached &&
    cached.fingerprint === listing.fingerprint &&
    cached.validationKey === validationKey &&
    !cached.groups.some((group) =>
      groupNeedsValidation(cached.invalid, cached.unreadOverrides, group)
    )
  ) {
    mailboxIndexCache.delete(dir);
    mailboxIndexCache.set(dir, cached);
    return cached;
  }
  const saved = cached ? null : await readSavedValidation(dir, validationKey);
  const entry = await readMailboxIndex(dir, listing, validationKey, cached, saved);
  storeMailboxIndex(dir, entry);
  return entry;
}

export async function listMailboxPage(
  local: string,
  folder: MailFolder,
  requestedPage = 1,
  requestedSnapshot: string | null = null,
  requestedOlderThan: string | null = null,
  requestedNewerThan: string | null = null
): Promise<MailboxPage> {
  const dir = boxDir(local, folder);
  const index = await getMailboxIndex(dir);
  const maxBytes = maxMessageBytes();
  const groups = index.groups.filter(
    (group) =>
      group.copies.some((copy) => copy.size <= maxBytes) &&
      index.invalid.get(group.base) !== group.signature
  );
  const requestedKey = parsePagePosition(requestedSnapshot);
  const snapshotKey =
    requestedKey ??
    (groups[0] ? { dateMs: groups[0].dateMs, base: groups[0].base } : null);
  const snapshot = requestedKey
    ? requestedSnapshot
    : snapshotKey
      ? encodePagePosition(snapshotKey)
      : null;
  const visibleGroups = snapshotKey
    ? groups.filter((group) => compareGroupOrder(snapshotKey, group) <= 0)
    : groups;
  const knownTotal = visibleGroups.length;
  const knownTotalPages = Math.max(1, Math.ceil(knownTotal / LIST_LIMIT));
  const olderMarker = parsePageMarker(requestedOlderThan);
  const olderStack = olderMarker?.ranges ?? null;
  const olderRange = olderStack?.[olderStack.length - 1] ?? null;
  const olderKey = olderRange?.last ?? parsePagePosition(requestedOlderThan);
  const newerMarker = parsePageMarker(requestedNewerThan);
  const newerStack = newerMarker?.ranges ?? null;
  const newerRange = newerStack?.[newerStack.length - 1] ?? null;
  const newerKey = newerRange ? null : parsePagePosition(requestedNewerThan);
  const liveMarker = newerMarker?.live
    ? newerMarker
    : olderMarker?.live
      ? olderMarker
      : null;
  const hasMarker =
    liveMarker !== null || olderKey !== null || newerKey !== null || newerRange !== null;
  const requested =
    Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const page = hasMarker ? requested : Math.min(requested, knownTotalPages);
  let candidates: IndexedMessageGroup[];
  if (liveMarker) {
    const start = (liveMarker.page - 1) * LIST_LIMIT;
    candidates = visibleGroups.slice(start, start + LIST_LIMIT);
    if (liveMarker.boundary) {
      const boundary = liveMarker.boundary;
      candidates = candidates.filter((group) => compareGroupOrder(boundary, group) > 0);
    }
  } else if (hasMarker) {
    candidates = visibleGroups.filter((group) => {
      if (olderKey && compareGroupOrder(olderKey, group) >= 0) return false;
      if (newerRange) {
        return (
          compareGroupOrder(newerRange.first, group) <= 0 &&
          compareGroupOrder(group, newerRange.last) <= 0
        );
      }
      return !newerKey || compareGroupOrder(newerKey, group) > 0;
    });
  } else {
    candidates = visibleGroups;
  }
  let next = 0;
  if (newerKey && !olderKey) {
    next = Math.max(0, candidates.length - LIST_LIMIT);
  } else if (!hasMarker) {
    next = (page - 1) * LIST_LIMIT;
  }

  const messages: MailSummary[] = [];
  const skippedBases = new Set<string>();
  const includedBases = new Set<string>();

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
        const cacheKey = summaryCacheKey(
          dir,
          candidate.base,
          candidate.signature,
          index.validationKey
        );
        let summary = await withMailReadSlot(() => readCachedSummary(cacheKey, candidate));
        let transientFailure = false;
        if (!summary) {
          for (const file of candidate.copies) {
            try {
              const loaded = await retryTransientRead(() =>
                withMailReadSlot(async () => {
                  const { raw, stat } = await readMessageFile(file.filePath);
                  const parsed = parseMail(raw, 'summary');
                  const unread = isUnreadCopy(file);
                  return {
                    summary: summarize(candidate.base, raw.length, parsed, unread, stat.mtimeMs),
                    stat
                  };
                })
              );
              summary = loaded.summary;
              storeSummaryCache(cacheKey, {
                sourceName: file.name,
                sourceInNew: file.inNew,
                dev: loaded.stat.dev,
                ino: loaded.stat.ino,
                size: loaded.stat.size,
                mtimeMs: loaded.stat.mtimeMs,
                ctimeMs: loaded.stat.ctimeMs,
                summary: loaded.summary
              });
              break;
            } catch (err) {
              if (isTransientFileError(err)) transientFailure = true;
              // Try another copy with the same base name.
            }
          }
        }
        if (!summary) {
          if (transientFailure) {
            const override = index.unreadOverrides.get(candidate.base);
            const unread =
              override?.signature === candidate.signature
                ? override.unread
                : candidate.copies.some(
                    (copy) => copy.size <= maxBytes && isUnreadCopy(copy)
                  );
            const copy = candidate.copies.find((entry) => entry.size <= maxBytes);
            summary = {
              id: candidate.base,
              from: '(unknown sender)',
              to: '',
              subject: '(message temporarily unavailable)',
              date: new Date(candidate.dateMs).toISOString(),
              snippet: '',
              unread,
              size: copy?.size ?? 0
            };
          } else {
            skippedBases.add(candidate.base);
            index.invalid.set(candidate.base, candidate.signature);
            index.unreadOverrides.delete(candidate.base);
            continue;
          }
        }
        messages.push(summary);
        includedBases.add(candidate.base);
        index.invalid.delete(candidate.base);
        const override = index.unreadOverrides.get(candidate.base);
        if (override?.signature === candidate.signature) {
          index.unreadOverrides.set(candidate.base, {
            signature: candidate.signature,
            unread: summary.unread,
            dateMs: override.dateMs
          });
        }
        // Without a validation result the group stays pending so the next load
        // retries validation and sorts with its real message Date.
      }
    });
    await Promise.all(workers);
  }

  // Read only the candidates needed to fill this page. If a file group has no
  // readable copy, continue to older candidates so skipped files do not leave
  // holes in pages or block access to older mail.
  while (messages.length < LIST_LIMIT && next < candidates.length) {
    const batch = candidates.slice(next, next + LIST_LIMIT - messages.length);
    next += batch.length;
    await readBatch(batch);
  }

  let firstIncluded: IndexedMessageGroup | null = null;
  let lastIncluded: IndexedMessageGroup | null = null;
  for (const group of candidates) {
    if (!includedBases.has(group.base)) continue;
    if (!firstIncluded) firstIncluded = group;
    lastIncluded = group;
  }

  let totalUnread = 0;
  let readablePosition = 0;
  let rangeStart = 0;
  let rangeEnd = 0;
  for (const group of visibleGroups) {
    if (skippedBases.has(group.base) || index.invalid.get(group.base) === group.signature) {
      continue;
    }
    readablePosition += 1;
    if (includedBases.has(group.base)) {
      if (rangeStart === 0) rangeStart = readablePosition;
      rangeEnd = readablePosition;
    }
    const override = index.unreadOverrides.get(group.base);
    if (override?.signature === group.signature) {
      if (override.unread) totalUnread += 1;
    } else if (group.copies.some((copy) => copy.size <= maxBytes && isUnreadCopy(copy))) {
      totalUnread += 1;
    }
  }
  const total = readablePosition;
  const totalPages = Math.max(1, Math.ceil(total / LIST_LIMIT));
  const markerPage = liveMarker
    ? liveMarker.page
    : olderMarker
      ? olderMarker.page
      : newerMarker
        ? newerMarker.page
        : null;
  const responsePage =
    markerPage !== null ? markerPage : hasMarker ? Math.min(page, totalPages) : page;
  const orderByBase = new Map(groups.map((group, index) => [group.base, index]));
  messages.sort((a, b) => (orderByBase.get(a.id) ?? 0) - (orderByBase.get(b.id) ?? 0));
  const currentRange =
    firstIncluded && lastIncluded
      ? { first: firstIncluded, last: lastIncluded }
      : null;
  const olderRanges = currentRange
    ? olderStack
      ? [...olderStack, currentRange]
      : newerStack
        ? [...newerStack.slice(0, -1), currentRange]
        : [currentRange]
    : null;
  const newerRanges = olderStack ?? newerStack?.slice(0, -1) ?? null;
  return {
    messages,
    total,
    unread: totalUnread,
    page: responsePage,
    pageSize: LIST_LIMIT,
    totalPages,
    snapshot,
    olderMarker: olderRanges
      ? encodePageMarker({ page: responsePage + 1, ranges: olderRanges })
      : null,
    newerMarker:
      newerRanges && newerRanges.length > 0
        ? encodePageMarker({ page: Math.max(1, responsePage - 1), ranges: newerRanges })
        : (liveMarker || newerRanges !== null) && responsePage > 1
          ? encodePageMarker({
              page: responsePage - 1,
              ranges: [],
              live: true,
              ...(currentRange ? { boundary: currentRange.first } : {})
            })
          : firstIncluded && !liveMarker
            ? encodePagePosition(firstIncluded)
            : null,
    rangeStart,
    rangeEnd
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
    const originalName = file.inNew ? file.name : `${file.base}${suffix}`;
    for (let attempt = 0; ; attempt += 1) {
      const name =
        attempt === 0
          ? originalName
          : `${Date.now()}.${process.pid}.${randomBytes(4).toString('hex')}.${HOSTNAME}${suffix}`;
      const target = path.join(destSubDir, name);
      try {
        // Link first so a target that appears during the move is never replaced.
        await fs.link(file.filePath, target);
      } catch (err) {
        if (attempt < 5 && isFileExistsError(err)) continue;
        throw err;
      }
      try {
        await fs.unlink(file.filePath);
      } catch (err) {
        await fs.unlink(target).catch(() => {});
        throw err;
      }
      return 'moved';
    }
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
