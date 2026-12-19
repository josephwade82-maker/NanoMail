import { redirect } from '@sveltejs/kit';
import { listMailboxPage, parsePageParam } from '#lib/server/mail';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  const user = locals.user;
  if (!user) redirect(303, '/login');
  return await listMailboxPage(
    user.local,
    'inbox',
    parsePageParam(url.searchParams.get('page')),
    url.searchParams.get('snapshot'),
    url.searchParams.get('olderThan'),
    url.searchParams.get('newerThan')
  );
};
