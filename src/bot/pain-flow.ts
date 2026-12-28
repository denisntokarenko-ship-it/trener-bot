// «Болить» (docs/spec/phase-8-pain.md, 8.2a): Е1–Е5. Стан - лише рядки `pain_events` і `workout_sets`.
// Головне правило: Е1 й Е2 не чекають ні бази, ні таймера, і збій будь-чого їх не забирає (доставка - pain-send.ts).
import type { Context } from "grammy";
import type { Exercise, Repo, Workout, WorkoutDay, WorkoutDaySlot, WorkoutSetRow } from "../db/repo";
import { isSofter, lighterKg, type PainEvent } from "../domain/pain";
import type { Cb } from "./callbacks";
import { deliver, limited, within, type Signal } from "./pain-send";
import { painAsk, painMild, painStop, painWhich, isPainStopCb, parsePainCb, type PainCb } from "./pain-view";
import { position } from "./position";
import { prescribeSlot, willStartLighter } from "./prescribe";
import { PAIN_DEDUP_MS, PAIN_WAIT_MS } from "../config";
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
  edit(ctx: Context, r: Rendered, signal?: Signal): Promise<void>;
  dropKeyboard(ctx: Context): Promise<void>;
  cancelRest(userId: number): Promise<void>;
  waitUntil(p: Promise<unknown>): void;
}

const MAX_SOFTER = 2;
const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

export function createPainFlow(repo: Repo, now: () => number, kit: PainKit) {
  const lastWorked = (sets: Sets): WorkoutSetRow | undefined => sets.filter((s) => !s.skipped).at(-1);
  const event = (level: PainEvent["level"], exerciseId: number, sets: Sets): PainEvent => ({ exerciseId, level, setsDone: sets.filter((s) => s.exerciseId === exerciseId).length, lighterKg: null });

  /** Поля кнопок для екрана, який зараз бачить людина; усі підходи вже зроблено - самі лише id, щоб кнопки були. */
  async function currentCb(userId: number, w: Workout, day: FlowDay, sets: Sets): Promise<PainCb> {
    const m = await kit.model(userId, w, day, sets, {});
    if (m) return { w: w.id, p: m.programExerciseId, e: m.exercise.id, n: m.setNo, r: m.reps, g: Math.round(m.weightKg * 10) };
    const slot = day.slots[0]!;
    return { w: w.id, p: slot.id, e: slot.exercise.id, n: 1, r: 0, g: 0 };
  }

  /** Е2 ще раз: 🛑 натиснуто, а відповіді на нього немає. */
  async function showStop(ctx: Context, w: Workout, day: FlowDay, sets: Sets): Promise<void> {
    const s = painStop(await currentCb(ctx.from!.id, w, day, sets));
    await ctx.reply(s.text, { reply_markup: s.keyboard });
  }

  /** Де заболіло: у вправі без підходів після зробленої - у зробленій; інакше - у тій, що на екрані. Кнопка стара - у поточній. */
  async function whereSharp(userId: number, cb: PainCb, day: FlowDay, sets: Sets): Promise<number> {
    const pos = position(day, sets);
    const before = lastWorked(sets);
    if (before && !pos?.rows.length) return before.exerciseId;
    return (await actual(userId, cb, day, sets))?.exercise.id ?? pos?.rows[0]?.exerciseId ?? pos?.slot.exercise.id ?? cb.e;
  }

  /** Крок після тексту: збій лише в лог, без рівня й вправи. */
  async function step<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (e) {
      console.warn("pain_step_failed", { step: name, error: errorName(e) });
      return undefined;
    }
  }

  /**
   * 🛑. Текст, таймер і позначка йдуть одночасно: жодне не чекає іншого, тож повільна база не тримає Е2, а Telegram, що
   * відмовляє, - ні таймера, ні позначки. Сюди апдейт приходить без перевірки доступу й дедупу (app.ts), тому повтор
   * доставки відсіюємо тут: інакше він повернув би 🛑, яку людина вже зняла.
   */
  async function stop(ctx: Context): Promise<void> {
    const userId = ctx.from!.id;
    const cb = parsePainCb(ctx.callbackQuery?.data ?? "");
    const s = painStop(cb);
    const text = deliver(ctx, (signal) => ctx.reply(s.text, { reply_markup: s.keyboard }, signal));
    const rest = kit.cancelRest(userId);
    const record = step("record", async (): Promise<boolean> => {
      const w = cb && (await repo.getWorkout(userId, cb.w));
      const day = w?.status === "active" ? await kit.loadDay(userId, w) : null;
      if (!cb || !w || !day) return false;
      if (!(await repo.markUpdateProcessed(ctx.update.update_id, now()))) return true;
      const sets = await repo.getWorkoutSets(userId, w.id);
      await repo.recordPain(userId, w.id, event("sharp", await whereSharp(userId, cb, day, sets), sets), now());
      return true;
    });
    const shown = text.then(async ({ sent, alerted }) => {
      await Promise.all([
        alerted ? undefined : step("answer", () => limited((signal) => ctx.answerCallbackQuery(undefined, signal))),
        step("keyboard", () => limited(() => kit.dropKeyboard(ctx))),
      ]);
      return sent;
    });
    // Зупиняти нічого: текст лишається, а його кнопки були б порожні.
    const strip = Promise.all([shown.catch(() => null), record]).then(async ([sent, open]) => {
      if (cb && sent && open === false) await step("strip", () => limited((signal) => ctx.api.editMessageReplyMarkup(sent.chat.id, sent.message_id, {}, signal)));
    });
    // Таймер і позначку чекаємо недовго: інакше завислий виклик тримає вебхук, і Telegram повторить 🛑 - другий Е2.
    const tail = Promise.all([rest, strip]);
    kit.waitUntil(tail);
    try {
      await shown;
    } finally {
      await within(tail, PAIN_WAIT_MS);
    }
  }

  /** Е1: сталий текст із 103 - одразу з кнопки, без бази; решта наздоганяє. */
  async function open(ctx: Context): Promise<void> {
    const userId = ctx.from!.id;
    const cb = parsePainCb(ctx.callbackQuery?.data ?? "");
    if (!cb) {
      await ctx.answerCallbackQuery({ text: ANSWER.stale });
      return;
    }
    // Повтор доставки: Е1 уже показано. Не малюємо його поверх нового екрана, не гасимо відпочинку й очікування ваги.
    // База мовчить - вважаємо натискання новим: Е1 зі 103 важливіший за повтор.
    if (await within(step("seen", () => repo.isUpdateProcessed(ctx.update.update_id)), PAIN_DEDUP_MS)) {
      await step("answer", () => limited((signal) => ctx.answerCallbackQuery(undefined, signal)));
      return;
    }
    const text = deliver(ctx, (signal) => kit.edit(ctx, painAsk(cb), signal));
    const rest = kit.cancelRest(userId);
    const state = step("open", async () => {
      const w = await repo.getWorkout(userId, cb.w);
      const day = w?.status === "active" ? await kit.loadDay(userId, w) : null;
      if (!w || !day) return null;
      if (w.awaitInput) await repo.setAwaitInput(userId, w.id, null);
      return { w, day, sets: await repo.getWorkoutSets(userId, w.id) };
    });
    // Позначаємо лише показане: не дійшло нічого - 500, і повтор доставки має намалювати Е1.
    const mark = text.then(() => step("mark", () => repo.markUpdateProcessed(ctx.update.update_id, now())), () => undefined);
    const tail = Promise.all([rest, state, mark]);
    kit.waitUntil(tail);
    // Один строк на все після тексту: відлік - від першого очікування.
    let waited: Promise<unknown> | undefined;
    const wait = (): Promise<unknown> => (waited ??= within(tail, PAIN_WAIT_MS));
    try {
      const { alerted } = await text;
      if (!alerted) await step("answer", () => limited((signal) => ctx.answerCallbackQuery(undefined, signal)));
      // База спізнилась - екран не переписуємо: людина вже могла піти далі.
      const s = await Promise.race([state, wait().then(() => undefined)]);
      if (!s) return;
      await step("refresh", async () => {
        if (isStopped(s.day)) {
          await showStop(ctx, s.w, s.day, s.sets);
          await kit.dropKeyboard(ctx);
        } else if (!(await actual(userId, cb, s.day, s.sets))) {
          // Стара кнопка: питаємо про те, що людина робить зараз.
          await kit.edit(ctx, painAsk(await currentCb(userId, s.w, s.day, s.sets)));
        }
      });
    } finally {
      await wait();
    }
  }

  /** Кнопка про вправу й підхід, які на екрані зараз. */
  async function actual(userId: number, cb: PainCb, day: FlowDay, sets: Sets): Promise<Resolved | null> {
    const v = await kit.resolve(userId, day, sets, cb.p, cb.e);
    return v && cb.n === v.rows.length + 1 && kit.isCurrent(day, sets, v.slot) ? v : null;
  }

  /** До 2 мʼякших із дозволених замін; вправа слота теж іде в хід, якщо болить обрана замість неї. */
  async function softer(userId: number, day: FlowDay, sets: Sets, v: Resolved): Promise<Exercise[]> {
    // Не лише сьогоднішні позначки: що боліло за 60 днів, мʼякшим не пропонуємо.
    const hurt = new Set([v.exercise.id, ...(await repo.getPainExerciseIds(userId))]);
    const pool = [v.slot.exercise, ...(await kit.available(userId, day, sets, v.slot))].filter((x) => !hurt.has(x.id));
    const stress = await repo.getStress([v.exercise.id, ...pool.map((x) => x.id)]);
    return pool.filter((x) => isSofter(stress.get(x.id) ?? null, stress.get(v.exercise.id) ?? null)).slice(0, MAX_SOFTER);
  }

  /**
   * Чи почнемо легше хоч одну вправу програми, що сьогодні боліла (тренування вже закрите, тож рахуємо те саме, що покаже екран).
   * Свіжої чи заміни в програмі немає - наступного разу їх не буде. Збій лише прибирає обіцянку: Е3 важливіший.
   */
  async function nextLighter(userId: number, day: FlowDay, hurt: readonly number[]): Promise<boolean> {
    const slots = day.slots.filter((s) => hurt.includes(s.base.id));
    const next = await step("lighter", () => Promise.all(slots.map((s) => prescribeSlot(repo, userId, s.base, s, now()))));
    return next?.some((p) => p.pain?.lighter) ?? false;
  }

  /** Усе, крім [🩹 Болить] і 🛑. */
  async function dispatch(ctx: Context): Promise<string | undefined> {
    const userId = ctx.from!.id;
    const cb = parsePainCb(ctx.callbackQuery?.data ?? "");
    if (!cb) return ANSWER.stale;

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
      const hurt = [...day.pain, ...(e ? [e] : [])].map((p) => p.exerciseId);
      await ctx.reply(painDoneText({ sharp: cb.a === "z", repeats: position(day, sets) !== null, lighter: await nextLighter(userId, day, hurt) }));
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
        const slotOfBefore = day.slots.find((s) => s.id === before.programExerciseId);
        const hurtExercise = (await repo.getExercise(before.exerciseId))!;
        const done = sets.filter((s) => s.exerciseId === before.exerciseId && !s.skipped).map((s) => ({ weightKg: s.weightKg ?? 0, reps: s.reps ?? 0 }));
        const lighter = slotOfBefore !== undefined && (await willStartLighter(repo, userId, hurtExercise, slotOfBefore, done));
        await kit.edit(ctx, { ...r, text: withPainNote(r.text, hurtExercise.nameUk, lighter) });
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
        if (!(await repo.recordPain(userId, w.id, { ...event("mild", exercise.id, sets), lighterKg: kg }, now(), pin))) return current(ANSWER.stale);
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
    /** [🩹 Болить] і 🛑: повз доступ, дедуп і спільні middleware. */
    urgent: (ctx: Context): Promise<void> => (isPainStopCb(ctx.callbackQuery?.data) ? stop(ctx) : open(ctx)),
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
