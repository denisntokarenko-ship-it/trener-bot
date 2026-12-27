// Клавіатури потоку /trening й моделі екранів — чисті функції (phase-1-flow.md). Усі тексти — у texts.ts.
import { InlineKeyboard } from "grammy";
import type { Exercise } from "../db/repo";
import { isVideoUrl } from "../domain/video";
import type { RampSet, WarmupPulse } from "../domain/warmup";
import { MAX_REPS, encodeCb } from "./callbacks";
import { painCb } from "./pain-view";
import { whyCb } from "./why-flow";
import { BTN, ANSWER, NOT_UNDERSTOOD, NO_PROGRAM, RATING_TEXT, moreTitle, screenText as renderScreen, summaryText, swapTitle, warmupText, weightPromptText, badWeightText } from "./texts";

// Повторний експорт: решта коду й тести імпортують ці імена звідси.
export { ANSWER, NOT_UNDERSTOOD, NO_PROGRAM, RATING_TEXT, summaryText };
export { TELEGRAM_TEXT_MAX, clip, dayHint, dayLabel, dayName, fmtInt, fmtKg } from "./texts";
export type { SummaryTextModel as SummaryModel } from "./texts";
import type { ScreenTextModel } from "./texts";

export interface ScreenSet {
  setNo: number;
  weightKg: number | null;
  reps: number | null;
  skipped: boolean;
}

export interface ScreenModel {
  workoutId: number;
  /** Назва дня для показу (`dayName`), не код. */
  dayName: string;
  slotIndex: number;
  slotCount: number;
  programExerciseId: number;
  sets: number;
  exercise: Exercise;
  setNo: number;
  weightKg: number;
  reps: number;
  calibration: boolean;
  /** Сходинки розігріву перед першим підходом. */
  ramp?: readonly RampSet[];
  /** Повна вага й повтори, коли призначення легше через перерву. */
  easedFrom: { weightKg: number; targetReps: number } | null;
  last: ScreenTextModel["last"];
  reason: ScreenTextModel["reason"];
  done: ScreenSet[];
  /** Свіжа вправа, доки в слоті немає підходів. */
  novelty?: ScreenTextModel["novelty"];
  canSwap: boolean;
  /** Вправу можна відкласти: підходів у ній ще немає, а попереду є інша. */
  canPostpone?: boolean;
  showCues: boolean;
  strain?: ScreenTextModel["strain"];
  painBefore?: ScreenTextModel["painBefore"];
}

const isBodyweight = (e: Exercise): boolean => e.equipment === "bodyweight";

export const screenText = (m: ScreenModel): string => renderScreen(m);

export function screenKeyboard(m: ScreenModel): InlineKeyboard {
  const base = { w: m.workoutId, p: m.programExerciseId, e: m.exercise.id, n: m.setNo, g: Math.round(m.weightKg * 10) };
  const kb = new InlineKeyboard().text(`✅ ${m.reps}`, encodeCb("s", { ...base, r: m.reps }));
  if (m.reps > 0) kb.text("−1", encodeCb("a", { ...base, r: m.reps - 1 }));
  if (m.reps < MAX_REPS) kb.text("+1", encodeCb("a", { ...base, r: m.reps + 1 }));
  kb.row();
  if (!isBodyweight(m.exercise)) kb.text(BTN.weight, encodeCb("v", { ...base, r: m.reps }));
  if (m.canSwap) kb.text(BTN.swap, encodeCb("x", { ...base, r: m.reps }));
  kb.text(BTN.skipSet, encodeCb("k", base));
  kb.row().text(BTN.cues, encodeCb("t", { ...base, r: m.reps, t: 1 })).text(BTN.why, whyCb(m.exercise.id));
  // URL-кнопка без callback_data; окремим рядком. Невалідне чи відсутнє посилання — кнопки немає.
  if (isVideoUrl(m.exercise.videoUrl)) kb.row().url(BTN.video, m.exercise.videoUrl);
  else kb.row();
  kb.text(BTN.more, encodeCb("j", { ...base, r: m.reps }));
  return kb;
}

/** Меню [⋯ Ще]: рідкісні дії, яким не місце на екрані вправи. */
export function moreMenu(m: ScreenModel): { text: string; keyboard: InlineKeyboard } {
  const base = { w: m.workoutId, p: m.programExerciseId, e: m.exercise.id, n: m.setNo, r: m.reps, g: Math.round(m.weightKg * 10) };
  const keyboard = new InlineKeyboard();
  if (m.canPostpone) keyboard.text(BTN.later, encodeCb("d", base)).row();
  keyboard.text(BTN.pain, painCb("o", base)).row();
  if (m.canSwap) keyboard.text(BTN.swap, encodeCb("x", base)).row();
  return { text: moreTitle(m.exercise.nameUk, m.canSwap, m.canPostpone ?? false), keyboard: keyboard.text(BTN.backToSet, encodeCb("a", base)) };
}

export function swapMenu(m: ScreenModel, subs: readonly Exercise[]): { text: string; keyboard: InlineKeyboard } {
  const kb = new InlineKeyboard();
  for (const s of subs) kb.text(s.nameUk, encodeCb("y", { w: m.workoutId, p: m.programExerciseId, e: s.id })).row();
  const base = { w: m.workoutId, p: m.programExerciseId, e: m.exercise.id, n: m.setNo, r: m.reps, g: Math.round(m.weightKg * 10) };
  kb.text(BTN.backToSet, encodeCb("a", base));
  return { text: swapTitle(m.exercise.nameUk), keyboard: kb };
}

export function ratingKeyboard(workoutId: number): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (let q = 1; q <= 5; q++) kb.text(String(q), encodeCb("f", { w: workoutId, q }));
  return kb;
}

export function weightPrompt(e: Exercise, workoutId: number): { text: string; keyboard: InlineKeyboard } {
  return { text: weightPromptText(e), keyboard: new InlineKeyboard().text(BTN.cancel, encodeCb("c", { w: workoutId })) };
}

/** Екран розминки перед першою вправою нового тренування: перші дві кнопки однаково ведуть до вправи, третя скорочує день; `today` — вправи вже скороченого. */
export function warmupScreen(dayName: string, home: boolean, workoutId: number, pulse: WarmupPulse, canShorten = false, today: readonly string[] = [], stoppedLast = false, warning: string | null = null): { text: string; keyboard: InlineKeyboard } {
  const keyboard = new InlineKeyboard().text(BTN.warmupDone, encodeCb("u", { w: workoutId, t: 1 })).text(BTN.skip, encodeCb("u", { w: workoutId, t: 0 }));
  if (canShorten && today.length === 0) keyboard.row().text(BTN.shorter, encodeCb("b", { w: workoutId }));
  return { text: warmupText(dayName, home, pulse, canShorten, today, stoppedLast, warning), keyboard };
}

export const badWeight = (e: Exercise): string => badWeightText(e);
