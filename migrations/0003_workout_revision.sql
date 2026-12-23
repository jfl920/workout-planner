-- Counts the saves of a workout, so a save made from an out-of-date copy can
-- be refused instead of erasing what someone else saved in between.
-- Only adds a column; every existing workout starts at 1.
ALTER TABLE workouts ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
