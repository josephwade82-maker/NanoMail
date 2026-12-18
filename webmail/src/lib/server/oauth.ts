import { createHash, randomBytes } from 'node:crypto';
import {
  isValidLocalPart,
  mailDomain,
  forgejoUrl,
  forgejoClientId,
  forgejoClientSecret,
  origin
} from './config';

const FETCH_TIMEOUT_MS = 10_000;

export interface ForgejoUser {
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

export function deriveLocalPart(user: ForgejoUser): string {
  const domain = mailDomain();
  const email = (user.email || '').trim().toLowerCase();
  let local = user.login.trim().toLowerCase();
  if (email.includes('@')) {
    const [prefix, host] = email.split('@');
    if (host === domain && prefix) local = prefix;
  }
  if (!isValidLocalPart(local)) {
    throw new Error('The Forgejo account does not map to a valid mailbox name');
  }
  return local;
}
