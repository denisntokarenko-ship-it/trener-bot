// «Болить» (docs/spec/phase-8-pain.md): що мʼякше й наскільки легше. Чисті функції без I/O.
import { PAIN_LIGHTER_PCT, PAIN_QUIET_MS, PAIN_REST_MS, PAIN_TTL_MS } from "../config";
import { analyzeSession, nextPrescription, type ProgressionExercise, type ProgressionSession, type ProgressionSlot } from "./progression";
import { LIMITS, type Limit } from "./plan";
import { ease } from "./return-break";
import { localDate } from "./time";

/** Позначка сьогоднішнього тренування; `setsDone` - скільки підходів вправи вже було записано. */
export interface PainEvent {
  exerciseId: number;
  level: "mild" | "sharp";
  setsDone: number;
  /** Вага, на яку погодились після болю; null - вагу не полегшували. */
  lighterKg: number | null;
}

/** `stress` вправи; null - у каталозі невідомо. */
export type Stress = readonly Limit[] | null;

/** Мʼякша - навантажує лише частину того самого й нічого нового. Невідоме навантаження мʼякшим не вважаємо. */
export const isSofter = (candidate: Stress, current: Stress): boolean =>
  candidate !== null && current !== null && candidate.length < current.length && candidate.every((s) => current.includes(s));

/** Легша вага за кроком вправи; легше нікуди (найменша вага, вага тіла) - null. */
export function lighterKg(kg: number, ex: ProgressionExercise): number | null {
  const l = ease({ weightKg: kg, targetReps: 1 }, PAIN_LIGHTER_PCT, ex, { repMin: 1, repMax: 1 }).weightKg;
  return l < kg ? l : null;
}

/** Що ще навантажує вправа з того, що сьогодні вже боліло. */
export const sharedStress = (current: Stress, hurt: readonly Stress[]): Limit[] => (current ?? []).filter((s) => hurt.some((h) => h?.includes(s)));

type Level = { weightKg: number; targetReps: number };
export type PainLevel = PainEvent["level"];

/** Позначка на вже закінченому тренуванні: коли воно почалось і наскільки боліло. */
export interface PainMark {
  at: number;
  level: PainLevel;
}

/** Що біль додає до сесії вправи в історії. */
export interface PainHistory {
  /** Спокійна сесія на шляху до повної ваги після болю (після 🛑 таких дві): що їй призначили. */
  afterPain?: Level;
  /** Спокійної сесії ще не було: це перша з болем, тримаємо її вагу. */
  painOnly?: true;
}

/** Незакрита подія (правило 1): біль, новіший за останню спокійну сесію. Різкий переважує; немає - null. */
export function unclosedPain(marks: readonly PainMark[], lastCalmAt: number | null): PainLevel | null {
  const open = marks.filter((m) => lastCalmAt === null || m.at > lastCalmAt);
  if (open.length === 0) return null;
  return open.some((m) => m.level === "sharp") ? "sharp" : "mild";
}

/**
 * Скільки спокійних тренувань вправи лишається до повної ваги (правило 12): після 🛑 - два, після дискомфорту - одне; біль посеред
 * повернення після 🛑 починає відлік знову. `before` - скільки лишалось перед кожним спокійним, `now` - після останнього.
 */
export function calmLeft(calmAt: readonly number[], marks: readonly PainMark[]): { before: number[]; now: number } {
  let left = 0;
  let prev = -Infinity;
  const until = (at: number): void => {
    const hurt = marks.filter((m) => m.at > prev && m.at < at);
    if (hurt.length > 0) left = left > 0 || hurt.some((m) => m.level === "sharp") ? 2 : 1;
    prev = at;
  };
  const before = calmAt.map((at) => {
    until(at);
    const n = left;
    left = Math.max(0, left - 1);
    return n;
  });
  until(Infinity);
  return { before, now: left };
}

/** Позначка з усім, від чого залежить стриманість бота; `open` - незакрита (правило 1). */
export interface PainRow extends PainMark {
  exerciseId: number;
  workoutId: number;
  /** Коли натиснуто; `at` - початок того тренування. */
  createdAt: number;
  open: boolean;
  stress: Stress;
}

/** Чого бот сам не робить через біль (рев'ю R-8, В2-В3). */
export interface PainGuard {
  /** 🛑 незакрита або свіжа: ні +1 підходу, ні виклику, ні карток новизни, ні свіжих вправ. */
  quiet: boolean;
  /** Вправи з незакритою позначкою: їхній слот свіжою не міняємо. */
  open: ReadonlySet<number>;
  /** Що навантажують вправи з незакритою позначкою: туди ні виклику, ні свіжої. Навантаження невідоме - усі зони. */
  zones: readonly Limit[];
}

/** Позначок не прочитали - поводимось, ніби 🛑 була щойно. */
export const PAIN_HOLD: PainGuard = { quiet: true, open: new Set(), zones: LIMITS };

export function painGuard(rows: readonly PainRow[], now: number): PainGuard {
  const open = rows.filter((r) => r.open);
  return {
    quiet: rows.some((r) => r.level === "sharp" && (r.open || r.createdAt >= now - PAIN_QUIET_MS)),
    open: new Set(open.map((r) => r.exerciseId)),
    zones: LIMITS.filter((l) => open.some((r) => r.stress === null || r.stress.includes(l))),
  };
}

/**
 * 🛑, через яку замість картки бот радить лікаря (правило 11): за 60 днів, незакрита - хай яка зона - або на ту саму зону `zones`,
 * якої стосується картка. Навантаження невідоме (вправи чи картки) - вважаємо, що зона та сама; `exerciseId` - вправа, яку картка
 * міняє: її власна 🛑 теж рахується, навіть без навантаження в каталозі. Кілька - найсвіжіша; немає - null.
 */
export function blockingStop(rows: readonly PainRow[], zones: Stress, now: number, exerciseId?: number): PainRow | null {
  const same = (r: PainRow): boolean => r.exerciseId === exerciseId || r.stress === null || zones === null || r.stress.some((s) => zones.includes(s));
  const stops = rows.filter((r) => r.level === "sharp" && r.createdAt >= now - PAIN_TTL_MS && (r.open || same(r)));
  return stops.sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
}

/**
 * Історія без перевірних сесій (P8.2.16). Перевірна - спокійна після болю (`afterPain`), де взято не менше за призначене й менше за те,
 * що було б без болю: вона лише показала, що вже не болить, і до ваги повертаємось. Взято менше, як завжди або з провалом
 * повторів - звичайна сесія.
 */
export function dropVerifying<S extends ProgressionSession & PainHistory>(sessions: readonly S[], ex: ProgressionExercise, slot: ProgressionSlot): S[] {
  const kept: S[] = [];
  for (const s of sessions) {
    const asked = s.afterPain;
    const took = asked && kept.length > 0 ? analyzeSession(s, slot) : null;
    if (asked && took && !took.failure) {
      const usual = nextPrescription(kept, ex, slot);
      // Легшали вагою - порівнюємо вагу; вагою не вийшло (власна вага, найменша гантель) - повтори.
      const verifying =
        asked.weightKg < usual.weightKg
          ? took.weightKg >= asked.weightKg && took.weightKg < usual.weightKg
          : took.weightKg === usual.weightKg && took.maxReps >= asked.targetReps && took.maxReps < usual.targetReps;
      if (verifying) continue;
    }
    kept.push(s);
  }
  return kept;
}

/** Легше за рівень `b`: менша вага або та сама вага й менше повторів. */
export const isBelow = (a: Level, b: Level): boolean => a.weightKg < b.weightKg || (a.weightKg === b.weightKg && a.targetReps < b.targetReps);

/**
 * Вправи, що боліли вже у двох різних тренуваннях і болять досі: є позначка, новіша за `since` (початок попереднього готового
 * тренування). Найсвіжіші перші; дві позначки одного тренування - один раз.
 */
export function repeatedlyHurt(marks: readonly { exerciseId: number; workoutId: number; at: number }[], since: number): number[] {
  const byExercise = new Map<number, { workouts: Set<number>; last: number }>();
  for (const m of marks) {
    const x = byExercise.get(m.exerciseId) ?? { workouts: new Set<number>(), last: 0 };
    x.workouts.add(m.workoutId);
    x.last = Math.max(x.last, m.at);
    byExercise.set(m.exerciseId, x);
  }
  return [...byExercise].filter(([, x]) => x.workouts.size >= 2 && x.last > since).sort((a, b) => b[1].last - a[1].last || a[0] - b[0]).map(([id]) => id);
}

/** Картка обмеження (P4): прапорець, який мають дві вправи з позначкою. */
export interface Restriction {
  flag: Limit;
  /** Дві найсвіжіші. */
  ids: [number, number];
}

/**
 * Прапорець поза обмеженнями людини, спільний двом різним вправам, що боліли; хоч одна позначка з них новіша за `since`
 * (правило 4). Невідоме навантаження не рахуємо. Кілька прапорців - де більше вправ, далі свіжіший.
 */
export function restrictionFrom(
  marks: readonly { exerciseId: number; at: number }[],
  since: number,
  stress: ReadonlyMap<number, Stress>,
  limits: readonly Limit[],
): Restriction | null {
  const found = LIMITS.filter((flag) => !limits.includes(flag)).flatMap((flag) => {
    const own = marks.filter((m) => stress.get(m.exerciseId)?.includes(flag)).sort((a, b) => b.at - a.at || a.exerciseId - b.exerciseId);
    const hurt = [...new Set(own.map((m) => m.exerciseId))];
    const [a, b] = hurt;
    if (a === undefined || b === undefined || own[0]!.at <= since) return [];
    return [{ card: { flag, ids: [a, b] as [number, number] }, size: hurt.length, last: own[0]!.at }];
  });
  found.sort((x, y) => y.size - x.size || y.last - x.last);
  return found[0]?.card ?? null;
}

/** Борг [Z]: вправи програми, що навантажують обмеження людини. Прапорці - у чинному порядку, назви без повторів; немає - null. */
export function limitConflicts(slots: readonly { name: string; stress: readonly Limit[] }[], limits: readonly Limit[]): { flags: Limit[]; names: string[] } | null {
  const bad = slots.filter((s) => s.stress.some((x) => limits.includes(x)));
  if (bad.length === 0) return null;
  return { flags: LIMITS.filter((l) => limits.includes(l) && bad.some((s) => s.stress.includes(l))), names: [...new Set(bad.map((s) => s.name))] };
}

/** Після 🛑 ще рано тренуватись: та сама локальна доба або минуло менше `PAIN_REST_MS` (🛑 о 23:55 діє й о 00:05). */
export const restingAfterStop = (lastAt: number | null, now: number, tz: string): boolean =>
  lastAt !== null && (localDate(lastAt, tz) === localDate(now, tz) || now - lastAt < PAIN_REST_MS);

/** 80 % від призначення «ніби болю не було». */
export const easedByPain = (usual: Level, ex: ProgressionExercise, slot: ProgressionSlot): Level => ease({ weightKg: usual.weightKg, targetReps: usual.targetReps }, PAIN_LIGHTER_PCT, ex, slot);
