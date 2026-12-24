# Фаза 6 — Гостьові запрошення на місяць

Терміни й ролі — `00-common.md`; порядок обробки вебхука — `phase-0.md`; крон — `phase-2.md`; таймер (DO) — `phase-5.md`. Рішення людини — `docs/prompts/phase-6.md`, «Короткий план».

**Що ця спека змінює в інших фазах** (не суперечність — уточнення): крок 4 «Порядку обробки» `phase-0.md` (розділ 4 тут); «Крон іде лише по `ALLOWED_TELEGRAM_IDS`» `phase-2.md:240` → по `accessFilter` (R2–R3); «Окремо — `isAllowed(…)`» `phase-5.md:109` → `hasAccess` (R4); «годинник у DO не ін'єктується» `phase-5.md` → поле `clock` (розділ 5, R4).

## Стан

**Оновлено:** 2026-11-30 · **Зріз:** 6.0 + рев'ю 6.0 (`docs/reviews/6.0.md`); розділ 16 і P6.3.9 — рішення людини на В2 рев'ю 6.1.
**Наступне:** рев'ю 6.0 → 6.1 (реалізація) → 6.2 (прод).
**Заблоковано:** немає. Рішення людини (👤): межа дати (вирішено 2026-12-24: 2027-01-31 включно, Київ), `GUESTS_MAX` (чернетка 20), ліміт Anthropic Console (`phase-6-ops.md`) — до 6.2.

## Задача

Учасник командою отримує одноразове посилання `https://t.me/<бот>?start=<код>`; гість натискає «Start» і користується ботом до спільної дати, далі він для бота чужий, а дані лишаються. ШІ гостям — як у всіх.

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
- **У БД — лише хеш** `sha256(код)` (hex): локальні бекапи прода й Time Travel (30 днів) не дають увійти. Солі/HMAC не треба — 128 біт випадковості, словника немає. Код бачить лише учасник, один раз; у лог не пишеться.
- **`invites.used_by UNIQUE`** — одна людина входить лише за одним запрошенням за все життя (повторний `/start` чи друге посилання нового запису не дають).
- **Дійсність гостя** — `now < min(until_ms, GUEST_ACCESS_UNTIL_MS)`. Скоротити всім — константа + деплой; відкликати одного — `UPDATE guest_access SET until_ms = <now>` (людина, поза 6.1); продовжити всім — константа **і** `UPDATE until_ms` (👤).
- Drizzle-схема — у `src/db/schema.ts`; доступ лише через `src/db/repo.ts` (розділ 6).

## 3. Константи (`src/config.ts`)

| Константа | Значення | Сенс |
|---|---|---|
| `GUEST_ACCESS_UNTIL_MS` | `Date.UTC(2027, 0, 31, 22, 0, 0)` = `1801432800000` | перший момент **без** доступу: 2027-02-01 00:00 Київ (UTC+2). Останній день гостя — 31.01.2027. Коментар поруч — київська дата; продовжуючи, онови й `guest_access.until_ms` (RUNBOOK, «Гості: змінити дату») |
| `INVITE_TTL_MS` | `72 * 60 * 60 * 1000` | посилання діє 72 год від створення, але не довше за `GUEST_ACCESS_UNTIL_MS` |
| `INVITES_PER_DAY` | `5` | запрошень на учасника за ковзні 24 год (використані й ні) |
| `GUESTS_MAX` | `20` | максимум рядків `guest_access` за весь час: межа грошей (`phase-6-ops.md`), 👤 |

`expires_at = min(created_at + INVITE_TTL_MS, GUEST_ACCESS_UNTIL_MS)`. Дата в текстах — `localDate(GUEST_ACCESS_UNTIL_MS − 1, 'Europe/Kyiv')` у форматі `ДД.ММ.РРРР`, не літерал.

## 4. Шлях запрошення у вебхуку (уточнює крок 4 «Порядку обробки», `phase-0.md`)

Кроки 1–3 без змін. Крок 4:

- **4.1.** `sender = privateSenderId(update)`; немає → 200, тиша (як було).
- **4.2.** `hasAccess(env, repo, sender, now)` (розділ 5) → кроки 5–6 як було.
- **4.3.** Інакше: апдейт — `message` з `text`, що **повністю** збігається з `^/start ([A-Za-z0-9_-]{1,64})$`, і перелік учасників непорожній → кроки 4.4–4.6. Будь-що інше (голий `/start`, текст, кнопка, інший формат) → 200, тиша, 0 записів, 0 викликів Telegram.
- **4.4.** Дедуп (`markUpdateProcessed`) — **до** погашення: повтор доставки того самого `update_id` не дає другої відповіді. 0 рядків → 200.
- **4.5.** Погашення успішне, якщо **всі**: `now < GUEST_ACCESS_UNTIL_MS`; параметр — рівно 22 символи; `repo.redeemInvite(sender, sha256(параметр), now, GUEST_ACCESS_UNTIL_MS, GUESTS_MAX)` повернув `true`. Успіх → крок 6 (обробник отримує той самий апдейт; гість уже активний).
- **4.6.** Невдача з будь-якої причини (битий, чужий, використаний, прострочений, після дати, ліміт гостей, гість уже був) → **один і той самий** текст `INVITE_INVALID` через `sendMessage` (без grammY і без рядка `users`), 200. **Будь-який** виняток `redeemInvite` (і `UNIQUE`, і збій D1 — за текстом помилки не розрізняємо) → лог `{ invite: 'error' }` без параметра (N9), 200, без відповіді; batch відкочено, код не витрачено.
- **4.7.** Виняток `getGuestUntil` на кроці 4.2 (D1 недоступна) — як виняток дедупу сьогодні: летить із `handleRequest`, Worker відповідає 500, Telegram повторить апдейт.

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

Успіх = оператор 2 вставив 1 рядок. `redeemInvite` винятків не ловить (4.6). Перевірка «чи існує» окремим SELECT перед UPDATE заборонена (TOCTOU).

Навіщо дві перевірки «гість уже був». `NOT EXISTS guest_access … user_id` відсікає активного й відкликаного гостя. `NOT EXISTS invites … used_by` і `UNIQUE(used_by)` тримають людину, чий рядок `guest_access` видалено, а `invites` лишився для аудиту (`phase-6-ops.md`, розділ 2): друге запрошення вона не погасить (P6.2.14). `UNIQUE` — страховка під `NOT EXISTS`; batch-і D1 виконуються послідовно, тож на правильному SQL він недосяжний.

## 5. Одна функція доступу

`src/access.ts` — **єдиний** читач `ALLOWED_TELEGRAM_IDS`:

- `memberIds(env): Set<string>` — розбір секрету (як `parseAllowedIds`).
- `canAccess(userId, members, guestUntil: number | null, now): boolean` — **чиста**: `members.size === 0` → `false`; `members.has(id)` → `true`; `guestUntil !== null && now < Math.min(guestUntil, GUEST_ACCESS_UNTIL_MS)` → `true`; інакше `false`.
- `hasAccess(env, repo, userId, now): Promise<boolean>` — учасник без запиту до D1; інакше `repo.getGuestUntil(userId)` → `canAccess`.
- `accessFilter(env, repo, now): Promise<(userId: number) => boolean>` — для крону: один запит `repo.getGuestUntils()` на тік, далі `canAccess`.
- `isMember(env, userId): boolean` — учасник чи ні. `app.ts` передає в `createBot` предикат `isMember: (id) => boolean`; обробник бере з нього і команду запрошень (розділ 7), і `GUEST_WELCOME` на `/start` (розділ 10: дійшов до обробника й не учасник — отже, активний гість, без запиту до D1). Тест-греп P6.3.8 лишається правдою: `src/bot/**` секрету не читає.
- **Годинник DO.** `RestTimer` отримує публічне поле `clock: () => number = Date.now`; `alarm()` бере `now = this.clock()` (і для `isPremature`, і для `hasAccess`). Прод не змінюється; тести ставлять `i.clock = () => T` у `runInDurableObject(stub, (i) => { i.clock = …; return i.alarm(); })`. Так P6.3.6 не залежить від справжньої дати (рев'ю 6.0, В4), а межу константи в DO видно напряму (P6.3.7).

**Читачі білого списку зараз** (греп `ALLOWED_TELEGRAM_IDS|allowedIds|parseAllowedIds|isAllowed`, 2026-11-30, `origin/main 95601ed`) — 6.1 переводить **кожен** на функції вище:

| # | Місце | Що робить зараз | Після 6.1 |
|---|---|---|---|
| R1 | `src/app.ts:102` (крок 4 вебхука) | `isAllowed(sender, parseAllowedIds(env…))` | `hasAccess` + шлях запрошення (розділ 4) |
| R2 | `src/cron.ts:42` → `runReminders(…, { allowedIds })` | множина з секрету | `accessFilter` (поле `ReminderOptions` стає предикатом) |
| R3 | `src/reminders.ts:247` | `allowedIds.has(String(user.id))` — щоденні нагадування, вага, тренд, недільний звіт із коментарем ШІ | предикат із R2; «не задано — без фільтра» лишається лише для прямих викликів у тестах |
| R4 | `src/rest/timer-do.ts:119` (`alarm` → `load`) | `isAllowed(s0.userId, parseAllowedIds(this.env…))` → `facts.allowed` | `hasAccess(this.env, repo, s0.userId, now)` з `now = this.clock()`; `restAlarmDecision` без змін (`!allowed` → стоп); коментар поля `allowed` у `src/domain/rest.ts:46` («Власник у `ALLOWED_TELEGRAM_IDS`») переписати на «доступ за `hasAccess`», інакше тест-греп P6.3.8 червоніє |
| — | `src/env.ts:9`, `scripts/setup-secrets.ps1` | оголошення типу, запис секрету | без змін |

Не читачі, бо покриті R1–R4: ШІ фото й чату та `arm` таймера — лише з обробника вебхука; прибирання в кроні (`abandonStale`, `expire*`) — без повідомлень, для всіх.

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

У зрізі `phase-6-ops.md`, розділ 1 (розрахунок за `ai_usage` прода, таблиця 10/20/50 гостей, 👤 рішення про ліміт Anthropic Console). Для 6.1 важливо одне: гостям ліміт ШІ той самий, коду грошей Фаза 6 не змінює.

## 9. Тексти (`src/bot/texts.ts`)

Дослівні тексти (`INVITE_LINK`, `INVITE_LIMIT`, `INVITE_FULL`, `INVITE_CLOSED`, `INVITE_INVALID` — **єдиний** на всі причини невдачі, `GUEST_WELCOME` — приватність) — у зрізі `phase-6-ops.md`, розділ 3; джерело правди — `src/bot/texts.ts`.

## 10. Потік гостя

- Успішне погашення → обробник: middleware `upsertUser` (рядок `users`) → `/start`: `GUEST_WELCOME`, далі звичайний `onboarding.start` (анкета). Параметр `/start` обробник **ігнорує**.
- Будь-який `/start` активного гостя (і з параметром) → `GUEST_WELCOME` + звичайний `/start` (гість = дійшов до обробника й `!isMember`, розділ 5); запрошення не чіпаються, нових рядків `guest_access`/`invites` немає.
- `/start <код>` від учасника → звичайний `/start` без `GUEST_WELCOME`; запрошення лишається невикористаним.
- Після дати: вебхук мовчить на все, крім `/start <параметр>` (→ `INVITE_INVALID`); крон гостю не пише; alarm таймера — стоп без повідомлення (Г3).

## 11. Гонки й межові випадки

| id | Випадок | Поведінка | Критерії |
|---|---|---|---|
| Г1 | Два гості, один код, одночасно | Batch розділу 4: другий UPDATE бачить `used_by IS NOT NULL` → 0 рядків → `INSERT` нічого → `INVITE_INVALID`. Рівно один рядок `guest_access` | P6.4.1 |
| Г2 | Код використали, поки учасник генерує новий; подвійне натискання команди | Рядки незалежні: погашення не чіпає інших `invites`, створення не чіпає `guest_access`. Ліміт рахує створені (використані теж) і перевіряється в тому самому `INSERT … SELECT … WHERE count < ?` — на межі рівно `INVITES_PER_DAY` рядків | P6.1.4, P6.4.5 |
| Г3 | Дата минає посеред тренування з таймером | `arm` пройшов до дати; alarm після дати → `hasAccess = false` → стоп: `t` видалено, Telegram не викликано. Кнопки — тиша (крок 4). Тренування `active` закриває крон `abandonStale` через 4 год (`STALE_AFTER_MS`), дані лишаються. Апдейт, що пройшов крок 4 до межі, доробляється | P6.3.7, P6.3.3 |
| Г4 | Один гість, два різні коди одночасно | Batch-і послідовні: другий UPDATE бачить рядок `guest_access` першого → 0 рядків → `false`; друге запрошення невикористане, на другий апдейт `INVITE_INVALID`. Без `guest_access` (видалено, `invites` лишився) тримає `NOT EXISTS invites … used_by` | P6.4.2, P6.2.14 |
| Г5 | Повтор доставки `/start <параметр>` (той самий `update_id`) | Дедуп 4.4 до погашення — одна відповідь (з валідним кодом другий раз ловить уже крок 5, з невалідним — лише 4.4). Падіння між дедупом і погашенням — код не витрачено, гість натискає посилання ще раз (новий `update_id`) | P6.2.7 |
| Г6 | Межа часу; константу скоротили після створення запрошень | `now = GUEST_ACCESS_UNTIL_MS − 1` — погашення й доступ є; `= GUEST_ACCESS_UNTIL_MS` — немає (строге `<` усюди); те саме для `expires_at > now`. Запрошення з `expires_at` за новою межею не пускає перевірка дати 4.5 | P6.3.1, P6.2.3, P6.2.12, P6.2.13 |
| Г7 | Ліміт гостей, два погашення паралельно | `count(guest_access) < max` у тому самому UPDATE: при `GUESTS_MAX − 1` гостях рівно один успіх | P6.4.3 |
| Г8 | Учасника прибрали з секрету | Його невикористані запрошення живуть до `expires_at` (≤ 72 год), гості лишаються (відкликати — `until_ms`). Прийнято: вікно коротке | P6.2.11 |

## 12. Нефункціональні

- **N1:** учасник — без додаткового запиту D1 на кроці 4; **кожен** апдейт від будь-кого поза секретом (гість чи чужий) — +1 SELECT `guest_access` за первинним ключем, без записів (P1.2 Фази 0 не порушено; виняток — 4.7); шлях запрошення — ще дедуп + batch. Крон — +1 запит на тік.
- **N7/N9:** код і `text` апдейту не логуються; лог шляху запрошення — лише `{ invite: 'ok' | 'invalid' | 'error' }`.
- **N8:** нові функції repo — з `userId`, крім `countGuests`/`getGuestUntils` (міжкористувацькі, лише для доступу).

## 13. Історії й критерії (завдання 6.1)

Тести: `handleRequest` з ін'єктованим `now` і моком Telegram, як у Фазі 0; repo — на D1 пулу; гонки — `Promise.all` двох викликів repo/вебхука; DO — один спосіб для всіх тестів Фази 6: `arm` зі **справжнім майбутнім** `dueAt = Date.now() + 1 год` (справжній alarm сам не спрацює), далі `t.dueAt` у сховищі переписується на `T − 1 хв` (як хелпер `expire` у `test/rest-timer.test.ts`), далі `runInDurableObject(stub, (i) => { i.clock = () => T; return i.alarm(); })`. `T` — відносно `GUEST_ACCESS_UNTIL_MS`, тож тест не залежить від справжньої дати (розділ 5, «Годинник DO»). У тестовому env `ALLOWED_TELEGRAM_IDS` містить учасника `111`; гості — `333`, `444`.

### P6.1 — Запрошення (команда)

1. **Given** учасник `111`, **When** `/zaproshennia`, **Then** відповідь містить `https://t.me/<username>?start=` + рівно 22 символи `[A-Za-z0-9_-]`; у `invites` 1 рядок: `created_by = 111`, `expires_at = now + 72 год`, `code_hash = sha256(код)`; **код не міститься в жодному стовпці** жодного рядка БД.
2. **Given** `now = GUEST_ACCESS_UNTIL_MS − 1 год`, **When** команда, **Then** `expires_at = GUEST_ACCESS_UNTIL_MS`.
3. **Given** 5 запрошень учасника за останні 24 год (частину використано), **When** 6-те, **Then** `INVITE_LIMIT`, рядків 5; **Given** найстаріше створене 24 год + 1 мс тому, **When** команда, **Then** нове створено.
4. **Given** 4 запрошення, **When** 2 команди паралельно (`Promise.all`), **Then** рядків рівно 5 і одна відповідь `INVITE_LIMIT` (Г2).
5. **Given** активний гість `333`, **When** `/zaproshennia`, **Then** відповідь байт у байт як на `/xyz`, рядків `invites` 0.
6. **Given** `now ≥ GUEST_ACCESS_UNTIL_MS`, **When** учасник шле команду, **Then** `INVITE_CLOSED` з датою `31.01.2027`, 0 рядків.
7. **Given** `GUESTS_MAX` рядків `guest_access`, **When** команда, **Then** `INVITE_FULL`, 0 рядків.
8. **Given** 1000 згенерованих кодів, **Then** усі різні й усі 22 символи з алфавіту base64url (генератор — 16 байт).

### P6.2 — Вхід за посиланням

1. **Given** валідний код, **When** `/start <код>` від `333`, **Then** 200; `invites.used_by = 333`, `used_at = now`; 1 рядок `guest_access` (`until_ms = GUEST_ACCESS_UNTIL_MS`, `invite_id` того запрошення); відповіді: `GUEST_WELCOME` з `31.01.2027`, далі екран анкети; рядок `users` для `333`.
2. **Given** гість `333` увійшов, **When** будь-яке наступне повідомлення чи кнопка, **Then** обробляється як від учасника (напр. анкета йде далі).
3. **Given** використаний код / `expires_at ≤ now` / невідомий код 22 символи / параметр іншої довжини (`abc`, 23 символи) / `now ≥ GUEST_ACCESS_UNTIL_MS` (запрошення створене командою) / `GUESTS_MAX` досягнуто, **When** `/start <параметр>` від `444`, **Then** у кожному випадку рівно одна відповідь, текст байт у байт `INVITE_INVALID`; 0 рядків `users`, `guest_access`; `invites` без змін; 1 рядок `processed_updates`.
4. **Given** голий `/start`, текст `привіт`, `callback_query`, `/start@bot код`, `/start код зайве` від `444`, **Then** 200, 0 викликів Telegram, 0 рядків у будь-якій таблиці (P1.2 Фази 0 без змін).
5. **Given** активний гість `333`, **When** `/start <інший валідний код>`, **Then** `GUEST_WELCOME` + `/start`; той код лишається `used_by IS NULL`; рядків `guest_access` 1.
6. **Given** учасник `111`, **When** `/start <валідний код>`, **Then** звичайний `/start` без `GUEST_WELCOME`; код не використано.
7. **Given** той самий апдейт `/start <код>` доставлено двічі (один `update_id`), **Then** одна серія відповідей, один рядок `guest_access`; **Given** той самий апдейт `/start <невалідний параметр>` від `444` доставлено двічі, **Then** рівно один `INVITE_INVALID` (другу доставку ловить лише дедуп 4.4 — `444` не гість) (Г5).
8. **Given** `ALLOWED_TELEGRAM_IDS` порожній, **When** `/start <валідний код>` від `444` і будь-що від активного гостя `333`, **Then** 200, тиша, 0 записів (fail closed).
9. **Given** гість `333` з `until_ms < now` (відкликаний), **When** `/start <новий валідний код>`, **Then** `INVITE_INVALID`, код не використано.
10. **Given** успішний вхід, **Then** у логах немає коду й тексту апдейту (перехоплення `console.*`).
11. **Given** запрошення учасника `222`, потім `222` прибрано з `ALLOWED_TELEGRAM_IDS`, **When** `/start <код>` від `444` до `expires_at`, **Then** вхід успішний (Г8 прийнято свідомо).
12. **Given** `now = GUEST_ACCESS_UNTIL_MS − 1` і валідний код, **When** `/start <код>`, **Then** вхід успішний; **Given** `now = GUEST_ACCESS_UNTIL_MS`, **Then** `INVITE_INVALID`.
13. **Given** запрошення, вставлене напряму з `expires_at = GUEST_ACCESS_UNTIL_MS + 1 доба` (імітує константу, скорочену після створення запрошення), `now = GUEST_ACCESS_UNTIL_MS`, **When** `/start <код>` від `444`, **Then** `INVITE_INVALID`, код не використано, рядків `guest_access` 0 (тримає саме перевірка дати 4.5 — `expires_at > now` тут істинне).
14. **Given** `444` колись увійшов (`invites.used_by = 444`), його рядок `guest_access` видалено (аудит `invites` лишився), **When** `/start <новий валідний код>`, **Then** без нового рядка `guest_access`, новий код `used_by IS NULL`, відповідь — `INVITE_INVALID` (тримає `NOT EXISTS invites … used_by`; `guest_access` тут порожня).

### P6.3 — Одна функція доступу й межа дати

1. **`canAccess` (чиста), таблицею:** учасник → `true` за будь-якого `now`; `members` порожній → `false` навіть з `guestUntil` у майбутньому; гість `guestUntil = GUEST_ACCESS_UNTIL_MS`: `now = GUEST_ACCESS_UNTIL_MS − 1` → `true`, `now = GUEST_ACCESS_UNTIL_MS` → `false`; `guestUntil = GUEST_ACCESS_UNTIL_MS + 1 доба`, `now = GUEST_ACCESS_UNTIL_MS` → `false` (константа сильніша); `guestUntil = T`, `now = T` → `false`; `guestUntil = null` → `false`.
2. `GUEST_ACCESS_UNTIL_MS − 1` у `Europe/Kyiv` — `2027-01-31 23:59:59.999`; `GUEST_ACCESS_UNTIL_MS` — `2027-02-01 00:00`.
3. **Given** гість після межі (`now ≥ GUEST_ACCESS_UNTIL_MS`), **When** текст, кнопка, фото, `/trening`, **Then** 200, 0 викликів Telegram і Anthropic, 0 нових рядків, рядка дедупу немає.
4. **Given** активний гість із налаштованими нагадуваннями в належний момент, **When** `runCron`, **Then** нагадування надіслано; **Given** той самий гість після межі (`until_ms < now`), **Then** 0 `sendMessage` йому, а учаснику в тому ж тіку — надіслано.
5. **Given** гість після межі з історією тренувань у неділю о 19:00, **When** `runCron`, **Then** недільного звіту й виклику Anthropic (коментар) немає.
6. **Given** активний гість, таймер через `arm` на `Date.now() + 1 год`, `t.dueAt` переписано на `T − 1 хв`, `T = GUEST_ACCESS_UNTIL_MS − 1 год`, **When** `i.clock = () => T; i.alarm()`, **Then** нагадування надіслано (гість проходить `hasAccess` у DO); тест не залежить від справжньої дати.
7. **Given** таймер гостя тим самим способом (`arm` на `Date.now() + 1 год`, `t.dueAt` → `GUEST_ACCESS_UNTIL_MS − 1 хв`; `until_ms` у рядку — межа), **When** `i.clock = () => GUEST_ACCESS_UNTIL_MS; i.alarm()`, **Then** 0 `fetch` до Telegram, `t` видалено (Г3); **Given** те саме, але `until_ms = T − 1` (відкликаний) і `clock = () => T` з P6.3.6, **Then** так само.
8. Тест-греп розділу 5: `ALLOWED_TELEGRAM_IDS` у `src/**` (без тестів) — лише `access.ts`, `env.ts`; `parseAllowedIds`/`isAllowed` поза `access.ts` — 0 входжень.
9. **Given** учасник і активний гість, **When** фото їжі через вебхук, **Then** той самий шлях: витрачено `AI_DAILY_LIMIT_MICRO − оцінка` — резервування проходить, рядок `ai_usage` з `user_id` відправника; +1 мкUSD — `MEAL_LIMIT`, 0 викликів Anthropic. Єдина відмінність гостя в ШІ — видимість каталогу (розділ 16).

### P6.4 — Атомарність і гонки

1. **Given** один валідний код, **When** `/start <код>` від `333` і від `444` паралельно, **Then** рівно один отримав `GUEST_WELCOME`, другий — `INVITE_INVALID`; `guest_access` — 1 рядок, `invites.used_by` = переможець (Г1).
2. **Given** два валідні коди, **When** `333` гасить обидва паралельно, **Then** 1 рядок `guest_access`, рівно один код використано, другий `used_by IS NULL` (Г4).
3. **Given** `GUESTS_MAX − 1` гостей і два коди, **When** `333` і `444` гасять паралельно, **Then** рядків `guest_access` рівно `GUESTS_MAX` (Г7).
4. **Given** `redeemInvite`, де оператор 2 падає (мок `batch` чи порушення CHECK), **Then** `invites.used_by` лишається `NULL` (відкат усього batch).
5. **Given** гість використав код, **When** учасник одразу створює новий, **Then** новий рядок незалежний, ліміт рахує обидва (Г2).

## 14. Мутанти (`docs/mutants/6.1.toml`, для `mutate.py`)

Формат: що ламаємо → критерій. М16 спирається на перемежування `Promise.all` у miniflare: якщо мутант хоч раз виживе, 6.1 ставить бар'єр за станом (як рев'ю 3.2), а не повторює прогін.

**6.1:** М1 `canAccess` без `Math.min` з константою → P6.3.1 · М2 `<=` замість `<` у `canAccess` → P6.3.1 · М3 без fail closed для гостей (`members.size === 0`) → P6.2.8, P6.3.1 · М4 крон із множиною з секрету замість `accessFilter` → P6.3.4 · М5 `accessFilter` без межі гостя → P6.3.4, P6.3.5 · М6 DO з `memberIds` замість `hasAccess` → P6.3.6 · М7 DO без межі гостя → P6.3.7 · М7б DO з `Date.now()` замість `this.clock()` → P6.3.6, P6.3.7 · М8 без `used_by IS NULL` → P6.4.1 · М9 без `expires_at > now` → P6.2.3 · М10 без `NOT EXISTS invites … used_by = ?u` (з `UNIQUE` чи без) → P6.2.14 · М11 без ліміту `GUESTS_MAX` → P6.4.3, P6.2.3 · М12 без перевірки дати в 4.5 → P6.2.13 · М13 без дедупу 4.4 на шляху запрошення або дедуп **після** відповіді `INVITE_INVALID` → P6.2.7 («погашення → дедуп → відповідь» еквівалентне, не мутант) · М14 `/zaproshennia` без `isMember` → P6.1.5 · М15 ліміт `<=` → P6.1.3 · М16 ліміт окремим SELECT перед INSERT → P6.1.4 · М17 у `invites` пишеться код замість хешу → P6.1.1 · М18 `Uint8Array(8)` → P6.1.8 · М19 інший текст для «використаний» → P6.2.3 · М20 `/start <код>` учасника гасить код → P6.2.6 · М21 погашення двома окремими операторами без batch → P6.4.4.

## 15. Що прибрати після дати

У зрізі `phase-6-ops.md`, розділ 2 — окреме майбутнє завдання, не 6.1.

## 16. Каталог їжі гостя (рішення людини на В2 рев'ю 6.1)

Оцінку ШІ від гостя бачить лише він; спільний каталог лишається чистим. 0015: `foods.created_by` (ID гостя-автора; NULL — seed і учасники; CHECK — лише `ai_estimate`) і `private_food_aliases (user_id, alias, food_id)` з PK `(user_id, alias)` і каскадом — окремо від `food_aliases`, де `alias` — PK на всіх.

- **Видимість:** `findFoodByAlias(alias, viewerId)` — спершу спільний (`created_by IS NULL`), далі власний аліас; `knownFoodNames(limit, viewerId)` — `created_by IS NULL OR created_by = viewerId`.
- **Запис:** `insertEstimatedFood(f, now, ownerId)`; правило — `estimateOwner` у `bot.ts` (учасник → `null`, гість → свій ID). Видимого аліасу немає — нова власна оцінка; прийом, підтвердження, скасування — без змін.
- **Після дати** оцінки гостя не видні нікому; прибрати — `phase-6-ops.md`, розділ 2.

**P6.5:** 1. Фото гостя → `created_by = 333`, аліас лише в `private_food_aliases`; учасник з тією самою назвою — своя спільна оцінка. 2. Учасник не бачить оцінки гостя ні в пошуку, ні в `<known_foods>`. 3. Гість не бачить оцінки іншого гостя. 4. Гість бачить seed, оцінку учасника й свою (той самий рядок, нових `foods` немає). 5. Підтвердження бере КБЖУ з оцінки гостя; скасування прибирає її з аліасом. 6. CHECK `created_by`; repo без `viewerId` — лише спільний.

Мутанти: М28 → P6.5.3 · М29 → P6.5.2–3 · М30, М32, М33 → P6.5.4 · М31 → P6.5.1–2; М27 — еквівалентний (`docs/mutants/6.1.toml`).

## Поза межами

- Відкликання гостя командою, продовження доступу, список гостей у боті — вручну SQL (людина) або окреме завдання.
- Окремий ключ/ліміт Anthropic для гостей; ліміт ШІ, нижчий для гостей.
- `setMyCommands` зі scope на учасника (меню з `/zaproshennia`).
- Інвалідація запрошень учасника, якого прибрали з секрету (Г8).
- Видалення даних гостей (`phase-6-ops.md`, розділ 2).

## Невідоме

Блокуючого немає. Неблокуючі:
- Живий вхід за посиланням з другого акаунта — 6.2, пакет людини (для вже відкритого чату клієнт показує кнопку Start, і вона шле параметр — рев'ю 6.0).
- Дата релізу змінює «днів» у розрахунку грошей (`phase-6-ops.md`).

## Посилання

Перевірені джерела (Telegram deep linking, D1 batch) — `phase-6-ops.md`, «Посилання».
