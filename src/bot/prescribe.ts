// Призначення на наступну сесію вправи: єдине місце, де історія + робоча вага з анкети зводяться до nextPrescription.
// Його беруть і потік /trening, і нагадування крону — тож «60 кг × 8» в обох місцях завжди однакове.
import { NOVELTY_ENABLED } from "../config";
import type { Exercise, Repo, Slot } from "../db/repo";
import { holdAfterLongPause, noveltyLevel, whyNow, type Why } from "../domain/novelty";
import { dropVerifying, easedByPain, isBelow, type PainHistory, type PainLevel } from "../domain/pain";
import { analyzeSession, nextPrescription, type ProgressionSession, type StartWeight } from "../domain/progression";
import { halfwayStep, prescribeWithReturn, type ReturnPrescription } from "../domain/return-break";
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
 * `pain` - незакрита позначка: `level` - наскільки боліло, `lighter` - призначення справді легше, ніж було б без болю. Або `back` -
 * після 🛑 минуло одне спокійне тренування з двох: що ще не повне, вага чи повтори.
 * `surveyedKg` — історії немає, але робочу вагу людина назвала в анкеті. `why` — чим ця вправа була б як новинка: ще не робили чи скільки тижнів тому.
 */
export type SlotPrescription = ReturnPrescription & { last: LastSet[]; why: Why; surveyedKg: number | null; short: LastSet | null; afterPain: boolean; pain: { level: PainLevel; lighter: boolean; back?: "weight" | "reps" } | null };

const DEFAULT_TZ = "Europe/Kyiv";
const PRESCRIPTION_SESSIONS = 12;

/** Призначення «ніби болю не було». Боліло щоразу - та сесія лише тримає вагу, повтору не додаємо. */
function usualWithoutPain(sessions: readonly (ProgressionSession & PainHistory)[], exercise: Exercise, slot: Slot, start: StartWeight | null) {
  const usual = nextPrescription(sessions, exercise, slot, start);
  const counted = sessions.at(-1);
  if (counted?.painOnly && usual.reason === "reps") usual.targetReps = Math.max(slot.repMin, Math.min(usual.targetReps, Math.max(...counted.sets.map((s) => s.reps ?? 0))));
  return usual;
}

/**
 * Чи почнемо вправу легше, якщо тренування з підходами `done` піде як сесія з болем: Е4 обіцяє лише те, що покаже екран.
 * Спокійної історії немає - за вагу й повтори візьмуться ці підходи (найбільша вага).
 */
export async function willStartLighter(repo: Repo, userId: number, exercise: Exercise, slot: Slot, done: readonly LastSet[]): Promise<boolean> {
  const { sessions } = await repo.getPrescriptionHistory(userId, exercise.id, PRESCRIPTION_SESSIONS, "skip");
  const history = dropVerifying(sessions, exercise, slot);
  const top = Math.max(...done.map((s) => s.weightKg));
  const reps = Math.max(...done.filter((s) => s.weightKg === top).map((s) => s.reps));
  const usual = history.length > 0 ? usualWithoutPain(history, exercise, slot, null) : { weightKg: top, targetReps: Math.max(slot.repMin, Math.min(slot.repMax, reps)) };
  return isBelow(easedByPain(usual, exercise, slot), usual);
}

export async function prescribeSlot(repo: Repo, userId: number, exercise: Exercise, slot: Slot, now: number, noveltyEnabled: boolean = NOVELTY_ENABLED): Promise<SlotPrescription> {
  // Рушію досить двох останніх зарахованих сесій; запас — на легкі дні після перерви: рівень до неї має лишатись у вікні.
  const { sessions: history, latest, latestPain, unclosed, halfway, latestTarget, starts, activeStartedAt, tz: savedTz, novelty, reference } = await repo.getPrescriptionHistory(userId, exercise.id, PRESCRIPTION_SESSIONS, "skip");
  const sessions = dropVerifying(history, exercise, slot);
  // Робоча вага з анкети діє лише без історії вправи (phase-1b.md, §2).
  const start = sessions.length === 0 ? await repo.getStartWeight(userId, exercise.id) : null;
  const at = activeStartedAt ?? now;
  const tz = usableTz(savedTz) ?? DEFAULT_TZ;
  const p = holdAfterLongPause(prescribeWithReturn(sessions, exercise, slot, start, { starts, at, tz }), {
    level: noveltyLevel(novelty, noveltyEnabled), reference, sessions, latestAt: latest?.startedAt, slot, at, tz,
  });
  // Біль (phase-8-pain.md, правило 2): поки подію не закрито - 80 % від того, що було б без неї; з перервою - легше з двох.
  let pain: SlotPrescription["pain"] = null;
  let target = p;
  if (unclosed) {
    const usual = usualWithoutPain(sessions, exercise, slot, start);
    const eased = easedByPain(usual, exercise, slot);
    // Перерва вже дала те саме чи легше - лишаємо її призначення разом із поясненням.
    if (isBelow(eased, p)) target = { ...p, weightKg: eased.weightKg, targetReps: eased.targetReps, easedFrom: null };
    pain = { level: unclosed, lighter: isBelow(target, usual) };
  } else if (halfway && !sessions.some((s) => s.workoutId === halfway.workoutId)) {
    // Після 🛑 повна вага - за два спокійні тренування (правило 12). Сесія, що лишилась в історії, повернення вже закінчила: взято повну
    // вагу або менше за призначене. Перерва дала легше - лишаємо її призначення з її поясненням.
    const usual = usualWithoutPain(sessions, exercise, slot, start);
    const a = analyzeSession(halfway, slot)!;
    const step = halfwayStep({ weightKg: a.weightKg, targetReps: a.maxReps }, usual, exercise, slot);
    if (step && isBelow(step, p)) {
      target = { ...p, weightKg: step.weightKg, targetReps: step.targetReps, easedFrom: null };
      pain = { level: "sharp", lighter: true, back: step.weightKg < usual.weightKg ? "weight" : "reps" };
    }
  }
  const last = [...(latest?.sets ?? [])]
    .sort((a, b) => a.setNo - b.setNo)
    .flatMap((s) => (s.skipped || s.weightKg === null || s.reps === null ? [] : [{ weightKg: s.weightKg, reps: s.reps }]));
  return { ...target, last, why: whyNow({ pool: exercise.pool ?? "core" }, latest ? [latest] : [], at, tz), surveyedKg: start?.weightKg ?? null, short: latest?.workoutId !== sessions.at(-1)?.workoutId ? latestTarget : null, afterPain: latestPain, pain };
}
