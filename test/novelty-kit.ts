// Спільне для тестів рушія новизни (7.2): каталог сиду, програми A/B і з анкети, побудова історії й сесій.
import { CATALOG, PROGRAM_DAYS } from "../scripts/seed-core";
import type { NoveltyExercise, Program, ProgramDayRef, Sessions, WorkoutRecord } from "../src/domain/novelty";
import { buildPlan, type PlanProfile } from "../src/domain/plan";
import type { DatedSession } from "../src/domain/return-break";

export const catalog: ReadonlyMap<number, NoveltyExercise> = new Map(
  CATALOG.map((e) => [e.id, { ...e, weightStepKg: e.stepKg, minWeightKg: e.minKg }]),
);
export const idOf = (slug: string): number => CATALOG.find((e) => e.slug === slug)!.id;
export const planCatalog = CATALOG.filter((e) => e.pattern !== null).map((e) => ({ ...e, pattern: e.pattern! }));

const LEVEL_NUMBER = { novice: 1, mid: 2, adv: 3 } as const;
/** Кому що можна — написано тут наново (phase-7.md, §3): тест не може перевіряти `fitsProfile` нею самою. */
export function allowed(ex: NoveltyExercise | (typeof CATALOG)[number], p: PlanProfile): boolean {
  if (p.place === "home" && ex.place !== "both") return false;
  if (ex.minLevel > LEVEL_NUMBER[p.level ?? "novice"]) return false;
  if (ex.stress.some((s) => (p.limits ?? []).includes(s))) return false;
  return !(p.goal === "health" && ex.equipment === "barbell");
}

export const DAY = 86_400_000;
export const T0 = Date.UTC(2027, 0, 4, 12);
export const TZ = "Europe/Kyiv";

/** Програма з анкети (buildPlan) з id слотів підряд; порожній план — null. */
export function programOf(profile: PlanProfile, variant = 0): Program | null {
  const r = buildPlan(profile, planCatalog, variant);
  if (!r.ok) return null;
  let id = 1;
  return r.plan.days.map((d, i) => ({ id: i + 1, slots: d.slots.map((s, p) => ({ ...s, id: id++, position: p + 1 })) }));
}

/** Програма A/B з decisions.md: слоти дня A — 1-5, дня B — 6-10. */
export const AB: Program = PROGRAM_DAYS.map((d, i) => ({
  id: i + 1,
  slots: d.slots.map((s, p) => ({ id: i * 5 + p + 1, position: p + 1, exerciseId: idOf(s.slug), sets: s.sets, repMin: s.repMin, repMax: s.repMax })),
}));

export const day = (slots: Array<[exerciseId: number, sets: number, repMin?: number, repMax?: number]>): ProgramDayRef => ({
  id: 1,
  slots: slots.map(([exerciseId, sets, repMin = 8, repMax = 12], i) => ({ id: i + 1, position: i + 1, exerciseId, sets, repMin, repMax })),
});

/** Тренування дня: кожен слот зроблено вправою зі свіжого вибору або звичною; `skip` — слоти, пропущені ⏭. */
export function workout(d: ProgramDayRef, at: number, picks: readonly { slotId: number; exerciseId: number }[] = [], skip: readonly number[] = []): WorkoutRecord {
  return {
    startedAt: at,
    slots: d.slots.map((s) => {
      const fresh = picks.find((p) => p.slotId === s.id)?.exerciseId ?? null;
      return { slotId: s.id, fresh, rows: [{ exerciseId: fresh ?? s.exerciseId, skipped: skip.includes(s.id) }] };
    }),
  };
}

/** Сесія: вага, повтори підходів; `planned` — sets слота (типово стільки ж, скільки підходів), `null` у повторах — пропуск. */
export function session(n: number, weightKg: number, reps: Array<number | null>, opts: { planned?: number; effort?: number | null } = {}): DatedSession {
  return {
    startedAt: T0 + n * 3 * DAY,
    plannedSets: opts.planned ?? reps.length,
    effort: opts.effort === undefined ? 3 : opts.effort,
    sets: reps.map((r, i) => ({ setNo: i + 1, weightKg: r === null ? null : weightKg, reps: r, skipped: r === null })),
  };
}

/** Сесії вправ і ритм людини; `at` — старт щойно закінченого тренування (останньої сесії). */
export function sessionsOf(byExercise: Array<[number, DatedSession[]]>, extraStarts: number[] = []): Sessions {
  const starts = [...new Set([...byExercise.flatMap(([, s]) => s.map((x) => x.startedAt)), ...extraStarts])].sort((a, b) => a - b);
  return { byExercise: new Map(byExercise), starts, at: starts.at(-1) ?? T0, tz: TZ };
}
