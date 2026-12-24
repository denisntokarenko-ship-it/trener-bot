// Призначення на наступну сесію вправи: єдине місце, де історія + робоча вага з анкети зводяться до nextPrescription.
// Його беруть і потік /trening, і нагадування крону — тож «60 кг × 8» в обох місцях завжди однакове.
import type { Exercise, Repo, Slot } from "../db/repo";
import { prescribeWithReturn, type ReturnPrescription } from "../domain/return-break";
import { usableTz } from "../domain/time";

/** Зроблений підхід минулої сесії. */
export interface LastSet {
  weightKg: number;
  reps: number;
}
/** Призначення й те, від чого воно рахувалось: підходи останньої зарахованої сесії (немає історії — порожньо). */
export type SlotPrescription = ReturnPrescription & { last: LastSet[] };

const DEFAULT_TZ = "Europe/Kyiv";
const PRESCRIPTION_SESSIONS = 12;

export async function prescribeSlot(repo: Repo, userId: number, exercise: Exercise, slot: Slot, now: number): Promise<SlotPrescription> {
  // Рушію досить двох останніх зарахованих сесій; запас — на легкі дні після перерви: рівень до неї має лишатись у вікні.
  const { sessions, starts, activeStartedAt, tz } = await repo.getPrescriptionHistory(userId, exercise.id, PRESCRIPTION_SESSIONS, "skip");
  // Робоча вага з анкети діє лише без історії вправи (phase-1b.md, §2).
  const start = sessions.length === 0 ? await repo.getStartWeight(userId, exercise.id) : null;
  const p = prescribeWithReturn(sessions, exercise, slot, start, { starts, at: activeStartedAt ?? now, tz: usableTz(tz) ?? DEFAULT_TZ });
  const last = [...(sessions.at(-1)?.sets ?? [])]
    .sort((a, b) => a.setNo - b.setNo)
    .flatMap((s) => (s.skipped || s.weightKg === null || s.reps === null ? [] : [{ weightKg: s.weightKg, reps: s.reps }]));
  return { ...p, last };
}
