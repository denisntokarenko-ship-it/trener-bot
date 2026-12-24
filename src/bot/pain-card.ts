// Картка заміни в програмі після повторного болю (docs/spec/phase-8-pain.md, розділ 3 і правила 4-5). Пропозиція - рядок
// novelty_offers, тож «Замінити» проходить чинні перевірки `decideNoveltyOffer`; рівень новизни на картку не впливає.
import { InlineKeyboard, type Context } from "grammy";
import type { Repo, Workout } from "../db/repo";
import { candidates, rankPool } from "../domain/novelty";
import { isSofter, repeatedlyHurt } from "../domain/pain";
import { planProfile } from "./novelty-flow";
import { PAIN_CARD_BTN, painCardText, painSharpCardText } from "./texts";

const CARD_CB = /^e:c:(\d{1,10}):([yn])$/;

export function parseCardCb(data: string): { id: number; yes: boolean } | null {
  const m = CARD_CB.exec(data);
  return m && { id: Number(m[1]), yes: m[2] === "y" };
}

export interface PainCard {
  send(ctx: Context): Promise<void>;
}

const failed = (e: unknown): void => console.warn("pain_card_failed", { error: e instanceof Error ? e.name : typeof e });

export function createPainCard(repo: Repo, now: () => number) {
  async function pick(userId: number, w: Workout): Promise<PainCard | null> {
    const { marks, since } = await repo.getPainCardInput(userId, w.startedAt);
    const hurt = repeatedlyHurt(marks, since);
    if (hurt.length === 0) return null;
    const [context, profile, program] = await Promise.all([repo.getNoveltyContext(userId), repo.getProfile(userId), repo.getActiveProgram(userId)]);
    if (!program) return null;
    const input = { program: context.program, catalog: context.catalog, profile: planProfile(profile), hurt: context.hurt };
    const stopped = (id: number): boolean => marks.some((m) => m.exerciseId === id && m.level === "sharp");
    // Картка одна: порада показатись лікарю йде раніше за заміну іншої вправи, хай там біль і свіжіший.
    for (const id of [...hurt.filter(stopped), ...hurt.filter((x) => !stopped(x))]) {
      const slots = context.program.flatMap((d) => d.slots.filter((s) => s.exerciseId === id));
      const ex = context.catalog.get(id);
      if (slots.length === 0 || !ex) continue;
      if (stopped(id)) return { send: async (ctx) => void (await ctx.reply(painSharpCardText(ex.nameUk))) };
      // Заміна йде в усі слоти з цією вправою: кандидат має годитися кожному.
      const [first, ...rest] = slots.map((s) => candidates(s, [ex.pool], input, new Set()));
      const list = first!.filter((c) => rest.every((other) => other.some((x) => x.id === c.id)));
      const stress = await repo.getStress([id, ...list.map((c) => c.id)]);
      const current = stress.get(id) ?? null;
      const best = rankPool(list.filter((c) => isSofter(stress.get(c.id) ?? null, current)), ex.kind, new Map())[0];
      if (!best) return { send: async (ctx) => void (await ctx.reply(painCardText(ex.nameUk, null))) };
      const less = (current ?? []).filter((s) => !(stress.get(best.id) ?? []).includes(s));
      const text = painCardText(ex.nameUk, { to: context.catalog.get(best.id)!.nameUk, less });
      return {
        send: async (ctx) => {
          const offer = await repo.createNoveltyOffer(userId, { programId: program.id, kind: "swap", slotId: slots[0]!.id, payload: { a: slots.map((s) => [s.id, id, best.id]), b: [] }, anyLevel: true }, now());
          if (offer === null) return;
          try {
            await ctx.reply(text, { reply_markup: new InlineKeyboard().text(PAIN_CARD_BTN.yes, `e:c:${offer}:y`).text(PAIN_CARD_BTN.no, `e:c:${offer}:n`) });
          } catch (e) {
            await repo.deleteNoveltyOffer(userId, offer);
            throw e;
          }
        },
      };
    }
    return null;
  }

  return {
    /** Картка після своєчасної оцінки тренування `w`; null - немає про що. Збій не чіпає ні оцінки, ні підсумку. */
    async after(userId: number, w: Workout): Promise<PainCard | null> {
      try {
        const card = await pick(userId, w);
        return card && { send: (ctx) => card.send(ctx).catch(failed) };
      } catch (e) {
        failed(e);
        return null;
      }
    },
  };
}
