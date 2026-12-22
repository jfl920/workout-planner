-- The app's live database (Cloudflare D1). People's data lives here, never in
-- workouts.db, which is rebuilt from data/ and committed to a public repo.

-- One row per movement in the catalogue, filled by build/movements.sql. Form
-- steps, muscles and so on stay in the catalogue; this is what workouts point at.
-- Rows are never deleted, so old workouts keep working if a movement is dropped.
CREATE TABLE movements (
  slug        TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  body_region TEXT NOT NULL,
  load_type   TEXT NOT NULL
);

-- Everyone who can sign in. Coaches see and prep workouts for everyone, and can
-- have workouts of their own; clients only see their own.
CREATE TABLE users (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email      TEXT UNIQUE COLLATE NOCASE,
  is_coach   INTEGER NOT NULL DEFAULT 0 CHECK (is_coach IN (0, 1)),
  -- SHA-256 of the sign-in code. Codes are 128 random bits made by the app,
  -- never chosen by people, so a fast hash is enough.
  login_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,      -- SHA-256 of the cookie
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL       -- unix seconds
);
CREATE INDEX sessions_user ON sessions(user_id);

-- One row per workout: planned (prepped, not done yet) or done.
CREATE TABLE workouts (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,  -- who does it
  created_by       TEXT REFERENCES users(id) ON DELETE SET NULL,          -- a coach, or the person
  status           TEXT NOT NULL CHECK (status IN ('planned', 'done')),
  title            TEXT NOT NULL,
  workout_date     TEXT NOT NULL,   -- YYYY-MM-DD, the day it's planned for or was done
  notes            TEXT NOT NULL DEFAULT '',
  is_favorite      INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
  repeated_from_id TEXT REFERENCES workouts(id) ON DELETE SET NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX workouts_user_date ON workouts(user_id, workout_date DESC, created_at DESC);
CREATE INDEX workouts_repeated_from ON workouts(repeated_from_id);

-- The movements in a workout, in order. The API requires at least one. The
-- same movement may appear more than once.
CREATE TABLE workout_movements (
  workout_id    TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL CHECK (position >= 1),
  movement_slug TEXT NOT NULL REFERENCES movements(slug),
  target        TEXT NOT NULL DEFAULT '',   -- what to aim for, e.g. '3 x 8-10, rest 60 s'
  notes         TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (workout_id, position)
);
CREATE INDEX workout_movements_movement ON workout_movements(movement_slug);

-- What was actually done for each movement (the plan is workout_movements.target).
CREATE TABLE workout_sets (
  workout_id TEXT NOT NULL,
  position   INTEGER NOT NULL,
  set_number INTEGER NOT NULL CHECK (set_number >= 1),
  reps       INTEGER CHECK (reps >= 0),
  weight_lb  REAL CHECK (weight_lb >= 0),
  seconds    INTEGER CHECK (seconds >= 0),
  rpe        REAL CHECK (rpe BETWEEN 1 AND 10),
  PRIMARY KEY (workout_id, position, set_number),
  FOREIGN KEY (workout_id, position) REFERENCES workout_movements(workout_id, position) ON DELETE CASCADE
);
