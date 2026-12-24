// Призначення на наступну сесію вправи: єдине місце, де історія + робоча вага з анкети зводяться до nextPrescription.
// Його беруть і потік /trening, і нагадування крону — тож «60 кг × 8» в обох місцях завжди однакове.
import { NOVELTY_ENABLED } from "../config";
import type { Exercise, Repo, Slot } from "../db/repo";
import { holdAfterLongPause, noveltyLevel, whyNow, type Why } from "../domain/novelty";
import { prescribeWithReturn, type ReturnPrescription } from "../domain/return-break";
import { usableTz } from "../domain/time";

/** Зроблений підхід минулої сесії. */
export interface LastSet {
  weightKg: number;
  reps: number;
}
/**
 * Призначення й те, що було востаннє (немає історії — порожньо).
 * `last` — підходи справді останньої сесії; `short` — вона у призначення не ввійшла (скорочена або з болем): тоді тут те, що було
 * призначено на неї, інакше null.
 * `afterPain` - на останній сесії вправа боліла: призначення рахується без неї, і «минулого разу» його не пояснює.
 * `surveyedKg` — історії немає, але робочу вагу людина назвала в анкеті. `why` — чим ця вправа була б як новинка: ще не робили чи скільки тижнів тому.
 */
export type SlotPrescription = ReturnPrescription & { last: LastSet[]; why: Why; surveyedKg: number | null; short: LastSet | null; afterPain: boolean };

const DEFAULT_TZ = "Europe/Kyiv";
const PRESCRIPTION_SESSIONS = 12;

export async function prescribeSlot(repo: Repo, userId: number, exercise: Exercise, slot: Slot, now: number, noveltyEnabled: boolean = NOVELTY_ENABLED): Promise<SlotPrescription> {
  // Рушію досить двох останніх зарахованих сесій; запас — на легкі дні після перерви: рівень до неї має лишатись у вікні.
  const { sessions, latest, latestPain, latestTarget, starts, activeStartedAt, tz: savedTz, novelty, reference } = await repo.getPrescriptionHistory(userId, exercise.id, PRESCRIPTION_SESSIONS, "skip");
  // Робоча вага з анкети діє лише без історії вправи (phase-1b.md, §2).
  const start = sessions.length === 0 ? await repo.getStartWeight(userId, exercise.id) : null;
  const at = activeStartedAt ?? now;
  const tz = usableTz(savedTz) ?? DEFAULT_TZ;
  const p = holdAfterLongPause(prescribeWithReturn(sessions, exercise, slot, start, { starts, at, tz }), {
    level: noveltyLevel(novelty, noveltyEnabled), reference, sessions, latestAt: latest?.startedAt, slot, at, tz,
  });
  // Боліло щоразу: сесія лише тримає вагу, повтору не додаємо.
  const counted = sessions.at(-1);
  if (latestPain && counted && counted.workoutId === latest?.workoutId && p.reason === "reps") {
    p.targetReps = Math.max(slot.repMin, Math.min(p.targetReps, Math.max(...counted.sets.map((s) => s.reps ?? 0))));
  }
  const last = [...(latest?.sets ?? [])]
    .sort((a, b) => a.setNo - b.setNo)
    .flatMap((s) => (s.skipped || s.weightKg === null || s.reps === null ? [] : [{ weightKg: s.weightKg, reps: s.reps }]));
  return { ...p, last, why: whyNow({ pool: exercise.pool ?? "core" }, latest ? [latest] : [], at, tz), surveyedKg: start?.weightKg ?? null, short: latest?.workoutId !== sessions.at(-1)?.workoutId ? latestTarget : null, afterPain: latestPain };
}
