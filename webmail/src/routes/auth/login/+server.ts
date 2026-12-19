import { redirect } from '@sveltejs/kit';
import { oauthConfigured } from '#lib/server/config';
import { authorizeUrl, pkceChallenge, randomToken } from '#lib/server/oauth';
import { sessionCookieOptions } from '#lib/server/session';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ cookies }) => {
  if (!oauthConfigured()) redirect(303, '/login?error=not_configured');

  const state = randomToken(24);
  const verifier = randomToken(48);

  cookies.set('oauth_state', state, sessionCookieOptions(600));
  cookies.set('oauth_verifier', verifier, sessionCookieOptions(600));

  redirect(302, authorizeUrl(state, pkceChallenge(verifier)), { external: true });
};
