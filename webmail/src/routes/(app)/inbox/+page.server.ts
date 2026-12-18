import { redirect } from '@sveltejs/kit';
import { listMessages } from '$lib/server/mail';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const user = locals.user;
  if (!user) redirect(303, '/login');
  return { messages: await listMessages(user.local, 'inbox') };
};
