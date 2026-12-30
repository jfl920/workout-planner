-- A coach's profile of each client: goals, the focus of each training day,
-- pain areas, exercises to avoid or favour, equipment and preferences. Only
-- coaches can read or change it (see readProfile in worker/index.js for the
-- shape). Health details live here, in the live database, never in the repo.
--
-- Only adds a table; a client with no row simply has an empty profile.

CREATE TABLE client_profiles (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data       TEXT NOT NULL CHECK (json_valid(data)),
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
