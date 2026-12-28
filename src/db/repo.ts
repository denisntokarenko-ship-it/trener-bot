// Єдиний вхід у D1. Функції над даними користувача приймають userId (N8): чужий рядок для них не існує —
// читання дає null / [], запис — false без змін (phase-1.md, «Ізоляція»). Винятки без userId:
// processed_updates (службова, ключ — update_id), foods і food_aliases (спільний каталог, як exercises; оцінки гостя — з видимістю за viewerId), expirePendingMeals, expireProposals, abandonStale і getReminderUsers (крон по всіх користувачах), cron_state (один рядок) і countGuests/getGuestUntils (Фаза 6: лише для функції доступу src/access.ts).
import { and, asc, desc, eq, gte, inArray, lt, lte, or, sql } from "drizzle-orm";
import { CHAT_HISTORY_MAX_AGE_MS, CHAT_HISTORY_TURNS, CHAT_INFLIGHT_MS, CHAT_TURN_MAX_CHARS, FOOD_MAX_ITEMS, PROPOSAL_TTL_MS, PROPOSALS_PENDING_MAX, STALE_AFTER_MS } from "../config";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "./client";
import type { Limit, Plan, PlanCatalogItem } from "../domain/plan";
import type { Novelty, NoveltyExercise, Pool, ProgramDayRef, ProgramSlot, SlotSession, WorkoutRecord } from "../domain/novelty";
import { LIMITS } from "../domain/plan";
import { FIRST_NAME_MAX } from "../constants";
import { dropVerifying, limitConflicts, unclosedPain, type PainEvent, type PainHistory, type PainLevel, type PainMark, type PainRow, type Stress } from "../domain/pain";
import type { ProgressSetRow } from "../domain/records";
import { unitsOf } from "../domain/units";
import { parseReminderTime, parseTrainingDays } from "../domain/reminders";
import { parseTimezone } from "../domain/settings";
import { usableTz } from "../domain/time";
import { normalizeAlias } from "../domain/text";
import { bodyWeights, cronState, exerciseSubstitutes, exercises, onboardingState, painEvents, processedUpdates, programDays, programExercises, programs, remindersSent, startWeights, userProfiles, users, workoutSets, workoutSlots, workouts, type FoodSource, type MealConfidence, type MealStatus, type ProposalKind, type ProposalStatus, type ReminderKind, type TargetReason } from "./schema";

export { FIRST_NAME_MAX };
/** active старше за цей вік закривається як abandoned (phase-1-flow.md). Живе в config.ts: ту саму межу перевіряє alarm таймера відпочинку (phase-5.md, розділ 4). */
export { STALE_AFTER_MS };

export type Equipment = (typeof exercises.equipment.enumValues)[number];
export type MuscleGroup = (typeof exercises.muscleGroup.enumValues)[number];
export type WorkoutStatus = (typeof workouts.status.enumValues)[number];
export type ExerciseKind = (typeof exercises.kind.enumValues)[number];

export interface Exercise {
  id: number;
  slug: string;
  nameUk: string;
  equipment: Equipment;
  weightStepKg: number;
  minWeightKg: number;
  muscleGroup: MuscleGroup;
  cues: string[];
  videoUrl: string | null;
  /** Повтори рахуються на кожну сторону (випади, тяга однією рукою): див. `domain/units.ts`. */
  unilateral: boolean;
  /** Багатосуглобова чи ізольована (міграція 0002); тривалість відпочинку (phase-5.md, 3.2). Немає — як `accessory`. */
  kind?: ExerciseKind | null;
  /** Пул замін і свіжих вправ (міграція 0016). */
  pool?: Pool | null;
}

export interface ActiveProgram {
  id: number;
  name: string;
  /** За position. */
  days: { id: number; code: string; position: number; title: string | null }[];
}

export interface Slot {
  /** program_exercises.id */
  id: number;
  position: number;
  sets: number;
  repMin: number;
  repMax: number;
  exercise: Exercise;
}

export interface ProgramDay {
  id: number;
  programId: number;
  code: string;
  position: number;
  /** Назва дня (0002); NULL → показ «День <code>». */
  title: string | null;
  /** За position. */
  slots: Slot[];
}

/** Слот дня тренування: порядок, вправа й підходи — зі знімка; `base` — вправа цього слота в програмі. */
export interface WorkoutDaySlot extends Slot {
  base: Exercise;
  /** Вправу слота на це тренування заступила свіжа; лишається true, і коли людина повернула звичну. */
  fresh: boolean;
  /** Підходів за програмою на старті; `sets` менше — слот скорочено на сьогодні («Коротше»). */
  planSets: number;
  /** Місце в програмі; `position` — сьогоднішнє («Зробити пізніше»). */
  planPosition: number;
}
export interface WorkoutDay extends ProgramDay {
  slots: WorkoutDaySlot[];
}

export interface Workout {
  id: number;
  programDayId: number;
  dayCode: string;
  status: WorkoutStatus;
  startedAt: number;
  finishedAt: number | null;
  effort: number | null;
  /** Сирий JSON стану очікування ваги; зміст визначає потік 1.3. */
  awaitInput: string | null;
}

/** Тренування для /progres: підходи згруповано за слотами (за position), вправа — фактично виконана. */
export interface WorkoutSummaryRow {
  id: number;
  dayCode: string;
  /** Назва дня (NULL → показ за кодом). */
  dayTitle: string | null;
  status: Exclude<WorkoutStatus, "active">;
  startedAt: number;
  effort: number | null;
  exercises: { nameUk: string; sets: HistorySet[] }[];
}

export interface SetInput {
  workoutId: number;
  programExerciseId: number;
  /** Фактично виконана вправа (вправа слота або заміна). */
  exerciseId: number;
  /** Позиція слота, яку бачив потік: слот тим часом переставили — запис не проходить. Немає поля — не звіряємо. */
  position?: number;
  setNo: number;
  /** null — лише для пропущеного підходу (інакше CHECK workout_sets_values). */
  weightKg: number | null;
  reps: number | null;
  prescribedWeightKg: number;
  prescribedReps: number;
  skipped: boolean;
}

export interface HistorySet {
  setNo: number;
  weightKg: number | null;
  reps: number | null;
  skipped: boolean;
}

/** Сесія вправи в одному тренуванні — вхід рушія прогресії (phase-1.md, «Правила прогресії»). */
export interface HistorySession {
  workoutId: number;
  status: Exclude<WorkoutStatus, "active">;
  startedAt: number;
  effort: number | null;
  /** Скільки підходів слот мав того дня; один на сесію — upsertSet не переносить підхід між слотами. */
  plannedSets: number;
  /** Скорочений слот: того дня підходів було менше, ніж у програмі. */
  cut?: true;
  /** За set_no. Відсутні підходи обірваного тренування тут не з'являються — їх добудовує рушій. */
  sets: HistorySet[];
  /** Лише в `skip` і в новизні: див. `PainHistory` (domain/pain.ts). */
  afterPain?: PainHistory["afterPain"];
  painOnly?: PainHistory["painOnly"];
}

/** Скорочені сесії: `skip` — без них (вхід призначення), `mark` — усі, з ознакою `cut`. */
export type CutMode = "skip" | "mark";

interface CutSession<S> {
  session: S;
  /** Того дня вправа боліла: сесія не рахується зовсім. */
  pain: boolean;
  planSets: number;
  heavier: boolean;
  /** Що було призначено на цю сесію (за першим записаним підходом). */
  asked: { weightKg: number; targetReps: number };
}
const isHeavier = (r: { weight_kg: number | null; prescribed_weight_kg: number }): boolean =>
  r.weight_kg !== null && r.weight_kg > r.prescribed_weight_kg;

/**
 * Скорочена сесія «неповна» лише тому, що людина мала менше часу, тож у призначенні випадає. Але не дві поспіль: хто
 * щоразу тренується коротко, інакше стояв би на місці. Єдина сесія вправи лишається — неповною, за підходами програми.
 * Так само й сесія, де людина сама взяла більшу вагу, ніж призначено (`heavier`, за останнім зробленим підходом: спроба,
 * від якої відступили, не рахується): інакше підібрана вага зникла б.
 */
function skipCut<S extends HistorySession>(all: readonly CutSession<S>[]): S[] {
  const kept = all.flatMap(({ session, planSets, heavier }, i) => {
    if (!session.cut || all[i - 1]?.session.cut) return [session];
    return heavier ? [{ ...session, plannedSets: planSets }] : [];
  });
  const only = all.at(-1);
  return kept.length === 0 && only ? [{ ...only.session, plannedSets: only.planSets }] : kept;
}

/**
 * Сесії, за якими рахуємо призначення: без болю, далі - без скорочених. Першій спокійній після болю (`marks`, навіть коли
 * вправу тоді замінили) лишаємо призначене - за ним рушій впізнає перевірну. Спокійної до болю не було - попереду стає перша
 * сесія з болем, неповною і з найбільшою взятою в ній вагою: далі вага не росте й не падає щоразу.
 */
function countedSessions<S extends HistorySession>(all: readonly CutSession<S>[], marks: readonly PainMark[]): S[] {
  const calm = all.filter((x) => !x.pain);
  calm.forEach((x, i) => {
    const prev = calm[i - 1]?.session.startedAt ?? -Infinity;
    if (marks.some((m) => m.at > prev && m.at < x.session.startedAt)) x.session = { ...x.session, afterPain: x.asked };
  });
  const sore = all.find((x) => x.pain);
  if (!sore || (calm.length > 0 && !calm[0]!.session.afterPain)) return skipCut(calm);
  if (calm.length > 0 && calm[0]!.session.startedAt < sore.session.startedAt) return skipCut(calm);
  const done = sore.session.sets.filter((s) => !s.skipped && s.weightKg !== null);
  const top = Math.max(...done.map((s) => s.weightKg!));
  const sets = done.filter((s) => s.weightKg === top);
  return [{ ...sore.session, sets, plannedSets: sets.length + 1, painOnly: true }, ...skipCut(calm)];
}

/** Скільки останніх тренувань бачить вибір новизни: пів року за п'яти на тиждень, понад рік за трьох. */
const NOVELTY_LOOKBACK = 200;
/** Найширше вікно правил росту (коло ваги) — вісім сесій вправи. */
const NOVELTY_SESSIONS = 8;

/** Скільки останніх тренувань людини переглядає правило перерви. */
const RETURN_LOOKBACK = 60;

/** Історія вправи й ритм тренувань людини — вхід призначення ваги. */
export interface PrescriptionHistory {
  sessions: HistorySession[];
  /** Справжня остання сесія вправи, навіть скорочена й не врахована в `sessions`. */
  latest: HistorySession | null;
  /** На `latest` вправа боліла: у `sessions` її немає, і причину призначення нею не поясниш. */
  latestPain: boolean;
  /** Незакрита позначка «болить» (phase-8-pain.md, правило 1): найважчий рівень; немає - null. */
  unclosed: PainLevel | null;
  /** Що було призначено на `latest` (за її першим записаним підходом). */
  latestTarget: { weightKg: number; reps: number } | null;
  starts: number[];
  activeStartedAt: number | null;
  tz: string | null;
  /** Збережений рівень новизни; null — не вибрано. */
  novelty: Novelty | null;
  /** Вправа — опора хоч в одному дні активної програми (те саме правило, що `referenceSlots` у novelty.ts). */
  reference: boolean;
}

/** Вхід вибору новизни: програма, каталог вправ (з назвами для карток) і минулі тренування людини. */
export interface NoveltyContext {
  program: ProgramDayRef[];
  /** program_days.id → назва дня, як на екранах. */
  dayNames: Map<number, string>;
  catalog: Map<number, NoveltyExercise & { nameUk: string }>;
  history: WorkoutRecord[];
  /** Вправи з позначкою «болить» за останні 60 днів. */
  hurt: Set<number>;
  /** Самі позначки: чи незакриті, наскільки свіжі, що навантажують. */
  pain: PainRow[];
}

export type OfferKind = "block" | "harder" | "easier" | "swap";
/** Пари «слот, стара вправа, нова» двох варіантів; `b` порожній, коли варіант один. */
export interface OfferPayload {
  a: [slot: number, from: number, to: number][];
  b: [slot: number, from: number, to: number][];
}
export interface NoveltyOffer {
  id: number;
  kind: OfferKind;
  slotId: number | null;
  payload: OfferPayload;
  status: "pending" | "a" | "b" | "keep" | "expired";
  createdAt: number;
  decidedAt: number | null;
}
/** `changed` — програма чи обмеження вже інші, картка погасла; `active` — йде тренування, картка чекає. */
export type DecideOutcome = "applied" | "kept" | "already" | "active" | "changed" | "expired" | "missing";

/** Стан для карток і ±1 підходу після оцінки. */
export interface NoveltyState extends NoveltyContext {
  programId: number;
  programCreatedAt: number;
  /** Початки `done`-тренувань активної програми. */
  doneStarts: number[];
  /** Оцінки останніх `done` людини, від старших. */
  recent: { effort: number | null; shortened: boolean }[];
  sessions: Map<number, SlotSession[]>;
  /** Усі картки активної програми. */
  offers: NoveltyOffer[];
  /** Усі виклики людини: коли пропонували й скільки вийшло (null — пропуск чи без відповіді). */
  challenges: { code: string; at: number; value: number | null }[];
}
/** Виклик дня: `record` — рекорд на момент показу (з нього кнопки), `best` — найкраще в інших виконаних викликах цього виду зараз. */
export interface ChallengeRow {
  code: string;
  status: "offered" | "done" | "skipped";
  record: number | null;
  best: number | null;
}

/** Підхід тренування як його бачить потік: слот, фактична вправа, факт і знімок призначення. */
export interface WorkoutSetRow {
  programExerciseId: number;
  exerciseId: number;
  setNo: number;
  weightKg: number | null;
  reps: number | null;
  skipped: boolean;
  prescribedWeightKg: number;
  prescribedReps: number;
  /** Група м'язів, якщо вправа підходу базова (для розігріву, phase-8-warmup.md); інакше null. */
  compoundGroup: string | null;
}

const workoutColumns = {
  id: workouts.id,
  programDayId: workouts.programDayId,
  dayCode: programDays.code,
  status: workouts.status,
  startedAt: workouts.startedAt,
  finishedAt: workouts.finishedAt,
  effort: workouts.effort,
  awaitInput: workouts.awaitInput,
};

/**
 * Тренування `workouts` пройдено до кінця: кожен слот дня має всі рядки (записано або пропущено; скільки — за знімком
 * тренування, без знімка — за програмою) і хоч один підхід справді зроблено. Стан «чекає лише оцінки» (phase-1-flow.md, «Забута оцінка»).
 */
const PLAYED_THROUGH = sql`(EXISTS (SELECT 1 FROM workout_sets ws WHERE ws.workout_id = workouts.id AND ws.skipped = 0)
  AND NOT EXISTS (SELECT 1 FROM program_exercises pe WHERE pe.program_day_id = workouts.program_day_id
    AND (SELECT COUNT(*) FROM workout_sets ws WHERE ws.workout_id = workouts.id AND ws.program_exercise_id = pe.id)
      < COALESCE((SELECT sl.sets FROM workout_slots sl WHERE sl.workout_id = workouts.id AND sl.program_exercise_id = pe.id), pe.sets)))`;
/** Того дня щось боліло: кликати на тренування ще раз сьогодні не можна. */
const HURT = sql`EXISTS (SELECT 1 FROM pain_events pn WHERE pn.workout_id = workouts.id)`;
/** Зупинене через 🛑: оцінки в нього не просимо. */
const STOPPED = sql`EXISTS (SELECT 1 FROM pain_events ps WHERE ps.workout_id = workouts.id AND ps.level = 'sharp')`;
/** Закрите за часом без оцінки, яку ще можна поставити: пройдене до кінця, не зупинене через 🛑, активна програма, новіших тренувань немає. */
const UNRATED = sql`(workouts.status = 'abandoned' AND ${PLAYED_THROUGH} AND NOT ${STOPPED}
  AND EXISTS (SELECT 1 FROM program_days ud JOIN programs up ON up.id = ud.program_id WHERE ud.id = workouts.program_day_id AND up.active = 1)
  AND NOT EXISTS (SELECT 1 FROM workouts nw WHERE nw.user_id = workouts.user_id AND (nw.started_at, nw.id) > (workouts.started_at, workouts.id)))`;

export type ProfileRow = typeof userProfiles.$inferSelect;
/** Поля профілю, які анкета пише по одному; ключ і час ставить repo. */
export type ProfilePatch = Partial<Omit<ProfileRow, "userId" | "createdAt" | "updatedAt">>;
export type OnboardingRow = typeof onboardingState.$inferSelect;
export type OnboardingPatch = Partial<Omit<OnboardingRow, "userId" | "startedAt" | "updatedAt">>;
export interface ReminderUserRow {
  id: number;
  tz: string;
  trainingDays: string;
  remindTime: string | null;
  weighTime: string | null;
}
export interface UserSettings {
  tz: string;
  trainingDays: string;
  remindTime: string | null;
  weighTime: string | null;
  /** Вимикач таймера відпочинку (0014, phase-5.md 5.2): true — увімкнено. */
  restReminders: boolean;
}
export type SettingsPatch = Partial<UserSettings>;
export interface StartWeight {
  exerciseId: number;
  weightKg: number;
  reps: number;
}
export type ActivatePlanResult = { ok: true; programId: number } | { ok: false; error: "ACTIVE_WORKOUT" | "NO_USER" | "BAD_PLAN" | "CONCURRENT" };

// --- Фаза 3: харчування (phase-3.md §1). Макроси — десяті грама, ккал — цілі. ---

/** Продукт каталогу; значення — на 100 г. */
export interface Food {
  id: number;
  nameUk: string;
  kcal100: number;
  protein100Dg: number;
  fat100Dg: number;
  carbs100Dg: number;
  source: FoodSource;
  fdcRef: string | null;
}
/** Оцінка моделі для невідомого продукту (значення на 100 г, макроси вже в десятих грама). */
export interface EstimatedFood {
  nameUk: string;
  kcal100: number;
  protein100Dg: number;
  fat100Dg: number;
  carbs100Dg: number;
}
export interface NewMeal {
  eatenAt: number;
  localDate: string;
  photoFileId: string | null;
  caption: string | null;
  aiModel: string;
  aiRawJson: string;
  messageId?: number | null;
  /** 1–8 позицій; `position` = індекс + 1. */
  items: { foodId: number; grams: number; confidence: MealConfidence }[];
}
export interface Nutrients {
  kcal: number;
  proteinDg: number;
  fatDg: number;
  carbsDg: number;
}
export interface MealItemView {
  position: number;
  foodId: number;
  nameUk: string;
  grams: number;
  confidence: MealConfidence;
  source: FoodSource;
  /** Поточні значення з `foods` (показ `pending`). */
  food: Nutrients;
  /** Знімок на момент підтвердження; `null` — ще `pending`. */
  snapshot: Nutrients | null;
}
export interface MealView {
  id: number;
  userId: number;
  status: MealStatus;
  eatenAt: number;
  localDate: string;
  photoFileId: string | null;
  caption: string | null;
  aiModel: string;
  messageId: number | null;
  awaitGramsAt: number | null;
  createdAt: number;
  confirmedAt: number | null;
  items: MealItemView[];
}
export interface DayMeal {
  id: number;
  eatenAt: number;
  /** Сума знімків позицій. */
  kcal: number;
  items: { nameUk: string; grams: number; kcal: number }[];
}
export interface AiUsageReservation {
  model: string;
  purpose: string;
  localDate: string;
  /** Оцінка вартості виклику, мікро-USD. */
  estMicro: number;
  /** Денний ліміт, мікро-USD. */
  limitMicro: number;
  /** Чат: відмовити, якщо є свіже (молодше за стільки мс) резервування того ж `purpose` без токенів — відповідь ще триває. */
  exclusiveWithinMs?: number;
}
export interface AiUsageActual {
  inputTokens: number;
  outputTokens: number;
  costMicro: number;
}
export interface NutritionTarget {
  validFrom: string;
  kcal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
  reason: TargetReason;
  sourceDate: string | null;
}

interface FoodRow {
  id: number;
  name_uk: string;
  kcal_100: number;
  protein_100_dg: number;
  fat_100_dg: number;
  carbs_100_dg: number;
  source: FoodSource;
  fdc_ref: string | null;
}
const FOOD_COLUMNS = "f.id AS id, f.name_uk AS name_uk, f.kcal_100 AS kcal_100, f.protein_100_dg AS protein_100_dg, f.fat_100_dg AS fat_100_dg, f.carbs_100_dg AS carbs_100_dg, f.source AS source, f.fdc_ref AS fdc_ref";
function toFood(r: FoodRow): Food {
  return { id: r.id, nameUk: r.name_uk, kcal100: r.kcal_100, protein100Dg: r.protein_100_dg, fat100Dg: r.fat_100_dg, carbs100Dg: r.carbs_100_dg, source: r.source, fdcRef: r.fdc_ref };
}

/** DELETE осиротілих `ai_estimate` серед `foodIds` (жодної позиції): аліаси йдуть каскадом. Страж NOT EXISTS не дає зачепити продукт у чужому прийомі. */
function orphanEstimates(d1: D1Database, foodIds: number[]): D1PreparedStatement {
  const marks = foodIds.map(() => "?").join(", ");
  return d1
    .prepare(`DELETE FROM foods WHERE source = 'ai_estimate' AND id IN (${marks}) AND NOT EXISTS (SELECT 1 FROM meal_items mi WHERE mi.food_id = foods.id)`)
    .bind(...foodIds);
}

/** Прийом `pending`, що належить користувачеві: умова-страж для кроків batch. */
const OWN_PENDING_MEAL = "EXISTS (SELECT 1 FROM meals gm WHERE gm.id = ? AND gm.user_id = ? AND gm.status = 'pending')";

/** Прапорці обмежень «knee,back» → масив; невідомі токени відкидаються. */
export function parseLimits(raw: string | null | undefined): Limit[] {
  return (raw ?? "").split(",").filter((x): x is Limit => x === "knee" || x === "back" || x === "shoulder" || x === "wrist");
}

function toExercise(row: typeof exercises.$inferSelect): Exercise {
  const { cuesUk, ...rest } = row;
  return { ...rest, cues: cuesUk.split("\n") };
}

/** Пропозиція ШІ (phase-4.md, розділ 1): `payload` — розібраний `payload_json`, який будує код. */
export interface ProposalView {
  id: number;
  kind: ProposalKind;
  subjectKey: string;
  payload: Record<string, unknown>;
  reason: string;
  status: ProposalStatus;
  expiresAt: number;
  decidedAt: number | null;
  appliedAt: number | null;
  messageId: number | null;
  createdAt: number;
}
export interface NewProposal {
  kind: ProposalKind;
  subjectKey: string;
  /** Нормалізований кодом JSON ≤ 1024 символів. */
  payloadJson: string;
  /** 1–200 символів, лише показ. */
  reason: string;
}
/** `existing` — на цей предмет уже є відкрита пропозиція (повертається вона); `limit` — відкритих уже `PROPOSALS_PENDING_MAX`. */
export type CreateProposalResult = { result: "created" | "existing"; proposal: ProposalView } | { result: "limit" };
export type ApplyOutcome = "applied" | "already" | "rejected" | "expired" | "busy" | "target_today" | "duplicate" | "unfit" | "stale" | "missing";
/** Слот активної програми користувача з назвами (для валідації й підсумку пропозицій). */
export interface OwnSlot {
  id: number;
  programDayId: number;
  dayCode: string;
  dayTitle: string | null;
  exerciseId: number;
  exerciseName: string;
  sets: number;
  repMin: number;
  repMax: number;
}
export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

interface ProposalRow {
  id: number;
  kind: ProposalKind;
  subject_key: string;
  payload_json: string;
  reason: string;
  status: ProposalStatus;
  expires_at: number;
  decided_at: number | null;
  applied_at: number | null;
  message_id: number | null;
  created_at: number;
}
const PROPOSAL_COLUMNS = "id, kind, subject_key, payload_json, reason, status, expires_at, decided_at, applied_at, message_id, created_at";
function toProposal(r: ProposalRow): ProposalView {
  let payload: Record<string, unknown> = {};
  try {
    const v: unknown = JSON.parse(r.payload_json);
    if (v && typeof v === "object" && !Array.isArray(v)) payload = v as Record<string, unknown>;
  } catch {
    // payload_json — json_valid (CHECK); сюди не потрапляємо
  }
  return { id: r.id, kind: r.kind, subjectKey: r.subject_key, payload, reason: r.reason, status: r.status, expiresAt: r.expires_at, decidedAt: r.decided_at, appliedAt: r.applied_at, messageId: r.message_id, createdAt: r.created_at };
}
interface SlotRow {
  day_id: number;
  day_code: string;
  day_title: string | null;
  id: number;
  position: number;
  exercise_id: number;
  sets: number;
  rep_min: number;
  rep_max: number;
}
interface NoveltyExerciseRow {
  id: number;
  slug: string;
  name_uk: string;
  equipment: Equipment;
  weight_step_kg: number;
  min_weight_kg: number;
  kind: ExerciseKind | null;
  place: NoveltyExercise["place"] | null;
  min_level: number | null;
  stress: string | null;
  unilateral: number;
  pool: Pool | null;
}
interface PainMarkRow {
  exercise_id: number;
  workout_id: number;
  level: PainLevel;
  created_at: number;
  at: number;
  stress: string | null;
  unclosed: number;
}
/** Позначки «болить» людини `?1`. Незакрита - те саме правило, що `unclosedPain`: далі немає сесії вправи без болю з хоч одним зробленим підходом. */
const PAIN_ROWS = `SELECT pn.exercise_id, pn.workout_id, pn.level, pn.created_at, w.started_at AS at, e.stress,
    NOT EXISTS (SELECT 1 FROM workouts c JOIN workout_sets s ON s.workout_id = c.id
      WHERE c.user_id = pn.user_id AND c.status IN ('done', 'abandoned') AND c.started_at > w.started_at AND s.exercise_id = pn.exercise_id AND s.skipped = 0
        AND NOT EXISTS (SELECT 1 FROM pain_events p WHERE p.workout_id = c.id AND p.exercise_id = pn.exercise_id)) AS unclosed
  FROM pain_events pn JOIN workouts w ON w.id = pn.workout_id JOIN exercises e ON e.id = pn.exercise_id
  WHERE pn.user_id = ?1`;
const toStress = (raw: string | null): Stress => (raw === null ? null : LIMITS.filter((l) => raw.split(",").includes(l)));
const toPain = (r: PainMarkRow): PainRow => ({
  exerciseId: r.exercise_id, workoutId: r.workout_id, level: r.level, createdAt: r.created_at, at: r.at, open: r.unclosed === 1, stress: toStress(r.stress),
});
type ContextResults = [D1Result<SlotRow>, D1Result<NoveltyExerciseRow>, D1Result<SeenRow>, D1Result<PainMarkRow>];

function contextStatements(d1: D1Database, userId: number): D1PreparedStatement[] {
  return [
    d1
      .prepare(
        `SELECT d.id AS day_id, d.code AS day_code, d.title AS day_title, pe.id, pe.position, pe.exercise_id, pe.sets, pe.rep_min, pe.rep_max
         FROM programs p JOIN program_days d ON d.program_id = p.id JOIN program_exercises pe ON pe.program_day_id = d.id
         WHERE p.user_id = ? AND p.active = 1 ORDER BY d.position, pe.position`,
      )
      .bind(userId),
    d1.prepare("SELECT id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, kind, place, min_level, stress, unilateral, pool FROM exercises ORDER BY id"),
    d1
      .prepare(
        `SELECT w.id, w.started_at, s.program_exercise_id AS slot_id, s.exercise_id, MIN(s.skipped) AS skipped, CASE WHEN sl.fresh = 1 THEN sl.exercise_id END AS fresh
         FROM (SELECT id, started_at FROM workouts WHERE user_id = ?1 AND status IN ('done', 'abandoned') ORDER BY started_at DESC, id DESC LIMIT ?2) w
         JOIN workout_sets s ON s.workout_id = w.id
         LEFT JOIN workout_slots sl ON sl.workout_id = w.id AND sl.program_exercise_id = s.program_exercise_id
         GROUP BY w.id, s.program_exercise_id, s.exercise_id ORDER BY w.started_at, w.id`,
      )
      .bind(userId, NOVELTY_LOOKBACK),
    // Позначки живуть 60 днів: такі вправи новизна сама не пропонує.
    d1.prepare(PAIN_ROWS).bind(userId),
  ];
}

function readContext([slots, items, seen, marks]: ContextResults): NoveltyContext {
  const program: ProgramDayRef[] = [];
  for (const r of slots.results) {
    const slot = { id: r.id, position: r.position, exerciseId: r.exercise_id, sets: r.sets, repMin: r.rep_min, repMax: r.rep_max };
    const day = program.at(-1);
    if (day?.id === r.day_id) (day.slots as ProgramSlot[]).push(slot);
    else program.push({ id: r.day_id, slots: [slot] });
  }
  const catalog: NoveltyContext["catalog"] = new Map();
  for (const e of items.results) {
    const { pool, kind, place, min_level: minLevel } = e;
    if (!pool || !kind || !place || minLevel === null) continue;
    catalog.set(e.id, { id: e.id, slug: e.slug, nameUk: e.name_uk, equipment: e.equipment, weightStepKg: e.weight_step_kg, minWeightKg: e.min_weight_kg, kind, place, minLevel, stress: parseLimits(e.stress), unilateral: e.unilateral === 1, pool });
  }
  const history: { id: number; record: { startedAt: number; slots: WorkoutRecord["slots"][number][] } }[] = [];
  for (const r of seen.results) {
    let last = history.at(-1);
    if (last?.id !== r.id) history.push((last = { id: r.id, record: { startedAt: r.started_at, slots: [] } }));
    last.record.slots.push({ slotId: r.slot_id, fresh: r.fresh, rows: [{ exerciseId: r.exercise_id, skipped: r.skipped === 1 }] });
  }
  const dayNames = new Map(slots.results.map((r) => [r.day_id, r.day_title?.trim() ? r.day_title : `День ${r.day_code}`]));
  const pain = marks.results.map(toPain);
  return { program, dayNames, catalog, history: history.map((h) => h.record), hurt: new Set(pain.map((r) => r.exerciseId)), pain };
}

interface StateSetRow {
  exercise_id: number;
  workout_id: number;
  started_at: number;
  effort: number | null;
  slot_id: number;
  planned_sets: number;
  plan_sets: number;
  set_no: number;
  weight_kg: number | null;
  prescribed_weight_kg: number;
  prescribed_reps: number;
  reps: number | null;
  skipped: number;
  pain: number;
}

const OFFER_COLUMNS = "id, kind, program_exercise_id, payload_json, status, created_at, decided_at";
interface OfferRow {
  id: number;
  kind: OfferKind;
  program_exercise_id: number | null;
  payload_json: string;
  status: NoveltyOffer["status"];
  created_at: number;
  decided_at: number | null;
}
/** Рядок пише лише `createNoveltyOffer`, тож форма payload відома; трійки все одно звіряє `int` перед SQL. */
const toOffer = (r: OfferRow): NoveltyOffer => ({
  id: r.id, kind: r.kind, slotId: r.program_exercise_id, payload: JSON.parse(r.payload_json) as OfferPayload, status: r.status, createdAt: r.created_at, decidedAt: r.decided_at,
});
/** Ціле число для тексту SQL (умов стільки, скільки пар); будь-що інше — виняток, а не запит. */
function int(n: number): string {
  if (!Number.isSafeInteger(n)) throw new RangeError("int: не ціле число");
  return String(n);
}

interface SeenRow {
  id: number;
  started_at: number;
  slot_id: number;
  exercise_id: number;
  skipped: number;
  fresh: number | null;
}
const intOf = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);
/** Умова-страж: слот `?peId` належить активній програмі користувача `?user` (і має вправу `?exId`, якщо задано). */
const slotOwned = (peId: string, user: string, extra = ""): string =>
  `EXISTS (SELECT 1 FROM program_exercises pe JOIN program_days d ON d.id = pe.program_day_id JOIN programs pr ON pr.id = d.program_id WHERE pe.id = ${peId} AND pr.user_id = ${user} AND pr.active = 1${extra})`;
const NO_ACTIVE_WORKOUT = (user: string): string => `NOT EXISTS (SELECT 1 FROM workouts w WHERE w.user_id = ${user} AND w.status = 'active')`;
/**
 * Вправа підходить людині: не навантажує позначені обмеження й доступна там, де вона займається. Те саме правило, що в `buildPlan`
 * (stress, place), але без рівня й штанги: це вибір самої людини. Немає профілю — обмежень немає. Аргументи — SQL-вирази id.
 */
const fitsUser = (exercise: string, user: string): string => {
  const has = (column: string, limit: Limit): string => `',' || COALESCE(${column}, '') || ',' LIKE '%,${limit},%'`;
  return `NOT EXISTS (SELECT 1 FROM exercises fe JOIN user_profiles fp ON fp.user_id = ${user} WHERE fe.id = ${exercise}
    AND ((fp.place = 'home' AND COALESCE(fe.place, 'gym') <> 'both') OR ${LIMITS.map((l) => `(${has("fp.limits", l)} AND ${has("fe.stress", l)})`).join(" OR ")}))`;
};
/** Людина й досі хоче новизни: «Без змін» могли натиснути, поки бот рахував. */
const WANTS_NOVELTY = (user: string): string => `EXISTS (SELECT 1 FROM users u WHERE u.id = ${user} AND u.novelty IN ('some', 'more'))`;
/** Умова-страж для кроків 2–3 batch: пропозиція щойно прийнята й ще не застосована. */
/**
 * Знімок слота `?` для минулих тренувань, які його не мають: іде в тому самому batch перед `UPDATE … SET sets`, інакше
 * зміна програми перерахувала б минулі сесії («повна» = підходів рівно стільки, скільки в слоті).
 */
const FREEZE_SLOT = (extra: string): string =>
  `INSERT INTO workout_slots (workout_id, program_exercise_id, position, exercise_id, sets, plan_sets)
   SELECT s.workout_id, pe.id, pe.position, MIN(s.exercise_id), pe.sets, pe.sets
   FROM workout_sets s JOIN program_exercises pe ON pe.id = s.program_exercise_id
   WHERE pe.id = ? AND ${extra} GROUP BY s.workout_id ON CONFLICT DO NOTHING`;
/** Знімок відкритого тренування `?1` людини `?2`, якого ще немає (почате до появи знімків): перед зміною порядку чи підходів. */
const SNAPSHOT_ACTIVE = `INSERT INTO workout_slots (workout_id, program_exercise_id, position, exercise_id, sets, plan_sets)
  SELECT w.id, pe.id, pe.position, pe.exercise_id, pe.sets, pe.sets
  FROM workouts w JOIN program_exercises pe ON pe.program_day_id = w.program_day_id
  WHERE w.id = ?1 AND w.user_id = ?2 AND w.status = 'active' ON CONFLICT DO NOTHING`;
/** `workout_slots` відкритого тренування `?1` людини `?2`. */
const OWN_ACTIVE = "workout_id = (SELECT w.id FROM workouts w WHERE w.id = ?1 AND w.user_id = ?2 AND w.status = 'active')";
const DROP_AWAIT = "UPDATE workouts SET await_input = NULL WHERE id = ?1 AND user_id = ?2 AND status = 'active'";
const ACCEPTED_UNAPPLIED = "EXISTS (SELECT 1 FROM ai_proposals p WHERE p.id = ? AND p.user_id = ? AND p.status = 'accepted' AND p.applied_at IS NULL)";

export function createRepo(db: Db) {
  const repo = {
    /** Створює профіль або оновлює first_name; tz і created_at не чіпає. Повертає кількість записаних рядків: без зміни імені — 0. */
    async upsertUser(userId: number, firstName: string, now: number): Promise<number> {
      const name = [...firstName].slice(0, FIRST_NAME_MAX).join("");
      const res = await db
        .insert(users)
        .values({ id: userId, firstName: name, createdAt: now })
        .onConflictDoUpdate({
          target: users.id,
          set: { firstName: sql`excluded.first_name` },
          setWhere: sql`${users.firstName} <> excluded.first_name`,
        })
        .run();
      return res.meta.changes;
    },

    /** Чи цей апдейт уже записано (нічого не пише). */
    async isUpdateProcessed(updateId: number): Promise<boolean> {
      return (await db.select({ id: processedUpdates.updateId }).from(processedUpdates).where(eq(processedUpdates.updateId, updateId)).limit(1)).length > 0;
    },

    /** true — апдейт новий і щойно записаний; false — уже оброблявся. */
    async markUpdateProcessed(updateId: number, now: number = Date.now()): Promise<boolean> {
      const res = await db
        .insert(processedUpdates)
        .values({ updateId, createdAt: now })
        .onConflictDoNothing()
        .run();
      return res.meta.changes === 1;
    },

    // --- Фаза 6: запрошення й гостьовий доступ (docs/spec/phase-6.md, розділи 4 і 6). ---

    /**
     * Нове запрошення учасника `memberId`, лише якщо за ковзні 24 год у нього менше за `perDay` запрошень (використані теж).
     * Ліміт і вставка — один оператор `INSERT … SELECT … WHERE count < ?` (Г2): окремий SELECT перед INSERT пропустив би паралельні команди.
     */
    async createInvite(memberId: number, codeHash: string, now: number, expiresAt: number, perDay: number): Promise<boolean> {
      const res = await db.$client
        .prepare(
          `INSERT INTO invites (code_hash, created_by, created_at, expires_at)
           SELECT ?, ?, ?, ? WHERE (SELECT count(*) FROM invites WHERE created_by = ? AND created_at > ? - 86400000) < ?`,
        )
        .bind(codeHash, memberId, now, expiresAt, memberId, now, perDay)
        .run();
      return res.meta.changes === 1;
    },

    /** Скільки рядків guest_access за весь час (м'яка перевірка команди; жорстка — у redeemInvite). Міжкористувацьке — лише для доступу (N8). */
    async countGuests(): Promise<number> {
      const row = await db.$client.prepare("SELECT count(*) AS n FROM guest_access").first<{ n: number }>();
      return row?.n ?? 0;
    },

    /**
     * Погашення запрошення гостем `userId` — один `DB.batch` (SQL-транзакція D1): провал будь-якого оператора відкочує обидва.
     * Успіх = оператор 2 вставив рядок guest_access. Винятків не ловить (крок 4.6 вебхука). Окремий SELECT «чи існує» заборонений (TOCTOU).
     */
    async redeemInvite(userId: number, codeHash: string, now: number, untilMs: number, max: number): Promise<boolean> {
      const d1 = db.$client;
      const res = await d1.batch([
        d1
          .prepare(
            `UPDATE invites SET used_by = ?1, used_at = ?2
              WHERE code_hash = ?3 AND used_by IS NULL AND expires_at > ?2
                AND NOT EXISTS (SELECT 1 FROM guest_access WHERE user_id = ?1)
                AND NOT EXISTS (SELECT 1 FROM invites WHERE used_by = ?1)
                AND (SELECT count(*) FROM guest_access) < ?4`,
          )
          .bind(userId, now, codeHash, max),
        d1
          .prepare(
            `INSERT INTO guest_access (user_id, invite_id, granted_at, until_ms)
             SELECT used_by, id, used_at, ?4 FROM invites
              WHERE code_hash = ?3 AND used_by = ?1 AND used_at = ?2
                AND NOT EXISTS (SELECT 1 FROM guest_access g WHERE g.invite_id = invites.id)`,
          )
          .bind(userId, now, codeHash, untilMs),
      ]);
      return res[1]?.meta.changes === 1;
    },

    /** Межа доступу гостя `userId` (`until_ms`); не гість — null. */
    async getGuestUntil(userId: number): Promise<number | null> {
      const row = await db.$client.prepare("SELECT until_ms AS u FROM guest_access WHERE user_id = ?").bind(userId).first<{ u: number }>();
      return row?.u ?? null;
    },

    /** Усі гості → until_ms. Міжкористувацьке читання лише для `accessFilter` крону (як getReminderUsers), один запит на тік. */
    async getGuestUntils(): Promise<Map<number, number>> {
      const { results } = await db.$client.prepare("SELECT user_id AS id, until_ms AS u FROM guest_access").all<{ id: number; u: number }>();
      return new Map(results.map((r) => [r.id, r.u]));
    },

    /** Видаляє записи дедупу, старші за olderThan (UTC мс). Повертає кількість видалених. */
    async purgeProcessedUpdates(olderThan: number): Promise<number> {
      const res = await db.delete(processedUpdates).where(lt(processedUpdates.createdAt, olderThan)).run();
      return res.meta.changes;
    },

    /** Активна програма користувача з днями за position; немає — null. */
    async getActiveProgram(userId: number): Promise<ActiveProgram | null> {
      const program = await db
        .select({ id: programs.id, name: programs.name })
        .from(programs)
        .where(and(eq(programs.userId, userId), eq(programs.active, 1)))
        .get();
      if (!program) return null;
      const days = await db
        .select({ id: programDays.id, code: programDays.code, position: programDays.position, title: programDays.title })
        .from(programDays)
        .where(eq(programDays.programId, program.id))
        .orderBy(asc(programDays.position))
        .all();
      return { ...program, days };
    },

    /** День активної програми користувача за кодом (A, B) зі слотами й вправами одним запитом; немає — null. */
    async getProgramDay(userId: number, code: string): Promise<ProgramDay | null> {
      const rows = await db
        .select({
          day: { id: programDays.id, programId: programDays.programId, code: programDays.code, position: programDays.position, title: programDays.title },
          slot: programExercises,
          exercise: exercises,
        })
        .from(programDays)
        .innerJoin(programs, eq(programs.id, programDays.programId))
        .leftJoin(programExercises, eq(programExercises.programDayId, programDays.id))
        .leftJoin(exercises, eq(exercises.id, programExercises.exerciseId))
        .where(and(eq(programs.userId, userId), eq(programs.active, 1), eq(programDays.code, code)))
        .orderBy(asc(programExercises.position))
        .all();
      const day = rows[0]?.day;
      if (!day) return null;
      const slots = rows.flatMap(({ slot, exercise }) =>
        slot && exercise
          ? [{ id: slot.id, position: slot.position, sets: slot.sets, repMin: slot.repMin, repMax: slot.repMax, exercise: toExercise(exercise) }]
          : [],
      );
      return { ...day, slots };
    },

    /**
     * День тренування: слоти його програми (і вже неактивної) з порядком, вправою й підходами зі знімка; для слота без
     * рядка знімка (старе тренування, відкрите під час деплою) — за програмою. Чуже чи неіснуюче — null.
     */
    async getWorkoutDay(userId: number, workout: Pick<Workout, "id">): Promise<WorkoutDay | null> {
      const base = alias(exercises, "base");
      const position = sql<number>`COALESCE(${workoutSlots.position}, ${programExercises.position})`;
      const rows = await db
        .select({
          day: { id: programDays.id, programId: programDays.programId, code: programDays.code, position: programDays.position, title: programDays.title },
          slot: programExercises,
          position,
          sets: sql<number>`COALESCE(${workoutSlots.sets}, ${programExercises.sets})`,
          planSets: sql<number>`COALESCE(${workoutSlots.planSets}, ${programExercises.sets})`,
          fresh: workoutSlots.fresh,
          exercise: exercises,
          base,
        })
        .from(workouts)
        .innerJoin(programDays, eq(programDays.id, workouts.programDayId))
        .leftJoin(programExercises, eq(programExercises.programDayId, programDays.id))
        .leftJoin(workoutSlots, and(eq(workoutSlots.workoutId, workouts.id), eq(workoutSlots.programExerciseId, programExercises.id)))
        .leftJoin(exercises, sql`${exercises.id} = COALESCE(${workoutSlots.exerciseId}, ${programExercises.exerciseId})`)
        .leftJoin(base, eq(base.id, programExercises.exerciseId))
        .where(and(eq(workouts.id, workout.id), eq(workouts.userId, userId)))
        .orderBy(asc(position))
        .all();
      const day = rows[0]?.day;
      if (!day) return null;
      const slots = rows.flatMap(({ slot, position, sets, planSets, fresh, exercise, base }) =>
        slot && exercise && base ? [{ id: slot.id, position, sets, repMin: slot.repMin, repMax: slot.repMax, exercise: toExercise(exercise), base: toExercise(base), fresh: fresh === 1, planSets, planPosition: slot.position }] : [],
      );
      return { ...day, slots };
    },

    /** Тренування користувача за id (будь-який статус); чуже чи неіснуюче — null. */
    async getWorkout(userId: number, workoutId: number): Promise<Workout | null> {
      const row = await db
        .select(workoutColumns)
        .from(workouts)
        .innerJoin(programDays, eq(programDays.id, workouts.programDayId))
        .where(and(eq(workouts.id, workoutId), eq(workouts.userId, userId)))
        .get();
      return row ?? null;
    },

    /** Усі підходи тренування користувача за порядком запису; чуже чи неіснуюче — []. */
    async getWorkoutSets(userId: number, workoutId: number): Promise<WorkoutSetRow[]> {
      const rows = await db
        .select({
          programExerciseId: workoutSets.programExerciseId,
          exerciseId: workoutSets.exerciseId,
          setNo: workoutSets.setNo,
          weightKg: workoutSets.weightKg,
          reps: workoutSets.reps,
          skipped: workoutSets.skipped,
          prescribedWeightKg: workoutSets.prescribedWeightKg,
          prescribedReps: workoutSets.prescribedReps,
          compoundGroup: sql<string | null>`CASE WHEN ${exercises.kind} = 'compound' THEN ${exercises.muscleGroup} END`,
        })
        .from(workoutSets)
        .innerJoin(workouts, eq(workouts.id, workoutSets.workoutId))
        .innerJoin(exercises, eq(exercises.id, workoutSets.exerciseId))
        .where(and(eq(workoutSets.workoutId, workoutId), eq(workouts.userId, userId)))
        .orderBy(asc(workoutSets.id))
        .all();
      return rows.map((r) => ({ ...r, skipped: r.skipped === 1 }));
    },

    /** Вправа каталогу за id (каталог спільний, лише читання); немає — null. */
    async getExercise(exerciseId: number): Promise<Exercise | null> {
      const row = await db.select().from(exercises).where(eq(exercises.id, exerciseId)).get();
      return row ? toExercise(row) : null;
    },

    /** Вправи каталогу за id (для показу плану); порядок — за id, невідомі id пропускаються. */
    async getExercises(ids: readonly number[]): Promise<Exercise[]> {
      if (ids.length === 0) return [];
      const rows = await db.select().from(exercises).where(inArray(exercises.id, [...ids])).orderBy(asc(exercises.id)).all();
      return rows.map(toExercise);
    },

    /** Чим можна замінити вправу (exercise_substitutes), у порядку каталогу заміни. */
    async getSubstitutes(userId: number, exerciseId: number): Promise<Exercise[]> {
      const rows = await db
        .select({ exercise: exercises })
        .from(exerciseSubstitutes)
        .innerJoin(exercises, eq(exercises.id, exerciseSubstitutes.substituteId))
        .where(and(eq(exerciseSubstitutes.exerciseId, exerciseId), sql`${sql.raw(fitsUser("exercises.id", String(Number(userId))))}`))
        .orderBy(sql`exercise_substitutes.rowid`) // порядок каталогу: сид вставляє заміни за таблицею спеки
        .all();
      return rows.map((r) => toExercise(r.exercise));
    },

    /** Ставить чи знімає (null) стан очікування ваги; лише для active-тренування користувача, інакше false. */
    async setAwaitInput(userId: number, workoutId: number, value: string | null): Promise<boolean> {
      const res = await db
        .update(workouts)
        .set({ awaitInput: value })
        .where(and(eq(workouts.id, workoutId), eq(workouts.userId, userId), eq(workouts.status, "active")))
        .run();
      return res.meta.changes === 1;
    },

    /** Розклад нагадувань і пояс користувача; користувача немає — null. */
    async getUserSettings(userId: number): Promise<UserSettings | null> {
      const row = await db
        .select({ tz: users.tz, trainingDays: users.trainingDays, remindTime: users.remindTime, weighTime: users.weighTime, restReminders: users.restReminders })
        .from(users)
        .where(eq(users.id, userId))
        .get();
      return row ?? null;
    },

    /**
     * Змінює лише передані поля (`undefined` — не чіпати, `null` у часі — вимкнути). Кожне значення проходить ту саму
     * перевірку, що й у кроні; будь-яке невалідне → нічого не пишемо, null. Пояс зберігається канонічним (ICU).
     * Повертає стан після запису; користувача немає — null.
     */
    async updateUserSettings(userId: number, patch: SettingsPatch): Promise<UserSettings | null> {
      const set: SettingsPatch = {};
      if (patch.trainingDays !== undefined) {
        if (parseTrainingDays(patch.trainingDays) === null) return null;
        set.trainingDays = patch.trainingDays;
      }
      for (const k of ["remindTime", "weighTime"] as const) {
        const v = patch[k];
        if (v === undefined) continue;
        if (v !== null && parseReminderTime(v) === null) return null;
        set[k] = v;
      }
      if (patch.tz !== undefined) {
        const tz = parseTimezone(patch.tz);
        if (tz === null) return null;
        set.tz = tz;
      }
      if (patch.restReminders !== undefined) {
        if (typeof patch.restReminders !== "boolean") return null;
        set.restReminders = patch.restReminders;
      }
      if (Object.keys(set).length > 0) {
        const res = await db.update(users).set(set).where(eq(users.id, userId)).run();
        if (res.meta.changes !== 1) return null;
      }
      return this.getUserSettings(userId);
    },

    /** Збережений рівень новизни (null — не вибрано) і пояс, придатний для Intl; одним запитом — старт тренування потребує обох. */
    async getNovelty(userId: number): Promise<{ novelty: Novelty | null; tz: string | null }> {
      const row = await db.select({ novelty: users.novelty, tz: users.tz }).from(users).where(eq(users.id, userId)).get();
      return { novelty: row?.novelty ?? null, tz: usableTz(row?.tz) };
    },

    /** Зберігає рівень новизни (діє з наступного тренування); повтор — теж true; користувача немає — false. «off» гасить відкриті картку й виклик. */
    async setNovelty(userId: number, level: Novelty, now: number): Promise<boolean> {
      const d1 = db.$client;
      const res = await d1.batch([
        d1.prepare("UPDATE users SET novelty = ? WHERE id = ?").bind(level, userId),
        // «Без змін» гасить відкриті картку й виклик: їхні кнопки вже не мають нічого міняти.
        ...(level === "off"
          ? [
              d1.prepare("UPDATE novelty_offers SET status = 'expired', decided_at = ? WHERE user_id = ? AND status = 'pending'").bind(now, userId),
              d1.prepare("UPDATE challenges SET status = 'skipped', decided_at = ? WHERE user_id = ? AND status = 'offered'").bind(now, userId),
            ]
          : []),
      ]);
      return res[0]!.meta.changes === 1;
    },

    /**
     * Після оцінки тренування: збережений рівень і — тим самим зверненням — заявка на одноразову пропозицію рівня: ще не
     * вибирала, ще не питали, `done` ≥ `after`, тренування не скорочене. `claimed: false` — не слати.
     */
    async claimNoveltyOffer(userId: number, workoutId: number, after: number, now: number): Promise<{ claimed: boolean; novelty: Novelty | null; tz: string | null }> {
      const d1 = db.$client;
      const [claim, row] = await d1.batch<{ novelty: Novelty | null; tz: string | null }>([
        d1
          .prepare(
            `UPDATE users SET novelty_offered_at = ?1
             WHERE id = ?2 AND novelty IS NULL AND novelty_offered_at IS NULL
               AND (SELECT COUNT(*) FROM workouts w WHERE w.user_id = ?2 AND w.status = 'done') >= ?3
               AND NOT EXISTS (SELECT 1 FROM workout_slots sl WHERE sl.workout_id = ?4 AND sl.sets < sl.plan_sets)`,
          )
          .bind(now, userId, after, workoutId),
        d1.prepare("SELECT novelty, tz FROM users WHERE id = ?").bind(userId),
      ]);
      return { claimed: claim!.meta.changes === 1, novelty: row!.results[0]?.novelty ?? null, tz: usableTz(row!.results[0]?.tz) };
    },

    /** Картка не дійшла: зняти саме цю заявку, щоб спитати після наступного тренування. */
    async releaseNoveltyOffer(userId: number, offeredAt: number): Promise<void> {
      await db.update(users).set({ noveltyOfferedAt: null }).where(and(eq(users.id, userId), eq(users.noveltyOfferedAt, offeredAt))).run();
    },

    /** Усе для вибору новизни одним зверненням до D1; чужих даних немає: програма й тренування — лише `userId`. */
    async getNoveltyContext(userId: number): Promise<NoveltyContext> {
      return readContext((await db.$client.batch(contextStatements(db.$client, userId))) as ContextResults);
    },

    /**
     * Усе для карток і ±1 підходу після оцінки — одним зверненням: контекст вибору, сесії вправ активної програми (без
     * скорочених, `cut: 'skip'`), оцінки, готові тренування програми й уже зроблені пропозиції. Немає програми — null.
     */
    async getNoveltyState(userId: number): Promise<NoveltyState | null> {
      const d1 = db.$client;
      const active = "(SELECT p.id FROM programs p WHERE p.user_id = ?1 AND p.active = 1)";
      const res = await d1.batch([
        ...contextStatements(d1, userId),
        d1.prepare("SELECT id, created_at FROM programs WHERE user_id = ? AND active = 1").bind(userId),
        d1
          .prepare(
            `SELECT w.started_at FROM workouts w JOIN program_days d ON d.id = w.program_day_id
             WHERE w.user_id = ?1 AND w.status = 'done' AND d.program_id = ${active} ORDER BY w.started_at`,
          )
          .bind(userId),
        d1
          .prepare(
            `SELECT w.effort, EXISTS (SELECT 1 FROM workout_slots sl WHERE sl.workout_id = w.id AND sl.sets < sl.plan_sets) AS shortened,
                    EXISTS (SELECT 1 FROM pain_events pn WHERE pn.workout_id = w.id) AS pain
             FROM workouts w WHERE w.user_id = ? AND w.status = 'done' ORDER BY w.started_at DESC, w.id DESC LIMIT ?`,
          )
          .bind(userId, RETURN_LOOKBACK),
        d1
          .prepare(
            `SELECT * FROM (
               SELECT s.exercise_id, w.id AS workout_id, w.started_at, w.effort, s.program_exercise_id AS slot_id,
                      COALESCE(sl.sets, pe.sets) AS planned_sets, COALESCE(sl.plan_sets, pe.sets) AS plan_sets,
                      s.set_no, s.weight_kg, s.prescribed_weight_kg, s.prescribed_reps, s.reps, s.skipped,
                      EXISTS (SELECT 1 FROM pain_events pn WHERE pn.workout_id = w.id AND pn.exercise_id = s.exercise_id) AS pain,
                      DENSE_RANK() OVER (PARTITION BY s.exercise_id ORDER BY w.started_at DESC, w.id DESC) AS nth
               FROM workout_sets s JOIN workouts w ON w.id = s.workout_id
               JOIN program_exercises pe ON pe.id = s.program_exercise_id
               LEFT JOIN workout_slots sl ON sl.workout_id = w.id AND sl.program_exercise_id = pe.id
               WHERE w.user_id = ?1 AND w.status IN ('done', 'abandoned')
                 AND s.exercise_id IN (SELECT pe2.exercise_id FROM program_exercises pe2 JOIN program_days d2 ON d2.id = pe2.program_day_id WHERE d2.program_id = ${active})
                 AND EXISTS (SELECT 1 FROM workout_sets s2 WHERE s2.workout_id = w.id AND s2.exercise_id = s.exercise_id AND s2.skipped = 0))
             WHERE nth <= ?2 ORDER BY exercise_id, started_at, workout_id, set_no`,
          )
          .bind(userId, 2 * NOVELTY_SESSIONS + 2),
        d1.prepare(`SELECT ${OFFER_COLUMNS} FROM novelty_offers WHERE user_id = ?1 AND program_id = ${active} ORDER BY id`).bind(userId),
        d1.prepare("SELECT code, created_at AS at, value FROM challenges WHERE user_id = ? ORDER BY id").bind(userId),
        d1
          .prepare(
            `SELECT pn.exercise_id, w.started_at AS at, pn.level FROM pain_events pn JOIN workouts w ON w.id = pn.workout_id
             WHERE pn.user_id = ? AND w.status IN ('done', 'abandoned')`,
          )
          .bind(userId),
      ]);
      const [program, done, recent, sets, offers, challenges, marked] = res.slice(4) as [D1Result<{ id: number; created_at: number }>, D1Result<{ started_at: number }>, D1Result<{ effort: number | null; shortened: number; pain: number }>, D1Result<StateSetRow>, D1Result<OfferRow>, D1Result<NoveltyState["challenges"][number]>, D1Result<PainMark & { exercise_id: number }>];
      const own = program.results[0];
      if (!own) return null;
      const byExercise = new Map<number, CutSession<SlotSession & HistorySession>[]>();
      for (const r of sets.results) {
        const list = byExercise.get(r.exercise_id) ?? [];
        byExercise.set(r.exercise_id, list);
        let last = list.at(-1)?.session;
        if (last?.workoutId !== r.workout_id) {
          last = { workoutId: r.workout_id, status: "done", slotId: r.slot_id, startedAt: r.started_at, effort: r.effort, plannedSets: r.planned_sets, sets: [], ...(r.planned_sets < r.plan_sets ? { cut: true as const } : {}) };
          list.push({ session: last, planSets: r.plan_sets, heavier: false, pain: r.pain === 1, asked: { weightKg: r.prescribed_weight_kg, targetReps: r.prescribed_reps } });
        }
        if (r.skipped === 0) list.at(-1)!.heavier = isHeavier(r);
        last.sets.push({ setNo: r.set_no, weightKg: r.weight_kg, reps: r.reps, skipped: r.skipped === 1 });
      }
      const context = readContext(res.slice(0, 4) as ContextResults);
      /** Сесії вправи без перевірних: правила росту дивляться на те саме, що й призначення. */
      const counted = (id: number, list: readonly CutSession<SlotSession & HistorySession>[]): (SlotSession & HistorySession)[] => {
        const sessions = countedSessions(list, marked.results.filter((m) => m.exercise_id === id));
        const ex = context.catalog.get(id);
        const slot = context.program.flatMap((d) => d.slots).find((s) => s.exerciseId === id);
        return ex && slot ? dropVerifying(sessions, ex, slot) : sessions;
      };
      return {
        ...context,
        programId: own.id,
        programCreatedAt: own.created_at,
        doneStarts: done.results.map((r) => r.started_at),
        recent: recent.results.map((r) => ({ effort: r.effort, shortened: r.shortened === 1 || r.pain === 1 })).reverse(),
        sessions: new Map([...byExercise].map(([id, list]) => [id, counted(id, list)])),
        offers: offers.results.map(toOffer),
        challenges: challenges.results,
      };
    },

    /**
     * Змінює підходи слота активної програми `from` → `to`, спершу заморозивши минулі тренування. Є активне тренування
     * (почалось раніше за запис), `sets` уже інші або щойно вибрано «Без змін» — 0 змін, false.
     */
    async changeSlotSets(userId: number, slotId: number, from: number, to: number): Promise<boolean> {
      const d1 = db.$client;
      const allowed = `${slotOwned(int(slotId), int(userId), ` AND pe.sets = ${int(from)}`)} AND ${NO_ACTIVE_WORKOUT(int(userId))} AND ${WANTS_NOVELTY(int(userId))}`;
      const res = await d1.batch([
        d1.prepare(FREEZE_SLOT(allowed)).bind(slotId),
        d1.prepare(`UPDATE program_exercises SET sets = ? WHERE id = ? AND ${allowed}`).bind(to, slotId),
      ]);
      return res[1]!.meta.changes === 1;
    },

    /** Записує картку; попередня відкрита гасне. `status: 'expired'` — нагоди не було, але лічильник блоку йде з нуля, а відкрита картка лишається. null — програма вже не активна або щойно вибрано «Без змін». */
    async createNoveltyOffer(userId: number, o: { programId: number; kind: OfferKind; slotId: number | null; payload: OfferPayload; status?: "pending" | "expired"; anyLevel?: true }, now: number): Promise<number | null> {
      const d1 = db.$client;
      const status = o.status ?? "pending";
      const res = await d1.batch([
        d1.prepare("UPDATE novelty_offers SET status = 'expired', decided_at = ?1 WHERE user_id = ?2 AND status = 'pending' AND ?3 = 'pending'").bind(now, userId, status),
        d1
          .prepare(
            `INSERT INTO novelty_offers (user_id, program_id, kind, program_exercise_id, payload_json, status, created_at, decided_at)
             SELECT p.user_id, p.id, ?, ?, ?, ?, ?, ? FROM programs p WHERE p.id = ? AND p.user_id = ? AND p.active = 1${o.anyLevel ? "" : ` AND ${WANTS_NOVELTY("p.user_id")}`}`,
          )
          .bind(o.kind, o.slotId, JSON.stringify(o.payload), status, now, status === "expired" ? now : null, o.programId, userId),
      ]);
      return res[1]!.meta.changes === 1 ? res[1]!.meta.last_row_id : null;
    },

    /** Картка не дійшла: прибрати рядок, щоб лічильник блоку не зсунувся й нагода лишилась. */
    async deleteNoveltyOffer(userId: number, id: number): Promise<void> {
      await db.$client.prepare("DELETE FROM novelty_offers WHERE id = ? AND user_id = ? AND status = 'pending'").bind(id, userId).run();
    },

    async getNoveltyOffer(userId: number, id: number): Promise<NoveltyOffer | null> {
      const row = await db.$client.prepare(`SELECT ${OFFER_COLUMNS} FROM novelty_offers WHERE id = ? AND user_id = ?`).bind(id, userId).first<OfferRow>();
      return row ? toOffer(row) : null;
    },

    /**
     * Рішення кнопкою. «Лишити» — лише статус. Варіант `a`/`b` — один batch: статус за умов (своя, `pending`, програма
     * активна, кожна пара «слот — стара вправа» чинна, нових вправ у програмі ще немає, кожна підходить людині, немає
     * активного тренування), далі заміни під тим самим рішенням. 0 змін — нічого не застосовано в жодному слоті.
     */
    async decideNoveltyOffer(userId: number, id: number, choice: "a" | "b" | "n", now: number): Promise<DecideOutcome> {
      const d1 = db.$client;
      const offer = await repo.getNoveltyOffer(userId, id);
      if (!offer) return "missing";
      const pairs = choice === "n" ? [] : offer.payload[choice];
      if (choice !== "n" && pairs.length === 0) return "missing";
      const user = int(userId);
      const status = choice === "n" ? "keep" : choice;
      const rules =
        choice === "n"
          ? []
          : [
              "EXISTS (SELECT 1 FROM programs p WHERE p.id = novelty_offers.program_id AND p.user_id = novelty_offers.user_id AND p.active = 1)",
              NO_ACTIVE_WORKOUT(user),
              ...pairs.flatMap(([slot, from, to]) => [
                `EXISTS (SELECT 1 FROM program_exercises pe JOIN program_days d ON d.id = pe.program_day_id WHERE pe.id = ${int(slot)} AND pe.exercise_id = ${int(from)} AND d.program_id = novelty_offers.program_id)`,
                `NOT EXISTS (SELECT 1 FROM program_exercises pe JOIN program_days d ON d.id = pe.program_day_id WHERE pe.exercise_id = ${int(to)} AND d.program_id = novelty_offers.program_id)`,
                fitsUser(int(to), user),
              ]),
            ];
      const res = await d1.batch([
        d1.prepare(["UPDATE novelty_offers SET status = ?, decided_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'", ...rules].join(" AND ")).bind(status, now, id, userId),
        ...pairs.map(([slot, from, to]) =>
          d1
            .prepare(
              `UPDATE program_exercises SET exercise_id = ? WHERE id = ? AND exercise_id = ?
               AND EXISTS (SELECT 1 FROM novelty_offers o WHERE o.id = ? AND o.user_id = ? AND o.status = ? AND o.decided_at = ?)`,
            )
            .bind(to, slot, from, id, userId, status, now),
        ),
      ]);
      if (res[0]!.meta.changes === 1) return choice === "n" ? "kept" : "applied";
      // Причина — за свіжим станом: рішення могло пройти в іншій вкладці, а тренування — початись щойно.
      const fresh = await repo.getNoveltyOffer(userId, id);
      if (!fresh) return "missing";
      if (fresh.status !== "pending") return fresh.status === "expired" ? "expired" : "already";
      if (await repo.getActiveWorkout(userId)) return "active";
      await repo.expireNoveltyOffer(userId, id, now);
      return "changed";
    },

    /** Гасить відкриту картку (змінились програма чи обмеження). */
    async expireNoveltyOffer(userId: number, id: number, now: number): Promise<void> {
      await db.$client.prepare("UPDATE novelty_offers SET status = 'expired', decided_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'").bind(now, id, userId).run();
    },

    /** Виклик після власного готового тренування; другого на те саме тренування не буває. null — уже є, чуже або щойно вибрано «Без змін». */
    async createChallenge(userId: number, workoutId: number, code: string, record: number | null, now: number): Promise<number | null> {
      const res = await db.$client
        .prepare(
          `INSERT INTO challenges (user_id, workout_id, code, record, status, created_at)
           SELECT w.user_id, w.id, ?, ?, 'offered', ? FROM workouts w
           WHERE w.id = ? AND w.user_id = ? AND w.status = 'done' AND ${WANTS_NOVELTY("w.user_id")} ON CONFLICT DO NOTHING`,
        )
        .bind(code, record, now, workoutId, userId)
        .run();
      return res.meta.changes === 1 ? res.meta.last_row_id : null;
    },

    /** Виклик не дійшов: наступного разу його можна запропонувати знову. */
    async deleteChallenge(userId: number, id: number): Promise<void> {
      await db.$client.prepare("DELETE FROM challenges WHERE id = ? AND user_id = ? AND status = 'offered'").bind(id, userId).run();
    },

    async getChallenge(userId: number, id: number): Promise<ChallengeRow | null> {
      return db.$client
        .prepare(
          `SELECT c.code, c.status, c.record, (SELECT MAX(o.value) FROM challenges o WHERE o.user_id = c.user_id AND o.code = c.code AND o.id <> c.id) AS best
           FROM challenges c WHERE c.id = ? AND c.user_id = ?`,
        )
        .bind(id, userId)
        .first<ChallengeRow>();
    },

    /** Відповідь на виклик: `value` — скільки вийшло, null — пропуск. Діє перша; чуже чи вже вирішене — false. */
    async decideChallenge(userId: number, id: number, value: number | null, now: number): Promise<boolean> {
      const res = await db.$client
        .prepare("UPDATE challenges SET status = ?, value = ?, decided_at = ? WHERE id = ? AND user_id = ? AND status = 'offered'")
        .bind(value === null ? "skipped" : "done", value, now, id, userId)
        .run();
      return res.meta.changes === 1;
    },

    /** Вимикач таймера відпочинку (phase-5.md, 5.2); користувача немає — false (fail closed). */
    async getRestReminders(userId: number): Promise<boolean> {
      const row = await db.select({ on: users.restReminders }).from(users).where(eq(users.id, userId)).get();
      return row?.on === true;
    },

    /**
     * Часовий пояс користувача (IANA); профілю немає — null. Збережене значення, якого Intl не приймає (запис у БД поза
     * ботом), теж null: виклики підставляють дефолт замість `RangeError` на кожній команді (рев'ю 2.1, дрібниця 3).
     */
    async getUserTz(userId: number): Promise<string | null> {
      const row = await db.select({ tz: users.tz }).from(users).where(eq(users.id, userId)).get();
      return usableTz(row?.tz);
    },

    /** Останні n тренувань done і abandoned користувача, від нових до старих, з підходами за слотами. */
    async getRecentWorkouts(userId: number, n: number): Promise<WorkoutSummaryRow[]> {
      if (n <= 0) return [];
      const heads = await db.all<{ id: number; day_code: string; day_title: string | null; status: "done" | "abandoned"; started_at: number; effort: number | null }>(sql`
        SELECT w.id, d.code AS day_code, d.title AS day_title, w.status, w.started_at, w.effort
        FROM workouts w JOIN program_days d ON d.id = w.program_day_id
        WHERE w.user_id = ${userId} AND w.status IN ('done', 'abandoned')
        ORDER BY w.started_at DESC, w.id DESC
        LIMIT ${n}`);
      if (heads.length === 0) return [];
      const rows = await db.all<{
        workout_id: number;
        program_exercise_id: number;
        name_uk: string;
        set_no: number;
        weight_kg: number | null;
        reps: number | null;
        skipped: number;
      }>(sql`
        SELECT s.workout_id, s.program_exercise_id, e.name_uk, s.set_no, s.weight_kg, s.reps, s.skipped
        FROM workout_sets s
        JOIN program_exercises pe ON pe.id = s.program_exercise_id
        JOIN exercises e ON e.id = s.exercise_id
        LEFT JOIN workout_slots sl ON sl.workout_id = s.workout_id AND sl.program_exercise_id = pe.id
        WHERE s.workout_id IN (
          SELECT w.id FROM workouts w
          WHERE w.user_id = ${userId} AND w.status IN ('done', 'abandoned')
          ORDER BY w.started_at DESC, w.id DESC
          LIMIT ${n})
        ORDER BY s.workout_id, COALESCE(sl.position, pe.position), pe.id, s.set_no`);
      return heads.map((h) => {
        const exs: WorkoutSummaryRow["exercises"] = [];
        let lastSlot = -1;
        for (const r of rows) {
          if (r.workout_id !== h.id) continue;
          if (r.program_exercise_id !== lastSlot) {
            exs.push({ nameUk: r.name_uk, sets: [] });
            lastSlot = r.program_exercise_id;
          }
          exs[exs.length - 1]!.sets.push({ setNo: r.set_no, weightKg: r.weight_kg, reps: r.reps, skipped: r.skipped === 1 });
        }
        return { id: h.id, dayCode: h.day_code, dayTitle: h.day_title, status: h.status, startedAt: h.started_at, effort: h.effort, exercises: exs };
      });
    },

    /** Усі зараховані підходи (непропущені, з вагою й повторами ≥ 1) done/abandoned тренувань — вся історія, без вікна (агрегат /progres). */
    async getProgressSets(userId: number): Promise<ProgressSetRow[]> {
      const rows = await db.all<{ exercise_id: number; name_uk: string; equipment: string; muscle_group: string; unilateral: number; workout_id: number; started_at: number; weight_kg: number; reps: number }>(sql`
        SELECT s.exercise_id, e.name_uk, e.equipment, e.muscle_group, e.unilateral, s.workout_id, w.started_at, s.weight_kg, s.reps
        FROM workout_sets s
        JOIN workouts w ON w.id = s.workout_id
        JOIN exercises e ON e.id = s.exercise_id
        WHERE w.user_id = ${userId} AND w.status IN ('done', 'abandoned')
          AND s.skipped = 0 AND s.weight_kg IS NOT NULL AND s.reps >= 1
        ORDER BY w.started_at, w.id, s.set_no`);
      return rows.map((r) => ({
        exerciseId: r.exercise_id,
        nameUk: r.name_uk,
        bodyweight: r.equipment === "bodyweight",
        units: unitsOf({ equipment: r.equipment, muscleGroup: r.muscle_group, unilateral: r.unilateral === 1 }),
        workoutId: r.workout_id,
        startedAt: r.started_at,
        weightKg: r.weight_kg,
        reps: r.reps,
      }));
    },

    /** Поточне active-тренування користувача; немає — null. */
    async getActiveWorkout(userId: number): Promise<Workout | null> {
      const row = await db
        .select(workoutColumns)
        .from(workouts)
        .innerJoin(programDays, eq(programDays.id, workouts.programDayId))
        .where(and(eq(workouts.userId, userId), eq(workouts.status, "active")))
        .get();
      return row ?? null;
    },

    /**
     * Починає тренування за днем програми користувача. Уже є active — повертає його (created: false),
     * навіть якщо день інший: одне active на користувача тримає індекс workouts_one_active.
     * День не з програми користувача й active немає — null.
     * Разом зі стартом пишеться знімок слотів дня (docs/spec/phase-7-snapshot.md); збій знімка тренування не зупиняє.
     * `fresh` — вправи, що сьогодні заступають звичні: лише в щойно створеному знімку, де слот ще не свіжий і без
     * підходів, вправи в дні немає й вона досі підходить людині (обмеження могли додати між вибором і записом).
     */
    async startWorkout(userId: number, programDayId: number, now: number, fresh: readonly { slotId: number; exerciseId: number }[] = []): Promise<{ workout: Workout; created: boolean } | null> {
      const d1 = db.$client;
      const insert = d1
        .prepare(
          `INSERT INTO workouts (user_id, program_day_id, status, started_at)
           SELECT ?1, d.id, 'active', ?3
           FROM program_days d JOIN programs p ON p.id = d.program_id
           WHERE d.id = ?2 AND p.user_id = ?1
           ON CONFLICT DO NOTHING`,
        )
        .bind(userId, programDayId, now);
      const snapshot = d1
        .prepare(
          `INSERT INTO workout_slots (workout_id, program_exercise_id, position, exercise_id, sets, plan_sets)
           SELECT w.id, pe.id, pe.position, pe.exercise_id, pe.sets, pe.sets
           FROM workouts w JOIN program_exercises pe ON pe.program_day_id = w.program_day_id
           WHERE w.user_id = ?1 AND w.status = 'active' AND w.started_at = ?2
           ON CONFLICT DO NOTHING`,
        )
        .bind(userId, now);
      const swaps = fresh.map((f) =>
        d1
          .prepare(
            `UPDATE workout_slots SET exercise_id = ?3, fresh = 1
             WHERE program_exercise_id = ?4 AND fresh = 0
               AND workout_id = (SELECT w.id FROM workouts w WHERE w.user_id = ?1 AND w.status = 'active' AND w.started_at = ?2)
               AND NOT EXISTS (SELECT 1 FROM workout_sets s WHERE s.workout_id = workout_slots.workout_id AND s.program_exercise_id = ?4)
               AND NOT EXISTS (SELECT 1 FROM workout_slots o WHERE o.workout_id = workout_slots.workout_id AND o.exercise_id = ?3)
               AND ${fitsUser("?3", "?1")} AND ${WANTS_NOVELTY("?1")}`,
          )
          .bind(userId, now, f.exerciseId, f.slotId),
      );
      let started: D1Result;
      try {
        started = (await d1.batch([insert, snapshot, ...swaps]))[0]!;
      } catch (e) {
        // Без знімка день читається з програми — людина тренується, як до 7.3a.
        console.warn("novelty_failed", { error: e instanceof Error ? e.name : typeof e });
        started = await insert.run();
      }
      const workout = await this.getActiveWorkout(userId);
      return workout ? { workout, created: started.meta.changes === 1 } : null;
    },

    /**
     * Записує підхід; повтор того самого (workout, вправа, set_no) перезаписує рядок, а не дублює (N3).
     * Пише лише в active-тренування користувача, лише в слот його дня, лише вправу слота або її заміну
     * (exercise_substitutes) чи вправу знімка й лише set_no ≤ підходів слота сьогодні (знімок, інакше програма); інакше false без змін і без винятку —
     * exerciseId і setNo приходять з кнопки (рев'ю 1.1, В2). Повтор з іншим слотом — теж false:
     * записаний підхід не переїжджає між слотами, тож у сесії один plannedSets. У слоті, де вже є рядок іншої вправи цього
     * тренування, — теж false: паралельні ✅ зі старого екрана вправи й екрана заміни не записують підхід обом.
     * Решту відмов застарілій кнопці (не наступний підхід, закріплена заміна) робить потік (1.3).
     */
    async upsertSet(userId: number, s: SetInput): Promise<boolean> {
      const res = await db.run(sql`
        INSERT INTO workout_sets (workout_id, program_exercise_id, exercise_id, set_no, weight_kg, reps, prescribed_weight_kg, prescribed_reps, skipped)
        SELECT w.id, pe.id, ${s.exerciseId}, ${s.setNo}, ${s.weightKg}, ${s.reps}, ${s.prescribedWeightKg}, ${s.prescribedReps}, ${s.skipped ? 1 : 0}
        FROM workouts w JOIN program_exercises pe ON pe.program_day_id = w.program_day_id
        LEFT JOIN workout_slots sl ON sl.workout_id = w.id AND sl.program_exercise_id = pe.id
        WHERE w.id = ${s.workoutId} AND w.user_id = ${userId} AND w.status = 'active' AND pe.id = ${s.programExerciseId}
          AND ${s.setNo} <= COALESCE(sl.sets, pe.sets)
          AND (${s.position ?? null} IS NULL OR COALESCE(sl.position, pe.position) = ${s.position ?? null})
          AND (${s.exerciseId} IN (pe.exercise_id, sl.exercise_id) OR EXISTS (SELECT 1 FROM exercise_substitutes es WHERE es.exercise_id = pe.exercise_id AND es.substitute_id = ${s.exerciseId}))
          AND NOT EXISTS (SELECT 1 FROM workout_sets o WHERE o.workout_id = w.id AND o.program_exercise_id = pe.id AND o.exercise_id <> ${s.exerciseId})
        ON CONFLICT (workout_id, exercise_id, set_no) DO UPDATE SET weight_kg = excluded.weight_kg, reps = excluded.reps, prescribed_weight_kg = excluded.prescribed_weight_kg, prescribed_reps = excluded.prescribed_reps, skipped = excluded.skipped
          WHERE workout_sets.program_exercise_id = excluded.program_exercise_id`);
      return res.meta.changes === 1;
    },

    /**
     * «Зробити пізніше»: слот стає останнім на сьогодні. `position` — та, яку прочитав потік: друге натискання вже бачить
     * іншу, а слот із записаним підходом не відкладається. Очікування ваги знімається: вона була б для іншої вправи.
     */
    async postponeSlot(userId: number, workoutId: number, slotId: number, position: number): Promise<boolean> {
      const d1 = db.$client;
      const res = await d1.batch([
        d1.prepare(SNAPSHOT_ACTIVE).bind(workoutId, userId),
        d1
          .prepare(
            `UPDATE workout_slots SET position = (SELECT MAX(o.position) + 1 FROM workout_slots o WHERE o.workout_id = ?1)
             WHERE ${OWN_ACTIVE} AND program_exercise_id = ?3 AND position = ?4
               AND NOT EXISTS (SELECT 1 FROM workout_sets s WHERE s.workout_id = ?1 AND s.program_exercise_id = ?3)`,
          )
          .bind(workoutId, userId, slotId, position),
        d1.prepare(DROP_AWAIT).bind(workoutId, userId),
      ]);
      return res[1]!.meta.changes === 1;
    },

    /**
     * «Коротше»: підходи слотів на сьогодні (не більше, ніж у програмі), свіжі вправи — назад до звичних. Лише доки в
     * тренуванні немає жодного підходу; усі слоти разом або жоден.
     */
    async shortenWorkout(userId: number, workoutId: number, sets: ReadonlyMap<number, number>): Promise<boolean> {
      if (sets.size === 0) return false;
      const d1 = db.$client;
      const res = await d1.batch([
        d1.prepare(SNAPSHOT_ACTIVE).bind(workoutId, userId),
        ...[...sets].map(([slotId, n]) =>
          d1
            .prepare(
              `UPDATE workout_slots SET sets = MIN(?4, plan_sets), fresh = 0,
                 exercise_id = (SELECT pe.exercise_id FROM program_exercises pe WHERE pe.id = ?3)
               WHERE ${OWN_ACTIVE} AND program_exercise_id = ?3 AND NOT EXISTS (SELECT 1 FROM workout_sets s WHERE s.workout_id = ?1)`,
            )
            .bind(workoutId, userId, slotId, n),
        ),
        d1.prepare(DROP_AWAIT).bind(workoutId, userId),
      ]);
      return res.slice(1, -1).every((r) => r.meta.changes === 1);
    },

    /** Позначки «болить» у закінчених тренуваннях і початок попереднього готового перед `before` (картка програми). */
    async getPainCardInput(userId: number, before: number): Promise<{ marks: PainRow[]; since: number }> {
      const [marks, prev] = await Promise.all([
        this.getPainRows(userId),
        db.all<{ at: number | null }>(sql`SELECT MAX(started_at) AS at FROM workouts WHERE user_id = ${userId} AND status = 'done' AND started_at < ${before}`),
      ]);
      return { marks, since: prev[0]?.at ?? 0 };
    },

    /** Позначки «болить» у закінчених тренуваннях. */
    async getPainRows(userId: number): Promise<PainRow[]> {
      const { results } = await db.$client.prepare(`${PAIN_ROWS} AND w.status IN ('done', 'abandoned')`).bind(userId).all<PainMarkRow>();
      return results.map(toPain);
    },

    /** Останнє закінчене тренування, де щось зробили чи заболіло, зупинено через 🛑 (розминка наступного). */
    async wasLastStopped(userId: number): Promise<boolean> {
      const rows = await db.all<{ stopped: number }>(sql`
        SELECT EXISTS (SELECT 1 FROM pain_events pn WHERE pn.workout_id = w.id AND pn.level = 'sharp') AS stopped
        FROM workouts w
        WHERE w.user_id = ${userId} AND w.status IN ('done', 'abandoned')
          AND (EXISTS (SELECT 1 FROM workout_sets s WHERE s.workout_id = w.id AND s.skipped = 0)
            OR EXISTS (SELECT 1 FROM pain_events p WHERE p.workout_id = w.id))
        ORDER BY w.started_at DESC, w.id DESC LIMIT 1`);
      return rows[0]?.stopped === 1;
    },

    /**
     * Чи зупинялась людина (🛑) і чи вже повернулась: `lastAt` - коли натиснуто востаннє, `pending` - після якоїсь 🛑 ще немає
     * готового тренування без болю з хоч одним зробленим підходом. Немає 🛑 - null і false.
     */
    async getStopState(userId: number): Promise<{ tz: string | null; lastAt: number | null; pending: boolean }> {
      const row = await db.$client
        .prepare(
          `SELECT u.tz,
                  (SELECT MAX(pn.created_at) FROM pain_events pn WHERE pn.user_id = u.id AND pn.level = 'sharp') AS last_at,
                  EXISTS (SELECT 1 FROM pain_events pn JOIN workouts w ON w.id = pn.workout_id
                    WHERE pn.user_id = u.id AND pn.level = 'sharp' AND NOT EXISTS (
                      SELECT 1 FROM workouts c WHERE c.user_id = u.id AND c.status = 'done' AND c.started_at > w.started_at
                        AND EXISTS (SELECT 1 FROM workout_sets s WHERE s.workout_id = c.id AND s.skipped = 0)
                        AND NOT EXISTS (SELECT 1 FROM pain_events p WHERE p.workout_id = c.id))) AS pending
           FROM users u WHERE u.id = ?`,
        )
        .bind(userId)
        .first<{ tz: string; last_at: number | null; pending: number }>();
      return { tz: usableTz(row?.tz), lastAt: row?.last_at ?? null, pending: row?.pending === 1 };
    },

    /** Вправи з позначкою «болить» (позначки живуть 60 днів). */
    async getPainExerciseIds(userId: number): Promise<number[]> {
      return (await db.selectDistinct({ id: painEvents.exerciseId }).from(painEvents).where(eq(painEvents.userId, userId)).all()).map((r) => r.id);
    },

    /** Позначки «болить» цього тренування користувача, за порядком; чуже - []. */
    async getWorkoutPain(userId: number, workoutId: number): Promise<PainEvent[]> {
      return db
        .select({ exerciseId: painEvents.exerciseId, level: painEvents.level, setsDone: painEvents.setsDone, lighterKg: painEvents.lighterKg })
        .from(painEvents)
        .where(and(eq(painEvents.workoutId, workoutId), eq(painEvents.userId, userId)))
        .orderBy(asc(painEvents.id))
        .all();
    },

    /**
     * Позначка «болить» у своєму відкритому тренуванні; повтор нічого не міняє. `slot` - разом із нею поставити в слот без
     * підходів вправу `to` (мʼякшу або ту, що людина вже обрала на екрані): не вийшло - позначки теж немає, false.
     */
    async recordPain(userId: number, workoutId: number, e: PainEvent, now: number, slot?: { id: number; to: number }): Promise<boolean> {
      const d1 = db.$client;
      const swap = slot
        ? [
            d1.prepare(SNAPSHOT_ACTIVE).bind(workoutId, userId),
            d1
              .prepare(
                `UPDATE workout_slots SET exercise_id = ?4, fresh = CASE WHEN exercise_id = ?4 THEN fresh ELSE 0 END
                 WHERE ${OWN_ACTIVE} AND program_exercise_id = ?3
                   AND NOT EXISTS (SELECT 1 FROM workout_sets s WHERE s.workout_id = ?1 AND s.program_exercise_id = ?3)
                   AND NOT EXISTS (SELECT 1 FROM workout_slots o WHERE o.workout_id = ?1 AND o.exercise_id = ?4 AND o.program_exercise_id <> ?3)
                   AND ${fitsUser("?4", "?2")}`,
              )
              .bind(workoutId, userId, slot.id, slot.to),
          ]
        : [];
      // Заміна й позначка - разом: слот має вже тримати `to`, а підходів у ньому досі немає.
      const swapped = slot
        ? ` AND EXISTS (SELECT 1 FROM workout_slots sl WHERE sl.workout_id = ?2 AND sl.program_exercise_id = ${int(slot.id)} AND sl.exercise_id = ${int(slot.to)})
            AND NOT EXISTS (SELECT 1 FROM workout_sets s WHERE s.workout_id = ?2 AND s.program_exercise_id = ${int(slot.id)})`
        : "";
      const res = await d1.batch([
        ...swap,
        d1
          .prepare(
            `INSERT INTO pain_events (user_id, workout_id, exercise_id, level, sets_done, lighter_kg, created_at)
             SELECT w.user_id, w.id, ?3, ?4, ?5, ?6, ?7 FROM workouts w WHERE w.id = ?2 AND w.user_id = ?1 AND w.status = 'active'${swapped}
             ON CONFLICT DO NOTHING`,
          )
          .bind(userId, workoutId, e.exerciseId, e.level, e.setsDone, e.lighterKg, now),
      ]);
      return slot ? res[1]!.meta.changes === 1 : true;
    },

    /** [↩️ Помилково]: знімає лише 🛑 цього тренування, позначка про дискомфорт лишається. */
    async forgetSharpPain(userId: number, workoutId: number): Promise<void> {
      await db.delete(painEvents).where(and(eq(painEvents.workoutId, workoutId), eq(painEvents.userId, userId), eq(painEvents.level, "sharp"))).run();
    },

    /** [🏁 Завершити] через біль: відкрите тренування → abandoned, підходи не чіпаємо. Чуже чи вже закрите - false. */
    async stopWorkout(userId: number, workoutId: number, now: number): Promise<boolean> {
      const res = await db
        .update(workouts)
        .set({ status: "abandoned", finishedAt: now, awaitInput: null })
        .where(and(eq(workouts.id, workoutId), eq(workouts.userId, userId), eq(workouts.status, "active")))
        .run();
      return res.meta.changes === 1;
    },

    /** Стирає позначки користувача, старші за `olderThan` (UTC мс). */
    async purgePain(userId: number, olderThan: number): Promise<number> {
      return (await db.delete(painEvents).where(and(eq(painEvents.userId, userId), lt(painEvents.createdAt, olderThan))).run()).meta.changes;
    },

    /** Що навантажують вправи каталогу; невідомо чи немає вправи - null. */
    async getStress(ids: readonly number[]): Promise<Map<number, Stress>> {
      if (ids.length === 0) return new Map();
      const rows = await db.select({ id: exercises.id, stress: exercises.stress }).from(exercises).where(inArray(exercises.id, [...ids])).all();
      return new Map(rows.map((r) => [r.id, toStress(r.stress)]));
    },

    /** Слоти, скорочені в попередньому тренуванні того самого дня (лише такому, де людина справді тренувалась). */
    async getLastCutSlots(userId: number, workoutId: number): Promise<Set<number>> {
      const rows = await db.all<{ id: number }>(sql`
        SELECT sl.program_exercise_id AS id FROM workout_slots sl
        WHERE sl.sets < sl.plan_sets AND sl.workout_id = (
          SELECT p.id FROM workouts w JOIN workouts p ON p.program_day_id = w.program_day_id AND p.user_id = w.user_id
          WHERE w.id = ${workoutId} AND w.user_id = ${userId} AND p.status IN ('done', 'abandoned')
            AND EXISTS (SELECT 1 FROM workout_sets s WHERE s.workout_id = p.id AND s.skipped = 0)
          ORDER BY p.started_at DESC, p.id DESC LIMIT 1)`);
      return new Set(rows.map((r) => r.id));
    },

    /** active (або `UNRATED` — забута оцінка) → done з оцінкою 1–5; await_input обнуляється. Повторна оцінка, чуже чи інше закрите — false без змін. */
    async finishWorkout(userId: number, workoutId: number, effort: number, now: number): Promise<boolean> {
      const res = await db
        .update(workouts)
        .set({ status: "done", effort, finishedAt: now, awaitInput: null })
        .where(and(eq(workouts.id, workoutId), eq(workouts.userId, userId), or(eq(workouts.status, "active"), UNRATED)))
        .run();
      return res.meta.changes === 1;
    },

    /** Id усіх користувачів — для службових проходів крону по користувачах (прибирання не залежить від запиту нагадувань). */
    async getUserIds(): Promise<number[]> {
      return (await db.select({ id: users.id }).from(users).orderBy(asc(users.id)).all()).map((r) => r.id);
    },

    /** Закриває як abandoned active користувача, початі раніше за now − 4 год (рівно 4 год — ще ні). Чужі не чіпає. Повертає кількість. */
    async abandonStale(userId: number, now: number): Promise<number> {
      const res = await db
        .update(workouts)
        .set({ status: "abandoned", finishedAt: now, awaitInput: null })
        .where(and(eq(workouts.userId, userId), eq(workouts.status, "active"), lt(workouts.startedAt, now - STALE_AFTER_MS)))
        .run();
      return res.meta.changes;
    },

    /**
     * Останні n сесій вправи (фактично виконаної — exercise_id) з тренувань done і abandoned користувача,
     * від старшої до новішої. Сесія — лише тренування з ≥ 1 непропущеним підходом цієї вправи (спека: повністю
     * пропущена не зараховується), тож пропуски не витісняють зараховані сесії з вікна n (рев'ю Фази 1, В1).
     */
    async getExerciseHistory(userId: number, exerciseId: number, n: number, cut: CutMode = "mark"): Promise<HistorySession[]> {
      return (await this.getPrescriptionHistory(userId, exerciseId, n, cut)).sessions;
    },

    /**
     * `getExerciseHistory` + усе, що треба для правила перерви (return-after-break.md), одним запитом: початки останніх
     * RETURN_LOOKBACK тренувань людини з ≥ 1 непропущеним підходом (будь-якої вправи, за зростанням), початок активного тренування й пояс.
     * `starts` містить і тренування зі скороченим слотом: людина тренувалась.
     */
    async getPrescriptionHistory(userId: number, exerciseId: number, n: number, cut: CutMode = "mark"): Promise<PrescriptionHistory> {
      if (n <= 0) return { sessions: [], latest: null, latestPain: false, unclosed: null, latestTarget: null, starts: [], activeStartedAt: null, tz: null, novelty: null, reference: false };
      // Дві сусідні сесії разом не випадають (`skipCut`), тож стількох останніх вистачить на вікно n.
      const read = cut === "skip" ? 2 * n + 2 : n;
      // Останнім запитом того самого виклику - позначки «болить» (рядки з `mark`): вправу, що боліла, могли замінити, і тоді в
      // тому тренуванні її підходів немає. Окремо не читаємо: кожне натискання рахує запити (F-1).
      const found = await db.all<{
        mark: PainLevel | null;
        workout_id: number;
        status: "done" | "abandoned";
        started_at: number;
        effort: number | null;
        planned_sets: number;
        plan_sets: number;
        set_no: number;
        weight_kg: number | null;
        prescribed_weight_kg: number;
        prescribed_reps: number;
        reps: number | null;
        skipped: number;
        pain: number;
        starts: string;
        active_started_at: number | null;
        tz: string | null;
        novelty: Novelty | null;
        reference: number;
      }>(sql`
        SELECT NULL AS mark, w.id AS workout_id, w.status, w.started_at, w.effort,
               COALESCE(sl.sets, pe.sets) AS planned_sets, COALESCE(sl.plan_sets, pe.sets) AS plan_sets,
               s.set_no, s.weight_kg, s.prescribed_weight_kg, s.prescribed_reps, s.reps, s.skipped,
               EXISTS (SELECT 1 FROM pain_events pn WHERE pn.workout_id = w.id AND pn.exercise_id = s.exercise_id) AS pain,
               (SELECT json_group_array(t) FROM (
                 SELECT w3.started_at AS t FROM workouts w3
                 WHERE w3.user_id = ${userId} AND w3.status IN ('done', 'abandoned')
                   AND EXISTS (SELECT 1 FROM workout_sets s3 WHERE s3.workout_id = w3.id AND s3.skipped = 0)
                 ORDER BY w3.started_at DESC LIMIT ${RETURN_LOOKBACK})) AS starts,
               (SELECT MAX(w4.started_at) FROM workouts w4 WHERE w4.user_id = ${userId} AND w4.status = 'active') AS active_started_at,
               (SELECT u.tz FROM users u WHERE u.id = ${userId}) AS tz,
               (SELECT u.novelty FROM users u WHERE u.id = ${userId}) AS novelty,
               EXISTS (
                 SELECT 1 FROM programs p5 JOIN program_days d5 ON d5.program_id = p5.id JOIN program_exercises pe5 ON pe5.program_day_id = d5.id
                 JOIN exercises e5 ON e5.id = pe5.exercise_id
                 WHERE p5.user_id = ${userId} AND p5.active = 1 AND pe5.exercise_id = ${exerciseId} AND e5.kind = 'compound'
                   AND (SELECT COUNT(*) FROM program_exercises pe6 JOIN exercises e6 ON e6.id = pe6.exercise_id
                        WHERE pe6.program_day_id = d5.id AND e6.kind = 'compound' AND pe6.position < pe5.position) < 2) AS reference
        FROM workout_sets s
        JOIN workouts w ON w.id = s.workout_id
        JOIN program_exercises pe ON pe.id = s.program_exercise_id
        LEFT JOIN workout_slots sl ON sl.workout_id = w.id AND sl.program_exercise_id = pe.id
        WHERE s.exercise_id = ${exerciseId} AND w.id IN (
          SELECT w2.id FROM workouts w2
          WHERE w2.user_id = ${userId} AND w2.status IN ('done', 'abandoned')
            AND EXISTS (SELECT 1 FROM workout_sets s2 WHERE s2.workout_id = w2.id AND s2.exercise_id = ${exerciseId} AND s2.skipped = 0)
          ORDER BY w2.started_at DESC, w2.id DESC
          LIMIT ${read})
        UNION ALL
        SELECT pn.level, w6.id, NULL, w6.started_at, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
        FROM pain_events pn JOIN workouts w6 ON w6.id = pn.workout_id
        WHERE pn.user_id = ${userId} AND pn.exercise_id = ${exerciseId} AND w6.status IN ('done', 'abandoned')
        ORDER BY started_at, workout_id, set_no`);
      const rows = found.filter((r) => r.mark === null);
      const marks: PainMark[] = found.flatMap((r) => (r.mark === null ? [] : [{ at: r.started_at, level: r.mark }]));
      const all: CutSession<HistorySession>[] = [];
      let latestTarget: PrescriptionHistory["latestTarget"] = null;
      for (const r of rows) {
        let last = all[all.length - 1]?.session;
        if (!last || last.workoutId !== r.workout_id) {
          latestTarget = { weightKg: r.prescribed_weight_kg, reps: r.prescribed_reps };
          last = { workoutId: r.workout_id, status: r.status, startedAt: r.started_at, effort: r.effort, plannedSets: r.planned_sets, sets: [], ...(r.planned_sets < r.plan_sets ? { cut: true } : {}) };
          all.push({ session: last, planSets: r.plan_sets, heavier: false, pain: r.pain === 1, asked: { weightKg: r.prescribed_weight_kg, targetReps: r.prescribed_reps } });
        }
        if (r.skipped === 0) all.at(-1)!.heavier = isHeavier(r);
        last.sets.push({ setNo: r.set_no, weightKg: r.weight_kg, reps: r.reps, skipped: r.skipped === 1 });
      }
      const meta = rows[0];
      return {
        sessions: cut === "skip" ? countedSessions(all, marks).slice(-n) : all.map((s) => s.session),
        latest: all.at(-1)?.session ?? null,
        latestPain: all.at(-1)?.pain ?? false,
        unclosed: unclosedPain(marks, all.filter((x) => !x.pain).at(-1)?.session.startedAt ?? null),
        latestTarget,
        starts: meta ? (JSON.parse(meta.starts) as number[]).sort((a, b) => a - b) : [],
        activeStartedAt: meta?.active_started_at ?? null,
        tz: meta?.tz ?? null,
        novelty: meta?.novelty ?? null,
        reference: meta?.reference === 1,
      };
    },

    /**
     * Які з exerciseIds мають хоч одну зараховану сесію (done/abandoned з ≥ 1 непропущеним підходом) — той самий критерій,
     * що й `getExerciseHistory(…, 1).length > 0`, але одним запитом на весь набір (екран «lifts» анкети питав по одному).
     */
    async getExerciseIdsWithHistory(userId: number, exerciseIds: readonly number[]): Promise<Set<number>> {
      if (exerciseIds.length === 0) return new Set();
      const rows = await db.all<{ exercise_id: number }>(sql`
        SELECT DISTINCT s.exercise_id AS exercise_id
        FROM workout_sets s JOIN workouts w ON w.id = s.workout_id
        WHERE w.user_id = ${userId} AND w.status IN ('done', 'abandoned') AND s.skipped = 0
          AND s.exercise_id IN (${sql.join(exerciseIds.map((id) => sql`${id}`), sql`, `)})`);
      return new Set(rows.map((r) => r.exercise_id));
    },

    /** Останнє тренування, якщо воно пройдене до кінця, але закрите без оцінки (`UNRATED`); інакше null. */
    async getUnratedWorkout(userId: number): Promise<Workout | null> {
      const row = await db
        .select(workoutColumns)
        .from(workouts)
        .innerJoin(programDays, eq(programDays.id, workouts.programDayId))
        .where(and(eq(workouts.userId, userId), UNRATED))
        .get();
      return row ?? null;
    },

    /** Останнє пройдене тренування користувача (done або до кінця, але без оцінки; за started_at) — для наступного дня; немає — null. */
    async getLastDoneWorkout(userId: number): Promise<Workout | null> {
      const row = await db
        .select(workoutColumns)
        .from(workouts)
        .innerJoin(programDays, eq(programDays.id, workouts.programDayId))
        // Лише активна програма: після активації нового плану лічильник «наступного дня» починається з першого дня (P2.3.12).
        .innerJoin(programs, and(eq(programs.id, programDays.programId), eq(programs.active, 1)))
        .where(and(eq(workouts.userId, userId), or(eq(workouts.status, "done"), and(eq(workouts.status, "abandoned"), PLAYED_THROUGH))))
        .orderBy(desc(workouts.startedAt), desc(workouts.id))
        .get();
      return row ?? null;
    },

    /** Профіль користувача; рядка немає — null. */
    /** Вправа найсвіжішої 🛑 людини, не старшої за `since`, у будь-якому тренуванні (і відкритому); не зупинялась - null. */
    async getLastStop(userId: number, since: number): Promise<string | null> {
      const row = await db.$client
        .prepare(
          `SELECT e.name_uk AS name FROM pain_events p JOIN exercises e ON e.id = p.exercise_id
           WHERE p.user_id = ? AND p.level = 'sharp' AND p.created_at >= ? ORDER BY p.created_at DESC, p.id DESC LIMIT 1`,
        )
        .bind(userId, since)
        .first<{ name: string }>();
      return row?.name ?? null;
    },

    /** Борг [Z]: обмеження профілю, які досі навантажує активна програма, і назви тих вправ; чисто - null. */
    async getLimitConflicts(userId: number): Promise<{ flags: Limit[]; names: string[] } | null> {
      const { results } = await db.$client
        .prepare(
          `SELECT e.name_uk AS name, e.stress AS stress, up.limits AS limits
           FROM programs pr JOIN program_days d ON d.program_id = pr.id JOIN program_exercises pe ON pe.program_day_id = d.id
             JOIN exercises e ON e.id = pe.exercise_id JOIN user_profiles up ON up.user_id = pr.user_id
           WHERE pr.user_id = ? AND pr.active = 1 AND up.limits <> '' ORDER BY d.position, pe.position`,
        )
        .bind(userId)
        .all<{ name: string; stress: string | null; limits: string }>();
      return results.length === 0 ? null : limitConflicts(results.map((r) => ({ name: r.name, stress: parseLimits(r.stress) })), parseLimits(results[0]!.limits));
    },

    /** Додає обмеження в профіль одним оператором, у чинному порядку; false - воно там уже є (повторне натискання). */
    async addLimit(userId: number, flag: Limit, now: number): Promise<boolean> {
      const has = (l: Limit): string => `instr(',' || COALESCE(limits, '') || ',', ',${l},') > 0`;
      const merged = LIMITS.map((l) => `CASE WHEN ?2 = '${l}' OR ${has(l)} THEN '${l},' ELSE '' END`).join(" || ");
      const res = await db.$client
        .prepare(
          `INSERT INTO user_profiles (user_id, limits, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)
           ON CONFLICT (user_id) DO UPDATE SET limits = rtrim(${merged}, ','), updated_at = ?3
           WHERE instr(',' || COALESCE(limits, '') || ',', ',' || ?2 || ',') = 0`,
        )
        .bind(userId, flag, now)
        .run();
      return res.meta.changes === 1;
    },

    async getProfile(userId: number): Promise<ProfileRow | null> {
      return (await db.select().from(userProfiles).where(eq(userProfiles.userId, userId)).get()) ?? null;
    },

    /** Створює профіль або оновлює лише передані поля (відповідь анкети пишеться одразу, повтор — upsert). */
    async upsertProfile(userId: number, patch: ProfilePatch, now: number): Promise<void> {
      await db
        .insert(userProfiles)
        .values({ ...patch, userId, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: userProfiles.userId, set: { ...patch, updatedAt: now } })
        .run();
    },

    async getOnboarding(userId: number): Promise<OnboardingRow | null> {
      return (await db.select().from(onboardingState).where(eq(onboardingState.userId, userId)).get()) ?? null;
    },

    /** Створює стан анкети або оновлює передані поля; started_at при оновленні не чіпає. */
    async upsertOnboarding(userId: number, patch: OnboardingPatch, now: number): Promise<void> {
      await db
        .insert(onboardingState)
        .values({ status: "active", step: "welcome", ...patch, userId, startedAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: onboardingState.userId, set: { ...patch, updatedAt: now } })
        .run();
    },

    /** Запис робочої ваги вправи; повтор — upsert (N3). */
    async setStartWeight(userId: number, exerciseId: number, weightKg: number, reps: number, now: number): Promise<void> {
      await db
        .insert(startWeights)
        .values({ userId, exerciseId, weightKg, reps, createdAt: now })
        .onConflictDoUpdate({ target: [startWeights.userId, startWeights.exerciseId], set: { weightKg, reps, createdAt: now } })
        .run();
    },

    async getStartWeight(userId: number, exerciseId: number): Promise<StartWeight | null> {
      const row = await db
        .select({ exerciseId: startWeights.exerciseId, weightKg: startWeights.weightKg, reps: startWeights.reps })
        .from(startWeights)
        .where(and(eq(startWeights.userId, userId), eq(startWeights.exerciseId, exerciseId)))
        .get();
      return row ?? null;
    },

    async getStartWeights(userId: number): Promise<StartWeight[]> {
      return db
        .select({ exerciseId: startWeights.exerciseId, weightKg: startWeights.weightKg, reps: startWeights.reps })
        .from(startWeights)
        .where(eq(startWeights.userId, userId))
        .orderBy(asc(startWeights.exerciseId))
        .all();
    },

    /** «Не знаю» після раніше введеної ваги: прибирає запис. */
    async clearStartWeight(userId: number, exerciseId: number): Promise<void> {
      await db.delete(startWeights).where(and(eq(startWeights.userId, userId), eq(startWeights.exerciseId, exerciseId))).run();
    },

    /** Каталог для buildPlan: лише вправи з заповненими метаданими (pattern NULL для генератора не існує). */
    async getPlanCatalog(): Promise<PlanCatalogItem[]> {
      const rows = await db.select().from(exercises).orderBy(asc(exercises.id)).all();
      return rows.flatMap((r) =>
        r.pattern && r.kind && r.place && r.minLevel !== null
          ? [{ id: r.id, pattern: r.pattern, kind: r.kind, place: r.place, minLevel: r.minLevel, stress: parseLimits(r.stress), equipment: r.equipment }]
          : [],
      );
    },

    /**
     * Активує план одним батчем D1: стара програма active = 0, нова active = 1 + дні + слоти. workouts і
     * workout_sets не чіпаються. Є active-тренування — ACTIVE_WORKOUT без запису. Нова програма має
     * заздалегідь взятий id, дні й слоти знаходять її за id (назва не унікальна); кожен крок захищено
     * умовою «нова програма існує», тож відмова гарду не лишає напівзаписаного плану.
     */
    async activatePlan(userId: number, plan: Plan, now: number): Promise<ActivatePlanResult> {
      if (plan.days.length === 0 || plan.days.some((d) => d.slots.length === 0)) return { ok: false, error: "BAD_PLAN" };
      if (await this.getActiveWorkout(userId)) return { ok: false, error: "ACTIVE_WORKOUT" };
      const d1 = db.$client;
      const noActive = "NOT EXISTS (SELECT 1 FROM workouts w WHERE w.user_id = ? AND w.status = 'active')";
      const exists = "EXISTS (SELECT 1 FROM programs np WHERE np.id = ? AND np.user_id = ?)";
      const build = (pid: number) => [
        d1
          .prepare(`UPDATE programs SET active = 0 WHERE user_id = ? AND active = 1 AND ${noActive} AND EXISTS (SELECT 1 FROM users u WHERE u.id = ?)`)
          .bind(userId, userId, userId),
        d1
          .prepare(`INSERT INTO programs (id, user_id, name, active, created_at) SELECT ?, u.id, ?, 1, ? FROM users u WHERE u.id = ? AND ${noActive}`)
          .bind(pid, plan.name, now, userId, userId),
        ...plan.days.flatMap((day, i) => [
          d1
            .prepare(`INSERT INTO program_days (program_id, code, position, title) SELECT ?, ?, ?, ? WHERE ${exists}`)
            .bind(pid, day.code, i + 1, day.title, pid, userId),
          ...day.slots.map((slot, j) =>
            d1
              .prepare(
                `INSERT INTO program_exercises (program_day_id, exercise_id, position, sets, rep_min, rep_max)
                 SELECT d.id, ?, ?, ?, ?, ? FROM program_days d WHERE d.program_id = ? AND d.code = ? AND ${exists}`,
              )
              .bind(slot.exerciseId, j + 1, slot.sets, slot.repMin, slot.repMax, pid, day.code, pid, userId),
          ),
        ]),
      ];
      // id = MAX+1 береться до батчу (D1 batch не повертає id між кроками), тож два паралельні виклики можуть
      // взяти той самий id: другий батч відкочується на PK. Тоді дивимось, хто зайняв id: наш користувач —
      // паралельне подвійне [✅], програму вже створено (CONCURRENT, не помилка); чужий — беремо свіжий MAX.
      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        const idRow = await db.get<{ next: number }>(sql`SELECT COALESCE(MAX(id), 0) + 1 AS next FROM programs`);
        const pid = idRow?.next ?? 1;
        let res: Awaited<ReturnType<typeof d1.batch>>;
        try {
          res = await d1.batch(build(pid));
        } catch (err) {
          const taken = await db.get<{ userId: number }>(sql`SELECT user_id AS userId FROM programs WHERE id = ${pid}`);
          if (!taken) throw err; // не колізія PK (напр. вправи немає) — відкат уже був, помилка справжня
          if (taken.userId === userId) return { ok: false, error: "CONCURRENT" };
          lastErr = err;
          continue;
        }
        if (res[1]?.meta.changes === 1) return { ok: true, programId: pid };
        return (await this.getActiveWorkout(userId)) ? { ok: false, error: "ACTIVE_WORKOUT" } : { ok: false, error: "NO_USER" };
      }
      throw lastErr;
    },

    /**
     * Вага тіла за локальну дату: перезаписує день. Читання вікна `[from, localDate]` і запис — один батч D1 (одна
     * транзакція): «попереднє значення дня» належить саме цьому запису, паралельний дубль-апдейт їх не змішує (рев'ю 2.1, дрібниця 1).
     * Повертає записи вікна ДО запису (за зростанням дати; серед них — старе значення дня) і попереднє значення дня (десяті кг) або null.
     */
    async saveBodyWeight(
      userId: number,
      localDate: string,
      weightDg: number,
      now: number,
      from: string,
    ): Promise<{ before: { localDate: string; weightDg: number }[]; replaced: number | null }> {
      const d1 = db.$client;
      const [read] = await d1.batch<{ local_date: string; weight_dg: number }>([
        d1
          .prepare("SELECT local_date, weight_dg FROM body_weights WHERE user_id = ? AND local_date >= ? AND local_date <= ? ORDER BY local_date")
          .bind(userId, from, localDate),
        d1
          .prepare(
            `INSERT INTO body_weights (user_id, local_date, weight_dg, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (user_id, local_date) DO UPDATE SET weight_dg = excluded.weight_dg, updated_at = excluded.updated_at`,
          )
          .bind(userId, localDate, weightDg, now),
      ]);
      const before = (read?.results ?? []).map((r) => ({ localDate: r.local_date, weightDg: r.weight_dg }));
      return { before, replaced: before.find((e) => e.localDate === localDate)?.weightDg ?? null };
    },

    /** Вага тіла за локальну дату: перезаписує день. Повертає попереднє значення дня (десяті кг) або null. */
    async upsertBodyWeight(userId: number, localDate: string, weightDg: number, now: number): Promise<number | null> {
      return (await this.saveBodyWeight(userId, localDate, weightDg, now, localDate)).replaced;
    },

    /** Записи ваги за локальні дати [from, to] включно, за зростанням дати. */
    async getWeights(userId: number, from: string, to: string): Promise<{ localDate: string; weightDg: number }[]> {
      return db
        .select({ localDate: bodyWeights.localDate, weightDg: bodyWeights.weightDg })
        .from(bodyWeights)
        .where(and(eq(bodyWeights.userId, userId), gte(bodyWeights.localDate, from), lte(bodyWeights.localDate, to)))
        .orderBy(asc(bodyWeights.localDate))
        .all();
    },

    /** Найстаріший запис ваги (старт тренду, якщо анкета ваги не мала). */
    async getFirstWeight(userId: number): Promise<{ localDate: string; weightDg: number } | null> {
      const row = await db
        .select({ localDate: bodyWeights.localDate, weightDg: bodyWeights.weightDg })
        .from(bodyWeights)
        .where(eq(bodyWeights.userId, userId))
        .orderBy(asc(bodyWeights.localDate))
        .limit(1)
        .get();
      return row ?? null;
    },

    /** Найновіший запис ваги (для /vaga без числа). */
    async getLastWeight(userId: number): Promise<{ localDate: string; weightDg: number } | null> {
      const row = await db
        .select({ localDate: bodyWeights.localDate, weightDg: bodyWeights.weightDg })
        .from(bodyWeights)
        .where(eq(bodyWeights.userId, userId))
        .orderBy(desc(bodyWeights.localDate))
        .limit(1)
        .get();
      return row ?? null;
    },

    // --- Нагадування й крон (Фаза 2.3) ---

    /** Усі користувачі з розкладом нагадувань (крон іде по всіх). */
    async getReminderUsers(): Promise<ReminderUserRow[]> {
      return db
        .select({ id: users.id, tz: users.tz, trainingDays: users.trainingDays, remindTime: users.remindTime, weighTime: users.weighTime })
        .from(users)
        .all();
    },

    /** Є заявка (user, kind, local_date) — нагадування вже взяте. */
    async hasReminder(userId: number, kind: ReminderKind, localDate: string): Promise<boolean> {
      const row = await db
        .select({ k: remindersSent.kind })
        .from(remindersSent)
        .where(and(eq(remindersSent.userId, userId), eq(remindersSent.kind, kind), eq(remindersSent.localDate, localDate)))
        .get();
      return row !== undefined;
    },

    /** Крок 1 «заявити → надіслати»: true — заявку взято цим тіком; false — її вже взяв інший (UNIQUE). */
    async claimReminder(userId: number, kind: ReminderKind, localDate: string, now: number): Promise<boolean> {
      const res = await db.insert(remindersSent).values({ userId, kind, localDate, sentAt: now }).onConflictDoNothing().run();
      return res.meta.changes === 1;
    },

    /** Крок 2: Telegram прийняв — зберегти message_id (для відповіді-reply на нагадування про вагу). */
    async setReminderMessageId(userId: number, kind: ReminderKind, localDate: string, messageId: number): Promise<void> {
      await db
        .update(remindersSent)
        .set({ messageId })
        .where(and(eq(remindersSent.userId, userId), eq(remindersSent.kind, kind), eq(remindersSent.localDate, localDate)))
        .run();
    },

    /** Крок 3: визначена недоставка — зняти заявку, наступний тік у вікні повторить. */
    async releaseReminder(userId: number, kind: ReminderKind, localDate: string): Promise<void> {
      await db
        .delete(remindersSent)
        .where(and(eq(remindersSent.userId, userId), eq(remindersSent.kind, kind), eq(remindersSent.localDate, localDate)))
        .run();
    },

    /** Нагадування про вагу, на яке відповіли reply (за message_id): його локальна дата; немає — null. */
    async getWeighReminderDate(userId: number, messageId: number): Promise<string | null> {
      const row = await db
        .select({ localDate: remindersSent.localDate })
        .from(remindersSent)
        .where(and(eq(remindersSent.userId, userId), eq(remindersSent.kind, "weigh"), eq(remindersSent.messageId, messageId)))
        .get();
      return row?.localDate ?? null;
    },

    /** Є тренування `active`/`done`, пройдене без оцінки або зупинене через біль, розпочате в `[fromUtc, toUtc)` (локальна доба). */
    async hasWorkoutBetween(userId: number, fromUtc: number, toUtc: number): Promise<boolean> {
      const row = await db
        .select({ id: workouts.id })
        .from(workouts)
        .where(and(eq(workouts.userId, userId), or(inArray(workouts.status, ["active", "done"]), and(eq(workouts.status, "abandoned"), or(PLAYED_THROUGH, HURT))), gte(workouts.startedAt, fromUtc), lt(workouts.startedAt, toUtc)))
        .limit(1)
        .get();
      return row !== undefined;
    },

    /** Тижневий підсумок: `done`-тренування, розпочаті в `[fromUtc, toUtc)`; підходи й обсяг — як у підсумку тренування (непропущені). */
    async getWeekStats(userId: number, fromUtc: number, toUtc: number): Promise<{ workouts: number; sets: number; volumeKg: number }> {
      const row = await db.all<{ workouts: number; sets: number; volume: number }>(sql`
        SELECT COUNT(DISTINCT w.id) AS workouts,
               COUNT(s.id) AS sets,
               COALESCE(SUM(COALESCE(s.weight_kg, 0) * COALESCE(s.reps, 0)), 0) AS volume
        FROM workouts w
        LEFT JOIN workout_sets s ON s.workout_id = w.id AND s.skipped = 0
        WHERE w.user_id = ${userId} AND w.status = 'done' AND w.started_at >= ${fromUtc} AND w.started_at < ${toUtc}`);
      const r = row[0];
      return { workouts: r?.workouts ?? 0, sets: r?.sets ?? 0, volumeKg: r?.volume ?? 0 };
    },

    /** Чи є в користувача хоч одне `done`-тренування або запис ваги за весь час (інакше недільний звіт мовчить). */
    async hasHistory(userId: number): Promise<boolean> {
      const row = await db.all<{ n: number }>(sql`
        SELECT (EXISTS (SELECT 1 FROM workouts WHERE user_id = ${userId} AND status = 'done')
             OR EXISTS (SELECT 1 FROM body_weights WHERE user_id = ${userId})) AS n`);
      return row[0]?.n === 1;
    },

    /** Кінець кожного тіку (навіть якщо нагадування кидали): `/health` бере звідси вік крону. `ok` — тік без помилок: лише тоді оновлюється last_ok_at. */
    async touchCron(now: number, ok = true): Promise<void> {
      await db
        .insert(cronState)
        .values({ id: 1, lastTickAt: now, lastOkAt: ok ? now : null })
        .onConflictDoUpdate({ target: cronState.id, set: ok ? { lastTickAt: now, lastOkAt: now } : { lastTickAt: now } })
        .run();
    },

    /** Момент останнього тіку й останнього тіку без помилок (UTC мс); тіку ще не було — null. */
    async getCronTick(): Promise<{ tickAt: number; okAt: number | null } | null> {
      const row = await db.select({ tickAt: cronState.lastTickAt, okAt: cronState.lastOkAt }).from(cronState).where(eq(cronState.id, 1)).get();
      return row ?? null;
    },

    // --- Фаза 3: каталог продуктів і прийоми їжі. foods/food_aliases — спільні (без userId), решта — лише власні рядки. ---

    /**
     * Продукт за аліасом, видимий `viewerId` (нормалізується тут же, нормалізація ідемпотентна); невалідний аліас або немає — null.
     * Видимість (Фаза 6, розділ 16): спільний каталог (`created_by IS NULL`, аліас у food_aliases) — усім; власні оцінки гостя
     * (`created_by = viewerId`, аліас у private_food_aliases) — лише йому. Спершу спільний. viewerId = null — лише спільний.
     */
    async findFoodByAlias(alias: string, viewerId: number | null = null): Promise<Food | null> {
      const key = normalizeAlias(alias);
      if (key === null) return null;
      const shared = await db.all<FoodRow>(sql`
        SELECT ${sql.raw(FOOD_COLUMNS)} FROM food_aliases a JOIN foods f ON f.id = a.food_id WHERE a.alias = ${key} AND f.created_by IS NULL`);
      if (shared[0]) return toFood(shared[0]);
      if (viewerId === null) return null;
      const own = await db.all<FoodRow>(sql`
        SELECT ${sql.raw(FOOD_COLUMNS)} FROM private_food_aliases a JOIN foods f ON f.id = a.food_id
         WHERE a.user_id = ${viewerId} AND a.alias = ${key} AND f.created_by = ${viewerId}`);
      return own[0] ? toFood(own[0]) : null;
    },

    /**
     * Оцінка моделі як новий продукт `ai_estimate` з аліасом `normalizeAlias(nameUk)`. Ідемпотентно за аліасом:
     * є — повертає наявний, нового рядка немає (також при гонці: аліас-конфлікт відкочує весь batch).
     * Невалідна назва (порожня після нормалізації, > 60 символів) або значення поза межами схеми — null, нічого не записано.
     * `ownerId` (Фаза 6, розділ 16): null — у спільний каталог (учасник); id гостя — власна оцінка (`created_by`, private_food_aliases),
     * видима лише йому; ідемпотентність — за видимим йому аліасом.
     */
    async insertEstimatedFood(f: EstimatedFood, now: number, ownerId: number | null = null): Promise<Food | null> {
      const key = normalizeAlias(f.nameUk);
      if (key === null || [...f.nameUk].length > 60) return null;
      const dg = [f.protein100Dg, f.fat100Dg, f.carbs100Dg];
      if (!Number.isInteger(f.kcal100) || f.kcal100 < 0 || f.kcal100 > 900) return null;
      if (dg.some((v) => !Number.isInteger(v) || v < 0 || v > 1000) || dg[0]! + dg[1]! + dg[2]! > 1000) return null;
      const existing = await repo.findFoodByAlias(key, ownerId);
      if (existing) return existing;
      const d1 = db.$client;
      try {
        await d1.batch([
          d1
            .prepare("INSERT INTO foods (name_uk, kcal_100, protein_100_dg, fat_100_dg, carbs_100_dg, source, fdc_ref, created_at, created_by) VALUES (?, ?, ?, ?, ?, 'ai_estimate', NULL, ?, ?)")
            .bind(f.nameUk, f.kcal100, f.protein100Dg, f.fat100Dg, f.carbs100Dg, now, ownerId),
          // Рядок щойно вставлений у цьому ж batch (одна транзакція): MAX(id) — він.
          ownerId === null
            ? d1.prepare("INSERT INTO food_aliases (alias, food_id) VALUES (?, (SELECT MAX(id) FROM foods))").bind(key)
            : d1.prepare("INSERT INTO private_food_aliases (user_id, alias, food_id) VALUES (?, ?, (SELECT MAX(id) FROM foods))").bind(ownerId, key),
        ]);
      } catch (e) {
        const raced = await repo.findFoodByAlias(key, ownerId);
        if (raced) return raced;
        throw e;
      }
      return repo.findFoodByAlias(key, ownerId);
    },

    /**
     * `pending`-прийом з позиціями одним batch. Немає користувача або позицій не 1–FOOD_MAX_ITEMS → null. Знімка КБЖУ немає до confirmMeal.
     * Значення поза межами схеми (грами не цілі 1–2000, дата не `YYYY-MM-DD`, caption > 300, ai_raw_json > 8192) — null без запису.
     * Невідомий food_id відхиляє FK — виняток, batch відкочується цілком.
     */
    async createPendingMeal(userId: number, m: NewMeal, now: number): Promise<number | null> {
      if (m.items.length < 1 || m.items.length > FOOD_MAX_ITEMS) return null;
      if (m.items.some((it) => !Number.isInteger(it.grams) || it.grams < 1 || it.grams > 2000)) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(m.localDate) || [...(m.caption ?? "")].length > 300 || [...m.aiRawJson].length > 8192) return null;
      const u = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get();
      if (!u) return null;
      const d1 = db.$client;
      const res = await d1.batch([
        d1
          .prepare(
            `INSERT INTO meals (user_id, status, eaten_at, local_date, photo_file_id, caption, ai_model, ai_raw_json, message_id, await_grams_at, created_at, confirmed_at)
             VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
          )
          .bind(userId, m.eatenAt, m.localDate, m.photoFileId, m.caption, m.aiModel, m.aiRawJson, m.messageId ?? null, now),
        // Прийом щойно вставлений у цьому ж batch: його id — найбільший серед прийомів користувача (AUTOINCREMENT).
        ...m.items.map((it, i) =>
          d1
            .prepare("INSERT INTO meal_items (meal_id, position, food_id, grams, confidence) VALUES ((SELECT MAX(id) FROM meals WHERE user_id = ?), ?, ?, ?, ?)")
            .bind(userId, i + 1, it.foodId, it.grams, it.confidence),
        ),
      ]);
      return res[0]?.meta.last_row_id ?? null;
    },

    /** Прийом з позиціями; чужий або неіснуючий — null. */
    async getMeal(userId: number, mealId: number): Promise<MealView | null> {
      const rows = await db.all<{
        id: number; user_id: number; status: MealStatus; eaten_at: number; local_date: string; photo_file_id: string | null; caption: string | null;
        ai_model: string; message_id: number | null; await_grams_at: number | null; created_at: number; confirmed_at: number | null;
      }>(sql`
        SELECT id, user_id, status, eaten_at, local_date, photo_file_id, caption, ai_model, message_id, await_grams_at, created_at, confirmed_at
        FROM meals WHERE id = ${mealId} AND user_id = ${userId}`);
      const m = rows[0];
      if (!m) return null;
      const items = await db.all<{
        position: number; food_id: number; name_uk: string; grams: number; confidence: MealConfidence; source: FoodSource;
        kcal_100: number; protein_100_dg: number; fat_100_dg: number; carbs_100_dg: number;
        kcal: number | null; protein_dg: number | null; fat_dg: number | null; carbs_dg: number | null;
      }>(sql`
        SELECT mi.position AS position, mi.food_id AS food_id, f.name_uk AS name_uk, mi.grams AS grams, mi.confidence AS confidence, f.source AS source,
               f.kcal_100 AS kcal_100, f.protein_100_dg AS protein_100_dg, f.fat_100_dg AS fat_100_dg, f.carbs_100_dg AS carbs_100_dg,
               mi.kcal AS kcal, mi.protein_dg AS protein_dg, mi.fat_dg AS fat_dg, mi.carbs_dg AS carbs_dg
        FROM meal_items mi JOIN foods f ON f.id = mi.food_id
        WHERE mi.meal_id = ${mealId} ORDER BY mi.position`);
      return {
        id: m.id,
        userId: m.user_id,
        status: m.status,
        eatenAt: m.eaten_at,
        localDate: m.local_date,
        photoFileId: m.photo_file_id,
        caption: m.caption,
        aiModel: m.ai_model,
        messageId: m.message_id,
        awaitGramsAt: m.await_grams_at,
        createdAt: m.created_at,
        confirmedAt: m.confirmed_at,
        items: items.map((r) => ({
          position: r.position,
          foodId: r.food_id,
          nameUk: r.name_uk,
          grams: r.grams,
          confidence: r.confidence,
          source: r.source,
          food: { kcal: r.kcal_100, proteinDg: r.protein_100_dg, fatDg: r.fat_100_dg, carbsDg: r.carbs_100_dg },
          snapshot: r.kcal === null ? null : { kcal: r.kcal, proteinDg: r.protein_dg ?? 0, fatDg: r.fat_dg ?? 0, carbsDg: r.carbs_dg ?? 0 },
        })),
      };
    },

    /** `pending`-прийом користувача, що чекає грами (`await_grams_at` не старший за ttlMs); найсвіжіший. */
    async awaitingGramsMeal(userId: number, now: number, ttlMs: number): Promise<MealView | null> {
      const rows = await db.all<{ id: number }>(sql`
        SELECT id FROM meals
        WHERE user_id = ${userId} AND status = 'pending' AND await_grams_at IS NOT NULL AND await_grams_at >= ${now - ttlMs}
        ORDER BY await_grams_at DESC, id DESC LIMIT 1`);
      return rows[0] ? repo.getMeal(userId, rows[0].id) : null;
    },

    /**
     * pending → confirmed і знімок КБЖУ в позиціях — один batch. Знімок за формулою (грами × x_100 + 50) div 100 (ціле, половина вгору),
     * лише де його ще немає. true — прийом щойно підтверджено; повторний виклик, чужий прийом, не `pending` — false без змін.
     */
    async confirmMeal(userId: number, mealId: number, now: number): Promise<boolean> {
      const d1 = db.$client;
      const res = await d1.batch([
        // Порожній прийом (усі позиції вилучено) не підтверджується: dayTotals показав би «їв», якого не було.
        d1
          .prepare("UPDATE meals SET status = 'confirmed', confirmed_at = ?, await_grams_at = NULL WHERE id = ? AND user_id = ? AND status = 'pending' AND EXISTS (SELECT 1 FROM meal_items WHERE meal_id = ?)")
          .bind(now, mealId, userId, mealId),
        d1
          .prepare(
            `UPDATE meal_items SET
               kcal = (meal_items.grams * f.kcal_100 + 50) / 100,
               protein_dg = (meal_items.grams * f.protein_100_dg + 50) / 100,
               fat_dg = (meal_items.grams * f.fat_100_dg + 50) / 100,
               carbs_dg = (meal_items.grams * f.carbs_100_dg + 50) / 100
             FROM foods f
             WHERE f.id = meal_items.food_id AND meal_items.meal_id = ? AND meal_items.kcal IS NULL
               AND EXISTS (SELECT 1 FROM meals gm WHERE gm.id = ? AND gm.user_id = ? AND gm.status = 'confirmed')`,
          )
          .bind(mealId, mealId, userId),
      ]);
      return res[0]?.meta.changes === 1;
    },

    /**
     * Нові грами для позицій власного `pending`-прийому: `grams` 1–2000 — змінити, 0 — вилучити позицію (`position` не перенумеровується).
     * Знімає очікування грамів. false без змін: чужий/не `pending`, невідома або повторена позиція, грами поза 0–2000,
     * вилучені всі позиції. Осиротілі `ai_estimate`-продукти вилучених позицій прибираються.
     */
    async updateMealGrams(userId: number, mealId: number, changes: { position: number; grams: number }[]): Promise<boolean> {
      // Один запит замість getMeal (два): потрібні лише позиції й їхні продукти. Не свій / не pending / немає позицій — порожньо.
      const rows = await db.all<{ position: number; food_id: number }>(sql`
        SELECT mi.position AS position, mi.food_id AS food_id
        FROM meal_items mi JOIN meals m ON m.id = mi.meal_id
        WHERE m.id = ${mealId} AND m.user_id = ${userId} AND m.status = 'pending'`);
      if (rows.length === 0) return false;
      const byPos = new Map(rows.map((r) => [r.position, r.food_id]));
      const seen = new Set<number>();
      for (const c of changes) {
        if (!byPos.has(c.position) || seen.has(c.position) || !Number.isInteger(c.grams) || c.grams < 0 || c.grams > 2000) return false;
        seen.add(c.position);
      }
      const removed = changes.filter((c) => c.grams === 0).map((c) => byPos.get(c.position)!);
      if (removed.length >= rows.length) return false;
      const d1 = db.$client;
      // Лічильник вище міг застаріти (паралельна правка того ж прийому): «щонайменше одна позиція лишається» знову перевіряє сам DELETE.
      const stmts = changes.map((c) =>
        c.grams === 0
          ? d1
              .prepare(`DELETE FROM meal_items WHERE meal_id = ? AND position = ? AND ${OWN_PENDING_MEAL} AND (SELECT COUNT(*) FROM meal_items WHERE meal_id = ?) > 1`)
              .bind(mealId, c.position, mealId, userId, mealId)
          : d1.prepare(`UPDATE meal_items SET grams = ? WHERE meal_id = ? AND position = ? AND ${OWN_PENDING_MEAL}`).bind(c.grams, mealId, c.position, mealId, userId),
      );
      const deleteIdx = changes.flatMap((c, i) => (c.grams === 0 ? [i] : []));
      stmts.push(d1.prepare("UPDATE meals SET await_grams_at = NULL WHERE id = ? AND user_id = ? AND status = 'pending'").bind(mealId, userId));
      const metaIdx = stmts.length - 1;
      if (removed.length > 0) stmts.push(orphanEstimates(d1, removed));
      const res = await d1.batch(stmts);
      return res[metaIdx]?.meta.changes === 1 && deleteIdx.every((i) => res[i]?.meta.changes === 1);
    },

    /**
     * Скасування: `pending` → `cancelled` з вилученням позицій і осиротілих `ai_estimate`-продуктів (відкинута оцінка не стає еталоном);
     * `confirmed` → `cancelled` — позиції й знімок лишаються для історії, у dayTotals не входять. true — стан змінився;
     * повторне скасування, чужий прийом — false без помилки.
     */
    async cancelMeal(userId: number, mealId: number): Promise<boolean> {
      // Один запит замість getMeal (два): потрібні лише продукти позицій `pending`-прийому (для чистки осиротілих оцінок).
      // Чужий, неіснуючий, скасований, confirmed — порожньо; результат визначає UPDATE із SQL-стражем нижче.
      const foodIds = (
        await db.all<{ food_id: number }>(sql`
          SELECT DISTINCT mi.food_id AS food_id
          FROM meal_items mi JOIN meals m ON m.id = mi.meal_id
          WHERE m.id = ${mealId} AND m.user_id = ${userId} AND m.status = 'pending'`)
      ).map((r) => r.food_id);
      const d1 = db.$client;
      const stmts = [
        d1.prepare(`DELETE FROM meal_items WHERE meal_id = ? AND ${OWN_PENDING_MEAL}`).bind(mealId, mealId, userId),
        d1.prepare("UPDATE meals SET status = 'cancelled', await_grams_at = NULL WHERE id = ? AND user_id = ? AND status IN ('pending', 'confirmed')").bind(mealId, userId),
      ];
      if (foodIds.length > 0) stmts.push(orphanEstimates(d1, foodIds));
      const res = await d1.batch(stmts);
      return res[1]?.meta.changes === 1;
    },

    /**
     * Крон (усі користувачі, без userId): `pending`, створені до `cutoff` (UTC мс), → `cancelled` з вилученням позицій;
     * осиротілі `ai_estimate` старші за `cutoff` — геть (також від збою між створенням продукту й прийому). Повертає кількість скасованих.
     */
    async expirePendingMeals(cutoff: number): Promise<number> {
      const d1 = db.$client;
      const res = await d1.batch([
        d1.prepare("DELETE FROM meal_items WHERE meal_id IN (SELECT id FROM meals WHERE status = 'pending' AND created_at < ?)").bind(cutoff),
        d1.prepare("UPDATE meals SET status = 'cancelled', await_grams_at = NULL WHERE status = 'pending' AND created_at < ?").bind(cutoff),
        d1
          .prepare("DELETE FROM foods WHERE source = 'ai_estimate' AND created_at < ? AND NOT EXISTS (SELECT 1 FROM meal_items mi WHERE mi.food_id = foods.id)")
          .bind(cutoff),
      ]);
      return res[1]?.meta.changes ?? 0;
    },

    /** Сума знімків за локальну дату — лише `confirmed`. Порожній день — нулі. */
    async dayTotals(userId: number, localDate: string): Promise<Nutrients> {
      const rows = await db.all<{ kcal: number; protein: number; fat: number; carbs: number }>(sql`
        SELECT COALESCE(SUM(mi.kcal), 0) AS kcal, COALESCE(SUM(mi.protein_dg), 0) AS protein,
               COALESCE(SUM(mi.fat_dg), 0) AS fat, COALESCE(SUM(mi.carbs_dg), 0) AS carbs
        FROM meal_items mi JOIN meals m ON m.id = mi.meal_id
        WHERE m.user_id = ${userId} AND m.local_date = ${localDate} AND m.status = 'confirmed'`);
      const r = rows[0];
      return { kcal: r?.kcal ?? 0, proteinDg: r?.protein ?? 0, fatDg: r?.fat ?? 0, carbsDg: r?.carbs ?? 0 };
    },

    /**
     * Резервування ліміту витрат на ШІ: умовний атомарний INSERT (перевірка суми й запис — один оператор, паралельні виклики не обходять ліміт).
     * Повертає id рядка або null, якщо `сума за локальну дату + estMicro > limitMicro` чи користувача немає.
     */
    async reserveAiUsage(userId: number, r: AiUsageReservation, now: number): Promise<number | null> {
      // `exclusiveWithinMs` (чат): той самий оператор ще й відмовляє, якщо є свіже резервування того ж purpose (токени 0/0) — два паралельні повідомлення дають один рядок.
      const exclusive = r.exclusiveWithinMs
        ? " AND NOT EXISTS (SELECT 1 FROM ai_usage x WHERE x.user_id = u.id AND x.purpose = ? AND x.input_tokens = 0 AND x.output_tokens = 0 AND x.created_at > ?)"
        : "";
      const res = await db.$client
        .prepare(
          `INSERT INTO ai_usage (user_id, model, input_tokens, output_tokens, cost_micro, purpose, local_date, created_at)
           SELECT u.id, ?, 0, 0, ?, ?, ?, ? FROM users u
           WHERE u.id = ? AND (SELECT COALESCE(SUM(cost_micro), 0) FROM ai_usage WHERE user_id = u.id AND local_date = ?) + ? <= ?${exclusive}`,
        )
        .bind(r.model, r.estMicro, r.purpose, r.localDate, now, userId, r.localDate, r.estMicro, r.limitMicro, ...(r.exclusiveWithinMs ? [r.purpose, now - r.exclusiveWithinMs] : []))
        .run();
      return res.meta.changes === 1 ? res.meta.last_row_id : null;
    },

    /** Оцінка → факт: токени й ціна з `usage` відповіді (input ≥ 1). false — чужий, неіснуючий або вже розрахований рядок. */
    async settleAiUsage(userId: number, usageId: number, actual: AiUsageActual): Promise<boolean> {
      // Стан «резервування» = токени 0/0, «факт» = input ≥ 1 (відповідь API завжди має вхідні токени). Тому settle без вхідних токенів відхиляється
      // (інакше факт 0/0 став би знову вилучним), а повторний settle не перезаписує вже розраховане.
      if (!Number.isInteger(actual.inputTokens) || actual.inputTokens < 1 || !Number.isInteger(actual.outputTokens) || actual.outputTokens < 0) return false;
      const res = await db.$client
        .prepare("UPDATE ai_usage SET input_tokens = ?, output_tokens = ?, cost_micro = ? WHERE id = ? AND user_id = ? AND input_tokens = 0 AND output_tokens = 0")
        .bind(actual.inputTokens, actual.outputTokens, actual.costMicro, usageId, userId)
        .run();
      return res.meta.changes === 1;
    },

    /** Повернути ліміт: вилучає лише ще не закрите резервування (токени 0/0); факт оплати не стирається. */
    async releaseAiUsage(userId: number, usageId: number): Promise<boolean> {
      const res = await db.$client
        .prepare("DELETE FROM ai_usage WHERE id = ? AND user_id = ? AND input_tokens = 0 AND output_tokens = 0")
        .bind(usageId, userId)
        .run();
      return res.meta.changes === 1;
    },

    /** Витрати на ШІ за локальну дату (мікро-USD), резервування включно. */
    async aiSpendToday(userId: number, localDate: string): Promise<number> {
      const rows = await db.all<{ spent: number }>(sql`
        SELECT COALESCE(SUM(cost_micro), 0) AS spent FROM ai_usage WHERE user_id = ${userId} AND local_date = ${localDate}`);
      return rows[0]?.spent ?? 0;
    },

    /** Норма з датою початку. Ідемпотентно (PK `user, valid_from` і `user, source_date`): true — записано, false — вже було або немає користувача. */
    async insertTarget(userId: number, t: NutritionTarget, now: number): Promise<boolean> {
      const res = await db.$client
        .prepare(
          `INSERT INTO nutrition_targets (user_id, valid_from, kcal, protein_g, fat_g, carbs_g, reason, source_date, created_at)
           SELECT u.id, ?, ?, ?, ?, ?, ?, ?, ? FROM users u WHERE u.id = ?
           ON CONFLICT DO NOTHING`,
        )
        .bind(t.validFrom, t.kcal, t.proteinG, t.fatG, t.carbsG, t.reason, t.sourceDate, now, userId)
        .run();
      return res.meta.changes === 1;
    },

    /** Чинна норма на локальну дату: рядок з максимальним `valid_from <= localDate`. */
    async getTargetOn(userId: number, localDate: string): Promise<NutritionTarget | null> {
      const rows = await db.all<{ valid_from: string; kcal: number; protein_g: number; fat_g: number; carbs_g: number; reason: TargetReason; source_date: string | null }>(sql`
        SELECT valid_from, kcal, protein_g, fat_g, carbs_g, reason, source_date FROM nutrition_targets
        WHERE user_id = ${userId} AND valid_from <= ${localDate} ORDER BY valid_from DESC LIMIT 1`);
      const r = rows[0];
      return r ? { validFrom: r.valid_from, kcal: r.kcal, proteinG: r.protein_g, fatG: r.fat_g, carbsG: r.carbs_g, reason: r.reason, sourceDate: r.source_date } : null;
    },

    /** Остання `formula`-норма (від неї міряється відхилення тренду); немає — null. */
    async getFormulaTarget(userId: number): Promise<NutritionTarget | null> {
      const rows = await db.all<{ valid_from: string; kcal: number; protein_g: number; fat_g: number; carbs_g: number; reason: TargetReason; source_date: string | null }>(sql`
        SELECT valid_from, kcal, protein_g, fat_g, carbs_g, reason, source_date FROM nutrition_targets
        WHERE user_id = ${userId} AND reason = 'formula' ORDER BY valid_from DESC LIMIT 1`);
      const r = rows[0];
      return r ? { validFrom: r.valid_from, kcal: r.kcal, proteinG: r.protein_g, fatG: r.fat_g, carbsG: r.carbs_g, reason: r.reason, sourceDate: r.source_date } : null;
    },

    /** Локальна дата останньої заявки `kind` (найновіша) або null. */
    async lastReminderDate(userId: number, kind: ReminderKind): Promise<string | null> {
      const rows = await db.all<{ d: string | null }>(sql`SELECT MAX(local_date) AS d FROM reminders_sent WHERE user_id = ${userId} AND kind = ${kind}`);
      return rows[0]?.d ?? null;
    },

    /**
     * Прийняти пропозицію тренду (`delta` ±100 ккал, `sourceDate` — дата пропозиції): один умовний `INSERT … SELECT … WHERE NOT EXISTS`.
     * Нова норма = чинна на `today` ± `delta` (вуглеводи ± 25 г за 100 ккал), `valid_from = today`, `reason = trend`. Рядок створюється,
     * лише якщо пропозиція є й найновіша (`reminders_sent` trend за `sourceDate`, нових trend немає), для `sourceDate` норми ще немає
     * і після `sourceDate` не було нового `valid_from`. `already` — для цієї дати вже застосовано; `stale` — пропозиція застаріла.
     */
    async applyTrendTarget(userId: number, p: { sourceDate: string; delta: number; today: string }, now: number): Promise<"applied" | "already" | "stale"> {
      if (p.delta !== 100 && p.delta !== -100) return "stale";
      const carbsDelta = (p.delta / 100) * 25;
      const res = await db.$client
        .prepare(
          `INSERT INTO nutrition_targets (user_id, valid_from, kcal, protein_g, fat_g, carbs_g, reason, source_date, created_at)
           SELECT c.user_id, ?2, c.kcal + ?3, c.protein_g, c.fat_g, c.carbs_g + ?4, 'trend', ?5, ?6
           FROM nutrition_targets c
           WHERE c.user_id = ?1
             AND c.valid_from = (SELECT MAX(valid_from) FROM nutrition_targets WHERE user_id = ?1 AND valid_from <= ?2)
             AND c.kcal + ?3 BETWEEN 1200 AND 6000 AND c.carbs_g + ?4 >= 0
             AND EXISTS (SELECT 1 FROM reminders_sent r WHERE r.user_id = ?1 AND r.kind = 'trend' AND r.local_date = ?5)
             AND NOT EXISTS (SELECT 1 FROM nutrition_targets t WHERE t.user_id = ?1 AND t.source_date = ?5)
             AND NOT EXISTS (SELECT 1 FROM reminders_sent r WHERE r.user_id = ?1 AND r.kind = 'trend' AND r.local_date > ?5)
             AND NOT EXISTS (SELECT 1 FROM nutrition_targets t WHERE t.user_id = ?1 AND t.valid_from > ?5)
           ON CONFLICT DO NOTHING`,
        )
        .bind(userId, p.today, p.delta, carbsDelta, p.sourceDate, now)
        .run();
      if (res.meta.changes === 1) return "applied";
      const done = await db.all<{ n: number }>(sql`SELECT COUNT(*) AS n FROM nutrition_targets WHERE user_id = ${userId} AND source_date = ${p.sourceDate}`);
      return (done[0]?.n ?? 0) > 0 ? "already" : "stale";
    },

    /** Підтверджені прийоми за локальну дату зі знімками позицій (для /yizha), за часом їди. */
    async dayMeals(userId: number, localDate: string): Promise<DayMeal[]> {
      const rows = await db.all<{ id: number; eaten_at: number; name_uk: string; grams: number; kcal: number }>(sql`
        SELECT m.id AS id, m.eaten_at AS eaten_at, f.name_uk AS name_uk, mi.grams AS grams, COALESCE(mi.kcal, 0) AS kcal
        FROM meals m JOIN meal_items mi ON mi.meal_id = m.id JOIN foods f ON f.id = mi.food_id
        WHERE m.user_id = ${userId} AND m.local_date = ${localDate} AND m.status = 'confirmed'
        ORDER BY m.eaten_at, m.id, mi.position`);
      const out: DayMeal[] = [];
      for (const r of rows) {
        let meal = out[out.length - 1];
        if (!meal || meal.id !== r.id) {
          meal = { id: r.id, eatenAt: r.eaten_at, kcal: 0, items: [] };
          out.push(meal);
        }
        meal.items.push({ nameUk: r.name_uk, grams: r.grams, kcal: r.kcal });
        meal.kcal += r.kcal;
      }
      return out;
    },

    /** Скільки прийомів за локальну дату ще `pending` (не входять у суму дня). */
    async countPendingMeals(userId: number, localDate: string): Promise<number> {
      const rows = await db.all<{ n: number }>(sql`
        SELECT COUNT(*) AS n FROM meals WHERE user_id = ${userId} AND local_date = ${localDate} AND status = 'pending'`);
      return rows[0]?.n ?? 0;
    },

    /** Повідомлення бота з кнопками прийому — його редагують далі. false — чужий або неіснуючий прийом. */
    async setMealMessageId(userId: number, mealId: number, messageId: number): Promise<boolean> {
      const res = await db.$client.prepare("UPDATE meals SET message_id = ? WHERE id = ? AND user_id = ?").bind(messageId, mealId, userId).run();
      return res.meta.changes === 1;
    },

    /**
     * [✏️ Грами]: очікування грамів для власного `pending`-прийому; в інших прийомах користувача очікування знімається (діє одне).
     * false — прийом чужий або не `pending` (тоді й інші не чіпаються).
     */
    async setAwaitGrams(userId: number, mealId: number, now: number): Promise<boolean> {
      const d1 = db.$client;
      const res = await d1.batch([
        d1
          .prepare(`UPDATE meals SET await_grams_at = NULL WHERE user_id = ? AND id != ? AND await_grams_at IS NOT NULL AND ${OWN_PENDING_MEAL}`)
          .bind(userId, mealId, mealId, userId),
        d1.prepare("UPDATE meals SET await_grams_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'").bind(now, mealId, userId),
      ]);
      return res[1]?.meta.changes === 1;
    },

    /**
     * Прибрати щойно створені `ai_estimate`, якщо на них не посилається жодна позиція (прийом не створився).
     * Спільний каталог (без userId): страж NOT EXISTS не зачепить продукт, що вже є в чужому чи іншому прийомі.
     */
    async dropOrphanEstimates(foodIds: number[]): Promise<void> {
      if (foodIds.length > 0) await orphanEstimates(db.$client, foodIds).run();
    },

    /** Команда знімає очікування грамів у всіх прийомах користувача. */
    async clearAwaitGrams(userId: number): Promise<void> {
      await db.$client.prepare("UPDATE meals SET await_grams_at = NULL WHERE user_id = ? AND await_grams_at IS NOT NULL").bind(userId).run();
    },

    /**
     * Назви каталогу для запиту до моделі, видимі `viewerId` (спільний каталог + власні оцінки гостя, Фаза 6, розділ 16):
     * спершу `seed` за id, далі решта за кількістю використань у meal_items, потім за id — детермінований порядок.
     */
    async knownFoodNames(limit: number, viewerId: number | null = null): Promise<string[]> {
      const rows = await db.all<{ name_uk: string }>(sql`
        SELECT f.name_uk AS name_uk FROM foods f
        LEFT JOIN (SELECT food_id, COUNT(*) AS n FROM meal_items GROUP BY food_id) u ON u.food_id = f.id
        WHERE f.created_by IS NULL OR f.created_by = ${viewerId}
        ORDER BY f.source != 'seed', CASE WHEN f.source = 'seed' THEN 0 ELSE -COALESCE(u.n, 0) END, f.id
        LIMIT ${limit}`);
      return rows.map((r) => r.name_uk);
    },

    // --- Фаза 4: пропозиції ШІ й контекст чату (docs/spec/phase-4.md, розділи 1 і 3) ---

    /** Слот активної програми користувача з назвою вправи й дня; чужий чи неактивної програми — null. */
    async getOwnSlot(userId: number, programExerciseId: number): Promise<OwnSlot | null> {
      const rows = await db.all<{ id: number; program_day_id: number; code: string; title: string | null; exercise_id: number; name_uk: string; sets: number; rep_min: number; rep_max: number }>(sql`
        SELECT pe.id AS id, pe.program_day_id AS program_day_id, d.code AS code, d.title AS title, pe.exercise_id AS exercise_id,
               e.name_uk AS name_uk, pe.sets AS sets, pe.rep_min AS rep_min, pe.rep_max AS rep_max
        FROM program_exercises pe JOIN program_days d ON d.id = pe.program_day_id JOIN programs pr ON pr.id = d.program_id
        JOIN exercises e ON e.id = pe.exercise_id
        WHERE pe.id = ${programExerciseId} AND pr.user_id = ${userId} AND pr.active = 1`);
      const r = rows[0];
      return r ? { id: r.id, programDayId: r.program_day_id, dayCode: r.code, dayTitle: r.title, exerciseId: r.exercise_id, exerciseName: r.name_uk, sets: r.sets, repMin: r.rep_min, repMax: r.rep_max } : null;
    },

    /** Є слот дня `programDayId` із вправою `exerciseId` (для `UNIQUE (program_day_id, exercise_id)`). */
    async dayHasExercise(programDayId: number, exerciseId: number): Promise<boolean> {
      const rows = await db.all<{ n: number }>(sql`SELECT COUNT(*) AS n FROM program_exercises WHERE program_day_id = ${programDayId} AND exercise_id = ${exerciseId}`);
      return (rows[0]?.n ?? 0) > 0;
    },

    /**
     * Стан пропозицій для контексту чату: відкриті (`pending`, не прострочені) і рішення кнопкою (`accepted`/`rejected`) не старші `sinceMs`.
     * `expired` не повертається (збійні ходи — шум). Від нових до старих, не більше 8.
     */
    async listProposalsForChat(userId: number, now: number, sinceMs: number): Promise<ProposalView[]> {
      const res = await db.$client
        .prepare(
          `SELECT ${PROPOSAL_COLUMNS} FROM ai_proposals
           WHERE user_id = ?1 AND ((status = 'pending' AND expires_at > ?2) OR (status IN ('accepted', 'rejected') AND decided_at >= ?3))
           ORDER BY id DESC LIMIT 8`,
        )
        .bind(userId, now, now - sinceMs)
        .all<ProposalRow>();
      return res.results.map(toProposal);
    },

    async getProposal(userId: number, id: number): Promise<ProposalView | null> {
      const row = await db.$client.prepare(`SELECT ${PROPOSAL_COLUMNS} FROM ai_proposals WHERE id = ? AND user_id = ?`).bind(id, userId).first<ProposalRow>();
      return row ? toProposal(row) : null;
    },

    /**
     * Створити пропозицію одним batch: спершу гасить власні `pending` з `expires_at <= now` (прострочена, що чекає крону, не блокує
     * ні ліміт, ні предмет), потім умовний INSERT (ліміт відкритих — у самому операторі). Конфлікт `subject_key` → `existing`
     * (наявна відкрита); ліміт → `limit`; невідомий користувач → null.
     */
    async createProposal(userId: number, p: NewProposal, now: number): Promise<CreateProposalResult | null> {
      const d1 = db.$client;
      const res = await d1.batch([
        d1.prepare("UPDATE ai_proposals SET status = 'expired', decided_at = ? WHERE user_id = ? AND status = 'pending' AND expires_at <= ?").bind(now, userId, now),
        // Відкрита заміна на вправу, що тепер не підходить (додали обмеження), не блокує нову на той самий слот.
        d1
          .prepare(
            `UPDATE ai_proposals SET status = 'expired', decided_at = ?1 WHERE user_id = ?2 AND status = 'pending' AND kind = 'swap_exercise'
             AND NOT ${fitsUser("json_extract(ai_proposals.payload_json, '$.to_exercise_id')", "?2")}`,
          )
          .bind(now, userId),
        d1
          .prepare(
            `INSERT INTO ai_proposals (user_id, kind, subject_key, payload_json, reason, status, expires_at, created_at)
             SELECT u.id, ?, ?, ?, ?, 'pending', ?, ? FROM users u
             WHERE u.id = ? AND (SELECT COUNT(*) FROM ai_proposals WHERE user_id = u.id AND status = 'pending') < ?
             ON CONFLICT DO NOTHING`,
          )
          .bind(p.kind, p.subjectKey, p.payloadJson, p.reason, now + PROPOSAL_TTL_MS, now, userId, PROPOSALS_PENDING_MAX),
      ]);
      if (res[2]!.meta.changes === 1) {
        const made = await repo.getProposal(userId, res[2]!.meta.last_row_id);
        return made ? { result: "created", proposal: made } : null;
      }
      const row = await d1
        .prepare(`SELECT ${PROPOSAL_COLUMNS} FROM ai_proposals WHERE user_id = ? AND subject_key = ? AND status = 'pending'`)
        .bind(userId, p.subjectKey)
        .first<ProposalRow>();
      if (row) return { result: "existing", proposal: toProposal(row) };
      const known = await d1.prepare("SELECT 1 AS x FROM users WHERE id = ?").bind(userId).first();
      return known ? { result: "limit" } : null;
    },

    /**
     * Застосувати пропозицію після кнопки: один batch із трьох операторів (docs/spec/phase-4.md, розділ 3):
     * (1) `pending → accepted` за умов (не прострочена, передумови виду, немає активного тренування), (2) зміна, (3) `applied_at`.
     * Повторне натискання й гонка двох натискань — усі три оператори по 0 змін. Якщо (1) змінив 0 рядків — з'ясовуємо причину.
     */
    async applyProposal(userId: number, id: number, now: number, today: string, retried = false): Promise<{ outcome: ApplyOutcome; proposal: ProposalView | null }> {
      const p0 = await repo.getProposal(userId, id);
      if (!p0) return { outcome: "missing", proposal: null };
      const d1 = db.$client;
      const pl = p0.payload;
      const accept = "UPDATE ai_proposals SET status = 'accepted', decided_at = ?1 WHERE id = ?2 AND user_id = ?3 AND status = 'pending' AND expires_at > ?1";
      const mark = d1.prepare("UPDATE ai_proposals SET applied_at = ?1 WHERE id = ?2 AND user_id = ?3 AND status = 'accepted' AND applied_at IS NULL").bind(now, id, userId);
      const peId = intOf(pl.program_exercise_id);
      let statements: D1PreparedStatement[] | null = null;
      if (p0.kind === "swap_exercise") {
        const from = intOf(pl.from_exercise_id);
        const to = intOf(pl.to_exercise_id);
        if (peId !== null && from !== null && to !== null) {
          statements = [
            d1
              .prepare(
                `${accept} AND ${slotOwned("?4", "?3", " AND pe.exercise_id = ?5")}
                 AND NOT EXISTS (SELECT 1 FROM program_exercises pe2 WHERE pe2.exercise_id = ?6 AND pe2.program_day_id = (SELECT program_day_id FROM program_exercises WHERE id = ?4))
                 AND ${fitsUser("?6", "?3")}
                 AND ${NO_ACTIVE_WORKOUT("?3")}`,
              )
              .bind(now, id, userId, peId, from, to),
            d1.prepare(`UPDATE program_exercises SET exercise_id = ? WHERE id = ? AND ${ACCEPTED_UNAPPLIED}`).bind(to, peId, id, userId),
            mark,
          ];
        }
      } else if (p0.kind === "change_sets_reps") {
        const [sets, repMin, repMax, fs, fmin, fmax] = ["sets", "rep_min", "rep_max", "from_sets", "from_rep_min", "from_rep_max"].map((k) => intOf(pl[k]));
        if (peId !== null && [sets, repMin, repMax, fs, fmin, fmax].every((v) => v !== null && v !== undefined)) {
          statements = [
            d1
              .prepare(`${accept} AND ${slotOwned("?4", "?3", " AND pe.sets = ?5 AND pe.rep_min = ?6 AND pe.rep_max = ?7")} AND ${NO_ACTIVE_WORKOUT("?3")}`)
              .bind(now, id, userId, peId, fs, fmin, fmax),
            d1.prepare(FREEZE_SLOT(ACCEPTED_UNAPPLIED)).bind(peId, id, userId),
            d1.prepare(`UPDATE program_exercises SET sets = ?, rep_min = ?, rep_max = ? WHERE id = ? AND ${ACCEPTED_UNAPPLIED}`).bind(sets, repMin, repMax, peId, id, userId),
            mark,
          ];
        }
      } else {
        const [kcal, prot, fat, carbs] = ["kcal", "protein_g", "fat_g", "carbs_g"].map((k) => intOf(pl[k]));
        const base = typeof pl.base_valid_from === "string" ? pl.base_valid_from : null;
        if (base !== null && [kcal, prot, fat, carbs].every((v) => v !== null && v !== undefined)) {
          statements = [
            d1
              .prepare(
                `${accept} AND (SELECT valid_from FROM nutrition_targets WHERE user_id = ?3 AND valid_from <= ?4 ORDER BY valid_from DESC LIMIT 1) = ?5
                 AND NOT EXISTS (SELECT 1 FROM nutrition_targets WHERE user_id = ?3 AND valid_from = ?4)`,
              )
              .bind(now, id, userId, today, base),
            d1
              .prepare(
                `INSERT INTO nutrition_targets (user_id, valid_from, kcal, protein_g, fat_g, carbs_g, reason, source_date, created_at)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'manual', NULL, ?7 FROM ai_proposals p WHERE p.id = ?8 AND p.user_id = ?1 AND p.status = 'accepted' AND p.applied_at IS NULL`,
              )
              .bind(userId, today, kcal, prot, fat, carbs, now, id),
            mark,
          ];
        }
      }
      if (statements) {
        const res = await d1.batch(statements);
        if (res[0]!.meta.changes === 1) return { outcome: "applied", proposal: await repo.getProposal(userId, id) };
      }

      // 0 змін: з'ясовуємо причину за свіжим станом. Постійні причини гасять пропозицію, тимчасові (busy, target_today) лишають pending.
      const p1 = await repo.getProposal(userId, id);
      if (!p1) return { outcome: "missing", proposal: null };
      if (p1.status === "accepted") return { outcome: "already", proposal: p1 };
      if (p1.status === "rejected") return { outcome: "rejected", proposal: p1 };
      if (p1.status === "expired") return { outcome: "expired", proposal: p1 };
      const expire = async (outcome: ApplyOutcome): Promise<{ outcome: ApplyOutcome; proposal: ProposalView | null }> => {
        await d1.prepare("UPDATE ai_proposals SET status = 'expired', decided_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'").bind(now, id, userId).run();
        return { outcome, proposal: await repo.getProposal(userId, id) };
      };
      if (p1.expiresAt <= now) return expire("expired");
      if (p1.kind === "adjust_target") {
        const cur = await repo.getTargetOn(userId, today);
        const base = typeof pl.base_valid_from === "string" ? pl.base_valid_from : null;
        if (!cur || base === null || cur.validFrom !== base) return expire("stale");
        if (cur.validFrom === today) return { outcome: "target_today", proposal: p1 };
        return expire("stale");
      }
      const slot = peId === null ? null : await repo.getOwnSlot(userId, peId);
      if (!slot) return expire("stale");
      if (p1.kind === "swap_exercise") {
        const from = intOf(pl.from_exercise_id);
        const to = intOf(pl.to_exercise_id);
        if (from === null || to === null || slot.exerciseId !== from) return expire("stale");
        if (await repo.dayHasExercise(slot.programDayId, to)) return expire("duplicate");
        const fits = await d1.prepare(`SELECT ${fitsUser("?1", "?2")} AS ok`).bind(to, userId).first<{ ok: number }>();
        if (!fits?.ok) return expire("unfit"); // обмеження чи місце змінились після пропозиції
      } else if (slot.sets !== intOf(pl.from_sets) || slot.repMin !== intOf(pl.from_rep_min) || slot.repMax !== intOf(pl.from_rep_max)) {
        return expire("stale");
      }
      if (await repo.getActiveWorkout(userId)) return { outcome: "busy", proposal: p1 };
      // Причину не знайдено: стан змінився між batch і читанням (напр., тренування щойно завершилось). Один повтор замість
      // того, щоб загасити дійсну пропозицію (рев'ю 4.1, Д1).
      if (!retried) return repo.applyProposal(userId, id, now, today, true);
      return expire("stale");
    },

    /** `pending → rejected`; чужа, не `pending` — false без змін. */
    async rejectProposal(userId: number, id: number, now: number): Promise<boolean> {
      const res = await db.$client
        .prepare("UPDATE ai_proposals SET status = 'rejected', decided_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'")
        .bind(now, id, userId)
        .run();
      return res.meta.changes === 1;
    },

    /** Хід чату не вдався: власні нові пропозиції `pending` → `expired` (без кнопок вони б блокували предмет). */
    async expireOwnProposals(userId: number, ids: readonly number[], now: number): Promise<number> {
      if (ids.length === 0) return 0;
      const marks = ids.map(() => "?").join(", ");
      const res = await db.$client
        .prepare(`UPDATE ai_proposals SET status = 'expired', decided_at = ? WHERE user_id = ? AND status = 'pending' AND id IN (${marks})`)
        .bind(now, userId, ...ids)
        .run();
      return res.meta.changes;
    },

    async setProposalMessageId(userId: number, id: number, messageId: number): Promise<boolean> {
      const res = await db.$client.prepare("UPDATE ai_proposals SET message_id = ? WHERE id = ? AND user_id = ?").bind(messageId, id, userId).run();
      return res.meta.changes === 1;
    },

    /** Крон: усі `pending` з `expires_at <= now` → `expired` (службова, без userId). Повертає кількість. */
    async expireProposals(now: number): Promise<number> {
      const res = await db.$client.prepare("UPDATE ai_proposals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND expires_at <= ?").bind(now, now).run();
      return res.meta.changes;
    },

    /**
     * Пара «запитання користувача + відповідь» одним batch; лишається `CHAT_HISTORY_TURNS` останніх рядків цього користувача
     * (`user_id` і в DELETE, і в підзапиті — чужі рядки не чіпаємо). Текст обрізається до `CHAT_TURN_MAX_CHARS`; порожній — false.
     */
    async addChatTurns(userId: number, userText: string, assistantText: string, now: number): Promise<boolean> {
      const clip = (t: string): string => Array.from(t).slice(0, CHAT_TURN_MAX_CHARS).join("");
      const u = clip(userText);
      const a = clip(assistantText);
      if (u.length === 0 || a.length === 0) return false;
      const d1 = db.$client;
      const ins = "INSERT INTO chat_turns (user_id, role, text, created_at) SELECT u.id, ?, ?, ? FROM users u WHERE u.id = ?";
      const res = await d1.batch([
        d1.prepare(ins).bind("user", u, now, userId),
        d1.prepare(ins).bind("assistant", a, now, userId),
        d1
          .prepare("DELETE FROM chat_turns WHERE user_id = ?1 AND id NOT IN (SELECT id FROM chat_turns WHERE user_id = ?1 ORDER BY id DESC LIMIT ?2)")
          .bind(userId, CHAT_HISTORY_TURNS),
      ]);
      return res[0]!.meta.changes === 1 && res[1]!.meta.changes === 1;
    },

    /** Контекст чату: рядки не старші `CHAT_HISTORY_MAX_AGE_MS`, від старих до нових (пара має однаковий `created_at`, тож не рветься). */
    async getChatTurns(userId: number, now: number): Promise<ChatTurn[]> {
      const rows = await db.all<{ role: "user" | "assistant"; text: string }>(sql`
        SELECT role, text FROM chat_turns WHERE user_id = ${userId} AND created_at >= ${now - CHAT_HISTORY_MAX_AGE_MS} ORDER BY id`);
      return rows.map((r) => ({ role: r.role, text: r.text }));
    },

    /** Є незавершене резервування чату (токени 0/0), молодше `CHAT_INFLIGHT_MS`: чат ще відповідає (лише з'ясування причини відмови). */
    async chatInFlight(userId: number, now: number): Promise<boolean> {
      const rows = await db.all<{ n: number }>(sql`
        SELECT COUNT(*) AS n FROM ai_usage
        WHERE user_id = ${userId} AND purpose = 'chat' AND input_tokens = 0 AND output_tokens = 0 AND created_at > ${now - CHAT_INFLIGHT_MS}`);
      return (rows[0]?.n ?? 0) > 0;
    },
  };
  return repo;
}

export type Repo = ReturnType<typeof createRepo>;
