-- Гостьові запрошення (docs/spec/phase-6.md, розділ 2, завдання 6.1). Лише нові таблиці; наявні не чіпаються.
-- invites — одноразові запрошення: у БД лише sha256(код) (hex нижнім регістром), сам код бачить лише учасник.
CREATE TABLE `invites` (
  `id` integer PRIMARY KEY NOT NULL,
  `code_hash` text NOT NULL UNIQUE CHECK (length(`code_hash`) = 64),
  `created_by` integer NOT NULL REFERENCES `users`(`id`),
  `created_at` integer NOT NULL,
  `expires_at` integer NOT NULL CHECK (`expires_at` > `created_at`),
  -- Telegram ID гостя; без FK: рядка users ще немає. UNIQUE — одна людина гасить одне запрошення за все життя.
  `used_by` integer UNIQUE,
  `used_at` integer,
  CHECK ((`used_by` IS NULL) = (`used_at` IS NULL))
);
CREATE INDEX `invites_created_by` ON `invites` (`created_by`, `created_at`);

-- guest_access — активний доступ гостя: now < min(until_ms, GUEST_ACCESS_UNTIL_MS). until_ms — знімок межі на момент входу.
CREATE TABLE `guest_access` (
  `user_id` integer PRIMARY KEY NOT NULL,
  `invite_id` integer NOT NULL UNIQUE REFERENCES `invites`(`id`),
  `granted_at` integer NOT NULL,
  `until_ms` integer NOT NULL CHECK (`until_ms` > `granted_at`)
);

-- Каталог їжі гостя (рішення людини на В2 рев'ю 6.1, phase-6.md розділ 16): оцінка ШІ від гостя видна лише йому.
-- created_by — Telegram ID гостя-автора ai_estimate; NULL — seed і оцінки учасників (спільний каталог). Без FK, як used_by.
ALTER TABLE `foods` ADD `created_by` integer CHECK (`created_by` IS NULL OR `source` = 'ai_estimate');
CREATE INDEX `foods_created_by` ON `foods` (`created_by`) WHERE `created_by` IS NOT NULL;
-- Аліаси оцінок гостя — окремо від спільного food_aliases (там alias — PRIMARY KEY на всіх): та сама назва в учасника
-- й у кожного гостя не конфліктує. Видалення продукту прибирає аліас каскадом (як food_aliases).
CREATE TABLE `private_food_aliases` (
  `user_id` integer NOT NULL,
  `alias` text NOT NULL CHECK (`alias` <> ''),
  `food_id` integer NOT NULL REFERENCES `foods`(`id`) ON DELETE CASCADE,
  PRIMARY KEY (`user_id`, `alias`)
);
CREATE INDEX `private_food_aliases_food` ON `private_food_aliases` (`food_id`);
