// Повернення після перерви (docs/spec/return-after-break.md): легший старт замість ваг, які були до паузи.
// Чисті функції: без I/O і без Date.now. Перерви немає — результат рівно `nextPrescription`.
// Кожен крок рахується від ФАКТИЧНО взятого після повернення, а не від того, що було призначено.
import {
  analyzeSession,
  nextPrescription,
  type Prescription,
  type ProgressionExercise,
  type ProgressionSession,
  type ProgressionSlot,
  type StartWeight,
} from "./progression";
import { localDayNo as dayNo } from "./time";

/** Перерва — від стількох календарних днів між тренуваннями людини. */
export const BREAK_MIN_DAYS = 10;
/**
 * Пауза — перерва, лише якщо вона в стільки разів довша за звичну: хто тренується раз на два тижні, у того це ритм. Звична — друга за
 * величиною з останніх пауз: одна довга відсутність ритмом не стає, і наступну після неї бот теж бачить.
 */
const RHYTHM_FACTOR = 1.5;
const RHYTHM_GAPS = 5;
/** Від 80 %: перерва 28-55 днів і повернення після 🛑 (`halfwayStep`). */
const FROM_80 = [80, 90, 100] as const;
/** Сходинки (відсотки) за довжиною перерви; 100 — рівень до неї. */
const RETURN_STEPS: readonly { from: number; pct: readonly number[] }[] = [
  { from: 180, pct: [50, 60, 70, 80, 90, 100] },
  { from: 56, pct: [70, 80, 90, 100] },
  { from: 28, pct: FROM_80 },
  { from: BREAK_MIN_DAYS, pct: [90, 100] },
];
/** Кожні стільки тренувань після повернення сходинка минає й для вправи, яку ще не робили: тіло вже втягнулось. */
const WORKOUTS_PER_STEP = 3;
/** Наступний крок — не більше такої частки рівня до перерви (але щонайменше один крок ваги). */
const MAX_JUMP = 0.2;
/** Округлення до кроку не робить сходинку легшою більш ніж на стільки. */
const ROUNDING_SLACK = 0.15;

export interface DatedSession extends ProgressionSession {
  startedAt: number;
}

export interface TrainingContext {
  /** Початки тренувань із роботою (done / abandoned), від старшого до новішого; можна з запасом. */
  starts: readonly number[];
  /** Момент, на який рахуємо: початок активного тренування або «зараз». */
  at: number;
  tz: string;
}

interface Level {
  weightKg: number;
  targetReps: number;
}

export type ReturnPrescription = Prescription & {
  /** Рівень до перерви, коли призначення легше за нього; інакше null. */
  easedFrom: Level | null;
};

const DAY_MS = 86_400_000;

export interface Break {
  /** Початок першого тренування після перерви. */
  returnAt: number;
  steps: readonly number[];
}

/** Остання перерва перед моментом `at`; немає — null. */
export function findBreak(starts: readonly number[], at: number, tz: string): Break | null {
  const points = [...starts.filter((t) => t < at), at];
  for (let i = points.length - 1; i > 0; i--) {
    // Дешевий відсів: Intl рахуємо лише там, де між тренуваннями справді багато днів.
    if (points[i]! - points[i - 1]! < (BREAK_MIN_DAYS - 2) * DAY_MS) continue;
    const gap = dayNo(points[i]!, tz) - dayNo(points[i - 1]!, tz);
    const row = RETURN_STEPS.find((r) => gap >= r.from);
    if (!row) continue;
    const recent: number[] = [];
    for (let j = i - 1; j > 0 && j >= i - RHYTHM_GAPS; j--) recent.push(dayNo(points[j]!, tz) - dayNo(points[j - 1]!, tz));
    const usual = recent.sort((x, y) => y - x)[1] ?? 0;
    if (gap > usual * RHYTHM_FACTOR) return { returnAt: points[i]!, steps: row.pct };
  }
  return null;
}

/** Сходинка `pct` від рівня `top`: легша вага, а де крок ваги завеликий (або її немає) — менше повторів. */
export function ease(top: Level, pct: number, ex: ProgressionExercise, slot: ProgressionSlot): Level {
  if (pct >= 100) return top;
  const byReps = { weightKg: top.weightKg, targetReps: Math.min(top.targetReps, Math.max(slot.repMin, Math.floor((top.targetReps * pct) / 100))) };
  if (ex.weightStepKg === 0) return byReps;
  const topG = Math.round(top.weightKg * 1000);
  const stepG = Math.round(ex.weightStepKg * 1000);
  let g = Math.floor((topG * pct) / 100 / stepG) * stepG;
  if (g < topG * (pct / 100 - ROUNDING_SLACK)) g += stepG;
  g = Math.max(g, Math.round(ex.minWeightKg * 1000));
  return g >= topG ? byReps : { weightKg: g / 1000, targetReps: slot.repMin };
}

/** Легше за рівень `b`: менша вага або та сама вага й менше повторів. */
const below = (a: Level, b: Level): boolean => a.weightKg < b.weightKg || (a.weightKg === b.weightKg && a.targetReps < b.targetReps);

/** Рівень `top` взято: за вагою, а де сходинки міряються повторами (`byReps`) — і за ними. */
const reached = (a: Level, top: Level, byReps: boolean): boolean => (byReps ? !below(a, top) : a.weightKg >= top.weightKg);

/** Наступний крок від фактично взятого: перша вища сходинка, але не більш як на `MAX_JUMP` рівня `top` (щонайменше один крок ваги). */
function stepUp(now: Level, top: Level, ladder: readonly Level[], ex: ProgressionExercise, slot: ProgressionSlot): Level {
  const step = ladder.find((l) => below(now, l)) ?? top;
  if (step.weightKg <= now.weightKg) return step;
  const jump = Math.max(ex.weightStepKg, top.weightKg * MAX_JUMP);
  const capped = ex.weightStepKg === 0 ? step.weightKg : Math.floor((now.weightKg + jump) / ex.weightStepKg + 1e-9) * ex.weightStepKg;
  return capped < step.weightKg ? { weightKg: capped, targetReps: slot.repMin } : step;
}

/**
 * Повернення після 🛑 (phase-8-pain.md, правило 12): узято `taken` на полегшеній вазі, повна - `top`. Проміжна - та сама сходинка, що й
 * після перерви; немає її (крок ваги завеликий) - ще раз узяте. null - `top` уже взято.
 */
export function halfwayStep(taken: Level, top: Level, ex: ProgressionExercise, slot: ProgressionSlot): Level | null {
  const ladder = FROM_80.map((pct) => ease(top, pct, ex, slot));
  const byReps = ladder[0]!.weightKg === top.weightKg;
  if (reached(taken, top, byReps)) return null;
  const step = stepUp(taken, top, ladder, ex, slot);
  return reached(step, top, byReps) ? { weightKg: taken.weightKg, targetReps: byReps ? Math.max(slot.repMin, taken.targetReps) : slot.repMin } : step;
}

interface Outcome {
  p: ReturnPrescription;
  /** Рівень, до якого людина ще повертається; null — повернення немає або закінчено. */
  top: Level | null;
}

function resolve(history: readonly DatedSession[], ex: ProgressionExercise, slot: ProgressionSlot, start: StartWeight | null, ctx: TrainingContext): Outcome {
  const usual = (h: readonly DatedSession[]): Outcome => ({ p: { ...nextPrescription(h, ex, slot, start), easedFrom: null }, top: null });

  const b = findBreak(ctx.starts, ctx.at, ctx.tz);
  if (!b) return usual(history);
  const before = history.filter((s) => s.startedAt < b.returnAt);
  const after = history.filter((s) => s.startedAt >= b.returnAt);
  const lastBefore = before.at(-1);
  const last = lastBefore && analyzeSession(lastBefore, slot);
  if (!lastBefore || !last) return usual(history);

  // Рівень до перерви — без підвищення; після двох невдач — уже знижений рушієм; незакінчене попереднє повернення тримає свій.
  const next = nextPrescription(before, ex, slot);
  const lastLevel: Level = { weightKg: last.weightKg, targetReps: Math.min(slot.repMax, Math.max(slot.repMin, last.maxReps)) };
  const unfinished = resolve(before, ex, slot, null, { ...ctx, at: lastBefore.startedAt + DAY_MS }).top;
  const top = unfinished ?? (next.weightKg < last.weightKg ? { weightKg: next.weightKg, targetReps: next.targetReps } : lastLevel);
  const ladder = b.steps.map((pct) => ease(top, pct, ex, slot));
  const give = (l: Level): Outcome => ({ p: { ...l, reason: "return", easedFrom: below(l, top) ? top : null }, top });

  // Повернення закінчує сесія на рівні до перерви або справжня невдача: далі звичайна прогресія від неї.
  const byReps = ladder[0]!.weightKg === top.weightKg;
  const levels = after.map((s) => analyzeSession(s, slot)).filter((a) => a !== null);
  const end = levels.findIndex((a) => a.failure || reached({ weightKg: a.weightKg, targetReps: a.maxReps }, top, byReps));
  if (end >= 0) return usual([...before, ...after.slice(end)]);
  // Три сесії поспіль на нижчій вазі без росту — це новий рівень людини, не підштовхуємо.
  const [x, y, z] = levels.slice(-3);
  if (x && y && z && z.weightKg < top.weightKg && y.weightKg <= x.weightKg && z.weightKg <= y.weightKg) return usual(after);

  // Обірване й почате того ж дня тренування лишається на тій самій сходинці; завершене — вже рахується (/prohrama, ШІ).
  const today = dayNo(ctx.at, ctx.tz);
  const past = after.filter((s) => s.effort !== null || dayNo(s.startedAt, ctx.tz) !== today);
  if (past.length === 0) {
    const since = ctx.starts.filter((t) => t >= b.returnAt && t < ctx.at && dayNo(t, ctx.tz) !== today).length;
    const l = ladder[Math.min(ladder.length - 1, Math.floor(since / WORKOUTS_PER_STEP))]!;
    // Попереднє повернення не закінчено: після нової паузи — не більше за те, що людина справді брала.
    return give(unfinished && below(lastLevel, l) ? { weightKg: lastLevel.weightKg, targetReps: byReps ? lastLevel.targetReps : slot.repMin } : l);
  }

  const a = analyzeSession(past.at(-1)!, slot)!;
  return give(stepUp({ weightKg: a.weightKg, targetReps: a.maxReps }, top, ladder, ex, slot));
}

export function prescribeWithReturn(
  history: readonly DatedSession[],
  exercise: ProgressionExercise,
  slot: ProgressionSlot,
  start: StartWeight | null,
  ctx: TrainingContext,
): ReturnPrescription {
  return resolve(history, exercise, slot, start, ctx).p;
}
