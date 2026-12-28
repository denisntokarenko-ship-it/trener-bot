// Картки після оцінки, коли болить (docs/spec/phase-8-pain.md, розділ 3 і правила 4-5). Одна: заміна в програмі після повторного
// болю вправи, а коли її нема - обмеження, якщо болять різні вправи на одну зону. Пропозиція заміни - рядок novelty_offers,
// тож «Замінити» проходить чинні перевірки `decideNoveltyOffer`; рівень новизни на картки не впливає.
import { InlineKeyboard, type Context } from "grammy";
import { parseLimits, type Repo, type Workout } from "../db/repo";
import { candidates, rankPool } from "../domain/novelty";
import { PAIN_HOLD, isSofter, painGuard, repeatedlyHurt, restrictionFrom, type PainGuard, type PainRow } from "../domain/pain";
import { planProfile } from "./novelty-flow";
import { cardAdvice } from "./limit-warning";
import { limitCardCb } from "./pain-view";
import { PAIN_CARD_BTN, PAIN_LIMIT_BTN, painCardText, painLimitText } from "./texts";

const CARD_CB = /^e:c:(\d{1,10}):([yn])$/;

export function parseCardCb(data: string): { id: number; yes: boolean } | null {
  const m = CARD_CB.exec(data);
  return m && { id: Number(m[1]), yes: m[2] === "y" };
}

export interface PainCard {
  send(ctx: Context): Promise<void>;
}

type Marks = readonly PainRow[];

const failed = (e: unknown): void => console.warn("pain_card_failed", { error: e instanceof Error ? e.name : typeof e });

export function createPainCard(repo: Repo, now: () => number) {
  async function swapCard(userId: number, marks: Marks, since: number): Promise<PainCard | null> {
    const hurt = repeatedlyHurt(marks, since);
    if (hurt.length === 0) return null;
    const [context, profile, program] = await Promise.all([repo.getNoveltyContext(userId), repo.getProfile(userId), repo.getActiveProgram(userId)]);
    if (!program) return null;
    const input = { program: context.program, catalog: context.catalog, profile: planProfile(profile), hurt: context.hurt };
    const slotsOf = (id: number) => context.program.flatMap((d) => d.slots.filter((s) => s.exerciseId === id));
    const own = hurt.filter((id) => slotsOf(id).length > 0 && context.catalog.has(id));
    const zones = await repo.getStress(own);
    // Картка одна: якщо заміну хоч однієї з них спиняє 🛑, порада показатись лікарю йде раніше за заміну іншої, хай там біль і свіжіший.
    for (const id of own) {
      const advice = await cardAdvice(repo, marks, zones.get(id) ?? null, now(), id);
      if (advice !== null) return { send: async (ctx) => void (await ctx.reply(advice)) };
    }
    for (const id of own) {
      const slots = slotsOf(id);
      const ex = context.catalog.get(id)!;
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

  async function limitCard(userId: number, marks: Marks, since: number): Promise<PainCard | null> {
    const ids = [...new Set(marks.map((m) => m.exerciseId))];
    if (ids.length < 2) return null;
    const [stress, profile] = await Promise.all([repo.getStress(ids), repo.getProfile(userId)]);
    const found = restrictionFrom(marks, since, stress, parseLimits(profile?.limits));
    if (!found) return null;
    const { flag } = found;
    // Пораду Е2 не помʼякшуємо: 🛑 незакрита або на ту саму зону - не пропонуємо тренуватись за новим планом, а кажемо показатись лікарю.
    const advice = await cardAdvice(repo, marks, [flag], now());
    if (advice !== null) return { send: async (ctx) => void (await ctx.reply(advice)) };
    const names = new Map((await repo.getExercises(found.ids)).map((e) => [e.id, e.nameUk]));
    const text = painLimitText(names.get(found.ids[0])!, names.get(found.ids[1])!, flag);
    const keyboard = new InlineKeyboard().text(PAIN_LIMIT_BTN.yes, limitCardCb(flag, true)).row().text(PAIN_LIMIT_BTN.no, limitCardCb(flag, false));
    return { send: async (ctx) => void (await ctx.reply(text, { reply_markup: keyboard })) };
  }

  async function pick(userId: number, marks: Marks, since: number): Promise<PainCard | null> {
    // Без нового болю карток немає (правило 4) - і зайвих запитів теж.
    if (!marks.some((m) => m.at > since)) return null;
    return (await swapCard(userId, marks, since)) ?? (await limitCard(userId, marks, since));
  }

  return {
    /**
     * Картка після своєчасної оцінки тренування `w` (null - немає про що) і чого через біль не робить новизна. Рішення одне й до
     * запису: є картка - новизна мовчить, а не дописує підхід поруч із порадою про лікаря. Збій не чіпає ні оцінки, ні підсумку.
     */
    async after(userId: number, w: Workout): Promise<{ card: PainCard | null; guard: PainGuard }> {
      try {
        const { marks, since } = await repo.getPainCardInput(userId, w.startedAt);
        const card = await pick(userId, marks, since);
        const guard = painGuard(marks, now());
        return card ? { card: { send: (ctx) => card.send(ctx).catch(failed) }, guard: { ...guard, quiet: true } } : { card: null, guard };
      } catch (e) {
        failed(e);
        return { card: null, guard: PAIN_HOLD };
      }
    },

    /** Те саме обмеження для пізньої оцінки: карток вона не дає. */
    async guard(userId: number): Promise<PainGuard> {
      try {
        return painGuard(await repo.getPainRows(userId), now());
      } catch (e) {
        failed(e);
        return PAIN_HOLD;
      }
    },
  };
}
