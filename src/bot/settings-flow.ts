// /nalashtuvannia (docs/spec/phase-2.md, розділ 5): один екран, що редагується на місці; стану в БД немає.
// callback_data: s:m | s:d | s:d:<1-7> | s:z | s:p | s:t:<r|w> | s:t:<r|w>:<HH> | s:t:<r|w>:<HH>:<MM> | s:t:<r|w>:off |
// s:r:<0|1> — вимикач таймера відпочинку (phase-5.md, 5.2): цільове значення, не «перемкнути» (N3).
// s:n | s:n:<off|some|more> — рівень новизни (phase-7.md, розділ 2); новизну вимкнено — «неактуально», без запису.
// Значення з callback перевіряється тут і в repo.updateUserSettings — застаріле чи підроблене нічого не пише.
import { GrammyError, InlineKeyboard, type Context } from "grammy";
import { NOVELTY_ENABLED } from "../config";
import type { Repo } from "../db/repo";
import type { Novelty } from "../domain/novelty";
import { DEFAULTS } from "../domain/plan";
import type { RestTimerPort } from "../domain/rest";
import { parseTrainingDays } from "../domain/reminders";
import { parseTimezone, reminderTimeFrom, toggleTrainingDay } from "../domain/settings";
import { noveltyLevelRows } from "./novelty-flow";
import { SETTINGS_BTN as B, SETTINGS_MSG as M, WEEKDAYS_UK, noveltySettingsText, settingsDaysTitle, settingsText, settingsTimeTitle, settingsTzHint, settingsTzSaved } from "./texts";

const HOURS = Array.from({ length: 18 }, (_, i) => i + 5); // 05…22
const MINUTES = [0, 15, 30, 45] as const;
const pad = (n: number): string => String(n).padStart(2, "0");

type Kind = "r" | "w";
export type SettingsCb =
  | { a: "m" | "d" | "z" | "p" }
  | { a: "n"; level?: Novelty }
  | { a: "dt"; day: number }
  | { a: "t"; kind: Kind; hour?: number; minute?: number; off?: true }
  | { a: "r"; on: boolean };

/** Розбір `s:…`; битий формат, невідомий вид чи час поза сіткою — null («застаріло», без запису). */
export function parseSettingsCb(data: string): SettingsCb | null {
  const p = data.split(":");
  if (p[0] !== "s" || p.length < 2) return null;
  const [, a, x, y, z] = p;
  if (p.length === 2 && (a === "m" || a === "d" || a === "z" || a === "p")) return { a };
  if (a === "n" && p.length === 2) return { a };
  if (a === "n" && p.length === 3 && (x === "off" || x === "some" || x === "more")) return { a, level: x };
  if (a === "d" && p.length === 3 && /^[1-7]$/.test(x!)) return { a: "dt", day: Number(x) };
  if (a === "r" && p.length === 3 && (x === "0" || x === "1")) return { a: "r", on: x === "1" };
  if (a === "t" && (x === "r" || x === "w") && p.length >= 3 && p.length <= 5) {
    const kind: Kind = x;
    if (p.length === 3) return { a: "t", kind };
    if (y === "off") return p.length === 4 ? { a: "t", kind, off: true } : null;
    if (!/^\d{2}$/.test(y!)) return null;
    const hour = Number(y);
    if (!HOURS.includes(hour)) return null;
    if (p.length === 4) return { a: "t", kind, hour };
    if (!/^\d{2}$/.test(z!) || !(MINUTES as readonly number[]).includes(Number(z))) return null;
    return { a: "t", kind, hour, minute: Number(z) };
  }
  return null;
}

/**
 * `s:` займає і дія «підхід» потоку /trening (`s:w:p:e:n:r:g`, 7 полів). Налаштування — щонайбільше 5 сегментів,
 * тому розрізняємо за довжиною: 5 і менше — сюди (навіть битий формат отримує «неактуально» без запису), 7 — у /trening.
 */
export const isSettingsCb = (data: string): boolean => data.startsWith("s:") && data.split(":").length <= 5;

const isNotModified = (e: unknown): boolean => e instanceof GrammyError && /not modified/i.test(e.description);

function mainKeyboard(restOn: boolean, novelty: boolean): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text(B.days, "s:d").text(B.remind, "s:t:r").text(B.weigh, "s:t:w").row()
    .text(restOn ? B.restOff : B.restOn, restOn ? "s:r:0" : "s:r:1").row();
  if (novelty) kb.text(B.novelty, "s:n").row();
  return kb
    .text(B.tz, "s:z").text(B.profile, "s:p");
}

function daysKeyboard(days: readonly number[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  WEEKDAYS_UK.forEach((name, i) => kb.text(`${days.includes(i + 1) ? "✅ " : ""}${name}`, `s:d:${i + 1}`));
  return kb.row().text(B.done, "s:m");
}

function hoursKeyboard(kind: Kind): InlineKeyboard {
  const kb = new InlineKeyboard();
  HOURS.forEach((h, i) => {
    kb.text(pad(h), `s:t:${kind}:${pad(h)}`);
    if (i % 6 === 5) kb.row();
  });
  return kb.text(B.off, `s:t:${kind}:off`).text(B.back, "s:m");
}

function minutesKeyboard(kind: Kind, hour: number): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const m of MINUTES) kb.text(`${pad(hour)}:${pad(m)}`, `s:t:${kind}:${pad(hour)}:${pad(m)}`);
  return kb.row().text(B.back, `s:t:${kind}`);
}

export function createSettingsFlow(repo: Repo, showProfile: (ctx: Context) => Promise<void>, rest?: RestTimerPort, noveltyEnabled: boolean = NOVELTY_ENABLED, now: () => number = Date.now) {
  async function mainScreen(userId: number): Promise<{ text: string; keyboard: InlineKeyboard } | null> {
    const [s, program, profile, saved] = await Promise.all([
      repo.getUserSettings(userId), repo.getActiveProgram(userId), repo.getProfile(userId), noveltyEnabled ? repo.getNovelty(userId) : null,
    ]);
    if (!s) return null;
    const days = parseTrainingDays(s.trainingDays) ?? [];
    const planDays = program ? (profile?.daysPerWeek ?? DEFAULTS.daysPerWeek) : null;
    return { text: settingsText({ days, remindTime: s.remindTime, weighTime: s.weighTime, tz: s.tz, planDays, restReminders: s.restReminders, novelty: saved ? (saved.novelty ?? "off") : undefined }), keyboard: mainKeyboard(s.restReminders, noveltyEnabled) };
  }

  async function edit(ctx: Context, text: string, keyboard: InlineKeyboard): Promise<void> {
    try {
      await ctx.editMessageText(text, { reply_markup: keyboard });
    } catch (e) {
      if (!isNotModified(e)) throw e;
    }
  }

  async function showMain(ctx: Context, userId: number): Promise<string | undefined> {
    const s = await mainScreen(userId);
    if (!s) return M.stale;
    await edit(ctx, s.text, s.keyboard);
    return undefined;
  }

  async function dispatch(ctx: Context): Promise<string | undefined> {
    const userId = ctx.from!.id;
    const cb = parseSettingsCb(ctx.callbackQuery?.data ?? "");
    if (!cb) return M.stale;
    const cur = await repo.getUserSettings(userId);
    if (!cur) return M.stale;

    switch (cb.a) {
      case "m":
        return showMain(ctx, userId);
      case "d":
        await edit(ctx, settingsDaysTitle, daysKeyboard(parseTrainingDays(cur.trainingDays) ?? []));
        return undefined;
      case "dt": {
        const next = toggleTrainingDay(cur.trainingDays, cb.day);
        if (next === null) return M.lastDay;
        const saved = await repo.updateUserSettings(userId, { trainingDays: next });
        if (!saved) return M.failed;
        await edit(ctx, settingsDaysTitle, daysKeyboard(parseTrainingDays(saved.trainingDays) ?? []));
        return undefined;
      }
      case "n": {
        if (!noveltyEnabled) return M.stale;
        if (cb.level && !(await repo.setNovelty(userId, cb.level, now()))) return M.failed;
        const level = cb.level ?? (await repo.getNovelty(userId)).novelty ?? "off";
        await edit(ctx, noveltySettingsText(level), noveltyLevelRows("s:n:").row().text(B.back, "s:m"));
        return cb.level ? M.saved : undefined;
      }
      case "z":
        return settingsTzHint(cur.tz);
      case "p":
        await showProfile(ctx);
        return undefined;
      case "r": {
        // Вимкнення: `cancel` до `UPDATE users` (Г18) — alarm, захоплений після нього, не знайде стану. Збій `cancel`
        // лише логується: вимикач однаково пишеться, а alarm, що лишився, зупинить крок 4 (вимикач = 0).
        if (!cb.on && rest) {
          try {
            await rest.cancel(userId);
          } catch (e) {
            console.warn("rest_timer_cancel_failed", { error: e instanceof Error ? e.name : typeof e });
          }
        }
        if (cur.restReminders !== cb.on) {
          const saved = await repo.updateUserSettings(userId, { restReminders: cb.on });
          if (!saved) return M.failed;
        }
        await showMain(ctx, userId);
        return M.saved;
      }
      case "t": {
        const title = cb.kind === "r" ? "remind" : "weigh";
        if (cb.off || cb.minute !== undefined) {
          const time = cb.off ? null : reminderTimeFrom(cb.hour!, cb.minute!);
          if (!cb.off && time === null) return M.stale;
          const saved = await repo.updateUserSettings(userId, cb.kind === "r" ? { remindTime: time } : { weighTime: time });
          if (!saved) return M.failed;
          await showMain(ctx, userId);
          return M.saved;
        }
        if (cb.hour === undefined) await edit(ctx, settingsTimeTitle(title), hoursKeyboard(cb.kind));
        else await edit(ctx, settingsTimeTitle(title, cb.hour), minutesKeyboard(cb.kind, cb.hour));
        return undefined;
      }
    }
  }

  return {
    /** /nalashtuvannia [зона]: без аргументу — екран; з аргументом — зміна пояса (перевірка через Intl, стану очікування немає). */
    async command(ctx: Context): Promise<void> {
      const userId = ctx.from!.id;
      const arg = (typeof ctx.match === "string" ? ctx.match : "").trim();
      if (arg !== "") {
        const tz = parseTimezone(arg);
        const saved = tz === null ? null : await repo.updateUserSettings(userId, { tz });
        await ctx.reply(saved ? settingsTzSaved(saved.tz) : M.tzBad);
        return;
      }
      const s = await mainScreen(userId);
      if (s) await ctx.reply(s.text, { reply_markup: s.keyboard });
    },

    /** Кожне натискання `s:…` — рівно один answerCallbackQuery. */
    async callback(ctx: Context): Promise<void> {
      let answer: string | undefined;
      try {
        answer = await dispatch(ctx);
      } catch (err) {
        await ctx.answerCallbackQuery({ text: M.failed }).catch(() => undefined);
        throw err;
      }
      await ctx.answerCallbackQuery(answer ? { text: answer } : undefined);
    },
  };
}
