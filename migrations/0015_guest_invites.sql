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
