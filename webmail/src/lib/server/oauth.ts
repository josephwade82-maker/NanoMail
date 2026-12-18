import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import {
  forgejoMailboxMapFile,
  staticMailboxLocals,
  forgejoUrl,
  forgejoClientId,
  forgejoClientSecret,
  origin
} from './config';
import { parseMailboxOwners, resolveOwnedMailbox } from './forgejoMailboxMap.mjs';

const FETCH_TIMEOUT_MS = 10_000;

export interface ForgejoUser {
  id?: number | string;
  login: string;
  email?: string;
  full_name?: string;
  avatar_url?: string;
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function redirectUri(): string {
  return `${origin()}/auth/callback`;
}

export function authorizeUrl(state: string, challenge: string): string {
  const url = new URL(`${forgejoUrl()}/login/oauth/authorize`);
  url.searchParams.set('client_id', forgejoClientId());
  url.searchParams.set('redirect_uri', redirectUri());
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export async function exchangeCode(code: string, verifier: string): Promise<string> {
  const res = await fetch(`${forgejoUrl()}/login/oauth/access_token`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      client_id: forgejoClientId(),
      client_secret: forgejoClientSecret(),
      code,
      redirect_uri: redirectUri(),
      grant_type: 'authorization_code',
      code_verifier: verifier
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Forgejo token exchange failed (${res.status})`);
  }

  let token = '';
  try {
    const json = JSON.parse(text) as { access_token?: string };
    token = json.access_token || '';
  } catch {
    // Some Forgejo versions answer with form encoding unless JSON is requested.
    token = new URLSearchParams(text).get('access_token') || '';
  }
  if (!token) throw new Error('Forgejo did not return an access token');
  return token;
}

export async function fetchForgejoUser(token: string): Promise<ForgejoUser> {
  const res = await fetch(`${forgejoUrl()}/api/v1/user`, {
    headers: {
      Accept: 'application/json',
      Authorization: `token ${token}`
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!res.ok) {
    throw new Error(`Forgejo user lookup failed (${res.status})`);
  }
  const user = (await res.json()) as ForgejoUser;
  if (!user?.login) throw new Error('Forgejo user has no login name');
  return user;
}

async function readMailboxOwners(): Promise<Record<string, string> | null> {
  let raw: string;
  try {
    raw = await fs.readFile(forgejoMailboxMapFile(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  return parseMailboxOwners(raw);
}

export async function lookupMailboxForUser(user: ForgejoUser): Promise<string | null> {
  const owners = await readMailboxOwners();
  if (!owners) return null;
  const result = resolveOwnedMailbox(user.id, owners, staticMailboxLocals());
  if (!result.local) {
    console.warn(
      `[auth] Mailbox access rejected for Forgejo user ${JSON.stringify(user.login)}: ${result.error}`
    );
    return null;
  }
  return result.local;
}

export async function isMailboxOwnedByUser(
  forgejoUserId: string,
  local: string
): Promise<boolean> {
  const owners = await readMailboxOwners();
  if (!owners) return false;
  const result = resolveOwnedMailbox(forgejoUserId, owners, staticMailboxLocals());
  return result.local === local;
}
