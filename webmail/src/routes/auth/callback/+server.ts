import { redirect } from '@sveltejs/kit';
import { isConfiguredMailbox, mailDomain } from '$lib/server/config';
import { mailboxExists } from '$lib/server/mail';
import { deriveLocalPart, exchangeCode, fetchForgejoUser } from '$lib/server/oauth';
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

  let user: SessionUser | null = null;
  try {
    const accessToken = await exchangeCode(code, verifier);
    const forgejoUser = await fetchForgejoUser(accessToken);
    const local = deriveLocalPart(forgejoUser);
    user = {
      login: forgejoUser.login,
      name: forgejoUser.full_name || forgejoUser.login,
      email: forgejoUser.email || '',
      local,
      address: `${local}@${mailDomain()}`,
      avatar: forgejoUser.avatar_url || ''
    };
  } catch (err) {
    console.error('[auth] Forgejo OAuth callback failed:', err);
  }

  if (!user) redirect(303, '/login?error=oauth_failed');
  if (!isConfiguredMailbox(user.local) || !(await mailboxExists(user.local))) {
    redirect(303, '/login?error=no_mailbox');
  }

  cookies.set(SESSION_COOKIE, createSessionToken(user), sessionCookieOptions());
  redirect(303, '/inbox');
};
