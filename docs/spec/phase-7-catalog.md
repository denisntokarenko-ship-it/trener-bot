# Фаза 7, зріз 2 - Каталог вправ

Терміни, правила новизни й решта історій - `phase-7.md`. Цей зріз потрібен завданню 7.1; 7.2 бере звідси лише драбину.

## 1. Пул замість нового патерну

**Руки - пул `arms`, а не новий `pattern`.** CHECK стовпця `pattern` (0002) не змінити без перебудови `exercises`, на яку вказують 4 таблиці. Тому нові вправи 31-56 мають **`pattern = NULL`** і заповнений `pool`. `getPlanCatalog` уже відкидає `pattern IS NULL`, отже **`buildPlan` не змінюється**: план анкети до і після 7.1 однаковий для будь-якого профілю. `muscle_group` рук - `shoulders` (CHECK без «рук»; впливає лише на підпис складу дня).

**Міграція `0016_exercise_pool.sql` (7.1):** `ALTER TABLE exercises ADD pool text CHECK (pool IS NULL OR pool IN (…10…))`; `UPDATE exercises SET pool = pattern WHERE pool IS NULL`; `INSERT` 26 вправ і їхніх замін з `ON CONFLICT DO NOTHING` і **лише коли каталог уже є** (`WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1)`): порожню БД міграції не наповнюють, інакше відновлення з дампу неможливе (свіжу наповнює сид). На прод - одразу при мержі 7.1 (бекап → міграція → деплой): новий код на схемі без `pool` не працює. Саме міграцією, а не `seed:prod`: сид створює програму користувачам без активної. `scripts/seed-core.ts` - те саме джерело (тест рівності рядків). Таблиць `programs`, `program_*`, `workout*` міграція не чіпає.

**Ворота 7.1:** 7.0 ✅ з рев'ю, змерджені **G** (розбори, `feat/exercise-guides`) і **V** (відео, `feat/physio-videos`): 7.1 працює за їхніми стандартами, своїх не вигадує.

**Поля кожної нової вправи:**

- 3 підказки ≤ 60 символів, безпека спершу; `WHY_UK` ≤ 200; назва ≤ 24 символи (стає кнопкою заміни); ≥ 2 заміни з того самого пулу. Списки замін вправ 1-30 не змінюються. Кроки: штанга 5/мін 20, гантелі 2/2, блок 5/5, вага тіла 0/0.
- **Повний розбір** у `src/domain/exercise-guide.ts` за стандартом `docs/spec/exercise-guide.md`: усі розділи, без скорочених варіантів. Порівняння «чому саме вона, а не схожа» - з вправами каталогу 1-56. Розбори 1-30 не переписуємо.
- **Відео** за `phase-1b.md` §9 (редакція V): перший критерій - фізіотерапевт або клініка з **підтвердженим** фахом, мова - другий, будь-яка. Разом із посиланням - рядок джерела (`src/domain/video-source.ts`) і докази (`docs/research/exercise-videos.md`). Надійного немає - `NULL`, без кнопки й без рядка джерела, і рядок у «Борг»; випадкове відео не ставимо.

| id | slug | Назва | обладн. | group | pool | kind | place | lvl | stress | одност. |
|---|---|---|---|---|---|---|---|---|---|---|
| 31 | barbell-front-squat | Фронтальні присідання | barbell | legs | squat | comp | gym | 2 | knee,back,wrist,shoulder | |
| 32 | bulgarian-split-squat | Болгарські присідання | dumbbell | legs | squat | acc | gym | 2 | knee | так |
| 33 | dumbbell-step-up | Підйоми на лаву | dumbbell | legs | squat | acc | gym | 1 | knee | так |
| 34 | dumbbell-sumo-squat | Присідання сумо | dumbbell | legs | squat | comp | both | 1 | knee | |
| 35 | barbell-hip-thrust | Підйом таза зі штангою | barbell | legs | hinge | comp | gym | 2 | back | |
| 36 | single-leg-glute-bridge | Місток на одній нозі | bodyweight | legs | hinge | acc | both | 1 | | так |
| 37 | close-grip-bench-press | Жим вузьким хватом | barbell | chest | hpush | comp | gym | 2 | shoulder,wrist | |
| 38 | decline-push-up | Віджимання, ноги на лаві | bodyweight | chest | hpush | acc | gym | 2 | wrist,shoulder | |
| 39 | dumbbell-floor-press | Жим гантелей з підлоги | dumbbell | chest | hpush | comp | both | 1 | shoulder | |
| 40 | chest-supported-row | Тяга гантелей на лаві | dumbbell | back | hpull | comp | gym | 1 | | |
| 41 | wide-grip-cable-row | Тяга блока, широкий хват | cable | back | hpull | comp | gym | 1 | shoulder | |
| 42 | single-arm-cable-row | Тяга блока однією рукою | cable | back | hpull | acc | gym | 1 | back | так |
| 43 | two-dumbbell-row | Тяга двох гантелей | dumbbell | back | hpull | comp | both | 1 | back | |
| 44 | close-grip-pulldown | Верхній блок вузько | cable | back | vpull | comp | gym | 1 | | |
| 45 | single-arm-pulldown | Верхній блок, одна рука | cable | back | vpull | comp | gym | 1 | shoulder | так |
| 46 | straight-arm-pulldown | Тяга прямими руками | cable | back | vpull | acc | gym | 1 | shoulder | |
| 47 | chin-up | Зворотні підтягування | bodyweight | back | vpull | comp | gym | 2 | shoulder,wrist | |
| 48 | arnold-press | Жим Арнольда | dumbbell | shoulders | vpush | comp | gym | 2 | shoulder | |
| 49 | single-arm-press | Жим однією рукою стоячи | dumbbell | shoulders | vpush | comp | both | 1 | shoulder,back | так |
| 50 | lying-leg-raise | Підйом ніг лежачи | bodyweight | core | core | acc | both | 1 | back | |
| 51 | cable-woodchop | Дроворуб на блоці | cable | core | core | acc | gym | 1 | back | так |
| 52 | toes-to-bar | Ноги до перекладини | bodyweight | core | core | acc | gym | 3 | shoulder,back | |
| 53 | dumbbell-calf-raise | Підйоми на носки | dumbbell | legs | legacc | acc | both | 1 | | |
| 54 | dumbbell-curl | Біцепс з гантелями | dumbbell | shoulders | arms | acc | both | 1 | wrist | |
| 55 | triceps-pushdown | Трицепс на блоці | cable | shoulders | arms | acc | gym | 1 | | |
| 56 | overhead-triceps | Трицепс з-за голови | dumbbell | shoulders | arms | acc | both | 1 | shoulder,wrist | |

Обладнання - лише зі списку залу (`decisions.md`): стійка, штанга, лава, гантелі, бруси, блоки, турнік.

**Драбина ваги тіла** - константа `HARDER` за `slug` у `src/domain/novelty.ts` (не стовпець: SQL її не читає, а FK таблиці на саму себе ламає відновлення дампу): `push-up → decline-push-up → dips` · `glute-bridge → single-leg-glute-bridge` (до штанги драбина не веде: це інше обладнання) · `dead-bug → lying-leg-raise → hanging-knee-raise → hanging-leg-raise → toes-to-bar` · `chin-up → pull-up`.

## 2. Історія

### P7.1 - Каталог (P1, 7.1)
1. **Given** каталог після `0016` і сиду, **When** обхід **усіх** 56 вправ, **Then** кожна має `pool`, `kind`, `place`, `min_level`, 3 підказки, `WHY_UK`, ≥ 1 заміну того самого пулу; назви 31-56 ≤ 24 символи.
2. **Given** усі профілі тестової сітки (ціль × рівень × дні × хвилини × місце × обмеження × варіант), **When** `buildPlan` з каталогом 30 і 56, **Then** плани однакові.
3. **Given** БД з активною програмою й історією, **When** `0016`, **Then** `programs`, `program_days`, `program_exercises`, `workouts`, `workout_sets` побайтно ті самі; повтор сиду - 0 нових рядків; на порожній БД `0016` не кладе нічого.
4. **Given** `HARDER`, **Then** кожен slug існує, пул пари однаковий, циклів немає.
5. **Given** вправи 31-56, **Then** у кожної повний розбір, що проходить тести стандарту G; відео - або валідне посилання з рядком джерела й `physio: true`, або `NULL` і рядок у «Борг».
6. **Без новизни:** **Given** вправи 1-30, **Then** назви, кроки, підказки, заміни, відео, розбори й план анкети ті самі, що до 7.1; меню «🔁» чинної програми не змінилось.

## 3. Мутанти (`docs/mutants/7.1.toml`)

**7.1:** М1 нова вправа має `pattern` → P7.1.2 · М2 `HARDER` із чужим пулом → P7.1.4 · М3 вправа без `WHY_UK` → P7.1.1 · М19 вправа без розбору або відео без джерела → P7.1.5.

## 4. Ризики й припущення

- **[П] `stress`, рівні й драбина** написані без тренера; спірне позначено суворіше.
- **[П] Лава має похиле положення** (40), блок - одинарне руків'я (42, 45, 51). Немає - «🔁» повертає звичну вправу одним натисканням.
