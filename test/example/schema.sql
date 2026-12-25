CREATE TABLE people (id TEXT PRIMARY KEY);
CREATE TABLE lists (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL);
CREATE TABLE members (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  UNIQUE (list_id, user_id)
);
CREATE TABLE gifts (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT ''
);
-- The primary key is what allows only one claim for each gift.
CREATE TABLE claims (
  gift_id TEXT PRIMARY KEY REFERENCES gifts (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL
);
