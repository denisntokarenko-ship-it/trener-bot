// Борг [Z] (docs/spec/phase-8-pain.md, розділ 3): обмеження є, а програма досі має вправи, що їх навантажують.
import { InlineKeyboard } from "grammy";
import type { Repo } from "../db/repo";
import { PLAN_CB } from "./pain-view";
import { NEW_PLAN_PICK_BTN, limitWarningText } from "./texts";

/** Рядок попередження; null - програма обмежень не чіпає. */
export async function limitLine(repo: Repo, userId: number): Promise<string | null> {
  const found = await repo.getLimitConflicts(userId);
  return found && limitWarningText(found);
}

export const limitKeyboard = (): InlineKeyboard => new InlineKeyboard().text(NEW_PLAN_PICK_BTN, PLAN_CB);
