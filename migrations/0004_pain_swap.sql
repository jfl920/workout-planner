-- A swap for pain: the coach can name, per exercise, what to switch to if it
-- hurts (push-ups → incline push-ups). The client switches during the workout,
-- and each set records whether it was done as the swap, so the coach sees it
-- and "last time" isn't mixed up between the two.
--
-- Only adds columns; existing workouts have no swap and no swapped sets.

ALTER TABLE workout_movements ADD COLUMN swap_slug TEXT REFERENCES movements(slug);

-- This set was done as the movement's swap.
ALTER TABLE workout_sets ADD COLUMN swapped INTEGER NOT NULL DEFAULT 0 CHECK (swapped IN (0, 1));
