import { redirect } from '@sveltejs/kit';
import { forgejoUrl, mailDomain, oauthConfigured } from '$lib/server/config';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, url }) => {
  if (locals.user) redirect(303, '/inbox');
  return {
    domain: mailDomain(),
    forgejo: forgejoUrl() || null,
    oauthReady: oauthConfigured(),
    error: url.searchParams.get('error')
  };
};
