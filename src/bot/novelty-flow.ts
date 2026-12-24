// Новизна (docs/spec/phase-7.md): вибір свіжої вправи на старті, одноразова пропозиція рівня, кнопки `z:…`.
// Нічого не змінює без згоди: рівень `off` і NULL — той самий бот, що до Фази 7.
import { GrammyError, InlineKeyboard, type Context } from "grammy";
import { NOVELTY_OFFER_AFTER } from "../config";
import { parseLimits, type ProfileRow, type Repo } from "../db/repo";
import { canAddSets, pickFresh, type Novelty } from "../domain/novelty";
import type { PlanProfile } from "../domain/plan";
import { NOVELTY_BTN, NOVELTY_STALE, noveltyOfferText, noveltySavedText } from "./texts";

const LEVEL_CB = /^z:l:(off|some|more)$/;
export const isNoveltyCb = (data: string): boolean => data.startsWith("z:");

/** [Трохи] [Більше] / [Без змін]; `prefix` — чия це кнопка: картка (`z:l:`) чи налаштування (`s:n:`). */
export const noveltyLevelRows = (prefix: string): InlineKeyboard =>
  new InlineKeyboard().text(NOVELTY_BTN.some, `${prefix}some`).text(NOVELTY_BTN.more, `${prefix}more`).row().text(NOVELTY_BTN.off, `${prefix}off`);

const planProfile = (p: ProfileRow | null): PlanProfile => ({
  goal: p?.goal ?? null,
  level: p?.level ?? null,
  daysPerWeek: p?.daysPerWeek ?? null,
  sessionMin: p?.sessionMin ?? null,
  place: p?.place ?? null,
  limits: parseLimits(p?.limits),
});

/** Свіжі вправи тренування, що починається; збій вибору не зупиняє старту — тренування звичайне. */
export async function chooseFresh(repo: Repo, userId: number, level: Novelty, dayId: number, profile: ProfileRow | null): Promise<{ slotId: number; exerciseId: number }[]> {
  if (level === "off") return [];
  try {
    const { program, catalog, history } = await repo.getNoveltyContext(userId);
    const day = program.find((d) => d.id === dayId);
    return day ? pickFresh({ level, day, program, catalog, profile: planProfile(profile), history }) : [];
  } catch (e) {
    console.warn("novelty_failed", { error: e instanceof Error ? e.name : typeof e });
    return [];
  }
}

export function createNoveltyFlow(repo: Repo, now: () => number, enabled: boolean) {
  return {
    /**
     * Після оцінки: одноразова пропозиція рівня. Заявка в БД — до відправки, тож двох карток не буває; відправка не
     * вдалась — заявку знято, спитаємо наступного разу. Збій не чіпає підсумку, який людина вже бачить.
     */
    async offerLevel(ctx: Context): Promise<void> {
      if (!enabled) return;
      const userId = ctx.from!.id;
      try {
        const at = now();
        if (!(await repo.claimNoveltyOffer(userId, NOVELTY_OFFER_AFTER, at))) return;
        try {
          const [{ program, catalog }, profile] = await Promise.all([repo.getNoveltyContext(userId), repo.getProfile(userId)]);
          await ctx.reply(noveltyOfferText(canAddSets(program, catalog, planProfile(profile))), { reply_markup: noveltyLevelRows("z:l:") });
        } catch (e) {
          await repo.releaseNoveltyOffer(userId, at);
          throw e;
        }
      } catch (e) {
        console.warn("novelty_offer_failed", { error: e instanceof Error ? e.name : typeof e });
      }
    },

    /** Кнопки `z:…`: рівно один answerCallbackQuery; вимкнено, чуже чи битий формат — «неактуально», без запису. */
    async callback(ctx: Context): Promise<void> {
      let answer: string | undefined = NOVELTY_STALE;
      try {
        const level = LEVEL_CB.exec(ctx.callbackQuery?.data ?? "")?.[1] as Novelty | undefined;
        if (enabled && level && (await repo.setNovelty(ctx.from!.id, level))) {
          answer = undefined;
          try {
            await ctx.editMessageText(noveltySavedText(level));
          } catch (e) {
            // Друге натискання: повідомлення вже таке саме.
            if (!(e instanceof GrammyError && /not modified/i.test(e.description))) throw e;
          }
        }
      } finally {
        await ctx.answerCallbackQuery(answer ? { text: answer } : undefined);
      }
    },
  };
}
