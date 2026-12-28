# RUNBOOK

Ручні операції з продом і preview. Команди — з кореня репозиторію. Секрети тут не пишуться ніколи.

| Середовище | Worker | D1 |
|---|---|---|
| preview | `trener-preview` | `trener-preview` |
| production | `trener-prod` | `trener-prod` |

Акаунт Cloudflare пришпилений у `wrangler.jsonc`: `account_id` = `d156e789bad9b2e122115788dc94e006` (користувач `denis.n…`, **Workers Paid**). D1: `trener-preview` = `44417ee0-ea0b-4f96-9051-a6ffd963b803`, `trener-prod` = `cdfc2976-fb96-45ab-b356-a8889d496aa9`. Workers.dev-субдомен — `maistry-gromady`: `https://trener-preview.maistry-gromady.workers.dev`, `https://trener-prod.maistry-gromady.workers.dev`. Time Travel D1 — **30 днів** (Paid).

Історія акаунтів: `286f73de…` (free, до 2026-11-20, `*.koxbe.workers.dev`) → `3d91f589…` (користувач `den.n…`, Workers **Free** — RUNBOOK помилково писав «платний», банер Observability казав Free; `*.adhd-bot.workers.dev`, D1 `trener-preview` `f00d635a-…`, `trener-prod` `c34e8f9c-…`, Time Travel 7 днів) → `d156e789…` (2026-11-22, розділ нижче). Старі Worker і D1 у `3d91f589…` не видаляються — це план відкату. wrangler пріоритезує `account_id` з конфігу над `CLOUDFLARE_ACCOUNT_ID`: команда до іншого акаунта — лише з `--config` (конфіг із його id) і логіном того акаунта.

## Перенос акаунта 2026-11-22 (`3d91f589…` → `d156e789…`)

**Зроблено до людини** (гілка `infra/migrate-cf-paid`, код `main 643ccee`): D1 створено, міграції 0000–0009 на обох; `deploy` preview (`1d651825…`) і prod (`97524778…`), крон `*/15 * * * *`; `/health` → `ok cron=? ok=?` 200 без секретів, POST `/tg/webhook` без секретів → 401 (fail-closed). Preview — порожня БД із сидами (`exercises` 30, `exercise_substitutes` 40, `foods` 106, `food_aliases` 253); дані preview не переносяться (тестові), бекап старого preview лишається в `backups/`.

**Знахідка репетиції: сирий дамп даних у remote D1 не відновлюється.** `wrangler d1 export` пише таблиці в порядку `sqlite_master` (дочірні `exercise_substitutes`, `program_days`, `program_exercises` раніше за батьківські), а remote `execute --file` не тримає `PRAGMA defer_foreign_keys` на весь файл → `FOREIGN KEY constraint failed`, файл відкочується цілком (атомарно — база лишається як до імпорту). Локальна D1 той самий файл приймає, тому `test-restore.mjs` цього не бачив. Лікування — `scripts/import-data.mjs`: INSERT у порядку FK, без PRAGMA (тоді й локальна D1 перевіряє FK суворо), `DELETE FROM cron_state` (рядок, який уже записав крон нового Worker), рядки `sqlite_sequence` без дублів; охорона — ціль порожня (дані лише в `d1_migrations`/`cron_state`); після імпорту — лічильники всіх таблиць і export бази = ті самі оператори INSERT, що в дампі.

**Репетиція** на бекапі 4.4 `prod-20261122-150618-data.sql` (sha256 `c1807077…`): чиста локальна D1 → remote `trener-prod` → 23 таблиці 1:1, 500/500 операторів; `sqlite_sequence` = `ai_usage` 1, `d1_migrations` 10, `meals` 1. Прибрано `time-travel restore trener-prod --env production --bookmark=00000001-00000000-0000512b-2009a8a3065bdb858f85eb9b20004f36` (знятий до імпорту) → `users` 0, `d1_migrations` 10.

**Вимкнення крону без зміни коду** (відпрацьовано на новому preview): `npx wrangler triggers deploy --env <env> --config <конфіг із "crons": []>` — нової версії Worker не створює; свідок — `GET /accounts/<id>/workers/scripts/<name>/schedules` → `[]`. Увімкнення — той самий `triggers deploy` зі звичайним конфігом. ⚠️ Діє не миттєво: на старому проді `schedules` уже було `[]` о 17:13, а тік 17:15:30 ще відпрацював (`cron_state.last_tick_at`), наступного 17:30 не було. Тому між вимкненням і бекапом — ≥ 1 тік, або після бекапу звір export бази з дампом (так і зроблено: 520 = 520).

**Переключення** — людина й агент по черзі, строго в такому порядку (дані старого прода заморожені між кроками 2 і 5):

1. *Людина:* `npx wrangler auth create trener-old` (іменований профіль, experimental) → у браузері увійти як `den.n…` (якщо браузер уже в Cloudflare як `denis.n…` — вийти там або `--browser=false` і відкрити посилання в приватному вікні). Логін нового акаунта (`default`) лишається. Запасний варіант без профілів — `wrangler logout` / `login` у старий і назад.
2. *Людина:* `powershell -ExecutionPolicy Bypass -File scripts\setup-secrets.ps1 -Step pause-webhook` — токен prod-бота → `deleteWebhook` **без** `drop_pending_updates`; Telegram тримає нові повідомлення до 24 год.
3. *Агент, профіль `trener-old`, конфіг старого акаунта* (`git show 643ccee:wrangler.jsonc > wrangler.old.jsonc`, у git не комітиться): крон старих `trener-prod` і `trener-preview` → `[]` (спершу крон, потім бекап — інакше тік між бекапом і вимкненням пише в базу, якої вже немає в дампі) → `WRANGLER_CONFIG=wrangler.old.jsonc WRANGLER_PROFILE=trener-old BACKUP_DIR="D:/01CLOud CODE/Тренер/backups" bash scripts/backup-prod.sh production` (і `preview`) → sha256 → bookmark старого прода. Worker і D1 старого акаунта **не видаляються**.
4. *Агент:* `node scripts/import-data.mjs "<prod-…-data.sql>" --env production` → `Рядки (дамп = БД)` = рядок, який надрукував бекап зі старої БД.
5. *Людина:* `powershell -ExecutionPolicy Bypass -File scripts\setup-secrets.ps1 -Only production` — секрети + вебхук на `trener-prod.maistry-gromady.workers.dev` (`drop_pending_updates: false` → накопичене доходить). Скрипт відмовляє, поки в `users` нової БД 0 рядків.
6. *Агент:* `/health`; Observability нового акаунта — перший `POST /tg/webhook` `ok` і тік крону; `SELECT max(created_at) FROM processed_updates` — новий час.

### Що сталося (2026-11-22, UTC)

- **16:41–16:48 крок 0** (preview): 4 секрети, `set-webhook preview` → `@Tokarenko_trener_preview_bot`, хост `trener-preview.maistry-gromady.workers.dev`; перший `/start` у новому `trener-preview` — 16:48:36 (`processed_updates` 1). Перша спроба впала: `set-webhook` під голим node → `ERR_MODULE_NOT_FOUND src/domain/plan` (імпорт без `.ts` у `texts.ts`) — виправлено, `scripts/test-entrypoints.mjs` запускає кожен `scripts/*.ts` справжнім node.
- **Крок 1:** `auth create trener-old` — дві перші спроби впали («Consent denied» — не натиснуто «Allow»; тайм-аут 2 хв), третя з `--browser=false` у приватному вікні — ✅. `whoami --profile` не існує: свідок профілю — читання старого акаунта (`d1 list --config wrangler.old.jsonc --profile trener-old`).
- **17:00 недільний звіт** — ще зі старого прода (свідок 4.4). **Крок 2:** `deleteWebhook` (вебхук до — `trener-prod.adhd-bot.workers.dev`, після — порожній, pending 0).
- **17:13 крок 3:** крони старих `trener-prod` і `trener-preview` → `[]` (API `schedules`); Worker і D1 старого акаунта на місці. Бекап старого прода `prod-20261122-171313.sql` (sha256 `6a5b3d6d…`) + `-data.sql` (`49370a5a…`), preview — `preview-20261122-171324.sql` (`efdb7de0…`) + `-data.sql` (`2ed1ec17…`), стабільна тека `D:CLOud CODEТренерackups`. Bookmark старого прода — `000000e0-00000000-0000512b-dbd7270fafa4fe4bd63a7dd9900ee92e`. Тік 17:15:30 старого крону ще відпрацював після вимкнення (див. «Вимкнення крону»): export старої бази о 17:33 = дамп 17:13 рядок у рядок (520 = 520, крім `cron_state`), `reminders_sent` 3 і там, і там — даних не втрачено. Тіку 17:30 на старому не було.
- **17:14:32 крок 4:** `import-data.mjs` у новий `trener-prod` (bookmark до імпорту `0000000e-00000000-0000512b-33dfa92e6584cc04b6ed526cd999b8cf`; той самий файл спершу — у локальну D1): 22 таблиці = стара БД (`users` 1, `user_profiles` 1, `programs` 1, `program_days` 2, `program_exercises` 12, `exercises` 30, `exercise_substitutes` 40, `body_weights` 3, `foods` 106, `food_aliases` 253, `meals` 1, `meal_items` 1, `nutrition_targets` 1, `ai_usage` 5, `ai_proposals` 1, `chat_turns` 6, `reminders_sent` 3, `processed_updates` 48, `cron_state` 1, решта 0), вміст 520/520. Тік нового крону 17:15:39 до секретів — помилка без заявок (`runReminders` без токена кидає до будь-якої заявки), `last_ok_at` не зрушив.
- **17:16:53 крок 5:** секрети prod (версія `22249f6c`, Secret Change), «PROD database users: 1», перевірка Worker 200, `set-webhook production` → `@Tokarenko_trener_bot`, хост `trener-prod.maistry-gromady.workers.dev`, pending 0. Перший апдейт у новому проді — 17:17:37 (`processed_updates` 48 → 49, `/progres`; до 17:18:07 — 50).
- **Свідки 17:30 (крок 6):** API Observability токену wrangler заборонене (Forbidden) — свідок `wrangler tail --env production` (17:19–17:33, живість — власні `GET /health`): тік 17:30:39 `outcome: ok`, `exceptions: []`, `cpuTime` 13 мс, wall 878 мс, `cron tick {sent:0, skipped:1, released:0, errors:0}`, версія `22249f6c`; `cron_state.last_ok_at` = 17:30:39; `/health` → `ok cron=3m ok=3m`. `reminders_sent` 3 (weigh 21.11, weigh 22.11, report 22.11 17:00:30 — зі старого прода), дублів за `(user_id, kind, local_date)` 0.

**Відкат на старий акаунт** (`3d91f589…`; його Time Travel — 7 днів, Free):
- *До кроку 5* (вебхук ще не на новому): база старого прода не змінювалась. Крон назад — `triggers deploy --env production --config wrangler.old.jsonc --profile trener-old`; секрет вебхука ніде не записаний, тож вебхук — заново: `git worktree add ../trener-old 643ccee`, `npm ci`, wrangler залогінений у старий акаунт, `powershell -ExecutionPolicy Bypass -File scripts\setup-secrets.ps1 -Only production` зі **старого** checkout (його скрипт за замовчуванням ставить `trener-prod.adhd-bot.workers.dev`; `ANTHROPIC_API_KEY` у старому Worker уже є).
- *Після кроку 5*, коли в новому вже є нові записи: спершу `npm run backup:prod` нового прода, далі те саме, що вище, а нові дані — `import-data.mjs` у **порожню** D1 старого акаунта (`d1 create`, міграції, `database_id` у старому конфігу, `deploy`), бо в непорожню базу скрипт не пише.

## Секрети (одноразово на середовище)

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN --env preview
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET --env preview
npx wrangler secret put ALLOWED_TELEGRAM_IDS --env preview
```

⚠️ **Перед `secret put` у проді** (і скриптами, що його викликають: `setup-secrets.ps1`, `set-anthropic-key.ps1`): остання версія за `versions list` має бути тією, що на 100% у `deployments list`. Інакше API відмовить («the latest version of your Worker isn't currently deployed»), а запропоновані в помилці виходи задеплоять незадеплоєну версію — після 5.4 це може бути збірка відкату (код до Фази 5). Що робити — «Реліз Фази 5», ⚠️ під кроком 2 плану відкату.

Зазвичай — одним скриптом (з 2026-11-22 він кладе й `ANTHROPIC_API_KEY`, питає його раз на обидва середовища, і ставить вебхук): `powershell -ExecutionPolicy Bypass -File scriptssetup-secrets.ps1 [-Only preview|production]`; prod він не чіпає, поки в `users` нової БД немає рядків (`-AllowEmptyProd` — свідомо). Вручну — команди вище. Для прода — те саме з `--env production` і токеном prod-бота. `TELEGRAM_WEBHOOK_SECRET` — випадковий рядок `A-Z a-z 0-9 _ -`, 1–256 символів (обмеження Telegram), наприклад `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. `ALLOWED_TELEGRAM_IDS` — ID через кому; порожній = доступу немає нікому.

## Вебхук

У терміналі, де задані `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (ті самі, що в `wrangler secret`) і `WORKER_URL` (`https://trener-preview.<subdomain>.workers.dev`):

```bash
npm run set-webhook -- preview
```

Скрипт друкує `@username` бота — звір, що це бот потрібного середовища. Повторний запуск безпечний.

## Профіль бота (назва, аватарка, меню, опис)

Два боти мають відрізнятися з першого погляду: робочий — «💪 Тренер», тестовий (`@Tokarenko_trener_preview_bot`) — «🧪 Тренер · тест». Оформлення — `BOT_PROFILES` у `src/bot/texts.ts`, аватарки — `assets/bot/` (SVG-джерело, PNG 640×640, JPG для Telegram; перегенерація — `python assets/bot/render.py`). Токен вводиш прихованим вводом, не аргументом; по одному боту за запуск:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\set-bot-profile.ps1 preview
powershell -ExecutionPolicy Bypass -File scripts\set-bot-profile.ps1 production
```

Скрипт спершу питає `getMe` і відмовляє (нічого не змінивши), якщо токен не того бота: preview — лише `@Tokarenko_trener_preview_bot`, production — будь-який інший. Далі читає назву, меню команд, опис і короткий опис (`getMyName`, `getMyCommands`, `getMyDescription`, `getMyShortDescription`) і пише лише різницю («без змін»). Аватарку Telegram прочитати не дає, тож `setMyProfilePhoto` (Bot API, лише JPG) виконується щоразу; `-NoPhoto` пропускає. `set-webhook` теж виставляє меню команд.

## Чек-лист «міграція прода»

Строго по порядку. Збій на кроці — не йти далі.

1. **Бекап:** `npm run backup:prod` → `backups/prod-YYYYMMDD-HHMMSS.sql` (повний) і `…-data.sql` (лише дані — для відновлення, розділ «Відкат пізніше ніж за 7 днів»). Скрипт падає з кодом ≠ 0 і видаляє обидва файли, якщо export не вдався, у повному немає `CREATE TABLE` якоїсь таблиці або кількість `INSERT` таблиці в дампі даних ≠ `COUNT(*)` у БД (запис посеред бекапу — повтори). Виняток — порожня БД (перший реліз): порожній список таблиць дозволений, лише якщо export рівно `PRAGMA defer_foreign_keys=TRUE;`. Тест — `npm run test:scripts` (стаб wrangler, 8 випадків + репетиція відновлення на локальній D1).
2. **Bookmark і знімок «до»:** `npx wrangler d1 time-travel info trener-prod --env production` → записати `bookmark` (у нотатку релізу, не в git). Знімок лічильників — **одним** `SELECT (SELECT count(*) FROM users) users, (SELECT count(*) FROM workouts) workouts, …` (довгий `UNION ALL` D1 відхиляє: `too many terms in compound SELECT`); той самий запит — після релізу.
3. **Міграція:** `npm run db:migrate:prod` (`wrangler d1 migrations apply DB --remote --env production`).
4. **Деплой коду:** `npm run deploy:prod -- --message "main <sha> (<завдання>)"` — без `--message` версію не звірити з `main` у `deployments list`. Це довільний рядок, не sha збірки: вміст підтверджує `/health` — `v=<8 символів id версії>` (binding `CF_VERSION_METADATA`, збігається з `deployments list`); `--tag <sha>` у `deploy:prod` додає ще й `tag=<sha>`.
5. **Smoke:** `/start` prod-боту → привітання; `npx wrangler tail --env production --format json > файл` **запущений до натискань** і з перевіркою росту файлу (власний `curl /health` → у файлі з'явилась подія). Критерій — події `POST /tg/webhook`, `outcome: ok`, `exceptions: []`, `cpuTime` натискань; лише `GET /health` у файлі — не smoke.
6. **Збій після міграції** — для міграцій, що **ламають старий код** (перейменування/видалення): `npx wrangler d1 time-travel restore trener-prod --env production --bookmark=<записаний на кроці 2>`, потім задеплоїти попередній коміт. Для міграцій, що лише **додають** (Фаза 2), порядок інший — спершу `wrangler rollback`, базу лише за пошкодження даних: розділ «План відкату Фази 2». ⚠️ **Після Фази 5** (`5ace8a3`) «попередній коміт» і `wrangler rollback` на версію до неї API відхиляє (клас DO `RestTimer`, 100402): відкат коду — лише версією з цим класом, розділ «Реліз Фази 5» → «План відкату Фази 5» (рев'ю 5.4, Д1). Актуальна ціль після 6.2 — `98b340ce`, розділ «Реліз Фази 6» → «План відкату Фази 6».

## Реліз 7.1 — каталог 31–56 (міграція `0016_exercise_pool`)

Одразу при мержі 7.1, за чек-листом вище: `npm run backup:prod` → `npm run db:migrate:prod` → `npm run deploy:prod`. **Порядок обов'язковий:** новий код на схемі без `exercises.pool` падає на `/trening` і «🔁 Замінити», а старий код на новій схемі працює. Тому жоден деплой `main` після мержу 7.1 не йде без застосованої `0016`. Відкат коду — `wrangler rollback` без змін у базі. Сид прода не запускати: вправи 31–56 несе сама міграція.

До й після міграції, перед деплоєм: `SELECT count(*) ex, max(id) max_id, sum(id = 1) has1, (SELECT count(*) FROM exercise_substitutes) subs FROM exercises`. До — `30, 30, 1, 60`, після — `56, 56, 1, 115` і `SELECT count(*) FROM exercises WHERE pool IS NULL` = 0. Інше — стоп: `WHERE EXISTS` і `ON CONFLICT DO NOTHING` пропускають вставки мовчки. Перед міграцією запиши bookmark Time Travel; частковий стан руками не лагодь.

**Факт 2026-12-24:** бекап `prod-20261224-111107`, bookmark `00000d4a-00000000-0000514b-454bdf6676ae127194f7abe908a150e1`; до `30, 30, 1, 60`, після `56, 56, 1, 115`, `pool IS NULL` 0; вправи 1–30, `sets` (240), `program_exercises` (113), `workouts` (24) без змін. Прод `a0143951` (`82f901b`), ціль відкату коду `085a7a4e`.

## Реліз 7.3a — знімок тренування (міграція `0017_workout_slots`)

Одразу при мержі: перевір, що активних тренувань немає (`SELECT count(*) FROM workouts WHERE status = 'active'` = 0; є - знімка в них не буде, і це теж працює) → `npm run backup:prod` → bookmark → `npm run db:migrate:prod` → `npm run deploy:prod`. **Порядок обов'язковий:** новий код без таблиці падає на `/trening`, `/prohrama`, «Останні тренування», кнопках вправи й нагадуваннях (для smoke бери `/prohrama`: читає нову таблицю й нічого не створює); старий код на новій схемі працює. Міграція створює лише порожню таблицю: після неї `workout_slots` = 0, решта лічильників ті самі. Після першого тренування - рядків стільки, скільки слотів у дні. Відкат коду - `wrangler rollback <id версії>` без змін у базі: тренування без знімка читаються за програмою.

**Факт 2026-12-24:** бекап `prod-20261224-125901`, bookmark `00000d53-00000000-0000514b-01b416eb02b484b3db792a4efe4320a7`; до й після: `workouts` 24, `workout_sets` 240, `program_exercises` 113 (та сама контрольна сума), `workout_slots` 0. Прод `e1ad4a95` (`1540d4d`), ціль відкату `a0143951`.

## Реліз 7.3b — рівень новизни (міграція `0018_users_novelty`)

Порядок той самий: бекап → bookmark → `npm run db:migrate:prod` → `npm run deploy:prod`. Новий код без стовпця `users.novelty` падає на кожному призначенні ваги; старий код на новій схемі працює. Після міграції: `SELECT count(*) FROM users WHERE novelty IS NOT NULL OR novelty_offered_at IS NOT NULL` = 0, решта лічильників ті самі. `NOVELTY_ENABLED = false`: люди нічого не бачать до 7.4. Відкат коду - `npx wrangler rollback e1ad4a95-0db5-44e2-a9c5-cb375ab9cc9f --env production`, базу не чіпати: нові стовпці старому коду не заважають.

**Факт 2026-12-24 (7.3b і 7.3c разом):** бекап `prod-20261224-143516`, bookmark `00000d5c-00000000-0000514b-0fd4f721bb805ce56419a42c4654a02c`; до й після: `workouts` 24, `workout_sets` 240, `program_exercises` 113 (та сама сума), `workout_slots` 0; рівнів і карток 0. Прод `f2a332b0` (`437d099`), ціль відкату `e1ad4a95`.

## Реліз 7.3c — картки новизни (міграція `0019_novelty_offers`)

Порядок той самий: бекап → bookmark → міграція → деплой. Міграція створює порожню таблицю; після неї `novelty_offers` = 0, решта лічильників ті самі. Поки `NOVELTY_ENABLED = false`, новий код таблиці не читає й працює і без неї, але порядок не міняй.

## Реліз 7.3d — «Зайнято» й «Коротше»

**Факт 2026-12-24 (разом із гостями до 31.01.2027):** бекап `prod-20261224-151119`, bookmark `00000d63-00000000-0000514b-aa71830a12feca75ae447e3fa6271faf`; 10 гостям `until_ms` → 1801432800000. Прод `a1ee5702` (`d8c0812`) - це тепер ціль відкату коду.

## Реліз 7.3e — виклик дня (міграція `0020_challenges`)

Окремого релізу немає: їде разом із 7.4. Міграція створює порожню таблицю `challenges`, решта лічильників ті самі. Після ввімкнення новизни код читає її після кожної оцінки, тож порядок «міграція → деплой» обов'язковий.

## Реліз 7.4 — новизну ввімкнено (і міграція `0020_challenges`)

Цей реліз накочує й міграцію 0020 (на проді остання `0019`; preview відстає, там чекають `0016`-`0020`). Спершу `npx wrangler d1 migrations list DB --remote --env production`: незастосована лише `0020`. Якщо її там уже накотили раніше - стоп: файл змінювали (стовпець `record`), вдруге він не виконається, потрібна окрема `0021` з `ALTER TABLE`. Далі: `npm run backup:prod` → bookmark → лічильники → `npm run db:migrate:prod` → `npm run deploy:prod` → `/health`. **Порядок «міграція → деплой» обов'язковий.** Після міграції `SELECT count(*) FROM challenges` = 0 і є стовпець `record`; `sum(id*exercise_id*sets)` з `program_exercises` і рядки `workout_sets` до й після ті самі: програм ніхто не міняє. Що побачать люди: [⋯ Ще] і [⏱ Коротше], кнопку «🆕 Новизна» в `/nalashtuvannia`, а після оцінки, якщо готових тренувань уже 6, - одну пропозицію рівня.

**Факт 2026-12-24:** бекап `prod-20261224-190322`, bookmark `00000d78-00000000-0000514b-43172fef8a086367d6619cbc3a90d021`; до й після: `workouts` 24, `workout_sets` 240, `program_exercises` 113 (та сама сума 272740), `workout_slots` 0, відкритих тренувань 0; `challenges` 0, `record` є. Прод `5a784bc4-603b-492e-b1f8-60563b695da3` (`c7fc163`), `/health` ok, крон 21:15 відпрацював. Живий Telegram не перевірено.

**Відкат видимого (перший вибір):** `NOVELTY_ENABLED = false` і деплой. Рівні, знімки й історія лишаються, початі тренування дочитуються.

**Відкат версії** - лише коли зламано сам знімок, на `a1ee5702` (прод до цього релізу, новизна вимкнена); таблиця `challenges` старому коду не заважає. Спершу дві перевірки: `SELECT count(*) FROM workout_slots sl JOIN workouts w ON w.id = sl.workout_id WHERE w.status = 'active' AND (sl.fresh = 1 OR sl.sets < sl.plan_sets)` - відкриті тренування зі свіжою вправою чи коротким днем; `SELECT count(*) FROM novelty_offers WHERE status IN ('a', 'b')` - прийняті заміни: вони в програмі людини, відкат коду їх не скасовує.

## Реліз 8.2a — «Болить» (міграція `0021_pain_events`)

`npx wrangler d1 migrations list DB --remote --env production`: незастосована лише `0021`. Далі: `npm run backup:prod` → bookmark → лічильники → `npm run db:migrate:prod` → `npm run deploy:prod` → `/health`. **Порядок «міграція → деплой» обов'язковий:** новий код без таблиці падає на `/trening`, `/prohrama`, кнопках вправи й ранковому нагадуванні. Старий код на новій схемі працює. Міграція створює лише порожню таблицю: `SELECT count(*) FROM pain_events` = 0, `workouts`, `workout_sets`, `program_exercises` ті самі.

**Факт 2026-12-24:** бекап `prod-20261224-212355`, bookmark `00000d84-00000000-0000514b-1221e24ed77d8aa741151236b8d206e7`; до й після: `workouts` 24, `workout_sets` 240, `program_exercises` 113 (сума 272740), відкритих тренувань 0; `pain_events` 0. Прод `371f06b6-f42b-468a-a85e-03401b733431` (`91880a1`), `/health` ok; попередня версія - `c69d1c64-d7d1-4f4d-b073-436df842518c`. Живу перевірку нижче не зроблено.

**Перевірка після деплою (тестовий акаунт):** `/trening` → [⋯ Ще] → [🩹 Болить] → [🛑] → окреме повідомлення з «103» → [↩️ Помилково] → екран вправи, `pain_events` = 0. Відпочинок, що йшов, гасне й не нагадує.

**У логах:** `pain_send_failed` - Telegram не прийняв Е1/Е2 (номер спроби); `update failed` поруч і 500 вебхуку - людина не побачила нічого, Telegram повторить. `pain_step_failed` з `step: record` - текст дійшов, позначка ні. Кнопки [🩹 Болить] і [🛑] навмисно минають перевірку доступу й дедуп (`src/app.ts`).

**Відкат коду** - на попередню версію (`npx wrangler versions list --env production`), базу не чіпати. Перед ним: `SELECT count(*) FROM workouts w JOIN pain_events p ON p.workout_id = w.id WHERE w.status = 'active'` - у цих людей після відкату старий екран знову дасть підходи після 🛑 і повну вагу. Стирати 60-денні позначки старий крон не вміє: якщо відкат надовго - `DELETE FROM pain_events WHERE created_at < <зараз − 60 днів, мс>` руками.

**Це дані про здоров'я.** Рядки з `pain_events` не вставляй у звіти, задачі й чат; для перевірок бери лише `count(*)`. Бекап і Time Travel тримають їх довше за 60 днів.

## Реліз 8.2b — бот пам'ятає біль (без міграції)

Нових таблиць і колонок немає: потрібна `0021_pain_events` з релізу 8.2a (`npx wrangler d1 migrations list DB --remote --env production` - незастосованих немає). Далі: `npm run backup:prod` → `npm run deploy:prod` → `/health`.

**Що зміниться в людей з позначками за 60 днів:** на вправі з болем - 80 % ваги й рядок «🩹 Минулого разу…»; після 🛑 - рядок на розмінці; такі вправи новизна не пропонує; після другої позначки в іншому тренуванні й своєчасної оцінки - картка заміни в програмі. У людей без позначок екрани й ваги ті самі, що в 8.2a.

**Перевірка після деплою (тестовий акаунт):** `/trening` → [⋯ Ще] → [🩹 Болить] → [🛑] → в Е3 є «щоб почати легше» → `/trening`: на розмінці «зупинились через самопочуття», на тій вправі легша вага.

**Факт 2026-12-25:** бекап `prod-20261224-224738`, міграцій немає; лічильники до й після ті самі (`workouts` 24, `workout_sets` 240, `program_exercises` 113). Прод `52f38151-0742-4897-ae7a-93a7f35b61f0` (`b84e679`), `/health` ok; попередня версія - `371f06b6-f42b-468a-a85e-03401b733431`.

**У логах:** `pain_card_failed` - картку не зібрано чи не надіслано; оцінка й підсумок при цьому є. Вправу й рівень болю в логи не пишемо.

**Відкат коду** - на попередню версію, базу не чіпати: вага повернеться повна, кнопки карток `e:c:…` відповідатимуть «Кнопка застаріла», прийняті заміни в програмі лишаться.

## Реліз 8.2d - після 🛑: картки за зоною, вага за два рази (без міграції)

**Випущено 2026-12-28, 10:14 UTC:** `2c852999-2d16-426e-a605-0a99d581afb6` (`7cde2e3`). Міграцій, секретів і змінних немає. Бекап `prod-20261228-101351`, bookmark `00000ef4-00000000-0000514f-9e4c93ebdbe2a44f9e8f8487189cb84c`. Лічильники до й після однакові: w 25, s 252, pe 113, pn 0, a 0. Після тіку 10:15 UTC `/health` - `ok cron=0m ok=0m v=2c852999`. Перевірка тестовим акаунтом не робилась.

**Що зміниться.** Лише для тих, хто тиснув 🛑: закрита 🛑 на іншу зону карток більше не глушить, незакрита чи на ту саму - глушить, і після показу картки теж; вага вертається за два спокійні тренування (45 → 50 → 60) з рядком-поясненням; звіт у день 🛑, навіть без [🏁], - порада, без заклику й наступного дня. Хто «Болить» не тиснув або мав лише дискомфорт - без змін.

**Відкат коду** - `npx wrangler versions deploy 2db768a4-6e9a-4786-a76e-24b8e9aa6872@100% --env production -y --message "rollback 8.2d"` (`d42c3ee`), базу не чіпати. Після відкату: повна вага знову за одне спокійне тренування; хто вже зробив проміжне (50), отримає далі не 60, а 50 × 7; будь-яка 🛑 за 60 днів глушить картку обмеження; [✅ Замінити] після 🛑 міняє програму; картка заміни знову показується за незакритої 🛑 на іншій вправі; недільний звіт без [🏁] знову кличе на `/trening` і питає ШІ.

**Перевірка (тестовий акаунт):** вправа з історією → [🛑] → [🏁] → наступної доби легша вага → після спокійного тренування «🩹 Після зупинки повертаємо вагу поступово…». Прибрати: `DELETE FROM pain_events WHERE user_id = <тестовий>`.

## Реліз 8.2c + R-8 - картка обмеження й тиша після 🛑 (без міграції)

**Випущено 2026-12-28, 07:41 UTC:** `2db768a4-6e9a-4786-a76e-24b8e9aa6872` (`d42c3ee`), за «так» Дениса. Бекап `prod-20261228-074016`, bookmark `00000ee8-00000000-0000514f-50ea57f4490afc518f761a5d098fa842`. Лічильники до й після однакові: w 25, s 252, pe 113, pn 0, a 0. Перевірка тестовим акаунтом не робилась.

Міграцій немає: `npx wrangler d1 migrations list DB --remote --env production` - незастосованих немає (остання `0021_pain_events`). До деплою:

1. `npm run backup:prod`.
2. Лічильники «до»: `SELECT (SELECT count(*) FROM workouts) w, (SELECT count(*) FROM workout_sets) s, (SELECT count(*) FROM program_exercises) pe, (SELECT count(*) FROM pain_events) pn, (SELECT count(*) FROM workouts WHERE status = 'active') a`. Відкриті тренування (`a`) деплой не зачіпає.
3. `npm run deploy:prod` → `/health` ok із новою версією → ті самі лічильники (рости можуть лише від живих дій).
4. Крон: дочекатися тіка `*/15` і подивитись `/health` (`cron`, `ok` свіжі) та `cron tick` з `errors: 0`. Перше ранкове нагадування - о `remind_time` тренувального дня.

**Що зміниться.** Усім, у кого є обмеження: рядок «⚠️ У програмі є вправи…» у `/prohrama`, після збереження обмежень і на розминці (там - лише сьогоднішні вправи). Після болю у двох вправах однієї зони - картка обмеження. Після 🛑: тієї ж доби й щонайменше 12 годин `/trening` не починає тренування, а нагадування мовчить; поки 🛑 незакрита й ще 14 днів - без +1 підходу, свіжих, карток новизни й виклику; нагадування й недільний звіт починаються з поради, звіт без коментаря ШІ. Хто «Болить» не тиснув - інших змін немає.

**Перевірка після деплою (тестовий акаунт):** `/trening` → [⋯ Ще] → [🩹 Болить] → [🛑] → [🏁] → `/trening`: «🛑 Поки не тренуйся…», без кнопок. Прибрати після себе: `DELETE FROM pain_events WHERE user_id = <тестовий>`.

**У логах:** `pain_card_failed` - позначок чи картки не прочитали, новизна цього разу мовчить; `pain_step_failed` з `step: lighter` - Е3 надіслано без «щоб почати легше»; `limit_warning_failed` - екран є, рядка про обмеження немає. Вправи й рівня болю в логах немає.

**Відкат коду** - `npx wrangler versions deploy 52f38151-0742-4897-ae7a-93a7f35b61f0@100% --env production -y --message "rollback 8.2c + R-8"` (8.2b, `b84e679`), базу не чіпати. Після відкату: `/trening` одразу після 🛑 знову дає вправи й +1 підхід можливий; кнопки `e:g:…` і `e:plan` відповідають «Кнопка застаріла»; додані обмеження лишаються в профілі, попередження про них немає.

## Гості: змінити дату

Діє менша з двох дат: `GUEST_ACCESS_UNTIL_MS` (`src/config.ts`) і `guest_access.until_ms`, знята при вході гостя. **Скоротити всім** - досить константи й деплою. **Продовжити** - константа, деплой, а тоді, після `npm run backup:prod`, рядки зі старою спільною датою: `UPDATE guest_access SET until_ms = <нова> WHERE until_ms = <стара>`. Гостя, якого відкликали окремо (інша `until_ms`), умова не чіпає.

## Відкат через Time Travel

- Time Travel тримає історію **30 днів на Paid** (7 на Free). Акаунт `d156e789…` — Paid за словами людини (2026-11-22); API підписок токеном wrangler не читається (Authentication error), тариф у Billing не звірено агентом. Bookmark — точка в часі; restore повертає БД цілком у цей стан.
- ⚠️ Restore відкочує **всі** дані, записані після bookmark, — не лише зміни міграції. Тренування, записані між міграцією й відкатом, зникнуть: перед restore зроби ще один `npm run backup:prod`, щоб їх можна було дістати вручну.
- Без записаного bookmark: `npx wrangler d1 time-travel restore trener-prod --env production --timestamp=2026-10-23T12:00:00Z`.
- Перевірка після restore: `npx wrangler d1 execute trener-prod --remote --env production --command "SELECT name FROM d1_migrations"`.
- **Репетиція на preview (4.4, 2026-11-22 15:09 UTC):** `time-travel info trener-preview --env preview` → bookmark; `INSERT` тестового `processed_updates` (update_id 999000044) → рядок є, усього 63; `time-travel restore trener-preview --env preview --bookmark=<записаний>` → рядка немає, усього 62. Прапорця `--yes` у `restore` немає (`Unknown argument: yes`); у неінтерактивному запуску (`CI=1`, stdin не термінал) wrangler сам відповідає «yes» на «OK to proceed» — restore у скрипті не має запобіжника, перевір `--env` і ім'я БД до запуску. Результат дає bookmark для скасування («To undo … restore to the previous bookmark»).

## Відкат пізніше ніж за 7 днів

Time Travel уже не дістає (на Paid — 30 днів) — лише файли з `backups/`. **Повний дамп `prod-<дата>.sql` у чисту БД не відновлюється** (R-2 В1): `wrangler d1 export` пише `INSERT INTO exercise_substitutes` до `CREATE TABLE exercises` → `no such table: main.exercises`. Відновлюємо схему міграціями, дані — з `prod-<дата>-data.sql` (`backup:prod` пише його поруч: `--no-schema`, без рядків `d1_migrations`, кількість рядків кожної таблиці звірена з `COUNT(*)`):

1. Код — на коміті, міграції якого збігаються з `INSERT INTO "d1_migrations"` у повному дампі (новіші міграції, що перейменовують/видаляють, дамп даних не прийме).
   ⚠️ **Дамп, знятий до `0016_exercise_pool`** (її немає в `d1_migrations` дампу): кроки 1–5 — на останньому коміті `main` без `migrations/0016_exercise_pool.sql` (`108d103`); потім `git switch main && npm run db:migrate:prod` — `0016` накотить `pool`, вправи 31–56 і заміни на вже наповнений каталог (повторний запуск нічого не робить), і лише тоді крок 6. Не накочуй `0016` на порожню БД **перед** імпортом: вона запишеться виконаною, а `import-data.mjs` старий дамп не прийме (звірка вмісту: колонка `pool`). Репетиція обох дампів — `scripts/test-restore.mjs`.
2. `npx wrangler d1 create trener-prod-restore` → у `wrangler.jsonc` `env.production.d1_databases[0].database_id` = id нової БД (поки не деплоїти).
3. `npm run db:migrate:prod` — схема в новій БД.
4. `node scripts/import-data.mjs backups/prod-<дата>-data.sql --env production` (не `d1 execute --file` сирого дампу: remote D1 відкидає його на FK — розділ «Перенос акаунта 2026-11-22»; скрипт сам звіряє лічильники й вміст).
5. Звірка: лічильники таблиць (одним `SELECT (SELECT count(*) FROM …) …`) = рядок `Рядки (дамп = БД): …`, який надрукував `backup:prod`.
6. `npm run deploy:prod -- --message …`; smoke `/start`. Стару БД не видаляти, поки нова не пропрацює тиждень.

Рецепт репетирується в CI на локальній D1: `scripts/test-restore.mjs` (у `npm run test:scripts`) — дані з FK у різні боки → справжній `backup-prod.sh` → кроки 3–4 у чисту БД → ті самі лічильники всіх таблиць. Імпорт іде без `PRAGMA defer_foreign_keys`, тож локальна D1 перевіряє порядок FK так само суворо, як remote. Remote-відновлення відрепетирувано 2026-11-22 у порожній `trener-prod` нового акаунта (500/500 операторів), репетицію прибрано Time Travel.

## Відкат міграції 0000 (users, processed_updates)

D1 не має down-міграцій. Варіанти — від кращого:

1. **Time Travel** на bookmark до міграції (розділ вище).
2. **Вручну** (лише якщо даних у таблицях ще немає або вони не потрібні):

   ```bash
   npx wrangler d1 execute trener-prod --remote --env production --command "DROP TABLE IF EXISTS processed_updates; DROP TABLE IF EXISTS users; DELETE FROM d1_migrations WHERE name = '0000_users_processed_updates.sql';"
   ```

   Для preview — `trener-preview` і `--env preview`. Рядок у `d1_migrations` треба прибрати, інакше `migrations apply` вважатиме міграцію застосованою.

## Сид каталогу й програми (фаза 1)

Бот без програми відповідає «Програму не знайдено — запусти сид». Сид ідемпотентний: повторний запуск нічого не дублює.

1. Міграції середовища застосовані (`npm run db:migrate:preview` / `:prod`).
2. Власник хоч раз написав боту `/start` — програму отримує кожен профіль з `users` без активної програми; без профілю сид кладе лише каталог.
3. `npm run seed:preview` (або `seed:prod`, `seed:local`): SQL іде в `.seed.sql` (у `.gitignore`), далі `wrangler d1 execute --file`.

Хибне припущення про крок чи мінімум ваги → правка `CATALOG` у `scripts/seed-core.ts` і повторний сид (каталог — upsert за `slug`). Програму, дні й слоти повторний сид не змінює — лише дописує відсутні.

### Сид продуктів (Фаза 3, 3.1)

Каталог продуктів — окремий сид: `npm run seed:foods:preview` (або `:prod`, `:local`) → `.seed-foods.sql` → `wrangler d1 execute --file`. Потребує міграції `0007`. Ідемпотентний (ключ — `foods.fdc_ref`): повтор — 0 записаних рядків. **Сид продуктів — до першого фото** (Д2 рев'ю 3.1): `ON CONFLICT (alias) DO NOTHING` віддав би аліас уже наявному `ai_estimate`. Після сиду: `SELECT COUNT(*) FROM foods f WHERE NOT EXISTS (SELECT 1 FROM food_aliases a WHERE a.food_id = f.id)` має бути 0. Перебудова `scripts/foods-seed.json` з мапи — `node scripts/build-foods-seed.ts <папка CSV SR Legacy> <дата>` (CSV: fdc.nal.usda.gov, SR Legacy 2018-04; не комітиться); скрипт падає на розбіжності опису з `fdc_desc` і на дубль аліаса.

## Відкат міграції 0001 (тренування)

Як для 0000: Time Travel або вручну, діти раніше батьків (FK):

```bash
npx wrangler d1 execute trener-preview --remote --env preview --command "DROP TABLE IF EXISTS workout_sets; DROP TABLE IF EXISTS workouts; DROP TABLE IF EXISTS program_exercises; DROP TABLE IF EXISTS program_days; DROP TABLE IF EXISTS programs; DROP TABLE IF EXISTS exercise_substitutes; DROP TABLE IF EXISTS exercises; DELETE FROM d1_migrations WHERE name = '0001_workouts.sql';"
```

## Репетиція бекапу на preview

```bash
bash scripts/backup-prod.sh preview
```

Той самий export, файл `backups/preview-YYYYMMDD-HHMMSS.sql`. `backups/` у `.gitignore`.

## Перший реліз прода — факти (2026-11-19)

Worker `https://trener-prod.adhd-bot.workers.dev` (до переносу 2026-11-20 — `trener-prod.koxbe.workers.dev`, старий акаунт), D1 `trener-prod` (`c34e8f9c-…`; до переносу `cb3ae401-…`), крон `*/15 * * * *`. Що відрізнялось від написаного вище:

- **Бекап порожньої БД.** `backup:prod` на БД без таблиць раніше падав («Не вдалося прочитати список таблиць») — export порожньої БД це один рядок `PRAGMA defer_foreign_keys=TRUE;` (32 байти). Тепер порожній список таблиць дозволений, лише якщо export рівно `PRAGMA defer_foreign_keys=TRUE;` (будь-що інше — помилка); скрипт друкує, що перевірку пропущено. Для БД із таблицями поведінка незмінна.
- **Порядок «міграція → сид → деплой» і сид без профілю.** Сид до першого `/start` кладе лише каталог (18 вправ, 18 замін), програму отримує профіль з `users`. Тому після `set-webhook production` і першого `/start` власника — ще раз `npm run seed:prod` (ідемпотентний), і лише тоді `/trening`.
- **Worker без секретів — fail-closed.** Після `deploy:prod`, до секретів, будь-який POST на `/tg/webhook` дає 401 (з секретом і без) — прод безпечно лишати так.
- **Секрети й вебхук — одним скриптом**, бо секрет вебхука ніде не зберігається: скрипт `scripts/setup-secrets.ps1` (preview і prod разом, по черзі питає токен кожного бота; `-Only preview|production` — одне середовище; `OwnerId` за замовчуванням 369942190): `powershell -ExecutionPolicy Bypass -File scripts\setup-secrets.ps1` (політика виконання блокує голий `.ps1`). Скрипт: токен через `Read-Host -AsSecureString` → новий випадковий секрет → `wrangler secret put` ×3 (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `ALLOWED_TELEGRAM_IDS`) → перевірка 200 на `{}` з секретом (до 12 спроб по 5 с — нова версія підхоплюється не миттєво) → `npm run set-webhook -- <env>` (три фейки від чужого id після переносу зі скрипта прибрано; свідок F-0 — нижче, вручну) у тому ж процесі → `finally` чистить змінні. Ротація секрету = той самий скрипт.
- **Свідок фейків (борг F-0).** Код 200 від фейків нічого не доводить (200 дає і «дедуп», і «чужий»). Після запуску читай прод: `npx wrangler d1 execute trener-prod --remote --env production --command "SELECT update_id FROM processed_updates WHERE update_id IN (900100, 900101)"` і `SELECT count(*) FROM users` — очікування й трактування в «Перевірці 1.5». Фейки лишають у `processed_updates` прода 1–2 синтетичні рядки; крон прибере їх за 3 доби.
- **Time Travel репетиція (preview, 2026-11-19).** Тимчасова таблиця: рядок X=`before` → `time-travel info` (bookmark) → X=`after` → `time-travel restore … --bookmark=<bm>` → X=`before`. Restore друкує bookmark для скасування самого restore. Між bookmark і restore не пиши в БД нічого, що шкода втратити.
- **tail у файл.** `npx wrangler tail --env production --format json > файл` у фоні; `&` усередині Bash-інструмента процес не тримає — запускати окремим фоновим завданням.

## Реліз Фази 1b — факти (2026-11-20, 1b.5)

Деплой і міграції Фази 1b зроблено ще до 1b.5 (після переносу акаунта): прод і preview на коді `main` (`ddcbb3b`), міграції `0002_profile_plan` і `0003_day_titles_backfill` у `d1_migrations` обох баз. 1b.5 — верифікація (лише SELECT і tail), не повторний деплой.

- **Стан прода (SELECT):** `exercises` = 30 (`video_url` у 29; `NULL` лише `face-pull` — борг R-1b.1), `exercise_substitutes` = 40; каталог прода й preview ідентичний (`slug, video_url` — однакова контрольна сума). `users` = 1 (власник), `programs`/`program_days`/`workouts`/`workout_sets` = 0: база нова після переносу акаунта, власник анкету на проді ще не проходив — програма з'явиться після `/start` → анкета → «✅ Прийняти». Знімок «до/після»: 0/0/0 → 0/0/0 (нічого не мігрувалось і не деплоїлось у цьому кроці).
- **Версія прода:** `/health` віддає `ok cron=<вік тіку>m` (з 2.3; `cron=?` — тіку ще не було; без git sha — борг із `fix/day-titles`). Звірка деплою з main — `npx wrangler deployments list --env production`: остання версія `3e1d24fb…` створена 15:49:41 UTC, merge `ddcbb3b` — 15:49:07 UTC, тобто деплой після мержу.
- **Бекап і bookmark — ПІСЛЯ деплою Фази 1b, не до (ревʼю 1b.5 В1):** `npm run backup:prod` → `backups/prod-20261120-155115.sql` (34 КБ, `.gitignore`) створено о 15:51 UTC, а деплой і міграції 0002/0003 — о 15:49. Bookmark Time Travel — того ж моменту (`npx wrangler d1 time-travel info trener-prod --env production`). Стану «до Фази 1b» ніде не записано; оскільки даних власника на проді немає, відкат бази = Time Travel за `--timestamp` до 15:49 UTC 2026-11-20 (вікно 30 днів) або перестворення з міграцій 0000–0003 + `seed:prod`.

### План відкату Фази 1b

1. Код: `npx wrangler rollback --env production` (попередня версія Worker) або `git switch -c rollback origin/<попередній коміт> && npm run deploy:prod`. Код 1b.2+ без міграцій 0002/0003 не працює (читає нові стовпці), код ≤ 1.x з міграціями 0002/0003 має працювати (стовпці лише додані; не перевірялось) — тому відкочувати спершу код, базу чіпати останньою.
2. База: нових даних власника поки немає (0 програм/тренувань) → restore безпечний, але bookmark з `info` повертає лише до стану ПІСЛЯ Фази 1b; для стану до неї — `--timestamp=2026-11-20T15:48:00Z`. Коли дані з'являться — спершу `npm run backup:prod`, бо restore стирає все після bookmark.
3. Міграції 0002 (`ALTER … ADD COLUMN` із CHECK) і 0003 (бекфіл `title`) вручну не відкочуються — лише Time Travel.
- **tail production (5 хв, 2026-11-20 16:15 UTC):** один тік крону — `outcome: ok`, `cpuTime` 6 мс, `exceptions: []`, `scriptVersion` `3e1d24fb…` (та сама, що в `deployments list`). Натискань кнопок у вікні не було: `cpuTime` натискання < 10 мс — не перевірено (потрібен живий прохід людини, див. PR 1b.5).
- **Історія зі старого акаунта (ревʼю 1b.5 В2):** тренування, які власник проходив на старому прод/preview (акаунт `286f73de…`, free), на нові бази не переносились (на момент переносу вважались тестовими). Старі Worker і D1 там можуть ще існувати — рішення «експортувати чи відпустити» за власником; поки не ухвалено, нічого не видаляти зі старого акаунта.
- **Версія прода (В4):** доказ деплою — лише порядок у часі; вмісту деплою (sha) нічим не підтверджено. Лікування — sha у `/health` або `--message` у `deploy:prod` (у «Борг»).
- **Сирий tail (Д1):** лишено поза git у спільній папці нотаток сесій (`tail-prod-1b5.log`).

## Реліз Фази 2 — факти (2026-11-20, 2.5)

До релізу: прод на коді Фази 1b, міграції 0000–0003. Реліз: `0004_body_weights`, `0005_reminders`, `0006_cron_ok` + код, зібраний з `main` `78529d5` (PR #31). Задеплоєно версію `95478ee1`, її `message` = `main 78529d5 (2.5)` — це текст, який набрав автор у `--message`, а не sha збірки: вміст (2.4, `/nalashtuvannia`) доведено живим кроком пакета (налаштування 09:00/08:30 змінено через бота, `SELECT users`), `/health` sha не віддає (борг «до релізу Фази 3 (3.5)»). Нових секретів немає.

### План відкату Фази 2 (записано до першої prod-команди)

Сумісність: міграції 0004–0006 лише **додають** (3 таблиці, 3 стовпці `users` з DEFAULT, стовпець `cron_state`) — код Фази 1b з ними працює (нових стовпців не читає, `SELECT *` у repo немає — drizzle перелічує стовпці). Код Фази 2 **без** міграцій падає (читає `body_weights`, `users.training_days`, `cron_state`). Тому: міграції → деплой; відкат — спершу код, базу — останньою й лише за потреби.

1. **Збій міграції (до деплою):** код Фази 1b ще працює. `SELECT name FROM d1_migrations` — яка застосувалась. Частково застосовану міграцію не допрацьовувати руками → `npx wrangler d1 time-travel restore trener-prod --env production --bookmark=<bookmark до міграції>` (bookmark — у PR-коментарі релізу), перевірка `d1_migrations` = 0000–0003.
2. **Збій коду після деплою** (`/health` не `ok`, помилки в tail, бот не відповідає): `npx wrangler rollback <версія до релізу> --env production` (id версії — у PR-коментарі релізу, з `wrangler deployments list` до деплою). Базу не чіпати: код 1b з міграціями 0004–0006 сумісний. Свідок — `wrangler deployments list` і `/health` (код 1b відповідає `ok` без `cron=`).
3. **Зіпсовано дані** (лише тоді — Time Travel): спершу ще раз `npm run backup:prod` (restore стирає все після bookmark: тренування, вагу, `reminders_sent`), потім код (крок 2), потім `time-travel restore … --bookmark=<до міграції>`; свідок — `d1_migrations` = 0000–0003 і `count(*)` таблиць зі знімка «до» (PR-коментар).
4. **Нагадування заважають** (шле не те / дублює), а решта працює: не відкат, а `/nalashtuvannia` → вимкнути (`remind_time`/`weigh_time` = NULL) у власника; крон тоді лише прибирає. Глобально — `wrangler rollback` (крок 2).
5. Вручну міграції не відкочуються (`ALTER … ADD COLUMN` з CHECK у 0005) — лише Time Travel (30 днів на Paid) або файл `backups/` (розділ «Відкат пізніше ніж за 7 днів»).

Значення відкату цього релізу (версія до релізу `3e1d24fb-…`, bookmark, знімок «до») — у коментарі PR #32, не в git.

### Що сталося (2026-11-20, UTC)

- **18:57 бекап:** `backups/prod-20261120-185745.sql` (єдина копія поза Time Travel: стабільна — `D:\01CLOud CODE\Тренер\backups\prod-20261120-185745.sql`, корінь основного checkout, `backups/` у `.gitignore`, не в git, не в worktree, який зникає після мержу; копія в worktree `phase-2-05-prod-release-ad5276` ідентична, `cmp` ✔), 34 217 байт, `CREATE TABLE` для всіх 13 таблиць; рядків `workout_sets` — **0** (і `workouts` = 0): власник на проді анкету не завершив (`onboarding_state` = 1, `user_profiles` = 0), «реальних даних» ще немає. Bookmark `00000016-…` — `time-travel info` одразу після бекапу; **restore'ом не перевірений** (це змінило б прод): доведено лише порядок — коментар PR 18:58:02Z раніше за `d1_migrations.applied_at` 18:58:15; `time-travel info --timestamp` для 18:57:40–18:58:40 повертає той самий `00000003-…` (мітка груба — не свідок). Механіку restore відрепетирувано на preview (1.5).
- **D1 не приймає довгий `UNION ALL`** (`too many terms in compound SELECT`) — знімок лічильників одним рядком з підзапитами: `SELECT (SELECT count(*) FROM users) users, (SELECT count(*) FROM workouts) workouts, …`.
- **18:58 міграції 0004→0005→0006** — одним `migrations apply` (усі три `applied_at` = `18:58:15`), усі ✅. Після: `d1_migrations` 0000–0006, 16 таблиць (+`body_weights`, `reminders_sent`, `cron_state`), у власника бекфіл `training_days='1,3,5'` (профілю немає → ELSE), `remind_time` 08:00, `weigh_time` 07:30.
- **18:58 деплой:** `npm run deploy:prod -- --message "main 78529d5 (2.5)"` → версія `95478ee1-…`; `deployments list` показує це повідомлення, але воно **довільний рядок**, а не sha збірки (рев'ю 2.5 В1): сценарій «деплой із зайвою незакомічену правкою» дав би те саме `message` і той самий `/health`. Версія прода = «`95478ee1`, message `main 78529d5`», вміст підтверджує живий крок (`/nalashtuvannia` відкрився). Sha у `/health` — борг до релізу Фази 3 (3.5). Перші ~30 с після деплою `/health` віддавав `ok` (стара версія 1b), далі `ok cron=? ok=?`.
- **Перший тік 19:00:30:** `/health` → `ok cron=0m ok=0m`, `cron_state.last_ok_at` = `last_tick_at`. Тік 19:15:32 у tail: `outcome: ok`, `cpuTime` 9 мс, wall 735 мс, `exceptions: []`, лог `cron tick {sent:0, skipped:0, released:0, errors:0}` (о 21:15 Києва вікон нагадувань немає).
- **Ліміти (developers.cloudflare.com/workers/platform/limits, Paid):** Cron Triggers на акаунт: Free 5, **Paid 1 000** (раніше тут стояло застаріле 250; рев'ю 2.5, знято 2026-11-20) — у нас 2 (`trener-preview`, `trener-prod`) + ≤ 2 у проєкті ADHD на тому ж акаунті (число з локального `wrangler.toml` ADHD-бота, а не з акаунта); верхній рівень `wrangler.jsonc` (`trener-local`) не деплоїться. Wall-time запланованого обробника — 15 хв; CPU для крону з інтервалом < 1 год — 30 с. Тік 9 мс / 735 мс — запас на порядки.
- **tail у файл рветься мовчки:** `Tail connection lost. Reconnecting` у stderr, після чого файл перестав рости (тік 19:00 і запити після нього не записались). Свідок живого tail — власний `curl /health` і ріст файлу; замовк — перезапуск.
- **Живий пакет 19:20–19:23:** власник завершив анкету (програма активна), записав вагу 93,5 кг, поставив `remind_time` 09:00 / `weigh_time` 08:30. 33 вебхуки — усі `ok`, `cpuTime` медіана 19 мс, макс 46 мс. Нагадування наживо не спостерігалось (`reminders_sent` = 0). Свідки (рев'ю 2.5, SELECT на проді 19:28Z): `user_profiles` 1, активних програм 1, `body_weights` 2026-11-20 = 935 dg, `users` = `1,3,5 09:00 08:30 Europe/Kyiv`, `workouts`/`workout_sets` 0; у tail-файлі 33 × `POST /tg/webhook` 19:20:18–19:23:46Z, усі `outcome: ok`, `exceptions: []`, версія `95478ee1`, `cpuTime` 8–46 мс (мед. 19) — раніше (до пакета) у файлі були лише `GET /health` і тік, смоук-вебхука не було. **Непройдене в пакеті:** дні тренувань і пояс (`/nalashtuvannia Europe/Warsaw`), «🔕 Вимкнути», reply на нагадування, `/vaga` з кабінету нагадування, `/progres` → [📜] → [⬅️]; час вебхуків `/vaga` окремо не виокремлено. Процедура для наступних пакетів — крок 5 чек-листа: tail **під** натискання, ріст файлу звіряти `curl /health`, `cpuTime` і `exceptions: []` вписувати перед ✅.
- **Перше нагадування прода** — Сб 2026-11-21 08:30 Києва = 06:30 UTC (`weigh`, якщо ваги за день немає); свідок — `SELECT * FROM reminders_sent` (kind `weigh`, `message_id` ≠ NULL). Звіт — Нд 22.11 19:00 (вага є → піде), `train` — Пн 23.11 09:00. Це **запасний варіант** замість штучного вікна «до 22:00 Києва» (воно сплило ввечері 21.11): природне нагадування Сб 08:30 Києва і є кроком «reply числом на нагадування» — окремої зміни налаштувань не треба. Текст «Доброго ранку!» у нагадуванні, що прийшло б ввечері, — косметика (рев'ю 2.5, дрібниця 6г).

## Реліз Фази 3 — факти (2026-11-21, 3.5)

До релізу: прод на коді Фази 2 (`main 78529d5`), версія `4d96fc62` — це `95478ee1` + секрет `ANTHROPIC_API_KEY` (Source: Secret Change, 2026-11-21 11:54 UTC), міграції 0000–0006. Реліз: `0007_nutrition` (6 нових таблиць), `0008_trend_reminders` (перебудова `reminders_sent`: новий CHECK з `trend`, копія рядків → `DROP` → `RENAME`), сид `foods`, код `main` (`ff026a3`). Секрет `ANTHROPIC_API_KEY` внесено раніше (`set-anthropic-key.ps1`), тут — лише перевірка імені.

### План відкату Фази 3 (записано до першої prod-команди)

Сумісність: код Фази 2 зі схемою 0007/0008 працює — нових таблиць не читає, `reminders_sent` має ті самі стовпці, а CHECK лише ширший (`train|weigh|report` ⊂ `…|trend`). Код Фази 3 без 0007/0008 падає (читає `foods`, `meals`, `nutrition_targets`, пише `trend`). Порядок: міграції → сид → деплой; відкат — спершу код.

1. **Збій міграції 0007/0008** (до деплою): код Фази 2 ще працює. `SELECT name FROM d1_migrations` — що застосувалось. Чи D1 застосовує файл міграції атомарно (усе або нічого) — **не перевірено** (ні репетицією збою, ні документацією), тому перевіряй стан: якщо 0008 лишила `reminders_sent_new` або без `reminders_sent` — **не лагодити руками**: `time-travel restore --bookmark=<до міграції>` (значення — у коментарі PR 3.5).
2. **Збій сиду** — ідемпотентний: повторити `npm run seed:foods:prod`; код Фази 2 таблиць `foods` не читає, тож бот працює.
3. **Збій коду після деплою** (`/health` не `ok`, помилки в tail, бот мовчить): `npx wrangler rollback 4d96fc62-ddf2-4454-a0fc-7258c6b1d77a --env production` — **не** `95478ee1` (у ній ще немає ключа Anthropic у наборі секретів версії). Базу не чіпати (крок «Сумісність»). Ключ Anthropic код Фази 2 не використовує.
4. **Фото дає шкоду** (хибні записи, перевитрата ШІ) при живій решті: ліміт `aiSpendToday` у `config.ts` уже обмежує витрати на день; негайно — `wrangler rollback` (крок 3); прийоми `pending` код Фази 2 не показує.
5. **Зіпсовано дані:** ще один `npm run backup:prod` → відкат коду → `time-travel restore --bookmark=<до міграції>` (стирає все після bookmark: вагу, нагадування, тренування). Пізніше 30 днів — дамп даних `…-data.sql` за рецептом «Відкат пізніше ніж за 7 днів» на коміті з міграціями 0000–0006.

### Що сталося (2026-11-21, UTC)

- **12:31 до релізу:** остання версія прода — не `95478ee1` (деплой 2.5), а `4d96fc62` (Source: **Secret Change**, 11:54 — `set-anthropic-key.ps1`): `secret put` створює нову версію Worker. Ціль відкату — остання версія, а не останній *деплой*: стара мала б інший набір секретів. Звіряти `deployments list` перед записом плану.
- **Секрети прода (лише імена, `wrangler secret list --env production`):** `ALLOWED_TELEGRAM_IDS`, `ANTHROPIC_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`; ті самі 4 — у новій версії (`versions view`).
- **Свідок нагадування 2.5:** `reminders_sent` — `weigh / 2026-11-21 / message_id 35`, `sent_at` 06:30:30 UTC (= 08:30 Києва); `body_weights` 21.11 = 898 dg.
- **12:32 бекап:** `prod-20261121-123239.sql` (42 464 Б, sha256 `63b508f2…`) + `…-data.sql` (27 935 Б, sha256 `bf7d2492…`). **Стабільна копія** (рев'ю 3.5 В1; worktree прибирається разом із його `backups/`): `D:\01CLOud CODE\Тренер\backups\prod-20261121-123239.sql` і `…-data.sql` основного checkout (gitignored), sha256 звірено з оригіналом. Дані прода в git не комітяться. `Рядки (дамп = БД)` — 15 таблиць **без `d1_migrations`** (її рядки вирізані з дампу даних, у новій БД їх пише `migrations apply`): `workout_sets` 0, `body_weights` 2. **Відновлення перевірено** за рецептом F-2: дамп даних → чиста локальна D1 з міграціями 0000–0006 (= прод) → 16 лічильників 1:1 (ті 15 + `d1_migrations` = 7 з `migrations apply`). На тих самих даних — генеральна репетиція: 0007 → 0008 (`reminders_sent` збережено рядок у рядок, CHECK з `trend`, `reminders_sent_new` немає) → сид foods (106 / 253, повтор 0). Кроки — розділ «Генеральна репетиція міграцій на дампі прода» нижче.
- **12:33 міграції 0007, 0008** ✅; на проді ті самі свідки, що в репетиції. **Сид foods:** 971 рядок записано, повтор — 0; `foods` 106, `food_aliases` 253, продуктів без аліаса 0, не-`seed` 0.
- **Деплой — збірка впала** (`Could not resolve "@anthropic-ai/sdk"`): `node_modules` worktree ставились під lock Фази 2. Збірка падає до завантаження — прод лишився на `4d96fc62` (сумісний зі схемою). Лікування — `npm ci` після `git switch` на свіжий `main`, потім `deploy:prod`. ⚠️ `npm ci` перевстановлює `node_modules` під запущеним `wrangler tail` — tail вижив, але ріст файлу перевірено `curl /health`.
- **12:35 деплой:** `npm run deploy:prod -- --message "main ff026a3 (3.5)"` → версія `9c67e31b`; `/health` → `ok cron=5m ok=5m`, у tail `scriptVersion` = `9c67e31b`.
- **Тік 12:45:31 (код Фази 3):** `outcome: ok`, `cpuTime` 12 мс, wall 101 мс, `exceptions: []`, `cron tick {sent:0, skipped:0, released:0, errors:0}`; `/health` → `ok cron=0m ok=0m`.
- **Живий пакет 2026-11-22 11:32–11:33 UTC** (людина, PR #40): анкета норми → `nutrition_targets` `formula`, `valid_from` 2026-11-22, 2940 ккал; фото → `ai_usage` `food_photo` `claude-sonnet-5-5`, 6669 + 83 токенів, `cost_micro` 14 168 (= 6669 × 2 + 83 × 10, не резерв 15 000), `aiSpendToday` 14 168 ≤ 300 000; ✅ → `meals` id 1 `confirmed`, 1 позиція (яблуко 180 г, `seed`) зі знімком 94 ккал / 0,5 / 0,4 / 24,8 г, `NULL` у знімку 0; `foods` `ai_estimate` 0, сиріт 0. `processed_updates` 35 → 42.
- **Логи пакета:** `wrangler tail` (12:46–15:46 UTC 21.11) завершився до пакета, тож доказ — Workers Observability (дашборд, лише читання): за 24 год 212 подій, **0 Errors**; 7 × `POST /tg/webhook`, усі `ok`, версія `9c67e31b`; вебхук фото — статус 200, `cpuTime` 112 мс, wall 3,4 с.
- **Розбіжність розв'язано (2026-11-22):** банер «You're on Workers Free» стосувався старого акаунта `3d91f589…`. З 2026-11-22 прод на `d156e789…`, і людина підтвердила в Billing тариф **Workers Paid**.

## Реліз Фази 4 — факти (2026-11-22, 4.4)

До релізу: прод на коді Фази 3 (`main ff026a3`), версія `9c67e31b` (остання і за `versions list`: Secret Change після неї не було; секрети `ALLOWED_TELEGRAM_IDS`, `ANTHROPIC_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`), міграції 0000–0008. Реліз: `0009_ai_proposals` (лише нові таблиці `ai_proposals`, `chat_turns`), код `main` (`643ccee`). Нових секретів немає: чат і недільний коментар ходять тим самим `ANTHROPIC_API_KEY`.

### План відкату Фази 4 (записано до першої prod-команди)

Сумісність: код Фази 3 зі схемою 0009 працює — нових таблиць не читає, наявні таблиці 0009 не змінює. Код Фази 4 без 0009 падає (пише `chat_turns`, `ai_proposals`). Порядок: міграція → деплой; відкат — спершу код.

1. **Збій міграції 0009** (до деплою): код Фази 3 ще працює. `SELECT name FROM d1_migrations` і `SELECT name FROM sqlite_master WHERE name IN ('ai_proposals','chat_turns')`. Частково створені таблиці не лагодити руками: `time-travel restore --bookmark=<до міграції>` (значення — у коментарі PR 4.4). Атомарність файлу міграції в D1 — не перевірено (як у 3.5).
2. **Збій коду після деплою** (`/health` не `ok`, помилки в Observability/tail, бот мовчить на текст): `npx wrangler rollback 9c67e31b-cc89-4c17-bfc2-9ef550c6cdb9 --env production`. Базу не чіпати (крок «Сумісність»). Пропозиції `pending` код Фази 3 ігнорує; кнопки [Так]/[Ні] (`i:…`) у старих повідомленнях після відкату потрапляють у загальний обробник кнопок тренування (`flow.callback`) і дають тост «Кнопка застаріла» — тиші немає (рев'ю 4.4, Д2).
3. **ШІ дає шкоду** (хибна пропозиція застосувалась, перевитрата) при живій решті: `AI_DAILY_LIMIT_MICRO` (300 000 мкр = $0,30) обмежує лише **добу** — спільно для фото, чату й коментаря. **Місяць кодом не обмежено:** $0,30 × 30 = до **$9**, ліміт Anthropic Console — **$10/міс** (підтверджено людиною 2026-11-22, `docs/spec/decisions.md`), тож Console не обріже ключ раніше за денний ліміт; якщо обріже — крок 5. Негайно при шкоді — крок 2. Застосовану пропозицію відкочує людина в боті (зміна підходів/вправи — звичайні дані програми), не restore.
4. **Зіпсовано дані:** ще один `npm run backup:prod` → відкат коду → `time-travel restore --bookmark=<до міграції>` (стирає все після bookmark). Вікно Time Travel: **30 днів** (акаунт `d156e789…`, Workers Paid підтверджено людиною 2026-11-22; рев'ю 4.4, В2). Старіше — файл бекапу: дамп даних `…-data.sql` зі стабільної теки за рецептом «Відкат пізніше ніж за 7 днів».
5. **Console обрізав ключ** (місячний ліміт витрат в Anthropic Console вичерпано; R-3, рев'ю 4.4 В1). **Як упізнати:** `/health` → `ok`, крон `ok`, вебхуки в Observability/tail — `ok`, але кожен виклик ШІ відхиляється з 4xx: на фото людина бачить «Не вдалося розібрати відповідь. Спробуй ще раз.» (`MEAL_INVALID`), у чаті — «Не вдалося отримати відповідь. Спробуй ще раз.» (`CHAT_INVALID`), недільний звіт приходить без 💬. У логах Observability — `anthropic call failed` зі `status` 4xx (фото/чат) або `weekly comment failed`; у `ai_usage` за день нових рядків із `input_tokens > 0` немає (резерв знімається, бо 4xx не оплачується). **Що робити:** відкат коду **не** допомагає (ключ той самий) — людина в Anthropic Console → Limits піднімає місячний ліміт (рекомендовано ≥ $10) або чекає початку місяця; ключ і секрет `ANTHROPIC_API_KEY` не міняти. Без ШІ решта бота працює: тренування, вага, нагадування, `/yizha` з уже записаного.

### Що сталося (2026-11-22, UTC)

- **15:06 бекап:** `npm run backup:prod` → `prod-20261122-150618.sql` (93 920 Б) і `…-data.sql` (73 608 Б); «Рядки (дамп = БД)» для 21 таблиці, серед них `workout_sets` 0, `body_weights` 3, `meals` 1, `nutrition_targets` 1. Обидва файли скопійовано в стабільну `D:\01CLOud CODE\Тренер\backups\` (gitignored): sha256 повного `25d510c0…`, даних `c1807077…` — копія = оригінал.
- **Репетиція на дампі прода** (локальна D1, кроки розділу «Генеральна репетиція»): дамп даних → чиста БД з 0000–0008 → 22 лічильники = прод; `0009` застосовано → `ai_proposals`, `chat_turns` порожні, рядки `meals`, `meal_items`, `nutrition_targets`, `ai_usage`, `reminders_sent`, `body_weights`, `program_exercises` байт у байт до/після, CHECK `kind` відхиляє невалідний рядок на прод-даних.
- **15:06:47 bookmark** до 0009 і знімок «до» — у коментарі PR #47 (не в git).
- **15:08 міграція:** `npm run db:migrate:prod` → `0009_ai_proposals.sql ✅`.
- **15:08 деплой:** `npm run deploy:prod -- --message "main 643ccee (4.4)"` → версія `c7ffa35f`; `git diff origin/main` — лише `docs/`; `/health` → `ok cron=8m ok=8m`, у tail `scriptVersion` = `c7ffa35f`. Секрети (імена): ті самі чотири, нових не треба.
- **Тік 15:15:31 (код Фази 4):** `outcome: ok`, `cpuTime` 25 мс, wall 694 мс, `exceptions: []`, `cron tick {sent:0, skipped:0, released:0, errors:0}`; `/health` → `ok cron=0m ok=0m`. Знімок «після» = «до», крім `d1_migrations` 9 → 10 і нових порожніх `ai_proposals`, `chat_turns`.
- **Репетиція Time Travel на preview** — розділ «Відкат через Time Travel».
- **Живий пакет, чат 15:23 UTC** (людина, PR #47; крок 3 — «Заміни жим ногами на гоблет-присідання»: присідань зі штангою в прод-програмі немає): `chat_turns` 1–6. Відповідь 1 — вага 91 кг (22.11), середня 91,4 (= (935 + 898 + 910) / 3 дг з `body_weights`), норма **2940** ккал / Б 165 / Ж 73 / В 406 = рядок `nutrition_targets` `formula`; відповідь 2 — яблуко 180 г, 94 ккал = знімок `meal_items`. `ai_proposals` id 1 `swap_exercise` `pe:8` «Жим ногами» → «Гоблет-присідання» (день B), `rejected`, `decided_at` є, `applied_at` NULL, `message_id` 57; `program_exercises` — «Жим ногами» на місці (день 2, позиція 2). `ai_usage` 2–4 `chat` `claude-haiku-5-5`: 665 / 886 / 1426 мкр; `aiSpendToday` 22.11 = 17 145 ≤ 300 000. Tail: 4 × `POST /tg/webhook` `ok`, `c7ffa35f`, `cpuTime` 57 / 17 / 40 / 5 мс, wall ≤ 4,1 с, `exceptions` 0; `processed_updates` 42 → 46.
- **Недільний звіт 22.11, 17:00:30 UTC** (19:00 Київ, природний тік на `c7ffa35f`, без ручного крону): `reminders_sent` `report` 22.11, `message_id` 64; `ai_usage` id 5 `weekly_comment` `claude-haiku-5-5`, 415 / 79 токенів, 81 мкр, `created_at` = `sent_at` (коментар згенеровано перед claim); `aiSpendToday` 22.11 = 17 226 (= 17 145 + 81), 5 рядків. Текст — скріншот людини (через оркестратора): «📊 Тиждень 16–22 листопада», «Цього тижня тренувань не було…», «⚖️ Середня вага 91,4 кг» і блок 💬 «…заплановано 3, виконано 0…» — числа коментаря 16, 22, 91,4 зі звіту, 3 і 0 — дозволені малі цілі. Логів цього тіку (tail/Observability) немає: tail зупинено о ~16:40, бо wrangler перелогінено в інший акаунт; БД читалась `--profile trener-old`, лише `SELECT`.

## Реліз Фази 5 — факти (2026-11-30, 5.4)

До релізу: прод — версія `bc2d738c-b899-4eea-bd0b-c98578567a25` (остання за `versions list` і на 100% за `deployments list`, **Secret Change** 2026-11-24 15:59 UTC; код — деплой `7920bc19` 2026-11-23 08:36 UTC = `main 66f5df1`, `src/` = `6d0ef5f`), міграції 0000–0013, секрети `ALLOWED_TELEGRAM_IDS`, `ANTHROPIC_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`. Реліз: `0014_rest_reminders` (лише колонка `users.rest_reminders` DEFAULT 1 + CHECK), перший Durable Object `RestTimer` (`exports`, SQLite), код `main 5ace8a3`. Нових секретів немає. **Після релізу прод — `98b340ce`** (той самий код, повторний деплой 11:45 — «Що сталося»); прод-версію визначати за `deployments list`.

### План відкату Фази 5 (записано до першої записуючої prod-команди)

⚠️ **`wrangler rollback bc2d738c` після релізу неможливий.** Версія без класу, чий namespace уже створено, відхиляється API: `Durable Object exports reconciliation failed: [orphaned_provisioned_namespace] class 'RestTimer' … neither in code nor in exports` (code 100402). Перевірено на preview: `rollback 9bea9b46` (до класу) → помилка, preview лишився на релізній версії. Так само для будь-якого майбутнього класу DO: після першого деплою класу відкат — лише на версії, де клас є в коді й `exports`. Прибрати клас — tombstone `"state": "deleted"` (знищує сховище DO; повторне створення того самого імені — не перевірено, тож не робимо).

Сумісність: код до Фази 5 з колонкою 0014 працює (DEFAULT 1, старий код її не читає й не пише). Код Фази 5 без 0014 падає (`getRestReminders`). Порядок: міграція → деплой; відкат — спершу код, базу не чіпати.

1. **Таймер шкодить** (спам, зайві нагадування), решта бота жива — вимикач без деплою: `npm run backup:prod`, далі `npx wrangler d1 execute trener-prod --remote --env production --command "UPDATE users SET rest_reminders = 0"`. Вимикач читають і `arm` (✅ не ставить таймер), і `alarm()` (наявний alarm мовчить) — `src/bot/workout-flow.ts`, `src/rest/timer-do.ts` (`load` → `getRestReminders`). Людина може повернути собі таймер у `/nalashtuvannia`.
2. **Код шкодить** (`/health` не `ok`, помилки у tail/Observability, бот мовчить): `npx wrangler versions deploy 092066df-55e1-4ceb-a9c6-6e81e683dd24@100% --env production -y --message "rollback Фази 5"` — **явно за id**, не «остання» й не «попередня» (`wrangler rollback 092066df…` робить те саме). Це **збірка відкату** — гілка `rollback/pre-phase-5` (`af1f17f` = `6d0ef5f` + порожній клас `RestTimer`: `alarm()` лише `deleteAll()`, `fetch` → 410; `exports` і binding `REST_TIMER` на місці), завантажена `versions upload --env production` о 11:22:43 після релізу, трафіку не отримувала; секрети ті самі 4 імені. Рецензент звірив її `index.js` з `bc2d738c`: різниця — лише клас-заглушка (рев'ю 5.4, «Що перевірено»). Репетиція на preview: `versions upload` → `4f75de34` → `rollback 4f75de34` → `/health` 200 `v=4f75de34`, `POST /tg/webhook` без секрету → 401 → `rollback 351bfd01` (назад на реліз) → 200. Якщо після 092066df були Secret Change — збірку завантажити заново: `git worktree add <тека> rollback/pre-phase-5`, у ній `npm ci` (власні `node_modules`: збірка `092066df` бралась із `node_modules` worktree релізу, тож у бандлі абсолютні шляхи модулів — код той самий, рев'ю 5.4 Д6), `npx wrangler versions upload --env production`, **одразу** `npm run deploy:prod` з `main` (див. ⚠️ нижче) і новий id — сюди.

⚠️ **Збірка відкату через `versions upload` стає «останньою версією» Worker і ламає `secret put`** (рев'ю 5.4, В1). API відхиляє зміну секрету, коли остання версія не задеплоєна (wrangler `throwIfLatestVersionNotDeployed`: «the latest version of your Worker isn't currently deployed»), а обидва шляхи з тексту помилки — «deploy the latest version first» і дашборд «deploy the version» — тихо задеплоять код до Фази 5; `versions secret put` теж зробить версію з коду збірки. Тому: (а) після **кожного** `versions upload` збірки відкату — одразу `npm run deploy:prod -- --message "main <sha> (…)"` з `main`, щоб остання версія знову = задеплоєна; (б) на помилку «latest version isn't deployed» не погоджуватись на «deploy the latest version» — спершу `deployments list` і `versions list`; (в) **прод-версію завжди визначай за `deployments list` (версія на 100%), а не за `versions list`** — «остання» може бути незадеплоєною збіркою.
3. **Зіпсовано дані** (0014 лише додає колонку — малоймовірно): ще один `npm run backup:prod` → крок 2 → `time-travel restore trener-prod --env production --bookmark=<до 0014>` (значення — у коментарі PR 5.4, не в git; стирає все після нього, 30 днів). Старіше — файл бекапу нижче за рецептом «Відкат пізніше ніж за 7 днів».

### Що сталося (2026-11-30, UTC)

- **11:12 бекап:** `BACKUP_DIR="D:/01CLOud CODE/Тренер/backups" npm run backup:prod` → `D:\01CLOud CODE\Тренер\backups\prod-20261130-111207.sql` (147 697 Б, sha256 `ebd161c4638fc6b925e1c6604c17ef55bec1c32e760f90d9edd6c0fc67d247a1`) і `…-data.sql` (124 961 Б, sha256 `de6ec03e192833517352693c7308809d49be9f4965631b845a3e4045e373e784`). «Рядки (дамп = БД)»: 23 таблиці, серед них `users` 3, `workouts` 5, `workout_sets` 48, `body_weights` 14, `meals` 14, `reminders_sent` 35.
- **Репетиція 0014 на дампі прода** (локальна D1, `rehearse-5.4.mjs` у нотатках сесії): схема 0000–0013 → `scripts/import-data.mjs --local` (746/746 операторів) → 23 лічильники = рядок бекапу → `0014` ✅ → `count(*)` 22 таблиць без змін, `d1_migrations` 14 → 15, вміст 22 таблиць (усі, крім `users` і `d1_migrations`) байт у байт, `users` — старі стовпці байт у байт, `rest_reminders` = 1 у 3/3, CHECK відхиляє 2, `foreign_key_check` 0. Мутант (0014 з `DEFAULT 0`) → 2 FAIL.
- **11:16 preview:** міграції 0011–0014 (preview відставав: 0000–0010; дані тестові) → `deploy:preview --message "main 5ace8a3 (5.4)"` → `351bfd01`, «Durable Object exports reconciliation: Created: RestTimer», `/health` 200 `v=351bfd01`; далі репетиція відкату (план, крок 2).
- **11:21 знімок «до»** — одним `SELECT (SELECT count(*) …)` по 24 таблицях бази (23 таблиці дампу даних + `d1_migrations`, якого в дампі даних немає) = рядок бекапу; хеші вмісту 23 таблиць (усі, крім `d1_migrations`) (лише `SELECT`, друкуються лише хеші). Bookmark до 0014 — у коментарі PR.
- **11:22:07 міграція:** `CI=1 npm run db:migrate:prod` → `0014_rest_reminders.sql ✅`.
- **11:22:15 деплой:** `npm run deploy:prod -- --message "main 5ace8a3 (5.4)"` → версія `1b0ce474-5632-4e53-a111-c4b71b2a30f7`, «Created: RestTimer», gzip **348.22 KiB = dry-run** на `5ace8a3` (`git diff origin/main` порожній); `/health` → `ok cron=6m ok=6m v=1b0ce474` 200; `POST /tg/webhook` без секрету → 401; `versions view` — `fetch, scheduled`, `REST_TIMER (RestTimer)`, ті самі 4 секрети.
- **11:23 знімок «після»:** лічильники = «до», крім `d1_migrations` 14 → 15; хеші вмісту всіх 23 таблиць (у `users` — без нової колонки) = «до»; `users.rest_reminders` = 1 у 3/3; DDL з `DEFAULT 1 NOT NULL CHECK`.
- **Тік 11:30:39 (код Фази 5, `wrangler tail --env production`, 11:23–11:34):** `scriptVersion` `1b0ce474`, `outcome: ok`, `exceptions: []`, `cpuTime` 23 мс, wall 2,3 с, `cron tick {sent:0, skipped:0, released:0, errors:0}`; живість tail — подія `GET /health` 11:26:45. `/health` 11:34 → `ok cron=4m ok=4m v=1b0ce474`.
- **11:45:13 повторний деплой (рев'ю 5.4, В1):** після `versions upload` збірки відкату остання версія прода (`092066df`) не була задеплоєною → `npm run deploy:prod -- --message "main 5ace8a3 (5.4, redeploy after rollback upload)"` з того самого дерева (`git diff 5ace8a3` поза `docs/` порожній; dry-run `index.js` sha256 `1d7c3781…` = збірка рецензента, gzip 348.22 KiB) → версія **`98b340ce-4d8a-411d-a9d1-26ae562c518e`**, exports без змін. Свідки: `deployments list` — `98b340ce` на 100%; `versions list` — остання за `created_on` теж `98b340ce` (умова відмови `secret put` хибна; сам секрет не змінювали), `092066df` у списку; `versions view 98b340ce` — `REST_TIMER (RestTimer)`, ті самі 4 секрети; `/health` 5/5 → `ok cron=0m ok=0m v=98b340ce` (тік 11:45:39, `cron_state.last_ok_at` = `last_tick_at`); лічильники 24 таблиць бази = знімок 11:23.
- **Не перевірено (чекає людину):** живе нагадування в Telegram на preview і проді, «✅ під час alarm» (не більше одного повідомлення на етап — «Невідоме» спеки, рев'ю 5.1 Д1), N5.1 CPU `alarm()` за tail. Пакет — у PR 5.4.

## Реліз Фази 6 — факти (2026-11-30, 6.2)

До релізу: прод — `98b340ce-4d8a-411d-a9d1-26ae562c518e` (на 100% за `deployments list` і остання за `versions list`; код `main 5ace8a3`, клас DO `RestTimer`), міграції 0000–0014, секрети ті самі 4 імені. Реліз: `0015_guest_invites` (нові таблиці `invites`, `guest_access`, `private_food_aliases` і колонка `foods.created_by` без DEFAULT, NULL = спільний каталог, CHECK «лише `ai_estimate`»), код `main 7c5a3a4`. Нових секретів, біндингів, крону й класів DO немає (`git diff 5ace8a3 7c5a3a4 -- wrangler.jsonc` порожній). **Після релізу прод — `09a07630-8064-4e9c-9f5e-9818d95ea7d6`.**

### План відкату Фази 6 (записано до першої записуючої prod-команди)

Сумісність: код Фази 5 зі схемою 0015 працює — нових таблиць не читає, `foods.created_by` при його INSERT стає NULL (CHECK проходить). Код Фази 6 без 0015 падає вже на учасниках (пошук їжі читає `foods.created_by`) і на кожному чужому апдейті (`guest_access`). Порядок: міграція → деплой; відкат — спершу код, базу не чіпати.

1. **Збій 0015** (до деплою): код Фази 5 ще працює. `SELECT name FROM d1_migrations`, `SELECT name FROM sqlite_master WHERE name IN ('invites','guest_access','private_food_aliases')`. Частково створене не лагодити руками: `time-travel restore --bookmark=<до 0015>` (значення — у коментарі PR 6.2, не в git).
2. **Код шкодить** (`/health` не `ok`, помилки в tail/Observability, учасникам бот мовчить): `npx wrangler versions deploy 98b340ce-4d8a-411d-a9d1-26ae562c518e@100% --env production -y --message "rollback Фази 6"` — явно за id. У `98b340ce` клас `RestTimer` є, тож API її приймає (на відміну від версій до Фази 5). Відрепетирувано на preview: реліз `ea27b1c9` → `versions deploy 351bfd01` (код Фази 5 на схемі з 0015) → `/health` 200 `v=351bfd01`, вебхук без секрету 401 → назад `ea27b1c9` → 200. Наслідки відкату: гості втрачають доступ (тиша — старий код знає лише `ALLOWED_TELEGRAM_IDS`); приватні оцінки їжі гостей (`foods.created_by` не NULL) учасники починають бачити в пошуку — старий код фільтра не має. ⚠️ Після відкату остання версія (Фази 6) не задеплоєна → `secret put` відмовить; на «deploy the latest version» не погоджуватись (поверне код Фази 6). Щоб секрети знову міняти — свіжий деплой коду Фази 5: `git worktree add <тека> 5ace8a3`, у ній `npm ci`, `npm run deploy:prod -- --message "5ace8a3 (rollback Фази 6)"`.
3. **Гості шкодять** (спам, гроші), учасники в порядку — вимикач без деплою, після `npm run backup:prod`: `npx wrangler d1 execute trener-prod --remote --env production --command "UPDATE invites SET expires_at = created_at + 1 WHERE used_by IS NULL; UPDATE guest_access SET until_ms = granted_at + 1"`. Перше гасить усі невикористані посилання (`redeemInvite` вимагає `expires_at > now`), друге закриває доступ наявним гостям (`canAccess`: `now < until_ms`); обидва значення проходять CHECK — перевірено на локальній базі репетиції з 0015. Учасник може згенерувати нове посилання — повністю закриває лише крок 2. Одного гостя — лише другий оператор: `UPDATE guest_access SET until_ms = granted_at + 1 WHERE user_id = <id>` (у `invites` колонки `user_id` немає — там `created_by`/`used_by`; дописаний до першого оператора `WHERE user_id` дасть `no such column`, і D1 не виконає жодного).
4. **Зіпсовано дані** (0015 лише додає — малоймовірно): ще один `npm run backup:prod` → крок 2 → `time-travel restore trener-prod --env production --bookmark=<до 0015>` (стирає все після нього, 30 днів). Старіше — файл бекапу нижче за рецептом «Відкат пізніше ніж за 7 днів».
5. **Console обрізав ключ** — «План відкату Фази 4», крок 5 (гості ділять той самий ключ).

### Що сталося (2026-11-30, UTC)

- **18:26 бекап:** `BACKUP_DIR="D:/01CLOud CODE/Тренер/backups" npm run backup:prod` → `prod-20261130-182635.sql` (147 948 Б, sha256 `eb11ac38798e65ec9c1e52328864a81daa376f8b196ba71638805bdcb722d2c4`) і `…-data.sql` (125 018 Б, sha256 `342b993815d605cc9b33be7aecc4c53907521a461e39853db8995e23213b6ffc`). «Рядки (дамп = БД)»: 23 таблиці, серед них `users` 3, `foods` 118, `food_aliases` 265, `meals` 14, `meal_items` 30, `ai_usage` 23.
- **Репетиція 0015 на дампі прода** (локальна D1, `rehearse-6.2.mjs` у нотатках сесії): схема 0000–0014 → `scripts/import-data.mjs --local` → `ok вміст: 746 операторів у дампі, 746 у базі, розбіжних 0`, 23 лічильники = рядок бекапу → `0015` ✅ → `count(*)` 23 старих таблиць без змін, `d1_migrations` 15 → 16, три нові таблиці порожні, вміст 22 таблиць (усі старі, крім `foods` і `d1_migrations`) байт у байт, `foods` — старі стовпці байт у байт, `created_by` NULL у 118/118, CHECK відхиляє `created_by` у seed-рядку, `foreign_key_check` 0. Хеші `foods` і `food_aliases` відновленої бази = хешам прода зі знімка «до». Мутант (0015 + `UPDATE food_aliases` і `UPDATE foods` одного рядка) → 2 FAIL.
- **«3 розбіжні оператори» рецензента 6.1** — не кодування: дамп 11:12 (`prod-20261130-111207-data.sql`) знято **до** 0014, у його `INSERT INTO "users"` немає `rest_reminders`, а export бази зі схемою 0000–0014 дописує `,1` → 3 рядки `users` різняться текстом при однакових даних. Відтворено: той самий дамп → `розбіжних 3` (лише `users`); свіжий дамп у схему з 0015 → `розбіжних 118` (лише `foods`, нова колонка). Висновок для «Відкат пізніше ніж за 7 днів»: звірка вмісту `import-data.mjs` має сенс, лише коли міграції цілі = `d1_migrations` дампу (крок 1 рецепту).
- **18:34 preview:** 0015 ✅ (preview мав 0000–0014) → `deploy:preview --message "main 7c5a3a4 (6.2)"` → `ea27b1c9`, `/health` 200 `v=ea27b1c9`, вебхук без секрету 401; репетиція відкату — план, крок 2.
- **18:35 знімок «до»:** лічильники 24 таблиць бази одним `SELECT` = рядок бекапу (+ `d1_migrations` 15) і sha256 вмісту 23 таблиць (`foods` — за старими стовпцями), лише `SELECT`, друкуються лише хеші. Bookmark до 0015 — у коментарі PR.
- **18:36:50 міграція:** `CI=1 npm run db:migrate:prod` → `0015_guest_invites.sql ✅`.
- **18:37:06 деплой:** `npm run deploy:prod -- --message "main 7c5a3a4 (6.2)"` → **`09a07630`**, gzip 352.25 KiB = dry-run; `git diff origin/main` порожній. Модуль версії з API (`workers/workers/trener-prod/versions/09a07630…?include=modules`): `index.js` 1 896 877 Б, sha256 `725f372e4ea5eb437ffdf49eb1ea700126073667d922e4e224f5ab8a3d7d11fa` = `deploy --dry-run --outdir` на `7c5a3a4` = preview `ea27b1c9`. `deployments list` — `09a07630` на 100%, `versions list` — остання теж `09a07630` (умова відмови `secret put` хибна). `versions view` — `fetch, scheduled`, `REST_TIMER (RestTimer)`, D1 `cdfc2976…`, ті самі 4 секрети. `/health` 5/5 → `ok … v=09a07630` 200, вебхук без секрету 401.
- **18:38 знімок «після»:** 23 старі таблиці — лічильники й хеші = «до»; `d1_migrations` 15 → 16; `invites`, `guest_access`, `private_food_aliases` — 0 рядків; `foods.created_by` NULL у 118/118; 3 таблиці й 3 індекси 0015 у `sqlite_master`.
- **Тік 18:45:39 (код Фази 6, `wrangler tail --env production`, 18:38–18:56):** `scriptVersion` `09a07630`, `outcome: ok`, `exceptions: []`, `cpuTime` 23 мс, wall 761 мс, `cron tick {sent:0, skipped:0, released:0, errors:0}` (крон читає `guest_access` через `accessFilter` — без помилки); живість tail — подія `GET /health` 18:39:09.
- **Не перевірено (чекає людину):** перше запрошення й вхід гостя в Telegram, ліміт Console. Пакет — у PR 6.2.

## Генеральна репетиція міграцій на дампі прода

Для релізу з міграцією, що перебудовує таблицю (як 0008), — до `db:migrate:prod`, на локальній D1, без запису в remote (рев'ю 3.5 Д3; уперше — 3.5).

1. `npm run backup:prod` → `backups/prod-<дата>-data.sql` і рядок `Рядки (дамп = БД): …`.
2. Тимчасова тека `T` поза репозиторієм: `T/wrangler.json` = `{"name":"r","compatibility_date":"2026-10-19","d1_databases":[{"binding":"DB","database_name":"trener-prod","database_id":"00000000-0000-0000-0000-000000000000","migrations_dir":"<T>/migrations"}]}` (прямі слеші); у `T/migrations` — **лише** ті файли з `migrations/`, що є в `d1_migrations` прода. Окрема тека — бо `wrangler d1 export --local` не має `--persist-to`, локальна БД живе поруч із конфігом.
3. З `T`: `node <репо>/node_modules/wrangler/bin/wrangler.js d1 migrations apply trener-prod --local`, потім `… d1 execute trener-prod --local --file <репо>/backups/prod-<дата>-data.sql --yes`. Лічильники таблиць одним `SELECT (SELECT count(*) FROM "t") AS "t", …` = рядок `Рядки` з кроку 1 (+ `d1_migrations` від `migrations apply`).
4. Зберегти вміст таблиці, яку перебудовує міграція (`SELECT * … ORDER BY` PK), докопіювати нові міграції в `T/migrations`, знову `migrations apply` — вміст той самий, у `sqlite_master` немає проміжної `*_new`, новий CHECK на місці.
5. Сид нової фази (`node scripts/seed-foods.ts > T/s.sql`) — двічі `execute --file`; другий прогін — `0 rows written`; решта лічильників — як у кроці 3.

Скрипт 3.5 (`rehearse-3.5.mjs`, кроки 2–5 для 0007/0008) — у нотатках сесії, не в git: прив'язаний до конкретних номерів міграцій.
