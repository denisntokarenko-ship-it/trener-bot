-- Картки новизни з кнопками (docs/spec/phase-7.md, розділи 6, 7, 10, 7.3c): оновлення блоку, важчий варіант, повернення
-- з нього, заміна опори. Лише нова таблиця. Один pending на людину — індексом; AUTOINCREMENT — щоб id видаленої картки
-- не дістався іншій: її кнопки лишились у чаті. payload_json = {"a":[[слот, стара, нова],…],"b":[…]}.
CREATE TABLE `novelty_offers` (
  `id` integer PRIMARY KEY AUTOINCREMENT,
  `user_id` integer NOT NULL REFERENCES `users`(`id`),
  `program_id` integer NOT NULL REFERENCES `programs`(`id`),
  `kind` text NOT NULL CHECK (`kind` IN ('block', 'harder', 'easier', 'swap')),
  `program_exercise_id` integer REFERENCES `program_exercises`(`id`),
  `payload_json` text NOT NULL CHECK (length(`payload_json`) <= 1024 AND json_valid(`payload_json`)),
  `status` text NOT NULL CHECK (`status` IN ('pending', 'a', 'b', 'keep', 'expired')),
  `created_at` integer NOT NULL,
  `decided_at` integer,
  CHECK ((`kind` = 'block') = (`program_exercise_id` IS NULL))
);
CREATE UNIQUE INDEX `novelty_offers_one_pending` ON `novelty_offers` (`user_id`) WHERE `status` = 'pending';
