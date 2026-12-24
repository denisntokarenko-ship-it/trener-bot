# Фаза 7, зріз - знімок тренування `workout_slots` (завдання 7.3a)

Терміни й розділи з номерами - у `phase-7.md`. Фундамент для 7.3b-7.3d; окремий деплой без видимих змін. Ворота: PR #83 (`getPrescriptionHistory`), #89 (`fitsUser`) і #90 (забута оцінка) змерджені. Міграція 0016 з каталогом 7.1 на проді вже є (деплой разом із мержем 7.1); вправи 31-56 до новизни нікому не показуються. Критерії P7.2 і мутанти - `phase-7-criteria.md`.

**Пастка.** `getExerciseHistory` бере `planned_sets` з поточного `program_exercises.sets`, а «повна сесія» = підходів рівно `plannedSets`. `change_sets_reps` (Фаза 4) робить `UPDATE … SET sets`, тож минулі сесії перераховуються вже сьогодні: слот 3 × 6-10, сесія 60 × 10,10,10 [3] має дати 65 × 6, а після зміни на 4 підходи вона «неповна» → 60 × 10.

**Рішення.** Рядок на слот тренування: `position`, `exercise_id`, `sets` (скільки сьогодні), `plan_sets` (скільки було в програмі на старті), `fresh`. Одна таблиця закриває `planned_sets`, свіжий слот, порядок («зайнято») і скорочення: `position` і `sets` можна міняти після старту. **Скорочений слот** - `sets < plan_sets`. Повтори не копіюємо: програма під час активного тренування не змінюється, а минулі сесії навмисно міряються поточним діапазоном (рішення Фази 4, В5).

**Старт** (для всіх) - один batch: (1) чинний `INSERT INTO workouts … ON CONFLICT DO NOTHING`; (2) `INSERT INTO workout_slots SELECT` слотів дня (`sets = plan_sets = pe.sets`, `fresh = 0`) для `active`-тренування користувача з `started_at = now`, `ON CONFLICT DO NOTHING`; (3, з 7.3b) на кожну свіжу вправу `UPDATE … SET exercise_id = ?, fresh = 1` того ж тренування, якщо `fresh = 0`, підходів ще немає, жоден його слот не має цієї вправи й `fitsUser`. Повторне `/trening` лише читає, тож **вибір не змінюється до кінця тренування**. Збій вибору чи batch - лог `novelty_failed` і старт самим (1).

**Читання.** `getWorkoutDay(userId, workout)`: слоти дня **за `workouts.program_day_id`** (не за кодом в активній програмі: після нового плану підсумок старого тренування показав би чужий день) `LEFT JOIN workout_slots`, для кожного слота окремо `COALESCE(знімок, програма)`, порядок - за отриманою `position`; `slot.base` - вправа програми. **Немає рядка - читаємо програму**: так працюють старі тренування, відкрите під час деплою і почате старою версією після відкату. Одноразового заповнення в міграції немає - його не вистачило б саме для них.

- `getWorkoutDay` - **всі** читачі дня тренування: `dispatch`, `trening`, `text` у `workout-flow.ts`, `load` у `timer-do.ts`. `getProgramDay` лишається для `/prohrama`, крону, чату ШІ й «наступного дня».
- `position()` і `restPosition()` не змінюються: перший слот, де підходів менше за `sets`. Слот із `sets = 0` (7.3d) минається сам; «вправа i/m» рахує лише слоти з `sets > 0` - в `workout-flow.ts` (`slotIndex`, `slotCount`) **і** в `timer-do.ts:185`, однією функцією.
- **Історія після PR #83.** Єдиний SQL - `getPrescriptionHistory`; `getExerciseHistory` бере з нього `sessions`. Там: `LEFT JOIN workout_slots`, `planned_sets = COALESCE(ws.sets, pe.sets)`, ознака сесії `cut = ws.sets < ws.plan_sets`. Параметр `cut`: `'skip'` (призначення - `prescribeSlot`; правила розділів 7-8) - скорочена сесія випадає й не займає вікна `n`, **крім двох випадків**: (а) попередня сесія цієї вправи теж скорочена - тоді вона звичайна, з `planned_sets = ws.sets` (інакше людина, яка завжди тренується коротко, стояла б на місці); (б) інших сесій немає - повертається остання, з `planned_sets = plan_sets`, тобто неповна. Дві сусідні сесії разом не випадають, тож для вікна `n` досить прочитати `2n + 2` останніх. `'mark'` (за замовчуванням: ШІ `get_exercise_history`) - усі, скорочені з `cut: true`. `starts` для правила перерви містить **усі** тренування з роботою, скорочені теж.
- **`getRecentWorkouts`** (`/progres`, ШІ) сортує слоти за `pe.position` → `COALESCE(ws.position, pe.position)`: показуємо, як робили.
- **Забута оцінка (PR #90, `phase-1-flow.md`).** `abandonStale` закриває тренування як `abandoned`; пройдене до кінця можна оцінити пізніше → `done`. Умова `PLAYED_THROUGH` переходить на знімок: у кожному слоті дня рядків ≥ `COALESCE(ws.sets, pe.sets)` і є хоч один непропущений підхід. Її беруть `UNRATED` (`finishWorkout`, `getUnratedWorkout`) і `getLastDoneWorkout`. За програмою скорочене ніколи б не стало пройденим, і день повторювався б. Екран забутої оцінки в `trening` бере день через `getWorkoutDay`.

**Запис.** `upsertSet`: `set_no ≤ COALESCE(ws.sets, pe.sets)`; вправа - слота, її заміна або `ws.exercise_id`; `COALESCE(ws.position, pe.position)` = `position`, яку прочитав потік (✅ і «зайнято» разом - не більше одного діє). `position` у `SetInput` - необов'язкове поле: немає - не звіряємо, тож наявні прямі виклики в тестах не міняються; потік передає його **завжди** (`s` і `k`).

**Кнопка пише лише в поточний слот.** Чинні перевірки лишаються першими й у чинному порядку: `s` - «цей підхід уже записано» (та сама вага й повтори → «Записано», інші → показ поточного), далі `n`; `k` - `n` або повтор пропуску → «Записано»; `v`, `a`, `t` - `n`; `x`, `y` - «підходів ще немає». **Безпосередньо перед дією**, що пройшла їх усі, - нова: `p` є слотом `position()`; ні → «Кнопка застаріла» й поточний екран, без запису. Те саме для ваги текстом. Сьогодні порядок сталий, і нова перевірка нічого не змінює; після «зайнято» стара кнопка інакше записала б підхід не в ту вправу, що на екрані.

**Замороження до зміни `sets`.** Хто змінює `program_exercises.sets`, той у тому самому batch **перед** `UPDATE` дописує знімок тренуванням, які його не мають:

```text
INSERT INTO workout_slots (workout_id, program_exercise_id, position, exercise_id, sets, plan_sets)
SELECT s.workout_id, pe.id, pe.position, MIN(s.exercise_id), pe.sets, pe.sets
FROM workout_sets s JOIN program_exercises pe ON pe.id = s.program_exercise_id
WHERE pe.id = ? GROUP BY s.workout_id ON CONFLICT DO NOTHING
```

`exercise_id` - фактична з `workout_sets` (могла бути заміна), один рядок на тренування; у слоті вона завжди одна, `MIN` лише для `GROUP BY`. Письменників двоє: `applyProposal` (`change_sets_reps`, під умовою `ACCEPTED_UNAPPLIED`) і `changeSlotSets` (розділ 8). Архітектурний тест: `SET sets` для `program_exercises` більше ніде в `src/**` немає.

**Підсумок:** «Підходів N з M»: M = рядків `workout_sets` тренування, а не сума `sets` програми: інакше повторний показ після +1 бреше.

## Міграція `0017_workout_slots.sql`

```sql
CREATE TABLE workout_slots (
  workout_id integer NOT NULL REFERENCES workouts(id),
  program_exercise_id integer NOT NULL REFERENCES program_exercises(id),
  position integer NOT NULL CHECK (position >= 1),
  exercise_id integer NOT NULL REFERENCES exercises(id),
  sets integer NOT NULL CHECK (sets BETWEEN 0 AND 10),
  plan_sets integer NOT NULL CHECK (plan_sets BETWEEN 1 AND 10),
  fresh integer NOT NULL DEFAULT 0 CHECK (fresh IN (0, 1)),
  PRIMARY KEY (workout_id, program_exercise_id),
  UNIQUE (workout_id, position), UNIQUE (workout_id, exercise_id),
  CHECK (sets <= plan_sets));
CREATE INDEX workout_slots_slot ON workout_slots (program_exercise_id);
```

Наявні рядки не змінює, заповнення немає. Сама таблиця не видна людині: дві версії коду живуть на одній схемі.
