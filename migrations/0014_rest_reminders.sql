-- Вимикач таймера відпочинку (docs/spec/phase-5.md, розділ 2, 5.2): 1 — увімкнено (за замовчуванням), 0 — вимкнено.
-- Лише нова колонка; інші таблиці не чіпаються. CHECK прямо в ADD COLUMN (users не перебудовуємо — на неї вказують FK).
ALTER TABLE `users` ADD `rest_reminders` integer DEFAULT 1 NOT NULL CHECK(`rest_reminders` IN (0, 1));
