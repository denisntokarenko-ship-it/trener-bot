// Новизна без втрати прогресу (docs/spec/phase-7.md, розділи 2-9; виклик дня — phase-7-challenge.md).
// Чисті функції: без I/O, без Date.now і без випадковості — ті самі дані дають той самий вибір. БД, екрани,
// заявки на картки й вимикач NOVELTY_ENABLED — завдання 7.3. Рівень `off` усюди означає «нічого».
import { REST_ACCESSORY_SEC, REST_COMPOUND_SEC, SHORT_WORKOUT_MIN } from "../config";
import {
  DEFAULTS,
  fitsProfile,
  planSets,
  type ExerciseKind,
  type FitItem,
  type Limit,
  type Pattern,
  type PlanProfile,
} from "./plan";
import { analyzeSession, type ProgressionExercise, type ProgressionSlot, type SessionSummary } from "./progression";
import { findBreak, prescribeWithReturn, type DatedSession, type ReturnPrescription, type TrainingContext } from "./return-break";
import { localDayNo } from "./time";

/** Пул замін і свіжих вправ (`exercises.pool`): патерни плану й руки, яких у CHECK `pattern` немає. */
export type Pool = Pattern | "arms";

/**
 * Драбина ваги тіла: slug → наступна, складніша вправа того самого пулу (phase-7-catalog.md). Константа, а не
 * стовпець: SQL її не читає, а FK таблиці на саму себе ламає відновлення дампу.
 */
export const HARDER: Readonly<Record<string, string>> = {
  "push-up": "decline-push-up",
  "decline-push-up": "dips",
  "glute-bridge": "single-leg-glute-bridge",
  "dead-bug": "lying-leg-raise",
  "lying-leg-raise": "hanging-knee-raise",
  "hanging-knee-raise": "hanging-leg-raise",
  "hanging-leg-raise": "toes-to-bar",
  "chin-up": "pull-up",
};

export type Novelty = "off" | "some" | "more";

/** Чинний рівень: не вибрано або новизну вимкнено (`NOVELTY_ENABLED`) — `off`, хоч би що було збережено. */
export const noveltyLevel = (saved: Novelty | null | undefined, enabled: boolean): Novelty => (enabled && saved ? saved : "off");

export interface NoveltyExercise extends FitItem, ProgressionExercise {
  id: number;
  slug: string;
  pool: Pool;
  kind: ExerciseKind;
  unilateral: boolean;
}
export type Catalog = ReadonlyMap<number, NoveltyExercise>;

export interface ProgramSlot extends ProgressionSlot {
  /** program_exercises.id */
  id: number;
  position: number;
  exerciseId: number;
  sets: number;
}
export interface ProgramDayRef {
  id: number;
  slots: readonly ProgramSlot[];
}
/** Активна програма: дні за порядком. */
export type Program = readonly ProgramDayRef[];

export interface SlotRecord {
  /** program_exercises.id */
  slotId: number;
  /** Вправа, яку тут пропонували свіжою (`workout_slots.fresh`), — і тоді, коли людина повернула звичну. */
  fresh: number | null;
  /** Рядки `workout_sets` слота: підходи й пропуски. Порожньо — до слота не дійшли. */
  rows: readonly { exerciseId: number; skipped: boolean }[];
}
/** Минуле тренування людини; у списках — від старшого до новішого. */
export interface WorkoutRecord {
  startedAt: number;
  slots: readonly SlotRecord[];
}

export interface PickContext {
  program: Program;
  catalog: Catalog;
  profile: PlanProfile;
  /** Вправи з позначкою «болить»: їх не пропонуємо (phase-8-pain.md, P8.2.19). */
  hurt?: ReadonlySet<number>;
}

/** Сесія вправи й слот програми, в якому її робили (`workout_sets.program_exercise_id`): опора може стояти у двох днях. */
export interface SlotSession extends DatedSession {
  slotId: number;
}
/** Сесії вправ, як їх віддає `cut: 'skip'` (phase-7-snapshot.md), і ритм тренувань людини. */
export interface Sessions extends TrainingContext {
  byExercise: ReadonlyMap<number, readonly SlotSession[]>;
}

export interface Swap {
  slotId: number;
  from: number;
  to: number;
}

/** Код і числа для рядка «Чому» (phase-7.md, §9); слова — у texts.ts. */
export type Why =
  | { code: "new" | "arms" | "block" }
  | { code: "back"; weeks: number }
  | { code: "stall"; kind: "flat" | "circle"; weightKg: number }
  | { code: "ceiling"; sets: number; repMax: number }
  | { code: "easier"; repMin: number };

// --- Опорні вправи й кандидати (§1, §3) ---

const byPosition = (slots: readonly ProgramSlot[]): ProgramSlot[] => [...slots].sort((a, b) => a.position - b.position);

/** Опори — перші два багатосуглобові слоти дня за position. */
export function referenceSlots(day: ProgramDayRef, catalog: Catalog): ProgramSlot[] {
  return byPosition(day.slots)
    .filter((s) => catalog.get(s.exerciseId)?.kind === "compound")
    .slice(0, 2);
}
function supportSlots(day: ProgramDayRef, catalog: Catalog): ProgramSlot[] {
  const reference = new Set(referenceSlots(day, catalog).map((s) => s.id));
  return byPosition(day.slots).filter((s) => !reference.has(s.id));
}
/**
 * Вправи, що є опорою хоч в одному дні. Та сама вправа в допоміжному слоті іншого дня не міняється: інакше вона
 * отримувала б менше сесій і опора росла б повільніше, ніж без новизни.
 */
export const referenceExercises = (program: Program, catalog: Catalog): Set<number> =>
  new Set(program.flatMap((d) => referenceSlots(d, catalog).map((s) => s.exerciseId)));

/**
 * Чи лишаться опорними ті самі слоти, якщо в `slotId` поставити `exerciseId`. Інакше базова вправа вище другої опори
 * витіснила б її в допоміжні, і та почала б поступатись свіжим — опора росла б повільніше, ніхто цього не вибирав.
 */
function keepsReferences(day: ProgramDayRef, catalog: Catalog, slotId: number, exerciseId: number): boolean {
  const ids = (d: ProgramDayRef): string => referenceSlots(d, catalog).map((s) => s.id).join();
  return ids(day) === ids({ ...day, slots: day.slots.map((s) => (s.id === slotId ? { ...s, exerciseId } : s)) });
}

const inProgram = (program: Program): Set<number> => new Set(program.flatMap((d) => d.slots.map((s) => s.exerciseId)));

/** Низькі повтори (rep_max < 8) — лише багатосуглобова не з вагою тіла: ізоляцію на 4-6 не робимо. */
const repsAllow = (e: NoveltyExercise, slot: ProgressionSlot): boolean => slot.repMax >= 8 || (e.kind === "compound" && e.equipment !== "bodyweight");

/** Кому можна в цей слот: пул, профіль, повтори; не з активної програми й не з `taken`. */
export function candidates(slot: ProgramSlot, pools: readonly Pool[], ctx: PickContext, taken: ReadonlySet<number>): NoveltyExercise[] {
  const used = inProgram(ctx.program);
  return [...ctx.catalog.values()].filter(
    (e) => pools.includes(e.pool) && !used.has(e.id) && !taken.has(e.id) && !ctx.hurt?.has(e.id) && fitsProfile(e, ctx.profile) && repsAllow(e, slot),
  );
}

/** Той самий `kind`, що в слота; далі кого не пропонували найдовше; за рівності — руки, потім менший id. */
export function rankPool(list: readonly NoveltyExercise[], kind: ExerciseKind | undefined, seen: ReadonlyMap<number, number>): NoveltyExercise[] {
  return [...list].sort(
    (a, b) =>
      Number(a.kind !== kind) - Number(b.kind !== kind) ||
      (seen.get(a.id) ?? -1) - (seen.get(b.id) ?? -1) ||
      Number(a.pool !== "arms") - Number(b.pool !== "arms") ||
      a.id - b.id,
  );
}

/** Коли вправу востаннє «бачили»: є рядок підходу чи пропуску в ній або в слоті, де її пропонували свіжою. */
export function lastSeen(history: readonly WorkoutRecord[]): Map<number, number> {
  const seen = new Map<number, number>();
  const mark = (id: number, at: number): void => void seen.set(id, Math.max(at, seen.get(id) ?? 0));
  for (const w of history)
    for (const s of w.slots) {
      if (s.rows.length === 0) continue;
      for (const r of s.rows) mark(r.exerciseId, w.startedAt);
      if (s.fresh !== null) mark(s.fresh, w.startedAt);
    }
  return seen;
}

// --- Свіжий слот (§4) ---

/**
 * Скільки свіжих слотів на тренування (§2): один. «Більше» відрізняється тим, що свіжий майже на кожному тренуванні (на
 * коротких планах кандидата буває немає), а не через раз: з двома за раз звичні допоміжні робили б удвічі рідше й вони майже переставали рости (рев'ю фази 7, Д6).
 */
export function freshCount(level: Novelty, support: number): number {
  return level === "off" || support === 0 ? 0 : 1;
}

export interface PickFreshInput extends PickContext {
  /** Незакритий біль: слоти цих вправ лишаються звичними, а свіжа не навантажує цих зон (phase-8-pain.md, правило 9). */
  pain?: { open: ReadonlySet<number>; zones: readonly Limit[] };
  level: Novelty;
  day: ProgramDayRef;
  history: readonly WorkoutRecord[];
}

export function pickFresh(input: PickFreshInput): { slotId: number; exerciseId: number }[] {
  const { level, day, history, catalog, pain } = input;
  const support = supportSlots(day, catalog);
  const count = freshCount(level, support.length);
  if (count === 0) return [];
  const ordered = [...history].sort((a, b) => a.startedAt - b.startedAt);
  // Для слота: чи був свіжим минулого разу (коли до нього дійшли) і коли востаннє був свіжим узагалі.
  const lastWasFresh = new Set<number>();
  const freshAt = new Map<number, number>();
  for (const w of ordered)
    for (const s of w.slots) {
      if (s.rows.length === 0) continue;
      if (s.fresh === null) lastWasFresh.delete(s.slotId);
      else {
        lastWasFresh.add(s.slotId);
        freshAt.set(s.slotId, w.startedAt);
      }
    }
  // «Трохи»: день програми свіжий через раз, тож звичні допоміжні встигають рости. Свіжа, до якої не дійшли, не рахується.
  const ofDay = new Set(day.slots.map((s) => s.id));
  const lastOfDay = ordered.filter((w) => w.slots.some((s) => ofDay.has(s.slotId) && s.rows.length > 0)).at(-1);
  if (level === "some" && lastOfDay?.slots.some((s) => s.fresh !== null && s.rows.length > 0)) return [];
  // Те, що було в попередньому тренуванні, не йде двічі поспіль; кинуте на розминці не рахується.
  const previous = ordered.filter((w) => w.slots.some((s) => s.rows.length > 0)).at(-1);
  const taken = new Set(lastSeen(previous ? [previous] : []).keys());
  const seen = lastSeen(ordered);

  const picked: { slotId: number; exerciseId: number }[] = [];
  const anchored = referenceExercises(input.program, catalog);
  const queue = support
    .filter((s) => !lastWasFresh.has(s.id) && !anchored.has(s.exerciseId) && !pain?.open.has(s.exerciseId))
    .sort((a, b) => (freshAt.get(a.id) ?? -1) - (freshAt.get(b.id) ?? -1) || a.position - b.position);
  for (const slot of queue) {
    if (picked.length === count) break;
    const usual = catalog.get(slot.exerciseId);
    if (!usual) continue;
    // Кор і дельти можуть поступитись рукам (ізоляція замість ізоляції); тяги й жими руками не заміняємо.
    const pools: Pool[] = usual.pool === "core" || usual.pool === "delt" ? [usual.pool, "arms"] : [usual.pool];
    const list = candidates(slot, pools, input, taken).filter((e) => !e.stress.some((x) => pain?.zones.includes(x)));
    const best = rankPool(list, usual.kind, seen)[0];
    if (!best) continue;
    picked.push({ slotId: slot.id, exerciseId: best.id });
    taken.add(best.id);
  }
  return picked;
}

// --- «Чому» і «довго не робили» (§7, §9) ---

/** Після стількох календарних днів без вправи перша сесія йде без підвищення. */
export const RESUME_AFTER_DAYS = 28;

const performed = (s: DatedSession): boolean => s.sets.some((x) => !x.skipped);
/** Зараховані сесії (з хоч одним зробленим підходом), від старшої до новішої. */
const counted = <S extends DatedSession>(sessions: readonly S[] | undefined): S[] =>
  (sessions ?? []).filter(performed).sort((a, b) => a.startedAt - b.startedAt);

const daysBetween = (from: number, to: number, tz: string): number => localDayNo(to, tz) - localDayNo(from, tz);

export function whyNow(exercise: Pick<NoveltyExercise, "pool">, sessions: readonly DatedSession[], at: number, tz: string): Why {
  const last = counted(sessions).at(-1);
  if (!last) return { code: exercise.pool === "arms" ? "arms" : "new" };
  return { code: "back", weeks: Math.floor(daysBetween(last.startedAt, at, tz) / 7) };
}

export interface HoldInput {
  level: Novelty;
  /** Вправа — опора хоч в одному дні програми (`referenceExercises`): опори ростуть точно як без новизни. */
  reference: boolean;
  sessions: readonly DatedSession[];
  /** Коли вправу робили справді востаннє: скорочена сесія до `sessions` могла не ввійти. */
  latestAt?: number;
  slot: ProgressionSlot;
  at: number;
  tz: string;
}

/**
 * Поверх `prescribeWithReturn`: допоміжну вправу не робили ≥ 28 днів (а тренувались увесь час) — замість підвищення та
 * сама вага й повтори, що востаннє. Не двічі поспіль за тієї самої ваги (як правило 5 у progression.ts): інакше вправа,
 * що трапляється раз на місяць, не росла б ніколи. Перерва в тренуваннях головніша: тоді причина вже `return`.
 */
export function holdAfterLongPause(p: ReturnPrescription, { level, reference, sessions, latestAt = 0, slot, at, tz }: HoldInput): ReturnPrescription {
  if (level === "off" || reference || p.reason !== "increase") return p;
  const [prev, last] = [counted(sessions).at(-2), counted(sessions).at(-1)];
  if (!last || daysBetween(Math.max(last.startedAt, latestAt), at, tz) < RESUME_AFTER_DAYS) return p;
  const a = analyzeSession(last, slot)!;
  const before = prev && analyzeSession(prev, slot)!;
  // Попередній раз теж був успіх на цій вазі після такої самої паузи — тоді вже й утримали.
  if (before?.success && before.weightKg === a.weightKg && daysBetween(prev!.startedAt, last.startedAt, tz) >= RESUME_AFTER_DAYS) return p;
  return { weightKg: a.weightKg, targetReps: Math.min(slot.repMax, Math.max(slot.repMin, a.maxReps)), reason: "resume", easedFrom: null };
}

// --- Застій і стеля (§7) ---

/** Ріст: вага більша, або та сама й більша сума повторів перших min(n₁, n₂) робочих підходів. */
export function grew(prev: SessionSummary, cur: SessionSummary): boolean {
  if (cur.weightKg !== prev.weightKg) return cur.weightKg > prev.weightKg;
  const n = Math.min(prev.reps.length, cur.reps.length);
  const sum = (reps: readonly number[]): number => reps.slice(0, n).reduce((t, r) => t + r, 0);
  return sum(cur.reps) > sum(prev.reps);
}

interface WindowSize {
  /** Скільки останніх сесій. */
  n: number;
  /** Менше стількох — правило мовчить; типово `n`. */
  min?: number;
  /** Які сесії рахувати; типово всі. */
  keep?: (s: SlotSession) => boolean;
}

/**
 * Останні `n` зарахованих сесій вправи (не менше `min`), придатні для правил росту; інакше null. Мовчимо, якщо у вікно
 * потрапила перерва чи легкий день повернення: повернення ваги — не застій і не ріст.
 */
function window(all: Sessions, exercise: NoveltyExercise, slot: ProgressionSlot, { n, min = n, keep = () => true }: WindowSize): { s: DatedSession; a: SessionSummary }[] | null {
  const sessions = counted(all.byExercise.get(exercise.id));
  const tail = sessions.map((s, i) => ({ s, i })).filter(({ s }) => keep(s)).slice(-n);
  if (tail.length < min) return null;
  const pause = findBreak(all.starts, all.at, all.tz);
  if (pause && pause.returnAt > tail[0]!.s.startedAt) return null;
  const easy = tail.some(
    ({ s, i }) => prescribeWithReturn(sessions.slice(0, i), exercise, slot, null, { ...all, at: s.startedAt }).reason === "return",
  );
  return easy ? null : tail.map(({ s }) => ({ s, a: analyzeSession(s, slot)! }));
}

/**
 * Застій опори: три переходи поспіль без росту, або коло великого кроку — за 8 сесій вага вдруге відкотилась до того
 * самого рівня (чи нижче) і зараз стоїть на ньому. Відкати, кожен вищий за попередній, і новий максимум — це ріст.
 * `since` — коли вправу поставила в слот картка: сесії до того не доводять, що вона не росте тепер.
 */
export function stallReason(all: Sessions, exercise: NoveltyExercise, slot: ProgressionSlot, since = 0): "flat" | "circle" | null {
  const keep = (s: SlotSession): boolean => s.startedAt > since;
  const four = window(all, exercise, slot, { n: 4, keep });
  if (four && four.every((x, i) => i === 0 || !grew(four[i - 1]!.a, x.a))) return "flat";
  const eight = window(all, exercise, slot, { n: 8, min: 3, keep });
  const weights = eight?.map((x) => x.a.weightKg) ?? [];
  const [before, low] = weights.filter((w, i) => i > 0 && w < weights[i - 1]!).slice(-2);
  return low !== undefined && low <= before! && weights.at(-1) === low ? "circle" : null;
}

// --- Картки про одну вправу: важчий варіант, повернення з нього, заміна опори (§6, §7) ---

export interface Offer extends Swap {
  kind: "harder" | "easier" | "swap";
  why: Why;
}

/** Пропозиція, вже зроблена в цьому блоці: той самий вид, слот і стара вправа вдруге не пропонуються. */
export interface OfferedInBlock {
  kind: string;
  slotId: number;
  from: number;
}
/** Прийнята картка важчого варіанта. */
export interface AcceptedHarder extends Swap {
  decidedAt: number;
}

export interface CardInput extends PickContext {
  level: Novelty;
  /** День щойно закінченого тренування. */
  day: ProgramDayRef;
  /** Вправи, у яких щойно зроблено хоч один підхід. */
  justDone: ReadonlySet<number>;
  /** Сесії вправ дня й тих ланок драбини, що вже є в програмі (без них важчий варіант не пропонується). */
  sessions: Sessions;
  history: readonly WorkoutRecord[];
  offered: readonly OfferedInBlock[];
  /** Вправи, які в слот поставила прийнята картка будь-якого виду, і коли. */
  placed?: readonly { slotId: number; to: number; at: number }[];
}

/** Слоти щойно закінченого дня, чия вправа програми справді робилась, за position. */
const doneSlots = (input: CardInput, slots: readonly ProgramSlot[]): { slot: ProgramSlot; ex: NoveltyExercise }[] =>
  byPosition(slots).flatMap((slot) => {
    const ex = input.catalog.get(slot.exerciseId);
    return ex && input.justDone.has(ex.id) ? [{ slot, ex }] : [];
  });

const offeredBefore = (input: CardInput, kind: Offer["kind"], slot: ProgramSlot): boolean =>
  input.offered.some((o) => o.kind === kind && o.slotId === slot.id && o.from === slot.exerciseId);

/** Стеля: дві останні сесії успішні, і всі підходи слота зроблено. */
const atCeiling = (input: CardInput, ex: NoveltyExercise, slot: ProgramSlot): boolean =>
  window(input.sessions, ex, slot, { n: 2 })?.every((x) => x.a.success && x.s.plannedSets === slot.sets) ?? false;

/**
 * Наступна ланка драбини. Ланку, яку людина вже робить, минаємо, лише коли й вона на стелі: інакше картка вела б через
 * вправу, що ще не виходить. Недозволена ланка зупиняє — далі не перестрибуємо.
 */
function harderThan(input: CardInput, ex: NoveltyExercise, slot: ProgressionSlot): NoveltyExercise | null {
  const bySlug = new Map([...input.catalog.values()].map((e) => [e.slug, e]));
  const slots = input.program.flatMap((d) => d.slots);
  for (let slug = HARDER[ex.slug]; slug; slug = HARDER[slug]) {
    const next = bySlug.get(slug);
    if (!next) return null;
    const own = slots.filter((s) => s.exerciseId === next.id);
    if (own.length > 0) {
      if (own.some((s) => atCeiling(input, next, s))) continue;
      return null;
    }
    return fitsProfile(next, input.profile) && repsAllow(next, slot) ? next : null;
  }
  return null;
}

/** «Важчий варіант» після двох успіхів поспіль або «повернення» після двох невдач у ньому; слот із меншою position. */
export function ladderOffer(input: CardInput, accepted: readonly AcceptedHarder[]): Offer | null {
  if (input.level === "off") return null;
  for (const { slot, ex } of doneSlots(input, input.day.slots)) {
    const put = accepted.filter((a) => a.slotId === slot.id && a.to === ex.id).at(-1);
    if (put && !offeredBefore(input, "easier", slot)) {
      const since = counted(input.sessions.byExercise.get(ex.id)).filter((s) => s.startedAt > put.decidedAt);
      const failed = since.slice(-2).filter((s) => analyzeSession(s, slot)!.failure).length === 2;
      const back = input.catalog.get(put.from);
      if (failed && back && !input.hurt?.has(back.id) && !inProgram(input.program).has(back.id) && fitsProfile(back, input.profile))
        return { kind: "easier", slotId: slot.id, from: ex.id, to: back.id, why: { code: "easier", repMin: slot.repMin } };
    }
    if (offeredBefore(input, "harder", slot)) continue;
    if (!atCeiling(input, ex, slot)) continue;
    const next = harderThan(input, ex, slot);
    if (!next || input.hurt?.has(next.id) || !keepsReferences(input.day, input.catalog, slot.id, next.id)) continue;
    return { kind: "harder", slotId: slot.id, from: ex.id, to: next.id, why: { code: "ceiling", sets: slot.sets, repMax: slot.repMax } };
  }
  return null;
}

/** Снаряди, де вага росте далеко: опору на них міняємо на гантелі, лише коли всі такі вже пробували. */
const LOADABLE = new Set(["barbell", "machine", "cable"]);

/** Заміна опори після застою: один варіант того самого пулу, лише багатосуглобовий. */
export function swapOffer(input: CardInput): Offer | null {
  if (input.level === "off") return null;
  const seen = lastSeen(input.history);
  for (const { slot, ex } of doneSlots(input, referenceSlots(input.day, input.catalog))) {
    if (offeredBefore(input, "swap", slot)) continue;
    const since = Math.max(0, ...(input.placed ?? []).filter((p) => p.slotId === slot.id && p.to === ex.id).map((p) => p.at));
    const reason = stallReason(input.sessions, ex, slot, since);
    if (!reason) continue;
    const list = candidates(slot, [ex.pool], input, new Set()).filter((e) => e.kind === "compound");
    const ranked = rankPool(list, ex.kind, seen);
    const best = (LOADABLE.has(ex.equipment) ? ranked.find((e) => LOADABLE.has(e.equipment) && !seen.has(e.id)) : undefined) ?? ranked[0];
    if (!best) continue;
    const weightKg = analyzeSession(counted(input.sessions.byExercise.get(ex.id)).at(-1)!, slot)!.weightKg;
    return { kind: "swap", slotId: slot.id, from: ex.id, to: best.id, why: { code: "stall", kind: reason, weightKg } };
  }
  return null;
}

// --- Оновлення блоку (§6) ---

const BLOCK_WEEKS = 4;
const BLOCK_MAX_SWAPS = 4;
const BLOCK_GROWTH_LINES = 3;

/** Блок — 4 тижні тренувань (за анкетою), рахуємо `done` цієї програми після `since`, а не календар. */
export function blockDue(doneStarts: readonly number[], since: number, daysPerWeek: number | null | undefined): boolean {
  return doneStarts.filter((t) => t > since).length >= BLOCK_WEEKS * (daysPerWeek ?? DEFAULTS.daysPerWeek);
}

export interface BlockInput extends PickContext {
  level: Novelty;
  history: readonly WorkoutRecord[];
}

/**
 * Два варіанти заміни допоміжних: спершу дні, яких найдовше не міняли (межа в чотири заміни інакше завжди діставалась би
 * першим дням), у кожному дні — вправи, що найдовше без змін. «Б» не бере вправ з «А». Порожній `a` —
 * пропонувати нічого; порожній `b` — показуємо лише «А».
 */
export function blockVariants(input: BlockInput): { a: Swap[]; b: Swap[] } {
  if (input.level === "off") return { a: [], b: [] };
  const perDay = input.level === "some" ? 1 : 2;
  const seen = lastSeen(input.history);
  const times = new Map<number, number>();
  for (const w of input.history)
    for (const id of new Set(w.slots.flatMap((s) => s.rows.filter((r) => !r.skipped).map((r) => r.exerciseId)))) times.set(id, (times.get(id) ?? 0) + 1);

  const anchored = referenceExercises(input.program, input.catalog);
  const done = (s: ProgramSlot): number => times.get(s.exerciseId) ?? 0;
  const days = input.program
    .map((day) => {
      const queue = supportSlots(day, input.catalog)
        .filter((s) => !anchored.has(s.exerciseId))
        .sort((a, b) => done(b) - done(a) || a.position - b.position);
      // Щойно замінену вправу робили найменше: за нею видно, чи чіпали день у минулому блоці.
      return { day, queue, untouched: queue.length ? done(queue.at(-1)!) : 0 };
    })
    .sort((a, b) => b.untouched - a.untouched);
  const pass = (excluded: Iterable<number>): Swap[] => {
    const taken = new Set(excluded);
    const out: Swap[] = [];
    for (const { day, queue } of days) {
      let inDay = 0;
      for (const slot of queue) {
        if (inDay === perDay || out.length === BLOCK_MAX_SWAPS) break;
        const usual = input.catalog.get(slot.exerciseId);
        if (!usual) continue;
        // Лише пул слота: програма не має лишитись без пресу через руки.
        const list = candidates(slot, [usual.pool], input, taken).filter((e) => keepsReferences(day, input.catalog, slot.id, e.id));
        const best = rankPool(list, usual.kind, seen)[0];
        if (!best) continue;
        out.push({ slotId: slot.id, from: usual.id, to: best.id });
        taken.add(best.id);
        inDay++;
      }
    }
    return out;
  };
  const a = pass([]);
  return { a, b: pass(a.map((s) => s.to)) };
}

export interface Growth {
  exerciseId: number;
  /** Вага, кг; для ваги тіла — повтори. */
  first: number;
  last: number;
}

/** Що виросло за блок: до трьох вправ програми з найбільшим відносним приростом «перша → остання сесія». */
export function blockGrowth(program: Program, catalog: Catalog, byExercise: Sessions["byExercise"], since: number): Growth[] {
  const rows: Growth[] = [];
  const slots = new Map(program.flatMap((d) => d.slots).map((s) => [s.exerciseId, s]));
  for (const [exerciseId, slot] of slots) {
    const sessions = counted(byExercise.get(exerciseId)).filter((s) => s.startedAt > since);
    if (sessions.length < 2) continue;
    const bodyweight = catalog.get(exerciseId)?.equipment === "bodyweight";
    const [first, last] = [sessions[0]!, sessions.at(-1)!].map((s) => {
      const a = analyzeSession(s, slot)!;
      return bodyweight ? a.maxReps : a.weightKg;
    }) as [number, number];
    if (last > first) rows.push({ exerciseId, first, last });
  }
  const gain = (g: Growth): number => (g.last - g.first) / g.first;
  return rows.sort((a, b) => gain(b) - gain(a) || a.exerciseId - b.exerciseId).slice(0, BLOCK_GROWTH_LINES);
}

// --- Підходи за прогресом (§8) ---

const WARMUP_MIN = 10;
const SET_SEC = 40;
/** Одна сторона, потім друга. */
const UNILATERAL_SET_SEC = 80;
const SLOT_SEC = 30;
const DEFAULT_SESSION_MIN = 60;
/** На стільки хвилин день може перевищити ліміт людини чи власну початкову тривалість. */
const DAY_SLACK_MIN = 5;
const MIN_SETS = 2;
const MAX_SETS = { novice: 4, mid: 4, adv: 5 } as const;
const HARD = 5;
const EASY_MAX = 3;

type Timed = { sets: number; kind?: ExerciseKind | null; unilateral?: boolean };
const minutesOf = (slots: readonly Timed[]): number => {
  const seconds = slots.reduce((total, s) => {
    if (s.sets === 0) return total; // слот прибрано на сьогодні
    const rest = s.kind === "compound" ? REST_COMPOUND_SEC : REST_ACCESSORY_SEC;
    return total + s.sets * (rest + (s.unilateral ? UNILATERAL_SET_SEC : SET_SEC)) + SLOT_SEC;
  }, 0);
  return Math.ceil((WARMUP_MIN * 60 + seconds) / 60);
};

/** Тривалість дня за програмою, хв: розминка, підходи з відпочинком, переходи між слотами. */
export const dayMinutes = (slots: readonly Pick<ProgramSlot, "exerciseId" | "sets">[], catalog: Catalog): number =>
  minutesOf(slots.map((s) => ({ sets: s.sets, kind: catalog.get(s.exerciseId)?.kind, unilateral: catalog.get(s.exerciseId)?.unilateral })));

// --- «Коротше» (phase-7-workout.md, розділ 3) ---

export interface ShortSlot {
  /** program_exercises.id */
  id: number;
  /** Підходів за програмою. */
  planSets: number;
  kind?: ExerciseKind | null;
  unilateral?: boolean;
  /** Низ тіла: другу вправу беремо з іншої половини. */
  lower?: boolean;
}

/**
 * Скільки підходів лишити кожному слоту дня (за порядком), щоб уміститись у `SHORT_WORKOUT_MIN`; 0 — сьогодні без нього.
 * Спершу дві головні по два підходи — перша базова дня й перша базова іншої половини тіла (немає такої — друга базова):
 * хто завжди тренується коротко, інакше не робив би, скажімо, спини ніколи; далі їм же — до повних, починаючи з тієї, яку минулого разу скоротили
 * (`wasCut`): так обидві по черзі мають повну сесію. Лишився час — решта слотів, які вміщаються.
 */
export function shortPlan(slots: readonly ShortSlot[], wasCut: ReadonlySet<number>): Map<number, number> {
  const sets = new Map(slots.map((s) => [s.id, 0]));
  const give = (s: ShortSlot, n: number): boolean => {
    const before = sets.get(s.id)!;
    if (n <= before || n > s.planSets) return false;
    sets.set(s.id, n);
    if (minutesOf(slots.map((x) => ({ ...x, sets: sets.get(x.id)! }))) <= SHORT_WORKOUT_MIN) return true;
    sets.set(s.id, before);
    return false;
  };
  const compound = slots.filter((s) => s.kind === "compound");
  const [first] = compound;
  const second = compound.find((s) => s.lower !== first!.lower) ?? compound[1];
  const pair = [first, second].filter((s) => s !== undefined);
  const main = [...pair, ...slots.filter((s) => !pair.includes(s))].slice(0, 2);
  const start = (s: ShortSlot): number => Math.min(s.planSets, MIN_SETS);
  for (const s of main) sets.set(s.id, start(s));
  const order = [...main].sort((a, b) => Number(wasCut.has(b.id)) - Number(wasCut.has(a.id)));
  while (order.map((s) => give(s, sets.get(s.id)! + 1)).includes(true));
  for (const s of slots) if (!main.includes(s)) give(s, start(s));
  return sets;
}

/** Чи вміститься +1 підхід: не довше за ліміт людини чи початкову тривалість дня (опори — з підходами плану) плюс 5 хв. */
function fitsTime(input: Pick<CardInput, "day" | "catalog" | "profile">, slot: ProgramSlot): boolean {
  const { day, catalog, profile } = input;
  const reference = new Set(referenceSlots(day, catalog).map((s) => s.id));
  const initial = day.slots.map((s) =>
    reference.has(s.id)
      ? { ...s, sets: Math.min(s.sets, planSets(profile.goal, profile.level ?? DEFAULTS.level, catalog.get(s.exerciseId)!.kind)) }
      : s,
  );
  const limit = Math.max(profile.sessionMin ?? DEFAULT_SESSION_MIN, dayMinutes(initial, catalog)) + DAY_SLACK_MIN;
  return dayMinutes(day.slots.map((s) => (s.id === slot.id ? { ...s, sets: s.sets + 1 } : s)), catalog) <= limit;
}

/** Чи є в програмі опора, якій ще можна додати підхід: ні — пропозиція рівня цього не обіцяє. */
export function canAddSets(program: Program, catalog: Catalog, profile: PlanProfile): boolean {
  const max = MAX_SETS[profile.level ?? DEFAULTS.level];
  return program.some((day) => referenceSlots(day, catalog).some((s) => s.sets < max && fitsTime({ day, catalog, profile }, s)));
}

export interface SetsInput extends Pick<CardInput, "level" | "day" | "catalog" | "profile" | "justDone" | "sessions"> {
  /**
   * `done`-тренування людини від старшого до новішого, останнє — щойно оцінене. Потрібна вся серія п'ятірок: правило −1
   * дивиться на її парність, і обрізаний список переплутав би другу з третьою.
   */
  recent: readonly { effort: number | null; shortened: boolean }[];
}

export interface SetsChange {
  slotId: number;
  from: number;
  to: number;
}

/** Максимум одна зміна за тренування: спершу −1 (кожна друга «важко» поспіль), інакше +1 опорі, що росте легко. */
export function setsChange(input: SetsInput): SetsChange | null {
  if (input.level === "off") return null;
  const reference = referenceSlots(input.day, input.catalog);

  // Скорочене тренування не рахується; якщо скорочене — щойно оцінене, пара «важко» вже спрацювала раніше.
  if (input.recent.at(-1)?.shortened === false) {
    const rated = input.recent.filter((w) => !w.shortened);
    let hard = 0;
    while (hard < rated.length && rated[rated.length - 1 - hard]!.effort === HARD) hard++;
    if (hard >= 2 && hard % 2 === 0) {
      const slot = [...reference].sort((a, b) => b.sets - a.sets || b.position - a.position)[0];
      return slot && slot.sets > MIN_SETS ? { slotId: slot.id, from: slot.sets, to: slot.sets - 1 } : null;
    }
  }

  const max = MAX_SETS[input.profile.level ?? DEFAULTS.level];
  const ready = reference
    .filter((slot) => {
      const ex = input.catalog.get(slot.exerciseId);
      if (!ex || !input.justDone.has(ex.id) || slot.sets + 1 > max) return false;
      // Лише сесії цього слота: опора може стояти у двох днях із різною кількістю підходів, і трьох однакових поспіль
      // інакше не було б ніколи. Усі три — вже з поточною кількістю: після +1 чи −1 потрібні три нові.
      const three = window(input.sessions, ex, slot, { n: 3, keep: (s) => s.slotId === slot.id });
      return (
        three !== null &&
        three.every(({ s, a }) => s.plannedSets === slot.sets && a.performed === s.plannedSets && s.effort !== null && s.effort <= EASY_MAX) &&
        three.every((x, i) => i === 0 || grew(three[i - 1]!.a, x.a)) &&
        fitsTime(input, slot)
      );
    })
    .sort((a, b) => a.sets - b.sets || a.position - b.position)[0];
  return ready ? { slotId: ready.id, from: ready.sets, to: ready.sets + 1 } : null;
}

// --- Виклик дня (phase-7-challenge.md) ---

export interface Challenge {
  code: "pushup" | "plank" | "wallsit" | "squat60" | "bridge60" | "calf";
  unit: "reps" | "sec";
  grid: readonly number[];
  step: number;
  stress: readonly Limit[];
}

export const CHALLENGES: readonly Challenge[] = [
  { code: "pushup", unit: "reps", grid: [5, 10, 15, 20, 25], step: 2, stress: ["wrist", "shoulder"] },
  { code: "plank", unit: "sec", grid: [20, 30, 45, 60, 90], step: 10, stress: ["shoulder", "back"] },
  { code: "wallsit", unit: "sec", grid: [20, 30, 45, 60, 90], step: 10, stress: ["knee"] },
  { code: "squat60", unit: "reps", grid: [15, 20, 25, 30, 35], step: 3, stress: ["knee"] },
  { code: "bridge60", unit: "reps", grid: [15, 20, 25, 30, 35], step: 3, stress: [] },
  { code: "calf", unit: "reps", grid: [15, 20, 25, 30, 40], step: 5, stress: [] },
];
/** Межа стовпця `challenges.value`. */
const CHALLENGE_MAX = 600;
const CHALLENGE_EVERY = { some: 3, more: 2 } as const;
const CHALLENGE_EFFORT_MAX = 4;

export interface ChallengeInput {
  level: Novelty;
  /** Номер щойно закінченого `done`-тренування програми. */
  doneNumber: number;
  effort: number | null;
}

export function challengeDue(c: ChallengeInput): boolean {
  if (c.level === "off" || c.effort === null || c.effort > CHALLENGE_EFFORT_MAX) return false;
  return c.doneNumber % CHALLENGE_EVERY[c.level] === 0;
}

/** Без протипоказаних: спершу ще не пропонований, далі найдавніший, за рівності — порядок таблиці. */
export function pickChallenge(limits: readonly Limit[] | null | undefined, offered: readonly { code: string; at: number }[]): Challenge | null {
  const at = new Map<string, number>();
  for (const o of offered) at.set(o.code, Math.max(o.at, at.get(o.code) ?? 0));
  const allowed = CHALLENGES.filter((c) => !c.stress.some((s) => (limits ?? []).includes(s)));
  return [...allowed].sort((a, b) => (at.get(a.code) ?? -1) - (at.get(b.code) ?? -1))[0] ?? null;
}

/** П'ять чисел на кнопки: без рекорду — перша сітка, з рекордом — довкола нього. */
export function challengeOptions(c: Challenge, record: number | null): number[] {
  if (record === null) return [...c.grid];
  return [-2, -1, 0, 1, 2].map((k) => record + k * c.step).filter((v) => v >= 1 && v <= CHALLENGE_MAX);
}
