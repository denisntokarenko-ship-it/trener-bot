// Обмеження (docs/spec/phase-8-pain.md, розділ 3): попередження [Z] - обмеження є, а програма досі має вправи, що їх навантажують,
// і порада про лікаря, яка йде раніше за пропозицію нового плану.
import { InlineKeyboard } from "grammy";
import { PAIN_TTL_MS } from "../config";
import { parseLimits, type Exercise, type ProfileRow, type Repo } from "../db/repo";
import { blockingStop, limitConflicts, type PainRow, type Stress } from "../domain/pain";
import { PLAN_CB } from "./pain-view";
import { NEW_PLAN_PICK_BTN, limitTodayText, limitWarningText, painSharpCardText } from "./texts";

const failed = (e: unknown): null => {
  console.warn("limit_warning_failed", { error: e instanceof Error ? e.name : typeof e });
  return null;
};

/** Рядок попередження; null - програма обмежень не чіпає. Збій запиту не ламає екран, до якого рядок додається. */
export async function limitLine(repo: Repo, userId: number): Promise<string | null> {
  try {
    const found = await repo.getLimitConflicts(userId);
    return found && limitWarningText(found);
  } catch (e) {
    return failed(e);
  }
}

/** Рядок для розминки: лише про вправи, які сьогодні справді будуть; немає таких - null. */
export async function todayLimitLine(repo: Repo, profile: ProfileRow | null, today: readonly Pick<Exercise, "id" | "nameUk">[]): Promise<string | null> {
  const limits = parseLimits(profile?.limits);
  if (limits.length === 0) return null;
  try {
    const stress = await repo.getStress(today.map((e) => e.id));
    const found = limitConflicts(today.map((e) => ({ name: e.nameUk, stress: stress.get(e.id) ?? [] })), limits);
    return found && limitTodayText(found);
  } catch (e) {
    return failed(e);
  }
}

/** Порада про лікаря замість картки, що стосується зон `zones` і, коли це заміна, вправи `exerciseId` (`blockingStop`); картку можна показати - null. */
export async function cardAdvice(repo: Repo, rows: readonly PainRow[], zones: Stress, now: number, exerciseId?: number): Promise<string | null> {
  const stop = blockingStop(rows, zones, now, exerciseId);
  return stop && painSharpCardText((await repo.getExercise(stop.exerciseId))?.nameUk ?? "");
}

/** Людина сама просить новий план, а за 60 днів зупинялась (🛑, будь-яка зона) - порада про лікаря перед ним; інакше null. */
export async function stopAdvice(repo: Repo, userId: number, now: number): Promise<string | null> {
  const name = await repo.getLastStop(userId, now - PAIN_TTL_MS);
  return name === null ? null : painSharpCardText(name);
}

export const limitKeyboard = (): InlineKeyboard => new InlineKeyboard().text(NEW_PLAN_PICK_BTN, PLAN_CB);
