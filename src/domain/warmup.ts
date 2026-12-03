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
