-- Рівень новизни (docs/spec/phase-7.md, розділ 2, 7.3b): NULL — людина не вибирала, поводиться як 'off'.
-- novelty_offered_at — коли надіслано одноразову пропозицію рівня. Лише нові стовпці, без перебудови users.
ALTER TABLE `users` ADD `novelty` text CHECK (`novelty` IS NULL OR `novelty` IN ('off', 'some', 'more'));
--> statement-breakpoint
ALTER TABLE `users` ADD `novelty_offered_at` integer;
