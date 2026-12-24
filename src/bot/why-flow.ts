// «Чому ця вправа?» (docs/spec/phase-5-why.md; розбір — docs/spec/exercise-guide.md): довідка окремим повідомленням під екраном вправи.
// Екран вправи не редагується, у БД нічого не пишеться, стан тренування не перевіряється; «↩️ Назад» прибирає довідку.
import { GrammyError, type Context } from "grammy";
import type { Exercise, ProgramDay, Repo, WorkoutDay, WorkoutSetRow } from "../db/repo";
import { guideFor } from "../domain/exercise-guide";
import { whyFor } from "../domain/exercise-why";
import { roleLine, type RoleDay, type RoleSwap } from "../domain/guide-role";
import { slotOrder } from "../domain/rest";
import { unitsOf } from "../domain/units";
import { GUIDE_CLOSE_CB, guideKeyboard, guideText } from "./guide-view";
import { position } from "./position";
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
  /**
   * Заміна в сьогоднішньому дні: спершу вже зроблена (записані підходи іншої вправи слота або свіжа вправа, доки замість
   * неї не повернули звичну), далі — можлива на слоті, де людина зараз. Обмеження й місце людини враховує getSubstitutes. Після першого підходу слот закріплено, тож «може замінити» вже неправда (phase-1-flow.md, «Заміна»).
   */
  async function swapToday(userId: number, e: Exercise, today: WorkoutDay, sets: readonly WorkoutSetRow[]): Promise<RoleSwap | null> {
    const facts = (index: number, done: boolean): RoleSwap => {
      const s = today.slots[index]!;
      // Той самий номер, що й на екрані вправи: порядок і кількість сьогоднішні.
      const order = slotOrder(today.slots, s.id);
      return { nameUk: s.base.nameUk, position: order.index + 1, slotCount: order.count, sets: s.sets, repMin: s.repMin, repMax: s.repMax, done };
    };
    const row = sets.find((s) => s.exerciseId === e.id);
    const made = row ? today.slots.findIndex((s) => s.id === row.programExerciseId) : -1;
    if (made >= 0) return facts(made, true);
    const fresh = today.slots.findIndex((s) => s.fresh && s.exercise.id === e.id && !sets.some((r) => r.programExerciseId === s.id));
    if (fresh >= 0) return facts(fresh, true);
    const pos = position(today, sets);
    if (!pos || pos.rows.length > 0) return null;
    return (await repo.getSubstitutes(userId, pos.slot.base.id)).some((x) => x.id === e.id) ? facts(pos.index, false) : null;
  }

  /** Рядок «Для тебе» з програми й профілю. Збій читання не забирає сам розбір: рядка просто немає. */
  async function personal(userId: number, e: Exercise): Promise<string | null> {
    try {
      const [profile, program, active] = await Promise.all([repo.getProfile(userId), repo.getActiveProgram(userId), repo.getActiveWorkout(userId)]);
      const loaded = await Promise.all((program?.days ?? []).map((d) => repo.getProgramDay(userId, d.code)));
      const days = loaded.filter((d): d is ProgramDay => d !== null);
      const today = days.find((d) => d.code === active?.dayCode);
      const planned = today?.slots.some((s) => s.exercise.id === e.id) ?? false;
      const day = active && today && !planned ? await repo.getWorkoutDay(userId, active) : null;
      const swap = active && day ? await swapToday(userId, e, day, await repo.getWorkoutSets(userId, active.id)) : null;
      return roleLine({
        exerciseId: e.id,
        kind: e.kind ?? null,
        bodyweight: e.equipment === "bodyweight",
        units: unitsOf(e),
        days: days.map(toRoleDay),
        activeDayCode: today?.code ?? null,
        swap,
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
        answer = undefined; // збій відправки — не «Кнопка застаріла»: про нього скаже replyFailure
        await ctx.reply(guideText(exercise.nameUk, short, guide, await personal(ctx.from!.id, exercise)), { reply_markup: guideKeyboard() });
      } finally {
        await ctx.answerCallbackQuery(answer);
      }
    },
  };
}
