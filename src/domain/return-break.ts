// Повернення після перерви (docs/spec/return-after-break.md): легший старт замість ваг, які були до паузи.
// Чисті функції: без I/O і без Date.now. Без перерви результат — рівно `nextPrescription`.
import {
  analyzeSession,
  nextPrescription,
  type Prescription,
  type ProgressionExercise,
  type ProgressionSession,
  type ProgressionSlot,
  type StartWeight,
} from "./progression";
import { localDate } from "./time";

/** Перерва — від стількох календарних днів між тренуваннями людини. */
export const BREAK_MIN_DAYS = 10;
/** Сходинки ваги (відсотки) за довжиною перерви; 100 — вага, що була до неї. Перший рядок, чий `from` не більший за перерву. */
export const RETURN_STEPS: readonly { from: number; pct: readonly number[] }[] = [
  { from: 56, pct: [70, 80, 90, 100] },
  { from: 28, pct: [80, 90, 100] },
  { from: BREAK_MIN_DAYS, pct: [90, 100] },
];
/** Кожні стільки тренувань після повернення сходинка минає й для вправи, яку ще не робили: тіло вже втягнулось. */
const WORKOUTS_PER_STEP = 3;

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

export type ReturnPrescription = Prescription & {
  /** Призначення без знижки, коли воно легше через перерву; інакше null. */
  easedFrom: { weightKg: number; targetReps: number } | null;
};

const dayNo = (utcMs: number, tz: string): number => Date.parse(`${localDate(utcMs, tz)}T00:00:00Z`) / 86_400_000;

interface Break {
  /** Початок першого тренування після перерви — її ключ. */
  returnAt: number;
  steps: readonly number[];
  /** Завершених тренувань після повернення, до моменту `at`. */
  since: number;
}

/** Остання перерва перед моментом `at`; немає — null. */
export function findBreak(starts: readonly number[], at: number, tz: string): Break | null {
  const points = [...starts.filter((t) => t < at), at];
  for (let i = points.length - 1; i > 0; i--) {
    // Дешевий відсів: Intl рахуємо лише там, де між тренуваннями справді багато днів.
    if (points[i]! - points[i - 1]! < (BREAK_MIN_DAYS - 2) * 86_400_000) continue;
    const gap = dayNo(points[i]!, tz) - dayNo(points[i - 1]!, tz);
    const row = RETURN_STEPS.find((r) => gap >= r.from);
    if (row) return { returnAt: points[i]!, steps: row.pct, since: points.length - 1 - i };
  }
  return null;
}

/** Стан повернення для однієї вправи: які сходинки лишились. */
interface Ramp {
  returnAt: number;
  steps: readonly number[];
  /** Легких сесій вправи після повернення. */
  light: number;
  /** Найбільша вага легких сесій, кг: наступна сходинка не нижча за неї. */
  floorKg: number;
  over: boolean;
}

export function prescribeWithReturn(
  history: readonly DatedSession[],
  exercise: ProgressionExercise,
  slot: ProgressionSlot,
  start: StartWeight | null,
  ctx: TrainingContext,
): ReturnPrescription {
  /** Сесії, за якими рахується прогресія: без легких днів після перерви. */
  const kept: DatedSession[] = [];
  let ramp: Ramp | null = null;

  const enter = (at: number): { ramp: Ramp; done: number } | null => {
    const b = findBreak(ctx.starts, at, ctx.tz);
    if (!b) return null;
    if (!ramp || ramp.returnAt !== b.returnAt) {
      // Нова перерва посеред незакінченого повернення: лишається довший із двох шляхів.
      const left: readonly number[] = ramp && !ramp.over ? ramp.steps.slice(ramp.light) : [];
      ramp = { returnAt: b.returnAt, steps: left.length > b.steps.length ? left : b.steps, light: 0, floorKg: 0, over: false };
    }
    return { ramp, done: Math.max(ramp.light, Math.floor(b.since / WORKOUTS_PER_STEP)) };
  };

  /** Призначення сходинки; null — повернення скінчилось, діє звичайна прогресія. */
  const step = (at: number): ReturnPrescription | null => {
    const e = enter(at);
    if (!e || e.ramp.over || kept.length === 0) return null;
    const pct = e.ramp.steps[e.done];
    if (pct === undefined) return null;
    const last = analyzeSession(kept[kept.length - 1]!, slot);
    if (!last) return null;
    const next = nextPrescription(kept, exercise, slot);
    // Ціль повернення — вага до перерви, без підвищення; після двох невдач — уже знижена рушієм.
    const target = next.weightKg < last.weightKg ? { weightKg: next.weightKg, targetReps: next.targetReps } : { weightKg: last.weightKg, targetReps: Math.min(slot.repMax, Math.max(slot.repMin, last.maxReps)) };
    if (pct === 100) return { ...target, reason: "return", easedFrom: null };
    const stepG = Math.round(exercise.weightStepKg * 1000);
    const minG = Math.round(exercise.minWeightKg * 1000);
    const rawG = Math.floor((Math.round(target.weightKg * 1000) * pct) / 100);
    const eased = stepG === 0 ? target.weightKg : Math.max(minG, Math.floor(rawG / stepG) * stepG) / 1000;
    const weightKg = Math.min(target.weightKg, Math.max(eased, e.ramp.floorKg));
    // Вага тіла або вже мінімальна вага: легше — це менше повторів.
    const targetReps = weightKg < target.weightKg ? slot.repMin : Math.max(slot.repMin, Math.floor((target.targetReps * pct) / 100));
    const isEased = weightKg < target.weightKg || targetReps < target.targetReps;
    return { weightKg, targetReps, reason: "return", easedFrom: isEased ? target : null };
  };

  for (const s of history) {
    const p = step(s.startedAt);
    const a = analyzeSession(s, slot);
    const r = ramp as Ramp | null;
    if (p && a && r) {
      const from = p.easedFrom;
      const light = from !== null && !a.failure && (a.weightKg < from.weightKg || (p.weightKg === from.weightKg && a.weightKg === from.weightKg && a.maxReps < from.targetReps));
      if (light) {
        r.light += 1;
        r.floorKg = Math.max(r.floorKg, a.weightKg);
        continue; // легкий день: не успіх, не невдача й не крок
      }
      r.over = true; // повна вага або справжня невдача — далі звичайна прогресія
    }
    kept.push(s);
  }

  return step(ctx.at) ?? { ...nextPrescription(kept, exercise, slot, start), easedFrom: null };
}
