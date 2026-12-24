-- Кнопка «Болить» (docs/spec/phase-8-pain.md, 8.2a). Лише нова таблиця. Дані про здоров'я: ні місця болю, ні симптому,
-- ні тексту; рядки старші за 60 днів стирає крон. sets_done - скільки підходів вправи вже було на момент позначки:
-- у workout_sets немає часу запису, а вагу полегшуємо лише для підходів після неї. lighter_kg - на яку саме.
CREATE TABLE `pain_events` (
  `id` integer PRIMARY KEY AUTOINCREMENT,
  `user_id` integer NOT NULL REFERENCES `users`(`id`),
  `workout_id` integer NOT NULL REFERENCES `workouts`(`id`),
  `exercise_id` integer NOT NULL REFERENCES `exercises`(`id`),
  `level` text NOT NULL CHECK (`level` IN ('mild', 'sharp')),
  `sets_done` integer NOT NULL CHECK (`sets_done` BETWEEN 0 AND 10),
  `lighter_kg` real CHECK (`lighter_kg` IS NULL OR `lighter_kg` >= 0),
  `created_at` integer NOT NULL
);
CREATE UNIQUE INDEX `pain_events_once` ON `pain_events` (`workout_id`, `exercise_id`, `level`);
CREATE INDEX `pain_events_user` ON `pain_events` (`user_id`, `created_at`);
