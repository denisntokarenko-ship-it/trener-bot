// «Чому ця вправа?» (docs/spec/phase-5-why.md; розбір — docs/spec/exercise-guide.md): довідка окремим повідомленням під екраном вправи.
// Екран вправи не редагується, у БД нічого не пишеться, стан тренування не перевіряється; «↩️ Назад» прибирає довідку.
import { GrammyError, type Context } from "grammy";
import type { Exercise, ProgramDay, Repo } from "../db/repo";
import { guideFor } from "../domain/exercise-guide";
import { whyFor } from "../domain/exercise-why";
import { roleLine, type RoleDay } from "../domain/guide-role";
import { unitsOf } from "../domain/units";
import { GUIDE_CLOSE_CB, guideKeyboard, guideText } from "./guide-view";
import { ANSWER, dayName } from "./texts";

/** `h:<exercise_id>` або `h:x` («Назад»); окремий маршрут, не в FIELDS callbacks.ts (інакше dispatch зняв би клавіатуру). */
export const isWhyCb = (d: string): boolean => d === GUIDE_CLOSE_CB || /^h:\d{1,10}$/.test(d);
export const whyCb = (exerciseId: number): string => `h:${exerciseId}`;

const toRoleDay = (d: ProgramDay): RoleDay => ({
  code: d.code,
  name: dayName(d),
  slots: d.slots.map((s) => ({
    exerciseId: s.exercise.id,
    nameUk: s.exercise.nameUk,
    muscleGroup: s.exercise.muscleGroup,
    kind: s.exercise.kind ?? null,
    sets: s.sets,
    repMin: s.repMin,
    repMax: s.repMax,
  })),
});

export function createWhyFlow(repo: Repo) {
  /** Рядок «Для тебе» з програми й профілю. Збій читання не забирає сам розбір: рядка просто немає. */
  async function personal(userId: number, e: Exercise): Promise<string | null> {
    try {
      const [profile, program, active] = await Promise.all([repo.getProfile(userId), repo.getActiveProgram(userId), repo.getActiveWorkout(userId)]);
      const loaded = await Promise.all((program?.days ?? []).map((d) => repo.getProgramDay(userId, d.code)));
      const days = loaded.filter((d): d is ProgramDay => d !== null);
      const today = days.find((d) => d.code === active?.dayCode);
      let replaces: string | null = null;
      if (today && !days.some((d) => d.slots.some((s) => s.exercise.id === e.id))) {
        const subs = await Promise.all(today.slots.map((s) => repo.getSubstitutes(s.exercise.id)));
        const i = subs.findIndex((list) => list.some((x) => x.id === e.id));
        replaces = today.slots[i]?.exercise.nameUk ?? null;
      }
      return roleLine({
        exerciseId: e.id,
        kind: e.kind ?? null,
        units: unitsOf(e),
        days: days.map(toRoleDay),
        activeDayCode: today?.code ?? null,
        replaces,
        goal: profile?.goal ?? null,
      });
    } catch (err) {
      console.warn("guide_personal_failed", { error: err instanceof Error ? err.name : typeof err });
      return null;
    }
  }

  /** «Назад»: прибирає повідомлення з розбором. Старше за 48 годин Telegram не видаляє — тоді знімаємо лише кнопку. */
  async function close(ctx: Context): Promise<void> {
    try {
      await ctx.deleteMessage();
    } catch (err) {
      if (!(err instanceof GrammyError)) throw err;
      try {
        await ctx.editMessageReplyMarkup();
      } catch (e) {
        if (!(e instanceof GrammyError)) throw e; // повідомлення вже немає — нічого прибирати
      }
    }
  }

  return {
    /** Рівно один answerCallbackQuery, навіть коли читання каталогу чи відправка впали. */
    async callback(ctx: Context): Promise<void> {
      const data = ctx.callbackQuery!.data!;
      let answer: { text: string } | undefined;
      try {
        if (data === GUIDE_CLOSE_CB) {
          await close(ctx);
          return;
        }
        answer = { text: ANSWER.stale };
        const exercise = await repo.getExercise(Number(data.slice(2)));
        const short = exercise && whyFor(exercise.slug);
        const guide = exercise && guideFor(exercise.slug);
        if (!exercise || !short || !guide) return;
        await ctx.reply(guideText(exercise.nameUk, short, guide, await personal(ctx.from!.id, exercise)), { reply_markup: guideKeyboard() });
        answer = undefined;
      } finally {
        await ctx.answerCallbackQuery(answer);
      }
    },
  };
}
