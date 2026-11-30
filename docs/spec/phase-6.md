# Фаза 6 — Гостьові запрошення на місяць

Терміни й ролі — `00-common.md`; порядок обробки вебхука — `phase-0.md`; крон — `phase-2.md`; таймер (DO) — `phase-5.md`. Рішення людини — `docs/prompts/phase-6.md`, «Короткий план».

## Стан

**Оновлено:** 2026-11-30 · **Зріз:** 6.0 (специфікація).
**Наступне:** рев'ю 6.0 → 6.1 (реалізація) → 6.2 (прод).
**Заблоковано:** немає. Рішення людини (👤): межа дати (чернетка 2026-12-31 включно, Київ), `GUESTS_MAX` (чернетка 20), ліміт Anthropic Console (розділ 8) — до 6.2.

## Задача

Людина дає спробувати бота знайомим із залу на місяць, не додаючи їхні Telegram ID у секрет вручну. Учасник постійного списку командою отримує одноразове посилання `https://t.me/<бот>?start=<код>`, гість натискає «Start» — і він у боті до спільної дати. Після дати гість для бота — чужий; дані лишаються, доки людина окремо не вирішить їх видалити. ШІ гостям — як у всіх (той самий денний ліміт на користувача).

## 1. Ролі (доповнюють `00-common.md`)

- **Учасник** — Telegram ID із секрету `ALLOWED_TELEGRAM_IDS` (досі «власник»). Може все + створює запрошення.
- **Гість** — ID із рядком `guest_access`, доки `now < min(until_ms, GUEST_ACCESS_UNTIL_MS)` (**активний гість**). Може все, що учасник, крім запрошень.
- **Чужий** — решта, зокрема гість після дати чи після відкликання. Для бота не існує (P1.2 Фази 0) з одним винятком — `/start <параметр>` (розділ 4).
- **Fail closed:** порожній чи відсутній `ALLOWED_TELEGRAM_IDS` — доступу немає нікому, і гостям теж; шлях запрошення мовчить (P1.2.4 Фази 0 лишається правдою).

## 2. Модель даних — міграція `0015_guest_invites.sql`

```sql
CREATE TABLE invites (
  id INTEGER PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE CHECK (length(code_hash) = 64),  -- sha256(код), hex нижнім регістром
  created_by INTEGER NOT NULL REFERENCES users(id),               -- учасник
  created_at INTEGER NOT NULL,                                    -- UTC мс
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  used_by INTEGER UNIQUE,                                         -- Telegram ID гостя; без FK: рядка users ще немає
  used_at INTEGER,
  CHECK ((used_by IS NULL) = (used_at IS NULL))
);
CREATE INDEX invites_created_by ON invites (created_by, created_at);

CREATE TABLE guest_access (
  user_id INTEGER PRIMARY KEY,                                    -- Telegram ID гостя; без FK (як used_by)
  invite_id INTEGER NOT NULL UNIQUE REFERENCES invites(id),
  granted_at INTEGER NOT NULL,
  until_ms INTEGER NOT NULL CHECK (until_ms > granted_at)         -- знімок межі на момент входу
);
```

- **Код** — 16 байт `crypto.getRandomValues` → base64url без `=` = **22 символи** з `[A-Za-z0-9_-]` (128 біт). Telegram дозволяє в `start` саме ці символи й до 64 (розділ «Посилання»). Вгадати — 2⁻¹²⁸ на спробу; лімітувати спроби не треба.
- **У БД — лише хеш** `sha256(код)` (hex). Чому: бекапи прода (`npm run backup:prod`) лежать локально, Time Travel тримає 30 днів; хеш робить дамп непридатним для входу. Солі й HMAC не треба: 128 біт випадковості — словника немає. Сам код бачить лише учасник, один раз, у відповіді на команду; у лог не пишеться.
- **`invites.used_by UNIQUE`** — одна людина входить лише за одним запрошенням за все життя (повторний `/start` чи друге посилання нового запису не дають).
- **Дійсність гостя** — `now < min(until_ms, GUEST_ACCESS_UNTIL_MS)`. Константа — спільна межа: скоротити доступ усім — змінити константу й задеплоїти. `until_ms` — особиста межа: відкликати одного гостя — `UPDATE guest_access SET until_ms = <now> WHERE user_id = ?` (робить людина; поза 6.1). Продовжити всім — константа **і** `UPDATE until_ms` (рішення людини).
- Drizzle-схема — у `src/db/schema.ts`; доступ лише через `src/db/repo.ts` (розділ 6).

## 3. Константи (`src/config.ts`)

| Константа | Значення | Сенс |
|---|---|---|
| `GUEST_ACCESS_UNTIL_MS` | `Date.UTC(2026, 11, 31, 22, 0, 0)` = `1798754400000` | перший момент **без** доступу: 2027-01-01 00:00 Київ (UTC+2). Останній день гостя — 31.12.2026. Коментар поруч — київська дата; людина змінює лише цей рядок |
| `INVITE_TTL_MS` | `72 * 60 * 60 * 1000` | посилання діє 72 год від створення, але не довше за `GUEST_ACCESS_UNTIL_MS` |
| `INVITES_PER_DAY` | `5` | запрошень на учасника за ковзні 24 год (використані й ні) |
| `GUESTS_MAX` | `20` | максимум рядків `guest_access` за весь час: межа грошей (розділ 8), 👤 |

`expires_at = min(created_at + INVITE_TTL_MS, GUEST_ACCESS_UNTIL_MS)`. Дата в текстах — `localDate(GUEST_ACCESS_UNTIL_MS − 1, 'Europe/Kyiv')` у форматі `ДД.ММ.РРРР`, не літерал.

## 4. Шлях запрошення у вебхуку (уточнює крок 4 «Порядку обробки», `phase-0.md`)

Кроки 1–3 без змін. Крок 4:

- **4.1.** `sender = privateSenderId(update)`; немає → 200, тиша (як було).
- **4.2.** `hasAccess(env, repo, sender, now)` (розділ 5) → кроки 5–6 як було.
- **4.3.** Інакше: апдейт — `message` з `text`, що **повністю** збігається з `^/start ([A-Za-z0-9_-]{1,64})$`, і перелік учасників непорожній → кроки 4.4–4.6. Будь-що інше (голий `/start`, текст, кнопка, інший формат) → 200, тиша, 0 записів, 0 викликів Telegram.
- **4.4.** Дедуп (`markUpdateProcessed`) — **до** погашення: повтор доставки того самого `update_id` не дає другої відповіді. 0 рядків → 200.
- **4.5.** Погашення успішне, якщо **всі**: `now < GUEST_ACCESS_UNTIL_MS`; параметр — рівно 22 символи; `repo.redeemInvite(sender, sha256(параметр), now, GUEST_ACCESS_UNTIL_MS, GUESTS_MAX)` повернув `true`. Успіх → крок 6 (обробник отримує той самий апдейт; гість уже активний).
- **4.6.** Невдача з будь-якої причини (битий, чужий, використаний, прострочений, після дати, ліміт гостей, гість уже був) → **один і той самий** текст `INVITE_INVALID` через `sendMessage` (без grammY і без рядка `users`), 200. Виняток D1 → лог без параметра (N9), 200, без відповіді.

Відступи від Фази 0, свідомі: крок 4 **читає** D1 для відправника поза секретом (`guest_access`); шлях 4.3–4.6 пише рядок `processed_updates` (чиститься кроном за 3 доби) і відповідає чужому одним нейтральним текстом. P1.2.1 («голий `/start` від чужого — 0 записів») лишається правдою.

### Погашення атомарно (`repo.redeemInvite`)

Один `DB.batch` — SQL-транзакція D1 (провал будь-якого оператора відкочує обидва; записи D1 виконуються послідовно, не паралельно):

```sql
-- 1
UPDATE invites SET used_by = ?u, used_at = ?now
 WHERE code_hash = ?h AND used_by IS NULL AND expires_at > ?now
   AND NOT EXISTS (SELECT 1 FROM guest_access WHERE user_id = ?u)
   AND NOT EXISTS (SELECT 1 FROM invites WHERE used_by = ?u)
   AND (SELECT count(*) FROM guest_access) < ?max;
-- 2
INSERT INTO guest_access (user_id, invite_id, granted_at, until_ms)
 SELECT used_by, id, used_at, ?until FROM invites
  WHERE code_hash = ?h AND used_by = ?u AND used_at = ?now
    AND NOT EXISTS (SELECT 1 FROM guest_access g WHERE g.invite_id = invites.id);
```

Успіх = оператор 2 вставив 1 рядок. Порушення `UNIQUE` (гонка Г4) → виняток batch → `false`, нічого не змінено. Перевірка «чи існує» окремим SELECT перед UPDATE заборонена (TOCTOU).

## 5. Одна функція доступу

`src/access.ts` — **єдиний** читач `ALLOWED_TELEGRAM_IDS`:

- `memberIds(env): Set<string>` — розбір секрету (як `parseAllowedIds`).
- `canAccess(userId, members, guestUntil: number | null, now): boolean` — **чиста**: `members.size === 0` → `false`; `members.has(id)` → `true`; `guestUntil !== null && now < Math.min(guestUntil, GUEST_ACCESS_UNTIL_MS)` → `true`; інакше `false`.
- `hasAccess(env, repo, userId, now): Promise<boolean>` — учасник без запиту до D1; інакше `repo.getGuestUntil(userId)` → `canAccess`.
- `accessFilter(env, repo, now): Promise<(userId: number) => boolean>` — для крону: один запит `repo.getGuestUntils()` на тік, далі `canAccess`.
- `isMember(env, userId): boolean` — лише для команди запрошень (розділ 7).

**Читачі білого списку зараз** (греп `ALLOWED_TELEGRAM_IDS|allowedIds|parseAllowedIds|isAllowed`, 2026-11-30, `origin/main 95601ed`) — 6.1 переводить **кожен** на функції вище:

| # | Місце | Що робить зараз | Після 6.1 |
|---|---|---|---|
| R1 | `src/app.ts:102` (крок 4 вебхука) | `isAllowed(sender, parseAllowedIds(env…))` | `hasAccess` + шлях запрошення (розділ 4) |
| R2 | `src/cron.ts:42` → `runReminders(…, { allowedIds })` | множина з секрету | `accessFilter` (поле `ReminderOptions` стає предикатом) |
| R3 | `src/reminders.ts:247` | `allowedIds.has(String(user.id))` — щоденні нагадування, вага, тренд, недільний звіт із коментарем ШІ | предикат із R2; «не задано — без фільтра» лишається лише для прямих викликів у тестах |
| R4 | `src/rest/timer-do.ts:119` (`alarm` → `load`) | `isAllowed(s0.userId, parseAllowedIds(this.env…))` → `facts.allowed` | `hasAccess(this.env, repo, s0.userId, now)`; `restAlarmDecision` без змін (`!allowed` → стоп) |
| — | `src/env.ts:9`, `scripts/setup-secrets.ps1` | оголошення типу, запис секрету | без змін |

Не читачі, бо покриті R1–R4: ШІ фото й чату — лише всередині обробника вебхука (у т. ч. `waitUntil`); `arm` таймера — з обробника; `abandonStale`, `expirePendingMeals`, `expireProposals` у кроні — прибирання без повідомлень, для всіх користувачів.

### Шляхи доступу

| id | Шлях | Читач | Чужий / гість після дати | Критерії |
|---|---|---|---|---|
| Ш1 | Вебхук: текст, кнопка, фото, команди | R1 | 200, тиша, 0 записів | P6.3.3, P6.2.2 |
| Ш2 | Вебхук: `/start <параметр>` від чужого | R1, розділ 4 | `INVITE_INVALID`, 0 записів, крім дедупу | P6.2.1, P6.2.3, P6.2.4 |
| Ш3 | Крон: щоденні нагадування, вага, тренд | R2, R3 | 0 `sendMessage` | P6.3.4 |
| Ш4 | Крон: недільний звіт і коментар ШІ | R2, R3 | ні звіту, ні виклику Anthropic | P6.3.5 |
| Ш5 | Alarm таймера (DO) | R4 | стоп, `t` видалено, 0 повідомлень | P6.3.6, P6.3.7 |
| Ш6 | ШІ: фото їжі, чат | R1 (обробник) | недосяжно: вебхук мовчить | P6.3.3, P6.3.9 |
| Ш7 | `/zaproshennia` | R1 + `isMember` | гість: як невідома команда | P6.1.5, P6.1.6 |
| Ш8 | Порожній секрет (fail closed) | `canAccess` | тиша всім, гостям теж | P6.2.8, P6.3.1 |

Тест-греп (6.1): у `src/**` поза тестами рядок `ALLOWED_TELEGRAM_IDS` — лише в `access.ts` і `env.ts`; `parseAllowedIds`/`isAllowed` поза `access.ts` не вживаються.

## 6. Репозиторій (`src/db/repo.ts`)

- `createInvite(memberId, codeHash, now, expiresAt, perDay): Promise<boolean>` — один оператор `INSERT INTO invites (…) SELECT … WHERE (SELECT count(*) FROM invites WHERE created_by = ? AND created_at > ? − 86 400 000) < ?` (ліміт і вставка атомарно).
- `countGuests(): Promise<number>` — `count(*)` з `guest_access` (м'яка перевірка в команді).
- `redeemInvite(userId, codeHash, now, untilMs, max): Promise<boolean>` — розділ 4.
- `getGuestUntil(userId): Promise<number | null>`.
- `getGuestUntils(): Promise<Map<number, number>>` — міжкористувацьке читання лише для `accessFilter` (як `getReminderUsers`).

## 7. Команда `/zaproshennia`

Не в `BOT_COMMANDS` (меню спільне для всіх — гість побачив би її). Учасникам про неї каже людина; рядок у `RUNBOOK.md` (6.2).

1. Відправник не учасник (гість) → та сама відповідь, що на невідому команду (`/xyz`), байт у байт. Існування команди не видно.
2. `now ≥ GUEST_ACCESS_UNTIL_MS` → `INVITE_CLOSED`.
3. `countGuests() ≥ GUESTS_MAX` → `INVITE_FULL`.
4. Код → `createInvite`; `false` → `INVITE_LIMIT`.
5. `true` → `INVITE_LINK` з `https://t.me/${ctx.me.username}?start=${код}` (ім'я бота з `getMe`: preview і прод різні).

## 8. Гроші

Ліміт ШІ — `AI_DAILY_LIMIT_MICRO` = $0,30 на користувача за локальну добу; гостям нічого не змінюється. Резервування перевіряє `сума + оцінка ≤ ліміт`, а факт може перевищити оцінку (прод: макс. виклик фото 15 720 мкр. при оцінці 15 000) — день може вийти на кілька центів вище $0,30. Спільну стелю тримає ліміт Anthropic Console ($10/міс зараз), не код.

**Прод, `ai_usage` (лише SELECT, 2026-11-30):** ШІ користувались 2 з 3 користувачів, 2026-11-22…11-30; 9 днів «користувач×дата» з витратами; разом $0,154; найдорожчий день одного користувача $0,040; найактивніший — $0,108 за 9 днів (≈ $0,012/день); фото їжі в середньому $0,009–0,012 за виклик, чат і недільний коментар — копійки.

Гості до 2026-12-31 — **30 днів** (реліз ≈ 2026-12-02). Сценарії на гостя за 30 днів: **типовий** $0,36 (як найактивніший у проді), **активний** $1,20 (найдорожчий день проду щодня), **найгірший** $9,00 ($0,30 × 30).

| Гостей | Типовий | Активний | Найгірший |
|---|---|---|---|
| 10 | $3,60 | $12 | $90 |
| 20 | $7,20 | $24 | $180 |
| 50 | $18 | $60 | $450 |

Плюс учасники ≈ $0,50/міс. `GUESTS_MAX = 20` обмежує найгірший випадок $180.

**Рекомендація (👤, людина вирішує й піднімає сама; код не змінює нічого):** ліміт Console **$30/міс** на грудень — покриває «активний» для 20 гостей + учасників із запасом. Ризик, який людина приймає: коли ліміт Console вичерпано, ШІ зупиняється **для всіх**, учасників теж, до підняття ліміту чи нового місяця (бот показує свої тексти помилки ШІ; записи без ШІ працюють). Найгірший $180 цей ліміт свідомо не покриває.

## 9. Тексти (`src/bot/texts.ts`)

- `INVITE_LINK(link, date)`: «🎟 Запрошення для однієї людини: {link}\nДіє 72 год, доступ — до {date} включно. Увійде той, хто натисне першим — не пересилай у групи.»
- `INVITE_LIMIT`: «Сьогодні вже 5 запрошень. Спробуй завтра.» (число — з константи).
- `INVITE_FULL`: «Гостей уже максимум ({GUESTS_MAX}). Нові запрошення не створюються.»
- `INVITE_CLOSED(date)`: «Гостьовий доступ закрито {date}. Нові запрошення не створюються.»
- `INVITE_INVALID`: «Посилання не діє. Попроси нове в того, хто його надіслав.» — **єдиний** текст на всі причини невдачі.
- `GUEST_WELCOME(date)` — приватність, перед звичайним екраном `/start`: «👋 Ти тут гостем до {date} включно. Бот зберігає твоє ім'я в Telegram, відповіді анкети, тренування, вагу, їжу й листування з ШІ-тренером. Фото їжі бот передає на розпізнавання в Anthropic; саме фото лишається в Telegram. Після {date} бот перестане відповідати, а дані залишаться, доки їх не видалять. Хочеш видалити раніше — напиши тому, хто дав посилання.»

## 10. Потік гостя

- Успішне погашення → обробник: middleware `upsertUser` (рядок `users`) → `/start`: `GUEST_WELCOME`, далі звичайний `onboarding.start` (анкета). Параметр `/start` обробник **ігнорує**.
- Будь-який `/start` активного гостя (і з параметром) → `GUEST_WELCOME` + звичайний `/start`; запрошення не чіпаються, нових рядків `guest_access`/`invites` немає.
- `/start <код>` від учасника → звичайний `/start` без `GUEST_WELCOME`; запрошення лишається невикористаним.
- Після дати: вебхук мовчить на все, крім `/start <параметр>` (→ `INVITE_INVALID`); крон гостю не пише; alarm таймера — стоп без повідомлення (Г3).

## 11. Гонки й межові випадки

| id | Випадок | Поведінка | Критерії |
|---|---|---|---|
| Г1 | Два гості, один код, одночасно | Batch розділу 4: другий UPDATE бачить `used_by IS NOT NULL` → 0 рядків → `INSERT` нічого → `INVITE_INVALID`. Рівно один рядок `guest_access` | P6.4.1 |
| Г2 | Код використали, поки учасник генерує новий; подвійне натискання команди | Рядки незалежні: погашення не чіпає інших `invites`, створення не чіпає `guest_access`. Ліміт рахує створені (використані теж) і перевіряється в тому самому `INSERT … SELECT … WHERE count < ?` — на межі рівно `INVITES_PER_DAY` рядків | P6.1.4, P6.4.5 |
| Г3 | Дата минає посеред тренування з таймером | `arm` пройшов до дати; alarm після дати → `hasAccess = false` → стоп: `t` видалено, Telegram не викликано. Кнопки — тиша (крок 4). Тренування `active` закриває крон `abandonStale` через 4 год (`STALE_AFTER_MS`), дані лишаються. Апдейт, що пройшов крок 4 до межі, доробляється | P6.3.7, P6.3.3 |
| Г4 | Один гість, два різні коди одночасно | Другий UPDATE: `NOT EXISTS … used_by = ?u` або `UNIQUE(used_by)` → 0 рядків чи виняток → `false`; друге запрошення невикористане, на другий апдейт `INVITE_INVALID` | P6.4.2 |
| Г5 | Повтор доставки `/start <код>` (той самий `update_id`) | Дедуп 4.4 до погашення — одна відповідь. Падіння між дедупом і погашенням — код не витрачено, гість натискає посилання ще раз (новий `update_id`) | P6.2.7 |
| Г6 | Межа часу | `now = GUEST_ACCESS_UNTIL_MS − 1` — погашення й доступ є; `= GUEST_ACCESS_UNTIL_MS` — немає (строге `<` усюди); те саме для `expires_at > now` | P6.3.1, P6.2.3, P6.2.12 |
| Г7 | Ліміт гостей, два погашення паралельно | `count(guest_access) < max` у тому самому UPDATE: при `GUESTS_MAX − 1` гостях рівно один успіх | P6.4.3 |
| Г8 | Учасника прибрали з секрету | Його невикористані запрошення живуть до `expires_at` (≤ 72 год), гості лишаються (відкликати — `until_ms`). Прийнято: вікно коротке | P6.2.11 |

## 12. Нефункціональні

- **N1:** учасник — без додаткового запиту D1 на кроці 4; гість — +1 SELECT за первинним ключем; шлях запрошення — дедуп + batch. Крон — +1 запит на тік.
- **N7/N9:** код і `text` апдейту не логуються; лог шляху запрошення — лише `{ invite: 'ok' | 'invalid' | 'error' }`.
- **N8:** нові функції repo — з `userId`, крім `countGuests`/`getGuestUntils` (міжкористувацькі, лише для доступу).

## 13. Історії й критерії (завдання 6.1)

Тести: `handleRequest` з ін'єктованим `now` і моком Telegram, як у Фазі 0; repo — на D1 пулу; гонки — `Promise.all` двох викликів repo/вебхука; DO — `runDurableObjectAlarm`, «минулий» доступ — `guest_access.until_ms < Date.now()` (годинник DO не ін'єктується); межу константи тримають чисті тести `canAccess`. У тестовому env `ALLOWED_TELEGRAM_IDS` містить учасника `111`; гості — `333`, `444`.

### P6.1 — Запрошення (команда)

1. **Given** учасник `111`, **When** `/zaproshennia`, **Then** відповідь містить `https://t.me/<username>?start=` + рівно 22 символи `[A-Za-z0-9_-]`; у `invites` 1 рядок: `created_by = 111`, `expires_at = now + 72 год`, `code_hash = sha256(код)`; **код не міститься в жодному стовпці** жодного рядка БД.
2. **Given** `now = GUEST_ACCESS_UNTIL_MS − 1 год`, **When** команда, **Then** `expires_at = GUEST_ACCESS_UNTIL_MS`.
3. **Given** 5 запрошень учасника за останні 24 год (частину використано), **When** 6-те, **Then** `INVITE_LIMIT`, рядків 5; **Given** найстаріше створене 24 год + 1 мс тому, **When** команда, **Then** нове створено.
4. **Given** 4 запрошення, **When** 2 команди паралельно (`Promise.all`), **Then** рядків рівно 5 і одна відповідь `INVITE_LIMIT` (Г2).
5. **Given** активний гість `333`, **When** `/zaproshennia`, **Then** відповідь байт у байт як на `/xyz`, рядків `invites` 0.
6. **Given** `now ≥ GUEST_ACCESS_UNTIL_MS`, **When** учасник шле команду, **Then** `INVITE_CLOSED` з датою `31.12.2026`, 0 рядків.
7. **Given** `GUESTS_MAX` рядків `guest_access`, **When** команда, **Then** `INVITE_FULL`, 0 рядків.
8. **Given** 1000 згенерованих кодів, **Then** усі різні й усі 22 символи з алфавіту base64url (генератор — 16 байт).

### P6.2 — Вхід за посиланням

1. **Given** валідний код, **When** `/start <код>` від `333`, **Then** 200; `invites.used_by = 333`, `used_at = now`; 1 рядок `guest_access` (`until_ms = GUEST_ACCESS_UNTIL_MS`, `invite_id` того запрошення); відповіді: `GUEST_WELCOME` з `31.12.2026`, далі екран анкети; рядок `users` для `333`.
2. **Given** гість `333` увійшов, **When** будь-яке наступне повідомлення чи кнопка, **Then** обробляється як від учасника (напр. анкета йде далі).
3. **Given** використаний код / `expires_at ≤ now` / невідомий код 22 символи / параметр іншої довжини (`abc`, 23 символи) / `now ≥ GUEST_ACCESS_UNTIL_MS` / `GUESTS_MAX` досягнуто, **When** `/start <параметр>` від `444`, **Then** у кожному випадку рівно одна відповідь, текст байт у байт `INVITE_INVALID`; 0 рядків `users`, `guest_access`; `invites` без змін; 1 рядок `processed_updates`.
4. **Given** голий `/start`, текст `привіт`, `callback_query`, `/start@bot код`, `/start код зайве` від `444`, **Then** 200, 0 викликів Telegram, 0 рядків у будь-якій таблиці (P1.2 Фази 0 без змін).
5. **Given** активний гість `333`, **When** `/start <інший валідний код>`, **Then** `GUEST_WELCOME` + `/start`; той код лишається `used_by IS NULL`; рядків `guest_access` 1.
6. **Given** учасник `111`, **When** `/start <валідний код>`, **Then** звичайний `/start` без `GUEST_WELCOME`; код не використано.
7. **Given** той самий апдейт `/start <код>` доставлено двічі (один `update_id`), **Then** одна серія відповідей, один рядок `guest_access` (Г5).
8. **Given** `ALLOWED_TELEGRAM_IDS` порожній, **When** `/start <валідний код>` від `444` і будь-що від активного гостя `333`, **Then** 200, тиша, 0 записів (fail closed).
9. **Given** гість `333` з `until_ms < now` (відкликаний), **When** `/start <новий валідний код>`, **Then** `INVITE_INVALID`, код не використано.
10. **Given** успішний вхід, **Then** у логах немає коду й тексту апдейту (перехоплення `console.*`).
11. **Given** запрошення учасника `222`, потім `222` прибрано з `ALLOWED_TELEGRAM_IDS`, **When** `/start <код>` від `444` до `expires_at`, **Then** вхід успішний (Г8 прийнято свідомо).
12. **Given** `now = GUEST_ACCESS_UNTIL_MS − 1` і валідний код, **When** `/start <код>`, **Then** вхід успішний; **Given** `now = GUEST_ACCESS_UNTIL_MS`, **Then** `INVITE_INVALID`.

### P6.3 — Одна функція доступу й межа дати

1. **`canAccess` (чиста), таблицею:** учасник → `true` за будь-якого `now`; `members` порожній → `false` навіть з `guestUntil` у майбутньому; гість `guestUntil = GUEST_ACCESS_UNTIL_MS`: `now = GUEST_ACCESS_UNTIL_MS − 1` → `true`, `now = GUEST_ACCESS_UNTIL_MS` → `false`; `guestUntil = GUEST_ACCESS_UNTIL_MS + 1 доба`, `now = GUEST_ACCESS_UNTIL_MS` → `false` (константа сильніша); `guestUntil = T`, `now = T` → `false`; `guestUntil = null` → `false`.
2. `GUEST_ACCESS_UNTIL_MS − 1` у `Europe/Kyiv` — `2026-12-31 23:59:59.999`; `GUEST_ACCESS_UNTIL_MS` — `2027-01-01 00:00`.
3. **Given** гість після межі (`now ≥ GUEST_ACCESS_UNTIL_MS`), **When** текст, кнопка, фото, `/trening`, **Then** 200, 0 викликів Telegram і Anthropic, 0 нових рядків, рядка дедупу немає.
4. **Given** активний гість із налаштованими нагадуваннями в належний момент, **When** `runCron`, **Then** нагадування надіслано; **Given** той самий гість після межі (`until_ms < now`), **Then** 0 `sendMessage` йому, а учаснику в тому ж тіку — надіслано.
5. **Given** гість після межі з історією тренувань у неділю о 19:00, **When** `runCron`, **Then** недільного звіту й виклику Anthropic (коментар) немає.
6. **Given** активний гість, таймер поставлено, **When** alarm, **Then** нагадування надіслано (гість проходить `hasAccess` у DO).
7. **Given** таймер гостя, потім `until_ms` у минулому, **When** `runDurableObjectAlarm`, **Then** 0 `fetch` до Telegram, `t` видалено, `getAlarm() = null` (Г3).
8. Тест-греп розділу 5: `ALLOWED_TELEGRAM_IDS` у `src/**` (без тестів) — лише `access.ts`, `env.ts`; `parseAllowedIds`/`isAllowed` поза `access.ts` — 0 входжень.
9. **Given** активний гість, **When** фото їжі, **Then** той самий шлях, що в учасника: резервування з `AI_DAILY_LIMIT_MICRO`, рядок `ai_usage` з `user_id = 333`; у коді ШІ немає гілок «гість».

### P6.4 — Атомарність і гонки

1. **Given** один валідний код, **When** `/start <код>` від `333` і від `444` паралельно, **Then** рівно один отримав `GUEST_WELCOME`, другий — `INVITE_INVALID`; `guest_access` — 1 рядок, `invites.used_by` = переможець (Г1).
2. **Given** два валідні коди, **When** `333` гасить обидва паралельно, **Then** 1 рядок `guest_access`, рівно один код використано, другий `used_by IS NULL` (Г4).
3. **Given** `GUESTS_MAX − 1` гостей і два коди, **When** `333` і `444` гасять паралельно, **Then** рядків `guest_access` рівно `GUESTS_MAX` (Г7).
4. **Given** `redeemInvite`, де оператор 2 падає (мок `batch` чи порушення CHECK), **Then** `invites.used_by` лишається `NULL` (відкат усього batch).
5. **Given** гість використав код, **When** учасник одразу створює новий, **Then** новий рядок незалежний, ліміт рахує обидва (Г2).

## 14. Мутанти (`docs/mutants/6.1.toml`, для `mutate.py`)

Формат: що ламаємо → критерій.

**6.1:** М1 `canAccess` без `Math.min` з константою → P6.3.1 · М2 `<=` замість `<` у `canAccess` → P6.3.1 · М3 без fail closed для гостей (`members.size === 0`) → P6.2.8, P6.3.1 · М4 крон із множиною з секрету замість `accessFilter` → P6.3.4 · М5 `accessFilter` без межі гостя → P6.3.4, P6.3.5 · М6 DO з `memberIds` замість `hasAccess` → P6.3.6 · М7 DO без межі гостя → P6.3.7 · М8 без `used_by IS NULL` → P6.4.1 · М9 без `expires_at > now` → P6.2.3 · М10 без `NOT EXISTS … used_by = ?u` і без `UNIQUE(used_by)` → P6.4.2 · М11 без ліміту `GUESTS_MAX` → P6.4.3, P6.2.3 · М12 без перевірки дати в 4.5 → P6.2.3 · М13 дедуп після погашення → P6.2.7 · М14 `/zaproshennia` без `isMember` → P6.1.5 · М15 ліміт `<=` → P6.1.3 · М16 ліміт окремим SELECT перед INSERT → P6.1.4 · М17 у `invites` пишеться код замість хешу → P6.1.1 · М18 `Uint8Array(8)` → P6.1.8 · М19 інший текст для «використаний» → P6.2.3 · М20 `/start <код>` учасника гасить код → P6.2.6 · М21 погашення двома окремими операторами без batch → P6.4.4.

## 15. Що прибрати після дати (окреме майбутнє завдання; не 6.1)

Рішення людини (👤): видаляти дані гостей чи лишити. Якщо видаляти — одна міграція-скрипт на гостя (`user_id IN (SELECT user_id FROM guest_access WHERE user_id NOT IN <учасники>)`), після `npm run backup:prod`, у порядку FK: `meal_items` (через `meals`) → `meals`, `workout_sets` (через `workouts`) → `workouts`, `program_exercises`/`program_days` (через `programs`) → `programs`, `ai_proposals`, `ai_usage`, `chat_turns`, `body_weights`, `start_weights`, `nutrition_targets`, `user_profiles`, `onboarding_state`, `reminders_sent` → `guest_access` → `users`; `invites` — лишити (аудит) або видалити після `guest_access`. Сховище DO `RestTimer` гостя — `cancel()` (alarm уже стоп після дати). Бекапи й Time Travel тримають дані ще до 30 днів — сказати гостям це в разі запиту. Код: команду й шлях запрошення можна лишити (після дати мовчать) або прибрати окремим PR.

## Поза межами

- Відкликання гостя командою, продовження доступу, список гостей у боті — вручну SQL (людина) або окреме завдання.
- Окремий ключ/ліміт Anthropic для гостей; ліміт ШІ, нижчий для гостей.
- `setMyCommands` зі scope на учасника (меню з `/zaproshennia`).
- Інвалідація запрошень учасника, якого прибрали з секрету (Г8).
- Видалення даних гостей (розділ 15).

## Невідоме

Блокуючого немає. Неблокуючі:
- Telegram для чату, де людина вже була, може не надіслати `/start <параметр>` автоматично (клієнти різні) — гості нові, тож не блокує; 6.2 перевіряє живцем з другого акаунта (пакет людини).
- Точна дата релізу змінює «днів» у розділі 8 (30 — оцінка).

## Посилання (перевірено 2026-11-30)

- Deep linking: https://core.telegram.org/bots/features#deep-linking — `A-Z, a-z, 0-9, _ і -`, до 64 символів; апдейт — `/start <параметр>`.
- D1 batch: https://developers.cloudflare.com/d1/worker-api/d1-database/ — «Batched statements are SQL transactions»; провал оператора відкочує всю послідовність; оператори виконуються послідовно, не паралельно.
