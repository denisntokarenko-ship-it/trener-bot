// Цільовий пульс кардіо-розминки (phase-1-flow.md, «Розминка»). Чисті функції: без I/O і Date.now.

/** Зона 1: 50–60 % від максимуму (максимум = 220 − вік). */
export const ZONE_LOW = 0.5;
export const ZONE_HIGH = 0.6;
/** Загальний орієнтир, коли віку немає. */
export const GENERIC_PULSE = { min: 100, max: 120 } as const;

export type WarmupPulse = { min: number; max: number; byAge: boolean };

/**
 * Вік у повних роках за роком народження: `localYear − birthYear`, де `localYear` — рік локальної дати
 * (з `users.tz`). В анкеті лише рік (без місяця й дня), тож «до/після дня народження» не розрізняється.
 * Немає року або вік не додатний → `null`.
 */
export function ageFromBirthYear(birthYear: number | null | undefined, localYear: number): number | null {
  if (birthYear == null) return null;
  const age = localYear - birthYear;
  return age > 0 ? age : null;
}

/** Діапазон пульсу: обидві межі `Math.round` від 50 % і 60 % × (220 − вік); без віку — 100–120. */
export function warmupPulse(age: number | null): WarmupPulse {
  if (age == null) return { ...GENERIC_PULSE, byAge: false };
  const max = 220 - age;
  return { min: Math.round(max * ZONE_LOW), max: Math.round(max * ZONE_HIGH), byAge: true };
}

// Розігрів перед важкою вправою (docs/spec/phase-8-warmup.md): лише підказка, нічого не записується.

/** Сходинки: частка ваги на екрані й повтори. */
const RAMP = [{ share: 0.5, reps: 8 }, { share: 0.75, reps: 4 }] as const;
/** Найлегша сходинка мусить бути легша за робочу хоч на стільки кроків ваги: інакше вага й так легка. */
const RAMP_MIN_STEPS = 2;

export interface RampSet {
  weightKg: number;
  reps: number;
}

/** Група м'язів, яку вправа «розігріває» на решту тренування: лише базова; інакше null. */
export const heavyGroup = (e: { kind?: string | null; muscleGroup: string }): string | null => (e.kind === "compound" ? e.muscleGroup : null);

/**
 * Сходинки до ваги `weightKg`: вниз до кроку, не нижче мінімуму, легші за робочу й зростають. Порожньо — не базова,
 * вага тіла або вага легка. Рахунок у грамах, щоб 2,5 не стало 2,4999.
 */
export function rampSets(weightKg: number, e: { kind?: string | null; equipment: string; weightStepKg: number; minWeightKg: number }): RampSet[] {
  if (e.kind !== "compound" || e.equipment === "bodyweight" || e.weightStepKg <= 0) return [];
  const [weight, step, min] = [weightKg, e.weightStepKg, e.minWeightKg].map((kg) => Math.round(kg * 1000)) as [number, number, number];
  const out: { g: number; reps: number }[] = [];
  for (const { share, reps } of RAMP) {
    const g = Math.max(min, Math.floor((weight * share) / step) * step);
    if (g > (out.at(-1)?.g ?? 0)) out.push({ g, reps });
  }
  // Поріг заразом гарантує, що обидві сходинки легші за робочу: друга — 75 % від неї або той самий мінімум, уже відкинутий.
  if (!out[0] || weight - out[0].g < RAMP_MIN_STEPS * step) return [];
  return out.map(({ g, reps }) => ({ weightKg: g / 1000, reps }));
}
