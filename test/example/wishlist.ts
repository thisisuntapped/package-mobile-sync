// A small shared wish list, used to test live data between people. Guests see who has claimed a
// gift; the list's owner must not.
import { collection, defineSync, Refused } from '../../src/define.js';

export type List = { id: string; ownerId: string; name: string };
export type Member = { id: string; listId: string; userId: string };
export type Gift = {
  id: string;
  listId: string;
  title: string;
  notes: string;
  /** Null when unclaimed. Missing for the list's owner. */
  claimedBy?: string | null;
};

const field = (raw: unknown, key: string) => (raw as Record<string, unknown> | null)?.[key];

function text(raw: unknown, key: string): string {
  const value = field(raw, key);
  if (typeof value !== 'string' || !value.trim()) throw new Refused(`Enter a ${key}.`);
  return value.trim().slice(0, 200);
}

const idOnly = (raw: unknown) => ({ id: text(raw, 'id') });

export const wishlistDefinition = defineSync({
  collections: {
    lists: collection<List>(),
    members: collection<Member>(),
    gifts: collection<Gift>({ defaults: { notes: '' } }),
  },

  commands: ({ command }) => ({
    createList: command({
      input: (raw) => ({ name: text(raw, 'name') }),
      run: (data, { name }, ctx) =>
        data.lists.insert({ id: ctx.newId(), ownerId: ctx.userId, name }),
    }),

    invite: command({
      input: (raw) => ({ listId: text(raw, 'listId'), userId: text(raw, 'userId') }),
      run: (data, { listId, userId }, ctx) => {
        if (data.lists.get(listId)?.ownerId !== ctx.userId) ctx.refuse('That is not your list.');
        if (data.members.all().some((m) => m.listId === listId && m.userId === userId)) return;
        data.members.insert({ id: ctx.newId(), listId, userId });
      },
    }),

    removeMember: command({
      input: idOnly,
      run: (data, { id }, ctx) => {
        const member = data.members.get(id);
        if (!member) return;
        if (data.lists.get(member.listId)?.ownerId !== ctx.userId)
          ctx.refuse('Only the owner can remove someone.');
        data.members.delete(id);
      },
    }),

    addGift: command({
      input: (raw) => ({ listId: text(raw, 'listId'), title: text(raw, 'title') }),
      run: (data, { listId, title }, ctx) => {
        if (data.lists.get(listId)?.ownerId !== ctx.userId) ctx.refuse('That is not your list.');
        data.gifts.insert({ id: ctx.newId(), listId, title, notes: '' });
      },
    }),

    editGift: command({
      // Anything left out stays as it is.
      input: (raw) => {
        const notes = field(raw, 'notes');
        return {
          ...idOnly(raw),
          title: field(raw, 'title') === undefined ? undefined : text(raw, 'title'),
          notes: typeof notes === 'string' ? notes.slice(0, 2000) : undefined,
        };
      },
      run: (data, { id, ...fields }, ctx) => {
        const gift = data.gifts.get(id) ?? ctx.refuse('That gift no longer exists.');
        // Guests may add notes; only the owner may change the title.
        if (fields.title !== undefined && data.lists.get(gift.listId)?.ownerId !== ctx.userId)
          ctx.refuse('Only the owner can rename a gift.');
        data.gifts.update(id, fields);
      },
    }),

    removeGift: command({
      input: idOnly,
      run: (data, { id }, ctx) => {
        const gift = data.gifts.get(id);
        if (!gift) return;
        if (data.lists.get(gift.listId)?.ownerId !== ctx.userId)
          ctx.refuse('Only the owner can remove a gift.');
        data.gifts.delete(id);
      },
    }),

    claimGift: command({
      input: idOnly,
      run: (data, { id }, ctx) => {
        const gift = data.gifts.get(id) ?? ctx.refuse('That gift no longer exists.');
        if (data.lists.get(gift.listId)?.ownerId === ctx.userId)
          ctx.refuse('You cannot claim a gift on your own list.');
        if (gift.claimedBy) ctx.refuse('Someone has already claimed that.');
        data.gifts.update(id, { claimedBy: ctx.userId });
      },
    }),
  }),
});
