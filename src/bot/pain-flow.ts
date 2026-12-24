// «Болить» (docs/spec/phase-8-pain.md, 8.2a): Е1–Е5. Стан - лише рядки `pain_events` і `workout_sets`.
// Головне правило: 🛑 спершу надсилає Е2, а вже тоді чіпає базу й таймер; збій будь-чого далі Е2 не забирає.
import type { Context } from "grammy";
import type { Exercise, Repo, Workout, WorkoutDay, WorkoutDaySlot, WorkoutSetRow } from "../db/repo";
import { isSofter, lighterKg, type PainEvent } from "../domain/pain";
import type { Cb } from "./callbacks";
import { painAsk, painMild, painStop, painWhich, parsePainCb, type PainCb } from "./pain-view";
import { position } from "./position";
import { ANSWER, PAIN_ANSWER, painDoneText, withPainNote } from "./texts";
import type { ScreenModel } from "./workout-view";
import type { InlineKeyboard } from "grammy";

/** День тренування разом із сьогоднішніми позначками. */
export type FlowDay = WorkoutDay & { pain: readonly PainEvent[] };
/** Дискомфорт у цій вправі сьогодні: далі показуємо легшу вагу. */
export const mildPain = (day: FlowDay, exerciseId: number): PainEvent | undefined => day.pain.find((p) => p.level === "mild" && p.exerciseId === exerciseId);
/** Натиснуто 🛑, і ще не вирішено: тренування стоїть. */
export const isStopped = (day: FlowDay): boolean => day.pain.some((p) => p.level === "sharp");

interface Rendered {
  text: string;
  keyboard?: InlineKeyboard;
}
interface Resolved {
  slot: WorkoutDaySlot;
  rows: WorkoutSetRow[];
  exercise: Exercise;
}
type Sets = readonly WorkoutSetRow[];
interface Choice {
  exercise?: Exercise;
  g?: number;
  r?: number;
}

/** Що бере з потоку /trening: ті самі перевірки кнопок, екран і пропуск, без других копій. */
export interface PainKit {
  loadDay(userId: number, workout: Workout): Promise<FlowDay | null>;
  resolve(userId: number, day: FlowDay, sets: Sets, p: number, e: number): Promise<Resolved | null>;
  isCurrent(day: WorkoutDay, sets: Sets, slot: WorkoutDaySlot): boolean;
  available(userId: number, day: FlowDay, sets: Sets, slot: WorkoutDaySlot): Promise<Exercise[]>;
  model(userId: number, w: Workout, day: FlowDay, sets: Sets, o: Choice): Promise<ScreenModel | null>;
  screen(userId: number, w: Workout, day: FlowDay, sets: Sets, o?: Choice): Promise<Rendered>;
  skip(ctx: Context, userId: number, cb: Cb, w: Workout, day: FlowDay, sets: Sets, current: (text: string) => Promise<string>, after: FlowDay): Promise<string | undefined>;
  edit(ctx: Context, r: Rendered): Promise<void>;
  dropKeyboard(ctx: Context): Promise<void>;
  cancelRest(userId: number): Promise<void>;
}

const MAX_SOFTER = 2;
const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

export function createPainFlow(repo: Repo, now: () => number, kit: PainKit) {
  const lastWorked = (sets: Sets): WorkoutSetRow | undefined => sets.filter((s) => !s.skipped).at(-1);
  const event = (level: PainEvent["level"], exerciseId: number, sets: Sets): PainEvent => ({ exerciseId, level, setsDone: sets.filter((s) => s.exerciseId === exerciseId).length });

  /** Поля кнопок для екрана, який зараз бачить людина. */
  async function currentCb(userId: number, w: Workout, day: FlowDay, sets: Sets): Promise<PainCb | null> {
    const m = await kit.model(userId, w, day, sets, {});
    return m ? { w: w.id, p: m.programExerciseId, e: m.exercise.id, n: m.setNo, r: m.reps, g: Math.round(m.weightKg * 10) } : null;
  }

  /** Е2 ще раз: 🛑 натиснуто, а відповіді на нього немає. */
  async function showStop(ctx: Context, w: Workout, day: FlowDay, sets: Sets): Promise<void> {
    const s = painStop(await currentCb(ctx.from!.id, w, day, sets));
    await ctx.reply(s.text, { reply_markup: s.keyboard });
  }

  /** Де заболіло: у вправі без підходів після зробленої - у зробленій; інакше - у тій, що на екрані. */
  async function whereSharp(userId: number, cb: PainCb, day: FlowDay, sets: Sets): Promise<number> {
    const pos = position(day, sets);
    const before = lastWorked(sets);
    if (before && !pos?.rows.length) return before.exerciseId;
    return (await kit.resolve(userId, day, sets, cb.p, cb.e))?.exercise.id ?? pos?.rows[0]?.exerciseId ?? pos?.slot.exercise.id ?? cb.e;
  }

  /** 🛑. Кидає лише тоді, коли не вдалося надіслати сам текст. */
  async function stop(ctx: Context): Promise<void> {
    const cb = parsePainCb(ctx.callbackQuery?.data ?? "");
    const s = painStop(cb);
    const send = () => ctx.reply(s.text, { reply_markup: s.keyboard });
    const sent = await send().catch(send);
    const step = async (name: string, run: () => Promise<unknown>): Promise<void> => {
      try {
        await run();
      } catch (e) {
        console.warn("pain_stop_failed", { step: name, error: errorName(e) });
      }
    };
    const userId = ctx.from!.id;
    await step("answer", () => ctx.answerCallbackQuery());
    await kit.cancelRest(userId);
    await step("keyboard", () => kit.dropKeyboard(ctx));
    await step("record", async () => {
      const w = cb && (await repo.getWorkout(userId, cb.w));
      const day = w?.status === "active" ? await kit.loadDay(userId, w) : null;
      if (!cb || !w || !day) {
        // Зупиняти нічого: текст лишається, кнопки були б порожні.
        if (cb) await ctx.api.editMessageReplyMarkup(sent.chat.id, sent.message_id);
        return;
      }
      const sets = await repo.getWorkoutSets(userId, w.id);
      await repo.recordPain(userId, w.id, event("sharp", await whereSharp(userId, cb, day, sets), sets), now());
    });
  }

  /** Е1. Збій бази чи таймера його не забирає: усе потрібне - у самій кнопці. */
  async function open(ctx: Context, userId: number, cb: PainCb): Promise<string | undefined> {
    await kit.cancelRest(userId);
    let c = cb;
    try {
      const w = await repo.getWorkout(userId, cb.w);
      const day = w?.status === "active" ? await kit.loadDay(userId, w) : null;
      if (!w || !day) {
        await kit.dropKeyboard(ctx);
        return ANSWER.finished;
      }
      if (w.awaitInput) await repo.setAwaitInput(userId, w.id, null);
      const sets = await repo.getWorkoutSets(userId, w.id);
      if (isStopped(day)) {
        await kit.dropKeyboard(ctx);
        await showStop(ctx, w, day, sets);
        return undefined;
      }
      // Стара кнопка: питаємо про те, що людина робить зараз.
      if (!(await actual(userId, cb, day, sets))) {
        const fresh = await currentCb(userId, w, day, sets);
        if (!fresh) {
          await kit.edit(ctx, await kit.screen(userId, w, day, sets));
          return ANSWER.stale;
        }
        c = fresh;
      }
    } catch (e) {
      console.warn("pain_open_failed", { error: errorName(e) });
    }
    await kit.edit(ctx, painAsk(c));
    return undefined;
  }

  /** Кнопка про вправу й підхід, які на екрані зараз. */
  async function actual(userId: number, cb: PainCb, day: FlowDay, sets: Sets): Promise<Resolved | null> {
    const v = await kit.resolve(userId, day, sets, cb.p, cb.e);
    return v && cb.n === v.rows.length + 1 && kit.isCurrent(day, sets, v.slot) ? v : null;
  }

  /** До 2 мʼякших із дозволених замін; вправа слота теж іде в хід, якщо болить обрана замість неї. */
  async function softer(userId: number, day: FlowDay, sets: Sets, v: Resolved): Promise<Exercise[]> {
    const hurt = new Set([v.exercise.id, ...day.pain.map((p) => p.exerciseId)]);
    const pool = [v.slot.exercise, ...(await kit.available(userId, day, sets, v.slot))].filter((x) => !hurt.has(x.id));
    const stress = await repo.getStress([v.exercise.id, ...pool.map((x) => x.id)]);
    return pool.filter((x) => isSofter(stress.get(x.id) ?? null, stress.get(v.exercise.id) ?? null)).slice(0, MAX_SOFTER);
  }

  /** Усе, крім 🛑. */
  async function dispatch(ctx: Context): Promise<string | undefined> {
    const userId = ctx.from!.id;
    const cb = parsePainCb(ctx.callbackQuery?.data ?? "");
    if (!cb) return ANSWER.stale;
    if (cb.a === "o") return open(ctx, userId, cb);

    const w = await repo.getWorkout(userId, cb.w);
    const day = w?.status === "active" ? await kit.loadDay(userId, w) : null;
    if (!w || !day) {
      await kit.dropKeyboard(ctx);
      return ANSWER.stale;
    }
    const sets = await repo.getWorkoutSets(userId, w.id);

    const finish = async (e: PainEvent | null): Promise<string | undefined> => {
      await kit.cancelRest(userId);
      if (e) await repo.recordPain(userId, w.id, e, now());
      const stopped = await repo.stopWorkout(userId, w.id, now());
      await kit.dropKeyboard(ctx);
      if (!stopped) return ANSWER.stale;
      await ctx.reply(painDoneText());
      return undefined;
    };

    // База могла впасти саме на записі 🛑 - тоді позначка йде разом із завершенням.
    if (cb.a === "z") return finish(isStopped(day) ? null : event("sharp", await whereSharp(userId, cb, day, sets), sets));
    if (cb.a === "u") {
      await repo.forgetSharpPain(userId, w.id);
      const after = (await kit.loadDay(userId, w)) ?? day;
      const v = await actual(userId, cb, after, sets);
      await kit.edit(ctx, await kit.screen(userId, w, after, sets, v ? { exercise: v.exercise, g: cb.g, r: cb.r } : {}));
      return undefined;
    }
    if (isStopped(day)) {
      await kit.dropKeyboard(ctx);
      await showStop(ctx, w, day, sets);
      return undefined;
    }

    const v = await actual(userId, cb, day, sets);
    // Зупинитись можна й зі старого екрана.
    if (cb.a === "f") {
      const pos = position(day, sets);
      return finish(event("mild", v?.exercise.id ?? pos?.rows[0]?.exerciseId ?? pos?.slot.exercise.id ?? cb.e, sets));
    }
    const current = async (text: string): Promise<string> => {
      const d = (await kit.loadDay(userId, w)) ?? day;
      await kit.edit(ctx, await kit.screen(userId, w, d, await repo.getWorkoutSets(userId, w.id)));
      return text;
    };
    if (!v) return current(ANSWER.stale);
    const { slot, rows, exercise } = v;
    const show = async (o: Choice): Promise<Rendered> => kit.screen(userId, w, (await kit.loadDay(userId, w)) ?? day, sets, o);
    const again = mildPain(day, exercise.id) !== undefined;
    const before = rows.length === 0 ? lastWorked(sets) : undefined;

    switch (cb.a) {
      case "m":
        if (before) {
          const name = day.slots.map((s) => s.exercise).find((x) => x.id === before.exerciseId)?.nameUk ?? (await repo.getExercise(before.exerciseId))?.nameUk;
          if (name) {
            await kit.edit(ctx, painWhich(cb, name, exercise.nameUk));
            return undefined;
          }
        }
      // falls through
      case "n":
        await kit.edit(ctx, painMild(cb, { exercise, softer: rows.length === 0 ? await softer(userId, day, sets, v) : null, lighterKg: lighterKg(cb.g / 10, exercise), again }));
        return undefined;
      case "p": {
        if (!before) return current(ANSWER.stale);
        await repo.recordPain(userId, w.id, event("mild", before.exerciseId, sets), now());
        const r = await show({ exercise, g: cb.g, r: cb.r });
        await kit.edit(ctx, { ...r, text: withPainNote(r.text) });
        return undefined;
      }
      case "v": {
        const to = again || rows.length > 0 ? undefined : (await softer(userId, day, sets, v)).find((x) => x.id === cb.to);
        if (!to || !(await repo.recordPain(userId, w.id, event("mild", exercise.id, sets), now(), { id: slot.id, to: to.id }))) return current(ANSWER.stale);
        await kit.edit(ctx, await show({}));
        return PAIN_ANSWER.softer;
      }
      case "l": {
        const kg = again ? null : lighterKg(cb.g / 10, exercise);
        if (kg === null) return current(ANSWER.stale);
        // Обрану на екрані заміну закріплюємо: інакше наступний екран показав би вправу слота з повною вагою.
        const pin = rows.length === 0 && exercise.id !== slot.exercise.id ? { id: slot.id, to: exercise.id } : undefined;
        if (!(await repo.recordPain(userId, w.id, event("mild", exercise.id, sets), now(), pin))) return current(ANSWER.stale);
        await kit.edit(ctx, await show({ g: Math.round(kg * 10), r: cb.r }));
        return PAIN_ANSWER.lighter;
      }
      case "x": {
        await repo.recordPain(userId, w.id, event("mild", exercise.id, sets), now());
        const after = (await kit.loadDay(userId, w)) ?? day;
        return (await kit.skip(ctx, userId, { ...cb, a: "k", t: 0, q: 0 }, w, day, sets, current, after)) ?? PAIN_ANSWER.ended;
      }
      default:
        return current(ANSWER.stale);
    }
  }

  return {
    stop,
    showStop,
    /** Рівно один answerCallbackQuery, навіть коли обробка впала. */
    async callback(ctx: Context): Promise<void> {
      let text: string | undefined;
      try {
        text = await dispatch(ctx);
      } finally {
        await ctx.answerCallbackQuery(text ? { text } : undefined);
      }
    },
  };
}
