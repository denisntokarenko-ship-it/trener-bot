// Позиція людини в тренуванні: спільна для потоку /trening і рядка «Для тебе» в розборі вправи.
import type { Slot, WorkoutSetRow } from "../db/repo";

/** Поточна позиція з БД: перший слот, де рядків менше за sets (phase-1-flow.md, «Поточна позиція»). */
export function position<S extends Slot>(day: { slots: readonly S[] }, sets: readonly WorkoutSetRow[]): { index: number; slot: S; rows: WorkoutSetRow[] } | null {
  for (const [index, slot] of day.slots.entries()) {
    const rows = sets.filter((s) => s.programExerciseId === slot.id);
    if (rows.length < slot.sets) return { index, slot, rows };
  }
  return null;
}
