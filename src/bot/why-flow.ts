// «Чому ця вправа?» (docs/spec/phase-5-why.md, розділ 3): довідка спливним вікном поверх екрана вправи.
// Екран не редагується, у БД нічого не пишеться, стан тренування не перевіряється.
import type { Context } from "grammy";
import type { Repo } from "../db/repo";
import { whyFor } from "../domain/exercise-why";
import { ANSWER } from "./texts";

/** `h:<exercise_id>`; окремий маршрут, не в FIELDS callbacks.ts (інакше dispatch зняв би клавіатуру). */
export const isWhyCb = (d: string): boolean => /^h:\d{1,10}$/.test(d);
export const whyCb = (exerciseId: number): string => `h:${exerciseId}`;

export function createWhyFlow(repo: Repo) {
  return {
    /** Рівно один answerCallbackQuery, навіть коли читання каталогу впало. */
    async callback(ctx: Context): Promise<void> {
      let text: string | null = null;
      try {
        const id = Number(ctx.callbackQuery!.data!.slice(2));
        const exercise = await repo.getExercise(id);
        text = exercise ? whyFor(exercise.slug) : null;
      } finally {
        await ctx.answerCallbackQuery(text ? { text, show_alert: true } : { text: ANSWER.stale });
      }
    },
  };
}
