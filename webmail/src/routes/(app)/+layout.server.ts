import { redirect } from '@sveltejs/kit';
import { getStorageInfo } from '$lib/server/mail';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals }) => {
  if (!locals.user) redirect(303, '/login');
  return {
    user: locals.user,
    storage: await getStorageInfo()
  };
};
