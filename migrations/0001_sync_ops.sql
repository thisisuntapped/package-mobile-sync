-- Commands already dealt with, so that one sent twice is carried out once. Written in the same batch
-- as the command's own changes. `refused` is the reason, or null if it was carried out.
CREATE TABLE sync_ops (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  refused TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, id)
);
