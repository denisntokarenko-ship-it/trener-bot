-- Знімок тренування (docs/spec/phase-7-snapshot.md, 7.3a): що людина робить сьогодні — порядок, вправа, підходи — окремо
-- від програми. Лише нова таблиця; наявні рядки не чіпаються, заповнення немає: немає рядка — читаємо програму.
CREATE TABLE `workout_slots` (
  `workout_id` integer NOT NULL REFERENCES `workouts`(`id`),
  `program_exercise_id` integer NOT NULL REFERENCES `program_exercises`(`id`),
  `position` integer NOT NULL CHECK (`position` >= 1),
  `exercise_id` integer NOT NULL REFERENCES `exercises`(`id`),
  -- Скільки сьогодні; 0 — слот прибрано. plan_sets — скільки було в програмі на старті: sets < plan_sets — скорочений.
  `sets` integer NOT NULL CHECK (`sets` BETWEEN 0 AND 10),
  `plan_sets` integer NOT NULL CHECK (`plan_sets` BETWEEN 1 AND 10),
  `fresh` integer NOT NULL DEFAULT 0 CHECK (`fresh` IN (0, 1)),
  PRIMARY KEY (`workout_id`, `program_exercise_id`),
  UNIQUE (`workout_id`, `position`),
  UNIQUE (`workout_id`, `exercise_id`),
  CHECK (`sets` <= `plan_sets`)
);
CREATE INDEX `workout_slots_slot` ON `workout_slots` (`program_exercise_id`);
