// Binds the example's collections to its tables.
import { serveSync, tableWriter, type ServerOptions, type Statement } from '../../src/server.js';
import { wishlistDefinition, type Gift, type List, type Member } from './wishlist.js';

const MY_LISTS = `SELECT id FROM lists WHERE owner_id = ?1
                  UNION SELECT list_id FROM members WHERE user_id = ?1`;

const saveGift = tableWriter<Omit<Gift, 'claimedBy'>>('gifts', {
  id: 'id',
  listId: 'list_id',
  title: 'title',
  notes: 'notes',
});

export const wishlistOptions: ServerOptions<
  typeof wishlistDefinition.collections,
  typeof wishlistDefinition.commands
> = {
  collections: {
    lists: {
      read: (userId) => ({
        sql: `SELECT id, owner_id, name FROM lists WHERE id IN (${MY_LISTS}) ORDER BY id`,
        params: [userId],
      }),
      row: (raw) => ({ id: raw.id, ownerId: raw.owner_id, name: raw.name }) as List,
      write: tableWriter<List>('lists', { id: 'id', ownerId: 'owner_id', name: 'name' }),
    },
    members: {
      read: (userId) => ({
        sql: `SELECT id, list_id, user_id FROM members WHERE list_id IN (${MY_LISTS}) ORDER BY id`,
        params: [userId],
      }),
      row: (raw) => ({ id: raw.id, listId: raw.list_id, userId: raw.user_id }) as Member,
      write: tableWriter<Member>('members', { id: 'id', listId: 'list_id', userId: 'user_id' }),
    },
    gifts: {
      read: (userId) => ({
        sql: `SELECT g.id, g.list_id, g.title, g.notes, c.user_id AS claimed_by,
                     l.owner_id = ?1 AS mine
              FROM gifts g JOIN lists l ON l.id = g.list_id LEFT JOIN claims c ON c.gift_id = g.id
              WHERE g.list_id IN (${MY_LISTS}) ORDER BY g.id`,
        params: [userId],
      }),
      row: (raw) =>
        ({
          id: raw.id,
          listId: raw.list_id,
          title: raw.title,
          notes: raw.notes,
          ...(raw.mine ? {} : { claimedBy: raw.claimed_by }),
        }) as Gift,
      write: (change, moment) => {
        if (change.type !== 'update') return saveGift(change, moment);
        const { claimedBy, ...fields } = change.fields;
        const statements: Statement[] = Object.keys(fields).length
          ? saveGift({ ...change, fields }, moment)
          : [];
        if (claimedBy)
          statements.push({
            sql: 'INSERT INTO claims (gift_id, user_id) VALUES (?, ?)',
            params: [change.id, claimedBy],
          });
        return statements;
      },
    },
  },

  // Everyone on any list the person can see, before or after: simple, and an extra signal is harmless.
  audience: ({ before, after }) =>
    [before, after].flatMap((rows) => [
      ...rows.lists.map((list) => list.ownerId),
      ...rows.members.map((member) => member.userId),
    ]),

  checks: {
    // The person cannot see who else has an account.
    invite: async ({ userId }, _moment, db) =>
      (await db.prepare('SELECT 1 FROM people WHERE id = ?').bind(userId).first())
        ? null
        : 'Nobody has that name.',
  },
};

export const wishlistServer = serveSync(wishlistDefinition, wishlistOptions);
