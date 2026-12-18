import { redirect } from '@sveltejs/kit';
import { isConfiguredMailbox, mailDomain } from '$lib/server/config';
import { normalizeForgejoUserId } from '$lib/server/forgejoMailboxMap.mjs';
import { mailboxExists } from '$lib/server/mail';
import {
  exchangeCode,
  fetchForgejoUser,
  lookupMailboxForUser,
  type ForgejoUser
} from '$lib/server/oauth';
import {
  SESSION_COOKIE,
  createSessionToken,
  sessionCookieOptions
} from '$lib/server/session';
import type { SessionUser } from '$lib/types';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, cookies }) => {
  const oauthError = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const savedState = cookies.get('oauth_state');
  const verifier = cookies.get('oauth_verifier');

  cookies.delete('oauth_state', { path: '/' });
  cookies.delete('oauth_verifier', { path: '/' });

  if (oauthError) redirect(303, '/login?error=denied');
  if (!code || !state || !savedState || !verifier || state !== savedState) {
    redirect(303, '/login?error=state');
  }

  let forgejoUser: ForgejoUser | null = null;
  try {
    const accessToken = await exchangeCode(code, verifier);
    forgejoUser = await fetchForgejoUser(accessToken);
  } catch (err) {
    console.error('[auth] Forgejo OAuth callback failed:', err);
  }

  if (!forgejoUser) redirect(303, '/login?error=oauth_failed');

  const forgejoUserId = normalizeForgejoUserId(forgejoUser.id);
  let local: string | null = null;
  try {
    local = await lookupMailboxForUser(forgejoUser);
  } catch (err) {
    console.error('[auth] Could not read the Forgejo mailbox map:', err);
  }
  if (!local || !forgejoUserId) redirect(303, '/login?error=no_mailbox');

  const user: SessionUser = {
    forgejoUserId,
    login: forgejoUser.login,
    name: forgejoUser.full_name || forgejoUser.login,
    email: forgejoUser.email || '',
    local,
    address: `${local}@${mailDomain()}`,
    avatar: forgejoUser.avatar_url || ''
  };
  if (!isConfiguredMailbox(user.local) || !(await mailboxExists(user.local))) {
    redirect(303, '/login?error=no_mailbox');
  }

  cookies.set(SESSION_COOKIE, createSessionToken(user), sessionCookieOptions());
  redirect(303, '/inbox');
};
