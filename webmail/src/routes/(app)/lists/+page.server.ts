import { fail, redirect } from '@sveltejs/kit';
import {
  editSenderEntry,
  getSenderLists,
  isSenderList,
  normalizeSenderAddress,
  removeSenderEntry
} from '$lib/server/senderLists';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.user) redirect(303, '/login');
  return {
    lists: await getSenderLists()
  };
};

export const actions: Actions = {
  remove: async ({ locals, request }) => {
    if (!locals.user) redirect(303, '/login');
    const form = await request.formData();
    const address = normalizeSenderAddress(String(form.get('address') || ''));
    if (!address) return fail(400, { error: 'Enter a valid email address.' });
    try {
      const list = await removeSenderEntry(address);
      if (!list) return fail(404, { error: 'That address is not in a sender list.' });
      return { notice: `Removed ${address} from the ${list}.` };
    } catch (err) {
      console.error('[sender-lists] remove failed:', err);
      return fail(500, { error: 'Could not remove the address.' });
    }
  },
  edit: async ({ locals, request }) => {
    if (!locals.user) redirect(303, '/login');
    const form = await request.formData();
    const oldAddress = normalizeSenderAddress(String(form.get('oldAddress') || ''));
    if (!oldAddress) return fail(400, { error: 'The old address is not valid.' });
    const newAddress = normalizeSenderAddress(String(form.get('newAddress') || ''));
    if (!newAddress) {
      return fail(400, { error: 'Enter a valid email address.', edit: oldAddress });
    }
    const rawList = String(form.get('list') || '');
    if (!isSenderList(rawList)) {
      return fail(400, { error: 'Choose a valid list.', edit: oldAddress });
    }
    const list = rawList;
    try {
      const result = await editSenderEntry(oldAddress, newAddress, list);
      if (result === 'missing') {
        return fail(404, { error: 'That address is no longer in a sender list.' });
      }
    } catch (err) {
      console.error('[sender-lists] edit failed:', err);
      return fail(500, { error: 'Could not update the address.', edit: oldAddress });
    }
    return { notice: `Updated ${oldAddress} to ${newAddress} in the ${list}.` };
  }
};
