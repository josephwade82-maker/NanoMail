import { fail, redirect } from '@sveltejs/kit';
import {
  addSenderEntry,
  editSenderEntry,
  getSenderLists,
  isSenderList,
  normalizeSenderAddress,
  removeSenderEntry
} from '$lib/server/senderLists';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const user = locals.user;
  if (!user) redirect(303, '/login');
  return {
    lists: await getSenderLists(user.local)
  };
};

export const actions: Actions = {
  add: async ({ locals, request }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
    const form = await request.formData();
    const address = normalizeSenderAddress(String(form.get('address') || ''));
    if (!address) return fail(400, { error: 'Enter a valid email address.' });
    const rawList = String(form.get('list') || '');
    if (!isSenderList(rawList)) {
      return fail(400, { error: 'Choose a valid list.' });
    }
    const list = rawList;
    try {
      const result = await addSenderEntry(user.local, address, list);
      if (result.status === 'already-listed') {
        return fail(409, { error: `${address} is already listed in the ${list}.` });
      }
      if (result.status === 'moved') {
        return {
          notice: `${address} was already listed in the ${result.from}; moved it to the ${list}.`
        };
      }
      return { notice: `Added ${address} to the ${list}.` };
    } catch (err) {
      console.error('[sender-lists] add failed:', err);
      return fail(500, { error: 'Could not add the address.' });
    }
  },
  remove: async ({ locals, request }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
    const form = await request.formData();
    const address = normalizeSenderAddress(String(form.get('address') || ''));
    if (!address) return fail(400, { error: 'Enter a valid email address.' });
    try {
      const list = await removeSenderEntry(user.local, address);
      if (!list) return fail(404, { error: 'That address is not in a sender list.' });
      return { notice: `Removed ${address} from the ${list}.` };
    } catch (err) {
      console.error('[sender-lists] remove failed:', err);
      return fail(500, { error: 'Could not remove the address.' });
    }
  },
  edit: async ({ locals, request }) => {
    const user = locals.user;
    if (!user) redirect(303, '/login');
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
      const result = await editSenderEntry(user.local, oldAddress, newAddress, list);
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
