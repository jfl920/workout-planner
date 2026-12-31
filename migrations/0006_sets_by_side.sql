-- Left and right logged separately, for exercises done one side at a time
-- (single-arm rows, carries, lunges): so the coach can see if one side lags.
--
-- A set with by_side = 1 keeps the left side in reps, weight_lb, seconds and
-- rpe, and the right side in the right_ columns. Only adds columns; every
-- existing set stays a set for both sides together.

ALTER TABLE workout_sets ADD COLUMN by_side INTEGER NOT NULL DEFAULT 0 CHECK (by_side IN (0, 1));
ALTER TABLE workout_sets ADD COLUMN right_reps INTEGER;
ALTER TABLE workout_sets ADD COLUMN right_weight_lb REAL;
ALTER TABLE workout_sets ADD COLUMN right_seconds INTEGER;
ALTER TABLE workout_sets ADD COLUMN right_rpe REAL;
