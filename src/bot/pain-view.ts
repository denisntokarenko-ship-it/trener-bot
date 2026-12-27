// «Болить» (docs/spec/phase-8-pain.md): кнопки й екрани Е1–Е5. Чисті функції без I/O; усі тексти - у texts.ts.
import { InlineKeyboard } from "grammy";
import type { Exercise } from "../db/repo";
import { LIMITS, type Limit } from "../domain/plan";
import { CALLBACK_DATA_MAX_BYTES, MAX_REPS, MAX_WEIGHT_KG, encodeCb } from "./callbacks";
import { BTN, PAIN_BTN, painAskText, painLighterBtn, painMildText, painSofterBtn, painStopText, painWhichText } from "./texts";

/**
 * Дії: o - відкрити, r - 🛑, m - дискомфорт, n - дискомфорт саме в поточній, p - у попередній, v - мʼякша вправа,
 * l - легша вага, x - закінчити вправу, f - завершити з дискомфорту, z - завершити після 🛑, u - 🛑 помилково.
 */
const ACTIONS = "ormnpvlxfzu";
export type PainAction = "o" | "r" | "m" | "n" | "p" | "v" | "l" | "x" | "f" | "z" | "u";

/** w, p, e, n, r, g - як у `j` (callbacks.ts), щоб «Назад» повернуло той самий екран; `to` - обрана мʼякша вправа. */
export interface PainCb {
  w: number;
  p: number;
  e: number;
  n: number;
  r: number;
  g: number;
  to?: number;
}

export const isPainCb = (d: string): boolean => d.startsWith("e:");

/** Картка обмеження `e:g:<прапорець>:<y|n>` і [🔄 Підібрати новий план] `e:plan`. */
export const PLAN_CB = "e:plan";
export const limitCardCb = (flag: Limit, yes: boolean): string => `e:g:${flag}:${yes ? "y" : "n"}`;
export const isLimitCb = (d: string): boolean => d === PLAN_CB || d.startsWith("e:g:");
export function parseLimitCb(data: string): { flag: Limit; yes: boolean } | null {
  const m = /^e:g:([a-z]+):([yn])$/.exec(data);
  const flag = LIMITS.find((l) => l === m?.[1]);
  return m && flag ? { flag, yes: m[2] === "y" } : null;
}
/** 🛑 - навіть коли решту кнопки не розібрати. */
export const isPainStopCb = (d: string | undefined): boolean => d !== undefined && d.startsWith("e:r:");
/** [🩹 Болить] і 🛑: відповідь - сталий текст із 103, тож ні бази, ні доступу вона не чекає. */
export const isPainUrgentCb = (d: string | undefined): boolean => isPainStopCb(d) || (d !== undefined && d.startsWith("e:o:"));

export function painCb(a: PainAction, c: PainCb): string {
  const data = ["e", a, c.w, c.p, c.e, c.n, c.r, c.g, ...(c.to === undefined ? [] : [c.to])].join(":");
  if (data.length > CALLBACK_DATA_MAX_BYTES) throw new RangeError(`callback_data exceeds ${CALLBACK_DATA_MAX_BYTES} bytes`);
  return data;
}

/** Розбір; битий формат чи число поза діапазоном - null. */
export function parsePainCb(data: string): (PainCb & { a: PainAction }) | null {
  const [prefix, a = "", ...raw] = data.split(":");
  if (prefix !== "e" || a.length !== 1 || !ACTIONS.includes(a) || raw.length !== (a === "v" ? 7 : 6) || !raw.every((x) => /^\d{1,10}$/.test(x))) return null;
  const [w, p, e, n, r, g, to] = raw.map(Number) as [number, number, number, number, number, number, number?];
  if (w < 1 || p < 1 || e < 1 || n < 1 || n > 10 || r > MAX_REPS || g > MAX_WEIGHT_KG * 10 || to === 0) return null;
  return { a: a as PainAction, w, p, e, n, r, g, ...(to === undefined ? {} : { to }) };
}

interface Screen {
  text: string;
  keyboard: InlineKeyboard;
}
const back = (c: PainCb): string => encodeCb("a", c);

/** Е1. */
export const painAsk = (c: PainCb): Screen => ({
  text: painAskText(),
  keyboard: new InlineKeyboard().text(PAIN_BTN.sharp, painCb("r", c)).row().text(PAIN_BTN.mild, painCb("m", c)).row().text(BTN.backToSet, back(c)),
});

/** Е2; кнопку не розібрати - сам текст. */
export const painStop = (c: PainCb | null): { text: string; keyboard?: InlineKeyboard } => ({
  text: painStopText(),
  ...(c ? { keyboard: new InlineKeyboard().text(PAIN_BTN.finish, painCb("z", c)).row().text(PAIN_BTN.mistake, painCb("u", c)) } : {}),
});

/** Е4. */
export const painWhich = (c: PainCb, previous: string, current: string): Screen => ({
  text: painWhichText(),
  keyboard: new InlineKeyboard().text(previous, painCb("p", c)).row().text(current, painCb("n", c)).row().text(BTN.backToSet, back(c)),
});

export interface PainMild {
  exercise: Pick<Exercise, "nameUk">;
  /** Мʼякші вправи; після першого підходу міняти вже не можна - null. */
  softer: readonly Pick<Exercise, "id" | "nameUk">[] | null;
  lighterKg: number | null;
  /** Цю вправу сьогодні вже полегшували. */
  again: boolean;
}

/** Е5. */
export function painMild(c: PainCb, m: PainMild): Screen {
  const keyboard = new InlineKeyboard();
  if (!m.again) {
    for (const s of m.softer ?? []) keyboard.text(painSofterBtn(s.nameUk), painCb("v", { ...c, to: s.id })).row();
    if (m.lighterKg !== null) keyboard.text(painLighterBtn(m.lighterKg), painCb("l", c)).row();
  }
  keyboard.text(PAIN_BTN.endExercise, painCb("x", c)).row().text(PAIN_BTN.finish, painCb("f", c)).row().text(BTN.backToSet, back(c));
  return { text: painMildText(m.exercise.nameUk, { again: m.again, noSofter: m.softer?.length === 0, canEase: m.lighterKg !== null || (m.softer?.length ?? 0) > 0 }), keyboard };
}
