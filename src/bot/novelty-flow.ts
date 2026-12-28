// Новизна (docs/spec/phase-7.md): вибір свіжої вправи на старті; після оцінки — ±1 підхід і не більше однієї картки
// (рівень → оновлення блоку → важчий варіант чи повернення → заміна опори → виклик дня); кнопки `z:…`.
// Нічого не змінює без згоди: рівень `off` і NULL — той самий бот, що до Фази 7.
import { GrammyError, InlineKeyboard, type Context } from "grammy";
import { CARD_MIN_DONE, NOVELTY_OFFER_AFTER } from "../config";
import { parseLimits, type NoveltyContext, type NoveltyState, type OfferKind, type OfferPayload, type ProfileRow, type Repo, type Workout, type WorkoutSetRow } from "../db/repo";
import { guideFor } from "../domain/exercise-guide";
import {
  CHALLENGES, blockDue, blockGrowth, blockVariants, canAddSets, challengeDue, challengeOptions, ladderOffer, noveltyLevel, pickChallenge, pickFresh, setsChange, swapOffer,
  type CardInput, type Novelty, type Offer, type Swap,
} from "../domain/novelty";
import { painGuard, type PainGuard } from "../domain/pain";
import { fitsProfile, type PlanProfile } from "../domain/plan";
import { cardAdvice } from "./limit-warning";
import {
  BTN, CHALLENGE_SKIPPED, NOVELTY_BTN, NOVELTY_STALE, OFFER_BTN, OFFER_KEPT, OFFER_MSG, blockOfferText, challengeDoneText, challengeText, noveltyOfferText, noveltySavedText, offerAppliedText, offerText, painSwapStoppedText, setsChangeLine,
} from "./texts";

const LEVEL_CB = /^z:l:(off|some|more)$/;
const OFFER_CB = /^z:o:([1-9]\d{0,14}):([abn])$/;
const CHALLENGE_CB = /^z:c:([1-9]\d{0,14}):(s|[1-9]\d{0,2})$/;
export const isNoveltyCb = (data: string): boolean => data.startsWith("z:");

/** [Трохи] [Більше] / [Без змін]; `prefix` — чия це кнопка: картка (`z:l:`) чи налаштування (`s:n:`). */
export const noveltyLevelRows = (prefix: string): InlineKeyboard =>
  new InlineKeyboard().text(NOVELTY_BTN.some, `${prefix}some`).text(NOVELTY_BTN.more, `${prefix}more`).row().text(NOVELTY_BTN.off, `${prefix}off`);

export const planProfile = (p: ProfileRow | null): PlanProfile => ({
  goal: p?.goal ?? null,
  level: p?.level ?? null,
  daysPerWeek: p?.daysPerWeek ?? null,
  sessionMin: p?.sessionMin ?? null,
  place: p?.place ?? null,
  limits: parseLimits(p?.limits),
});

/** Свіжі вправи тренування, що починається; збій вибору не зупиняє старту — тренування звичайне. Після 🛑 свіжих немає. */
export async function chooseFresh(repo: Repo, userId: number, level: Novelty, dayId: number, profile: ProfileRow | null, now: number): Promise<{ slotId: number; exerciseId: number }[]> {
  if (level === "off") return [];
  try {
    const { program, catalog, history, hurt, pain: marks } = await repo.getNoveltyContext(userId);
    const day = program.find((d) => d.id === dayId);
    const pain = painGuard(marks, now);
    return day && !pain.quiet ? pickFresh({ level, day, program, catalog, profile: planProfile(profile), history, hurt, pain }) : [];
  } catch (e) {
    console.warn("novelty_failed", { error: e instanceof Error ? e.name : typeof e });
    return [];
  }
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

/** Що робити після оцінки: рядки в підсумок, картка після нього, `cancel` — підсумок не дійшов. */
export interface AfterRating {
  notes: string[];
  sendCard(ctx: Context): Promise<void>;
  cancel(): Promise<void>;
}
/** Яка це оцінка: `late` - наступного дня, `hurt` - у тренуванні щось боліло, `guard` - чого не робимо через колишній біль. */
interface Rated {
  late: boolean;
  hurt: boolean;
  guard: PainGuard;
}
const NOTHING: AfterRating = { notes: [], sendCard: async () => undefined, cancel: async () => undefined };

interface Card {
  kind: OfferKind;
  slotId: number | null;
  payload: OfferPayload;
  text: string;
  keyboard: (id: number) => InlineKeyboard;
}

/** Назви замін. Вправа стоїть у двох днях програми — підписуємо, у якому міняємо: в іншому вона лишається. */
function swapNames({ program, dayNames, catalog }: Pick<NoveltyContext, "program" | "dayNames" | "catalog">, pairs: OfferPayload["a"]): { from: string; to: string }[] {
  const name = (id: number): string => catalog.get(id)?.nameUk ?? "";
  return pairs.map(([slotId, from, to]) => {
    const day = program.filter((d) => d.slots.some((s) => s.exerciseId === from)).length > 1 ? program.find((d) => d.slots.some((s) => s.id === slotId)) : undefined;
    return { from: day ? `${name(from)} (${dayNames.get(day.id) ?? ""})` : name(from), to: name(to) };
  });
}

export function createNoveltyFlow(repo: Repo, now: () => number, enabled: boolean) {
  /** Одноразова пропозиція рівня; заявку вже взято. Відправка не вдалась — знімаємо її, спитаємо наступного разу. */
  async function sendLevel(ctx: Context, userId: number, claimedAt: number): Promise<void> {
    try {
      const [{ program, catalog }, profile] = await Promise.all([repo.getNoveltyContext(userId), repo.getProfile(userId)]);
      await ctx.reply(noveltyOfferText(canAddSets(program, catalog, planProfile(profile))), { reply_markup: noveltyLevelRows("z:l:") });
    } catch (e) {
      await repo.releaseNoveltyOffer(userId, claimedAt);
      throw e;
    }
  }

  /** Перша картка, що підходить; `blockEmpty` — блок скінчився, та міняти нема на що (лічильник однаково йде з нуля). */
  function chooseCard(s: NoveltyState, input: Omit<CardInput, "offered">): { card: Card | null; blockEmpty: boolean } {
    const name = (id: number): string => s.catalog.get(id)?.nameUk ?? "";
    const names = (swaps: readonly Swap[]) => swapNames(s, pairs(swaps));
    const pairs = (swaps: readonly Swap[]): OfferPayload["a"] => swaps.map((x) => [x.slotId, x.from, x.to]);

    const since = Math.max(s.programCreatedAt, ...s.offers.filter((o) => o.kind === "block").map((o) => o.createdAt));
    const inBlock = s.doneStarts.filter((t) => t > since).length;
    let blockEmpty = false;
    if (blockDue(s.doneStarts, since, input.profile.daysPerWeek)) {
      const { a, b } = blockVariants({ ...input, history: s.history });
      if (a.length > 0) {
        const grown = blockGrowth(s.program, s.catalog, s.sessions, since).map((g) => ({ name: name(g.exerciseId), first: g.first, last: g.last, bodyweight: s.catalog.get(g.exerciseId)?.equipment === "bodyweight" }));
        const keyboard = (id: number): InlineKeyboard => {
          const kb = new InlineKeyboard().text(OFFER_BTN.a, `z:o:${id}:a`);
          if (b.length > 0) kb.text(OFFER_BTN.b, `z:o:${id}:b`);
          return kb.row().text(OFFER_BTN.keepBlock, `z:o:${id}:n`);
        };
        return { card: { kind: "block", slotId: null, payload: { a: pairs(a), b: pairs(b) }, text: blockOfferText({ workouts: inBlock, grown, a: names(a), b: names(b) }), keyboard }, blockEmpty };
      }
      blockEmpty = true;
    }
    // Щойно вирішили — даємо попрацювати.
    if (inBlock < CARD_MIN_DONE) return { card: null, blockEmpty };
    const placed = s.offers.flatMap((o) => (o.status === "a" || o.status === "b" ? o.payload[o.status].map(([slotId, , to]) => ({ slotId, to, at: o.decidedAt ?? o.createdAt })) : []));
    const card: CardInput = { ...input, placed, offered: s.offers.flatMap((o) => (o.kind !== "block" && o.slotId !== null && o.createdAt >= since ? [{ kind: o.kind, slotId: o.slotId, from: o.payload.a[0]![1] }] : [])) };
    const accepted = s.offers.flatMap((o) => (o.kind === "harder" && o.status === "a" ? [{ slotId: o.payload.a[0]![0], from: o.payload.a[0]![1], to: o.payload.a[0]![2], decidedAt: o.decidedAt ?? o.createdAt }] : []));
    const offer: Offer | null = ladderOffer(card, accepted) ?? swapOffer(card);
    if (!offer) return { card: null, blockEmpty };
    const to = s.catalog.get(offer.to)!;
    const easier = offer.kind === "harder" ? (guideFor(to.slug)?.easier ?? null) : null;
    return {
      card: {
        kind: offer.kind, slotId: offer.slotId, payload: { a: pairs([offer]), b: [] },
        text: offerText(offer.why, names([offer])[0]!.from, to.nameUk, s.catalog.get(offer.from)?.equipment === "bodyweight", easier),
        keyboard: (id) => new InlineKeyboard().text(offer.kind === "easier" ? OFFER_BTN.back : OFFER_BTN.take, `z:o:${id}:a`).text(OFFER_BTN.keep, `z:o:${id}:n`),
      },
      blockEmpty,
    };
  }

  /** Виклик дня — остання в черзі: лише коли іншої картки немає. Програми, прогресії й лічильників не чіпає. */
  async function sendChallenge(ctx: Context, userId: number, w: Workout, s: NoveltyState, input: Omit<CardInput, "offered">, guard: PainGuard): Promise<void> {
    if (!challengeDue({ level: input.level, doneNumber: s.doneStarts.length, effort: w.effort })) return;
    // Зона, що болить, - як обмеження: виклику на неї немає, доки біль не закрито.
    const c = pickChallenge([...(input.profile.limits ?? []), ...guard.zones], s.challenges);
    if (!c) return;
    const values = s.challenges.flatMap((x) => (x.code === c.code && x.value !== null ? [x.value] : []));
    const record = values.length ? Math.max(...values) : null;
    const id = await repo.createChallenge(userId, w.id, c.code, record, now());
    if (id === null) return;
    const kb = new InlineKeyboard();
    for (const v of challengeOptions(c, record)) kb.text(String(v), `z:c:${id}:${v}`);
    try {
      await ctx.reply(challengeText(c, record), { reply_markup: kb.row().text(BTN.skip, `z:c:${id}:s`) });
    } catch (e) {
      await repo.deleteChallenge(userId, id);
      throw e;
    }
  }

  /** `z:c:<id>:<число|s>`; числа — лише з кнопок цього виклику. */
  async function answerChallenge(ctx: Context, userId: number, id: number, raw: string): Promise<string | undefined> {
    const row = await repo.getChallenge(userId, id);
    const c = row && CHALLENGES.find((x) => x.code === row.code);
    if (!row || !c) return NOVELTY_STALE;
    const value = raw === "s" ? null : Number(raw);
    if (value !== null && !challengeOptions(c, row.record).includes(value)) return NOVELTY_STALE;
    if (!(await repo.decideChallenge(userId, id, value, now()))) {
      // Вирішений раніше або погашений «Без змін»: кнопки вже ні до чого. «Вже вибрано» — лише коли є записаний результат.
      await quietEdit(() => ctx.editMessageReplyMarkup());
      return (await repo.getChallenge(userId, id))?.status === "done" ? OFFER_MSG.already : NOVELTY_STALE;
    }
    await quietEdit(() => ctx.editMessageText(value === null ? CHALLENGE_SKIPPED : challengeDoneText(c, value, row.best)));
    return undefined;
  }

  /** Рядок у БД — до відправки (id потрібен кнопкам); не дійшла — рядок прибираємо, нагода лишається. */
  async function sendOffer(ctx: Context, userId: number, w: Workout, s: NoveltyState, input: Omit<CardInput, "offered">, guard: PainGuard): Promise<void> {
    const { card, blockEmpty } = chooseCard(s, input);
    if (blockEmpty) await repo.createNoveltyOffer(userId, { programId: s.programId, kind: "block", slotId: null, payload: { a: [], b: [] }, status: "expired" }, now());
    if (!card) return sendChallenge(ctx, userId, w, s, input, guard);
    const id = await repo.createNoveltyOffer(userId, { programId: s.programId, kind: card.kind, slotId: card.slotId, payload: card.payload }, now());
    if (id === null) return;
    try {
      await ctx.reply(card.text, { reply_markup: card.keyboard(id) });
    } catch (e) {
      await repo.deleteNoveltyOffer(userId, id);
      throw e;
    }
  }

  async function afterRating(userId: number, w: Workout, sets: readonly WorkoutSetRow[], { late, hurt, guard }: Rated): Promise<AfterRating> {
    const at = now();
    // Боліло - ні карток, ні ±1 підходу, ні запитань. Серія оцінок таке тренування теж не рахує (`getNoveltyState`).
    if (hurt) return NOTHING;
    // Пізня оцінка карток не дає, тож і заявки на рівень не бере. Після 🛑 - теж.
    const saved = late || guard.quiet ? { claimed: false, ...(await repo.getNovelty(userId)) } : await repo.claimNoveltyOffer(userId, w.id, NOVELTY_OFFER_AFTER, at);
    if (saved.claimed) return { notes: [], sendCard: (ctx) => sendLevel(ctx, userId, at), cancel: () => repo.releaseNoveltyOffer(userId, at) };
    const level = noveltyLevel(saved.novelty, enabled);
    if (level === "off") return NOTHING;
    const [state, row] = await Promise.all([repo.getNoveltyState(userId), repo.getProfile(userId)]);
    const day = state?.program.find((d) => d.id === w.programDayId);
    if (!state || !day) return NOTHING;
    const starts = state.history.filter((h) => h.slots.some((x) => x.rows.some((r) => !r.skipped))).map((h) => h.startedAt);
    const input: Omit<CardInput, "offered"> = {
      level, day, program: state.program, catalog: state.catalog, profile: planProfile(row), history: state.history, hurt: state.hurt,
      justDone: new Set(sets.filter((x) => !x.skipped).map((x) => x.exerciseId)),
      sessions: { byExercise: state.sessions, starts, at: w.startedAt, tz: saved.tz ?? "Europe/Kyiv" },
    };
    const notes: string[] = [];
    const next = setsChange({ ...input, recent: state.recent });
    // Після 🛑 підхід можна лише зняти.
    const change = next && guard.quiet && next.to > next.from ? null : next;
    // Рядок — лише коли запис відбувся: нове тренування могло початись раніше.
    if (change && (await repo.changeSlotSets(userId, change.slotId, change.from, change.to))) {
      const slots = day.slots.map((s) => (s.id === change.slotId ? { ...s, sets: change.to } : s));
      input.day = { ...day, slots };
      input.program = state.program.map((d) => (d.id === day.id ? input.day : d));
      const exerciseId = day.slots.find((s) => s.id === change.slotId)!.exerciseId;
      // Опорі щойно змінили підходи (+1 чи −1): міняти її в ту саму мить — суперечити собі.
      input.justDone = new Set([...input.justDone].filter((id) => id !== exerciseId));
      // Вправа у двох днях — називаємо день: «наступного разу» там інша кількість підходів.
      const name = swapNames(state, [[change.slotId, exerciseId, exerciseId]])[0]!.from;
      notes.push(setsChangeLine(name, change.from, change.to));
    }
    // Скорочене тренування карток не дає; за пізньої оцінки `sendCard` не викликає потік.
    const quiet = guard.quiet || state.recent.at(-1)?.shortened !== false;
    return { ...NOTHING, notes, sendCard: async (ctx) => (quiet ? undefined : sendOffer(ctx, userId, w, state, input, guard)) };
  }

  /**
   * `z:o:<id>:<a|b|n>`; повертає відповідь на натискання. `novelty` - картка новизни, а не болю: показану до 🛑 після неї вже не
   * приймаємо (повернутись до легшого варіанта можна). Картку про біль 🛑 спиняє за тим самим правилом, що й показ (`blockingStop`).
   */
  async function decide(ctx: Context, userId: number, id: number, choice: "a" | "b" | "n", novelty: boolean): Promise<string | undefined> {
    const offer = await repo.getNoveltyOffer(userId, id);
    if (!offer) return NOVELTY_STALE;
    let applied: { from: string; to: string }[] = [];
    if (choice !== "n" && offer.status === "pending") {
      // Обмеження, рівень чи місце могли змінити після картки: звіряємо всю заміну за поточним профілем.
      const [context, profile] = await Promise.all([repo.getNoveltyContext(userId), repo.getProfile(userId)]);
      const { catalog } = context;
      const from = offer.payload[choice][0]?.[1];
      if (!novelty && from !== undefined) {
        const advice = await cardAdvice(repo, context.pain, (await repo.getStress([from])).get(from) ?? null, now(), from);
        if (advice !== null) {
          await repo.expireNoveltyOffer(userId, id, now());
          await quietEdit(() => ctx.editMessageReplyMarkup());
          await ctx.reply(painSwapStoppedText(advice));
          return undefined;
        }
      }
      applied = swapNames(context, offer.payload[choice]);
      const plan = planProfile(profile);
      const held = novelty && offer.kind !== "easier" && painGuard(context.pain, now()).quiet;
      if (held || !offer.payload[choice].every(([, , to]) => catalog.has(to) && !context.hurt.has(to) && fitsProfile(catalog.get(to)!, plan))) await repo.expireNoveltyOffer(userId, id, now());
    }
    const outcome = await repo.decideNoveltyOffer(userId, id, choice, now());
    switch (outcome) {
      case "missing":
        return NOVELTY_STALE;
      case "active":
        return OFFER_MSG.active; // картка чекає: після оцінки та сама кнопка діє
      case "already":
      case "expired":
      case "changed":
        await quietEdit(() => ctx.editMessageReplyMarkup());
        return OFFER_MSG[outcome];
      case "kept":
        await quietEdit(() => ctx.editMessageText(OFFER_KEPT));
        return undefined;
      case "applied":
        await quietEdit(() => ctx.editMessageText(offerAppliedText(applied)));
        return undefined;
    }
  }

  return {
    /**
     * Після оцінки, до підсумку: ±1 підхід базовій і вибір картки. Збій новизни не чіпає ні оцінки, ні підсумку — лише лог.
     */
    async afterRating(userId: number, w: Workout, sets: readonly WorkoutSetRow[], rated: Rated): Promise<AfterRating> {
      if (!enabled) return NOTHING;
      try {
        const after = await afterRating(userId, w, sets, rated);
        return {
          ...after,
          sendCard: async (ctx) => {
            try {
              await after.sendCard(ctx);
            } catch (e) {
              console.warn("novelty_card_failed", { error: errorName(e) });
            }
          },
        };
      } catch (e) {
        console.warn("novelty_after_failed", { error: errorName(e) });
        return NOTHING;
      }
    },

    /** Кнопки `z:…`: рівно один answerCallbackQuery; вимкнено, чуже чи битий формат — «неактуально», без запису. */
    /** Кнопки картки програми після болю: те саме рішення, що й у карток новизни, але й тоді, коли новизна вимкнена. */
    async answerCard(ctx: Context, id: number, yes: boolean): Promise<void> {
      let answer: string | undefined = NOVELTY_STALE;
      try {
        answer = await decide(ctx, ctx.from!.id, id, yes ? "a" : "n", false);
      } finally {
        await ctx.answerCallbackQuery(answer ? { text: answer } : undefined);
      }
    },

    async callback(ctx: Context): Promise<void> {
      let answer: string | undefined = NOVELTY_STALE;
      try {
        if (!enabled) return;
        const userId = ctx.from!.id;
        const data = ctx.callbackQuery?.data ?? "";
        const level = LEVEL_CB.exec(data)?.[1] as Novelty | undefined;
        const offer = OFFER_CB.exec(data);
        const challenge = CHALLENGE_CB.exec(data);
        if (offer) answer = await decide(ctx, userId, Number(offer[1]), offer[2] as "a" | "b" | "n", true);
        else if (challenge) answer = await answerChallenge(ctx, userId, Number(challenge[1]), challenge[2]!);
        else if (level && (await repo.setNovelty(userId, level, now()))) {
          answer = undefined;
          await quietEdit(() => ctx.editMessageText(noveltySavedText(level)));
        }
      } finally {
        await ctx.answerCallbackQuery(answer ? { text: answer } : undefined);
      }
    },
  };
}

/** Друге натискання: повідомлення вже таке саме або його щойно видалили — рішення записано, тож це не збій. */
async function quietEdit(edit: () => Promise<unknown>): Promise<void> {
  try {
    await edit();
  } catch (e) {
    if (!(e instanceof GrammyError && /not modified|message to edit not found/i.test(e.description))) throw e;
  }
}
