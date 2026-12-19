import { defineEnvVars } from '@sveltejs/kit/env';
import { parseSizeBytes, SIZE_PATTERN } from './lib/size';

const optionalString = (value: string | undefined) => value ?? '';
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function trimmed(value: string | undefined): string {
  return (value ?? '').trim();
}

function parseHttpUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must use http:// or https://`);
  }
  return url;
}

function isLocalhost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

function optionalUrl(name: string) {
  return (value: string | undefined) => {
    const raw = trimmed(value);
    if (!raw) return '';
    const url = parseHttpUrl(raw, name);
    if (url.username || url.password || url.search || url.hash) {
      throw new Error(`${name} must not include credentials, a query, or a fragment`);
    }
    return raw;
  };
}

function optionalOrigin(value: string | undefined): string {
  const raw = trimmed(value);
  if (!raw) return '';
  const url = parseHttpUrl(raw, 'ORIGIN');
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new Error('ORIGIN must be just scheme, host and optional port');
  }
  if (url.protocol !== 'https:' && !isLocalhost(url.hostname)) {
    throw new Error('ORIGIN must use HTTPS unless it points to localhost');
  }
  return url.origin;
}

function optionalHostname(name: string) {
  return (value: string | undefined) => {
    const raw = trimmed(value);
    if (!raw) return '';
    if (!HOSTNAME_RE.test(raw)) throw new Error(`${name} must be a valid hostname`);
    return raw;
  };
}

function optionalSecret(value: string | undefined): string {
  const raw = trimmed(value);
  if (!raw) return '';
  if (raw.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  return raw;
}

function optionalSize(name: string) {
  return (value: string | undefined) => {
    const raw = trimmed(value);
    if (!raw) return '';
    if (!SIZE_PATTERN.test(raw)) throw new Error(`${name} must be a valid size such as 25M or 5G`);
    if (parseSizeBytes(raw) === null) {
      throw new Error(`${name} must be greater than zero and not too large`);
    }
    return raw;
  };
}

function optionalInteger(name: string, min: number, max: number, message: string) {
  return (value: string | undefined) => {
    const raw = trimmed(value);
    if (!raw) return '';
    const parsed = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      throw new Error(message);
    }
    return raw;
  };
}

function optionalPositiveInteger(name: string) {
  return optionalInteger(
    name,
    1,
    Number.MAX_SAFE_INTEGER,
    `${name} must be a positive integer`
  );
}

function optionalIntegerInRange(name: string, min: number, max: number) {
  return optionalInteger(
    name,
    min,
    max,
    `${name} must be an integer between ${min} and ${max}`
  );
}

export const variables = defineEnvVars({
  MAIL_DOMAIN: { schema: optionalHostname('MAIL_DOMAIN') },
  MAIL_HOSTNAME: { schema: optionalHostname('MAIL_HOSTNAME') },
  FORGEJO_URL: { schema: optionalUrl('FORGEJO_URL') },
  FORGEJO_CLIENT_ID: { schema: optionalString },
  FORGEJO_CLIENT_SECRET: { schema: optionalString },
  ORIGIN: { schema: optionalOrigin },
  SESSION_SECRET: { schema: optionalSecret },
  MAILDIR_ROOT: { schema: optionalString },
  MAIL_VUSERS_FILE: { schema: optionalString },
  FORGEJO_MAILBOX_MAP: { schema: optionalString },
  MAIL_USERS: { schema: optionalString },
  SENDER_LISTS_DIR: { schema: optionalString },
  SMTP_HOST: { schema: optionalString },
  RSPAMD_URL: { schema: optionalUrl('RSPAMD_URL') },
  SMTP_PORT: { schema: optionalIntegerInRange('SMTP_PORT', 1, 65535) },
  MAIL_STORAGE_SIZE: { schema: optionalSize('MAIL_STORAGE_SIZE') },
  WEBMAIL_MAX_MESSAGE_SIZE: { schema: optionalSize('WEBMAIL_MAX_MESSAGE_SIZE') },
  WEBMAIL_MAX_ATTACHMENT_SIZE: { schema: optionalSize('WEBMAIL_MAX_ATTACHMENT_SIZE') },
  WEBMAIL_MAX_PARTS: { schema: optionalPositiveInteger('WEBMAIL_MAX_PARTS') },
  WEBMAIL_MAX_CONCURRENCY: { schema: optionalPositiveInteger('WEBMAIL_MAX_CONCURRENCY') },
  MAIL_LOW_SPACE_PERCENT: { schema: optionalIntegerInRange('MAIL_LOW_SPACE_PERCENT', 1, 99) }
});
