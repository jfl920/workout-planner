-- Blocks, what the coach prescribes for each exercise, skipped sets and pain
-- flags: what the OPT coach and client screens need.
--
-- Wrangler applies migrations in order and records each one in the database's
-- d1_migrations table, so this runs once, after 0001. Never edit a migration
-- that has been applied anywhere: add a new numbered file instead.
--
-- This file only adds tables and columns, so it can't lose data. Every
-- existing workout gets one block holding all its movements.

-- A workout is a list of blocks: warm-up, activation, a superset, straight
-- sets and so on. Each movement belongs to one block. A superset or circuit
-- with movements A and B is done A, B, A, B… for `rounds` rounds; in other
-- blocks each movement is done for `rounds` sets before the next.
CREATE TABLE workout_blocks (
  workout_id TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL CHECK (position >= 1),
  kind       TEXT NOT NULL CHECK (kind IN ('warmup', 'activation', 'straight', 'superset', 'circuit', 'finisher', 'cooldown')),
  title      TEXT NOT NULL DEFAULT '',     -- e.g. 'Chest power superset'
  rounds     INTEGER NOT NULL DEFAULT 1 CHECK (rounds BETWEEN 1 AND 20),
  rest_min_s INTEGER CHECK (rest_min_s BETWEEN 0 AND 3600),  -- rest after each round, e.g. 60–90 s
  rest_max_s INTEGER CHECK (rest_max_s BETWEEN 0 AND 3600),
  notes      TEXT NOT NULL DEFAULT '',     -- e.g. 'Contrast pair · Phase 5'
  CHECK (rest_max_s >= rest_min_s),
  PRIMARY KEY (workout_id, position)
);

-- What the coach asks for, per movement. Text, because coaches write ranges
-- and words: '6–8', '8 / side', '2 / 0 / 1', '7–8', '45 → 50 lb', 'Body weight'.
-- `block` is the position of the movement's block; the API keeps it valid.
-- `position` still counts through the whole workout, so workout_sets is unchanged.
ALTER TABLE workout_movements ADD COLUMN block INTEGER NOT NULL DEFAULT 1 CHECK (block >= 1);
ALTER TABLE workout_movements ADD COLUMN reps  TEXT NOT NULL DEFAULT '';
ALTER TABLE workout_movements ADD COLUMN tempo TEXT NOT NULL DEFAULT '';
ALTER TABLE workout_movements ADD COLUMN rpe   TEXT NOT NULL DEFAULT '';
ALTER TABLE workout_movements ADD COLUMN load  TEXT NOT NULL DEFAULT '';
ALTER TABLE workout_movements ADD COLUMN cue   TEXT NOT NULL DEFAULT '';  -- the coach's cue, shown while training

-- A set the client chose to skip, kept so the coach can see it.
ALTER TABLE workout_sets ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0, 1));

ALTER TABLE workouts ADD COLUMN location    TEXT NOT NULL DEFAULT '';   -- e.g. 'Office Gym'
ALTER TABLE workouts ADD COLUMN phase       TEXT NOT NULL DEFAULT '';   -- e.g. 'Phase 2 + 5'
ALTER TABLE workouts ADD COLUMN goal        TEXT NOT NULL DEFAULT '';
ALTER TABLE workouts ADD COLUMN session_rpe REAL CHECK (session_rpe BETWEEN 1 AND 10);  -- how hard the whole session felt

-- Pain the client reported during a workout, about one movement or none.
CREATE TABLE pain_flags (
  workout_id TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
  number     INTEGER NOT NULL CHECK (number >= 1),
  position   INTEGER CHECK (position >= 1),   -- workout_movements.position, or NULL
  note       TEXT NOT NULL CHECK (length(trim(note)) > 0),
  severity   INTEGER CHECK (severity BETWEEN 0 AND 10),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (workout_id, number)
);

-- Existing workouts: one block with all their movements, as many rounds as
-- the most sets logged for any of them.
INSERT INTO workout_blocks (workout_id, position, kind, rounds)
SELECT w.id, 1, 'straight',
       max(1, min(20, coalesce((SELECT max(set_number) FROM workout_sets s WHERE s.workout_id = w.id), 1)))
FROM workouts w;
