import { readFileSync } from 'node:fs';
import { env } from '$env/dynamic/private';
import { parseStaticLocals } from './forgejoMailboxMap.mjs';

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function mailDomain(): string {
  return (env.MAIL_DOMAIN || 'example.com').trim().toLowerCase();
}

export function mailHostname(): string {
  return env.MAIL_HOSTNAME || `mail.${mailDomain()}`;
}

export function forgejoUrl(): string {
  return trimSlash((env.FORGEJO_URL || '').trim());
}

export function forgejoClientId(): string {
  return (env.FORGEJO_CLIENT_ID || '').trim();
}

export function forgejoClientSecret(): string {
  return (env.FORGEJO_CLIENT_SECRET || '').trim();
}

export function origin(): string {
  return trimSlash((env.ORIGIN || 'http://localhost:3000').trim());
}

export function sessionSecret(): string {
  return env.SESSION_SECRET || '';
}

export function oauthConfigured(): boolean {
  return Boolean(
    forgejoUrl() && forgejoClientId() && forgejoClientSecret() && sessionSecret()
  );
}

export function maildirRoot(): string {
  return trimSlash((env.MAILDIR_ROOT || '/var/mail/vmail').trim());
}

export function isValidLocalPart(local: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(local);
}

export function mailVusersFile(): string {
  return (env.MAIL_VUSERS_FILE || '/etc/smtpd/vusers').trim();
}

export function forgejoMailboxMapFile(): string {
  return (env.FORGEJO_MAILBOX_MAP || '/var/lib/mailserver/forgejo-mailboxes.json').trim();
}

export function staticMailboxLocals(): Set<string> {
  return parseStaticLocals(env.MAIL_USERS || 'postmaster');
}

function isListedInVusers(local: string): boolean {
  try {
    const raw = readFileSync(mailVusersFile(), 'utf8');
    const wanted = `${local}@${mailDomain()}`;
    for (const line of raw.split('\n')) {
      const address = (line.trim().split(/\s+/)[0] || '').toLowerCase();
      if (address === wanted) return true;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error('[config] could not read mailbox users file:', err);
    }
  }
  return false;
}

// A mailbox is active when OpenSMTPD's vusers table (written by the entrypoint
// and forgejo-sync) or the static MAIL_USERS list contains it. The caller also
// checks that the Maildir folder exists before sign-in or session use.
export function isConfiguredMailbox(local: string): boolean {
  if (!isValidLocalPart(local)) return false;
  if (isListedInVusers(local)) return true;
  return staticMailboxLocals().has(local);
}

export function senderListsDir(): string {
  return (env.SENDER_LISTS_DIR || '/var/lib/rspamd-maps/user').trim();
}

export function smtpHost(): string {
  return env.SMTP_HOST || '127.0.0.1';
}

export function rspamdUrl(): string {
  return trimSlash((env.RSPAMD_URL || 'http://127.0.0.1:11334').trim());
}

export function smtpPort(): number {
  const port = Number(env.SMTP_PORT || 10025);
  return Number.isInteger(port) && port > 0 ? port : 10025;
}

function parseSize(value: string, fallback = 5 * 1024 ** 3): number {
  const match = /^(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?$/i.exec(value.trim());
  if (!match) return fallback;
  const num = Number(match[1]);
  const unit = match[2].toLowerCase();
  const power = { '': 0, k: 1, m: 2, g: 3, t: 4 }[unit] ?? 3;
  const bytes = Math.floor(num * 1024 ** power);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : fallback;
}

function positiveInt(value: string, fallback: number): number {
  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) return fallback;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function storageTotalBytes(): number {
  return parseSize(env.MAIL_STORAGE_SIZE || '5G');
}

export function maxMessageBytes(): number {
  return parseSize(env.WEBMAIL_MAX_MESSAGE_SIZE || '', 25 * 1024 * 1024);
}

export function maxAttachmentBytes(): number {
  return parseSize(env.WEBMAIL_MAX_ATTACHMENT_SIZE || '', 10 * 1024 * 1024);
}

export function maxMimeParts(): number {
  return positiveInt(env.WEBMAIL_MAX_PARTS || '', 200);
}

export function mailConcurrency(): number {
  return positiveInt(env.WEBMAIL_MAX_CONCURRENCY || '', 4);
}

export function storageLowSpacePercent(): number {
  const raw = Number((env.MAIL_LOW_SPACE_PERCENT || '').trim());
  return Number.isInteger(raw) && raw >= 1 && raw <= 99 ? raw : 10;
}
