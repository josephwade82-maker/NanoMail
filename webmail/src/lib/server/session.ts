import { createHmac, timingSafeEqual } from 'node:crypto';
import { origin, sessionSecret } from './config';
import { normalizeForgejoUserId } from './forgejoMailboxMap.mjs';
import type { SessionUser } from '#lib/types';

export const SESSION_COOKIE = 'nanomail_session';
const MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

interface SessionPayload {
  user: SessionUser;
  exp: number;
}

function sign(data: string, secret: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

export function createSessionToken(user: SessionUser): string {
  const secret = sessionSecret();
  if (!secret) throw new Error('SESSION_SECRET is not configured');
  const payload: SessionPayload = {
    user,
    exp: Math.floor(Date.now() / 1000) + MAX_AGE_SECONDS
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${sign(body, secret)}`;
}

export function verifySessionToken(token: string): SessionUser | null {
  const secret = sessionSecret();
  if (!secret) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = sign(body, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionPayload;
    if (!payload?.user || typeof payload.user !== 'object' || typeof payload.exp !== 'number') {
      return null;
    }
    if (payload.exp * 1000 < Date.now()) return null;
    const forgejoUserId = normalizeForgejoUserId(payload.user.forgejoUserId);
    if (!forgejoUserId) return null;
    return { ...payload.user, forgejoUserId };
  } catch {
    return null;
  }
}

export function sessionCookieOptions(maxAge: number = MAX_AGE_SECONDS) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: origin().startsWith('https://'),
    maxAge
  };
}
