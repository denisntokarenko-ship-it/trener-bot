// «Болить» (docs/spec/phase-8-pain.md): що мʼякше й наскільки легше. Чисті функції без I/O.
import { PAIN_LIGHTER_PCT } from "../config";
import type { Limit } from "./plan";
import type { ProgressionExercise } from "./progression";
import { ease } from "./return-break";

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
