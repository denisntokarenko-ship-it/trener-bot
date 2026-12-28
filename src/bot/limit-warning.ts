// Обмеження (docs/spec/phase-8-pain.md, розділ 3): попередження [Z] - обмеження є, а програма досі має вправи, що їх навантажують,
// і порада про лікаря, яка йде раніше за пропозицію нового плану.
import { InlineKeyboard } from "grammy";
import { PAIN_TTL_MS } from "../config";
import type { Repo } from "../db/repo";
import { PLAN_CB } from "./pain-view";
import { NEW_PLAN_PICK_BTN, limitWarningText, painSharpCardText } from "./texts";

/** Рядок попередження; null - програма обмежень не чіпає. Збій запиту не ламає екран, до якого рядок додається. */
export async function limitLine(repo: Repo, userId: number): Promise<string | null> {
  try {
    const found = await repo.getLimitConflicts(userId);
    return found && limitWarningText(found);
  } catch (e) {
    console.warn("limit_warning_failed", { error: e instanceof Error ? e.name : typeof e });
    return null;
  }
}

/** Людина зупинялась за 60 днів (🛑, будь-яка зона: тривожні ознаки не привʼязані до вправи) - порада про лікаря; інакше null. */
export async function stopAdvice(repo: Repo, userId: number, now: number): Promise<string | null> {
  const name = await repo.getLastStop(userId, now - PAIN_TTL_MS);
  return name === null ? null : painSharpCardText(name);
}

export const limitKeyboard = (): InlineKeyboard => new InlineKeyboard().text(NEW_PLAN_PICK_BTN, PLAN_CB);
