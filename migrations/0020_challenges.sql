-- Виклик дня (docs/spec/phase-7-challenge.md, 7.3e): необов'язкове завдання після підсумку. Лише нова таблиця.
-- UNIQUE (workout_id) - один виклик на тренування; value - скільки вийшло, лише у виконаного.
-- record - рекорд на момент показу: з нього кнопки, тож інший відкритий виклик того самого виду їх не ламає.
CREATE TABLE `challenges` (
  `id` integer PRIMARY KEY AUTOINCREMENT,
  `user_id` integer NOT NULL REFERENCES `users`(`id`),
  `workout_id` integer NOT NULL UNIQUE REFERENCES `workouts`(`id`),
  `code` text NOT NULL,
  `record` integer CHECK (`record` IS NULL OR `record` BETWEEN 1 AND 600),
  `status` text NOT NULL CHECK (`status` IN ('offered', 'done', 'skipped')),
  `value` integer CHECK (`value` IS NULL OR `value` BETWEEN 1 AND 600),
  `created_at` integer NOT NULL,
  `decided_at` integer,
  CHECK ((`status` = 'done') = (`value` IS NOT NULL))
);
