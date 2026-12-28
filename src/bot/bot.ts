// Обробники grammY. Сюди доходять лише апдейти з доступом (учасник або активний гість, src/access.ts) з приватного чату, уже після дедупу.
import { Bot, BotError } from "grammy";
import type { UserFromGetMe } from "grammy/types";
import type { Repo } from "../db/repo";
import type { RestTimerPort } from "../domain/rest";
import { CHAT_TIMEOUT_MS, FOOD_TIMEOUT_MS, NOVELTY_ENABLED } from "../config";
import { guestLastDay } from "../domain/invite";
import { createChatFlow, isProposalCb } from "./chat-flow";
import { createFoodFlow, isFoodCb } from "./food-flow";
import { createInviteFlow } from "./invite-flow";
import { createMealFlow, isMealCb } from "./meal-flow";
import { isNoveltyCb } from "./novelty-flow";
import { createOnboardingFlow } from "./onboarding";
import { isPainCb, isPainUrgentCb, isLimitCb } from "./pain-view";
import { createSettingsFlow, isSettingsCb } from "./settings-flow";
import { createTrendFlow, isTrendCb } from "./trend-flow";
import { GUEST_WELCOME, NOT_UNDERSTOOD, VOICE_NOT_UNDERSTOOD, SOMETHING_WRONG } from "./texts";
import { createWeightFlow } from "./weight-flow";
import { createWhyFlow, isWhyCb } from "./why-flow";
import { createWorkoutFlow } from "./workout-flow";

export interface BotOptions {
  botInfo?: UserFromGetMe;
  fetch?: typeof fetch;
  now?: () => number;
  /** Фонова робота після відповіді вебхука (ctx.waitUntil Worker). Немає — проміс просто запускається. */
  waitUntil?: (p: Promise<unknown>) => void;
  /** Ключ Claude (фото їжі); немає — «Розпізнавання ще не підключене». */
  anthropicApiKey?: string;
  /** fetch для SDK Anthropic (лише тести). */
  anthropicFetch?: typeof fetch;
  /** Дедлайн конвеєра фото (тести зменшують). */
  foodTimeoutMs?: number;
  /** Дедлайн циклу чату (тести зменшують). */
  chatTimeoutMs?: number;
  /** Таймер відпочинку (Фаза 5); немає — не ставиться. */
  restTimer?: RestTimerPort;
  /**
   * Учасник (постійний список) чи ні — app.ts передає `isMember` з src/access.ts; секрет обробник не читає.
   * Дійшов до обробника й не учасник — отже, активний гість (Фаза 6, розділ 5). Немає — ніхто не учасник (без запрошень).
   */
  isMember?: (userId: number) => boolean;
  /** Новизна (Фаза 7); типово — `NOVELTY_ENABLED` з config.ts, тести вмикають явно. */
  noveltyEnabled?: boolean;
}

export function createBot(token: string, repo: Repo, opts: BotOptions = {}): Bot {
  const now = opts.now ?? Date.now;
  const noveltyEnabled = opts.noveltyEnabled ?? NOVELTY_ENABLED;
  const isMember = opts.isMember ?? (() => false);
  const bot = new Bot(token, {
    botInfo: opts.botInfo,
    client: opts.fetch ? { fetch: opts.fetch } : undefined,
  });

  // Усі тексти — HTML (texts.ts): parse_mode ставиться тут, щоб жоден reply/edit не пішов без нього й не показав теги як є.
  bot.api.config.use((prev, method, payload, signal) =>
    (method === "sendMessage" || method === "editMessageText") && !("parse_mode" in payload)
      ? prev(method, { ...payload, parse_mode: "HTML" } as typeof payload, signal)
      : prev(method, payload, signal),
  );

  // [🩹 Болить] і 🛑 - раніше за все, що ходить у базу: текст із 103 має прийти й тоді, коли вона лежить (phase-8-pain.md, Е1, Е2).
  bot.use((ctx, next) => (isPainUrgentCb(ctx.callbackQuery?.data) ? flow.painUrgent(ctx) : next()));

  // Профіль — від першого апдейту власника, не лише від /start (P1.4.3).
  bot.use(async (ctx, next) => {
    if (ctx.from) await repo.upsertUser(ctx.from.id, ctx.from.first_name, now());
    await next();
  });

  const flow = createWorkoutFlow(repo, now, opts.restTimer, noveltyEnabled, opts.waitUntil);
  const why = createWhyFlow(repo);
  const onboarding = createOnboardingFlow(repo, now);
  const weight = createWeightFlow(repo, now);
  const food = createFoodFlow(repo, now);
  const trend = createTrendFlow(repo, now);
  const invite = createInviteFlow(repo, now);
  const settings = createSettingsFlow(repo, (ctx) => onboarding.profil(ctx), opts.restTimer, noveltyEnabled, now);
  const meal = createMealFlow(repo, now, {
    token,
    apiKey: opts.anthropicApiKey,
    fetch: opts.fetch ?? ((input, init) => fetch(input, init)),
    anthropicFetch: opts.anthropicFetch,
    waitUntil: opts.waitUntil ?? ((p) => void p),
    timeoutMs: opts.foodTimeoutMs ?? FOOD_TIMEOUT_MS,
    clearWorkoutAwait: (ctx) => flow.clearAwait(ctx),
    ensureNorm: (userId) => food.ensureNorm(userId),
    // Рішення людини на В2 рев'ю 6.1: оцінки учасника — у спільний каталог, оцінки гостя — лише для нього.
    estimateOwner: (userId) => (isMember(userId) ? null : userId),
  });

  const chat = createChatFlow(repo, now, {
    apiKey: opts.anthropicApiKey,
    anthropicFetch: opts.anthropicFetch,
    waitUntil: opts.waitUntil ?? ((p) => void p),
    timeoutMs: opts.chatTimeoutMs ?? CHAT_TIMEOUT_MS,
  });

  // Будь-яка команда знімає очікування ваги (phase-1-flow.md, «Введення ваги», п. 5) і грамів прийому (phase-3-photo.md) й виконується далі.
  bot.use(async (ctx, next) => {
    if (ctx.message?.entities?.some((e) => e.type === "bot_command" && e.offset === 0)) {
      await flow.clearAwait(ctx);
      await meal.clearGrams(ctx);
    }
    await next();
  });

  // Гість: спершу приватність (GUEST_WELCOME), далі звичайний /start. Параметр /start обробник ігнорує (Фаза 6, розділ 10).
  bot.command("start", async (ctx) => {
    if (ctx.from && !isMember(ctx.from.id)) await ctx.reply(GUEST_WELCOME(guestLastDay()));
    await onboarding.start(ctx);
  });
  // Не в меню (BOT_COMMANDS спільне). Гостю — далі за ланцюжком, як невідома команда, байт у байт (Фаза 6, розділ 7).
  bot.command("zaproshennia", (ctx, next) => (ctx.from && isMember(ctx.from.id) ? invite.command(ctx) : next()));
  bot.command("profil", (ctx) => onboarding.profil(ctx));
  bot.command("trening", (ctx) => flow.trening(ctx));
  bot.command("progres", (ctx) => flow.progres(ctx));
  bot.command("prohrama", (ctx) => flow.prohrama(ctx));
  bot.command("vaga", (ctx) => weight.vaga(ctx));
  bot.command("nalashtuvannia", (ctx) => settings.command(ctx));
  bot.command("yizha", (ctx) => food.yizha(ctx));
  bot.on("callback_query:data", (ctx) => {
    const d = ctx.callbackQuery.data;
    // f:go|sx|ac:… — питання про профіль для норми (food-flow); f:<число>:<число> — оцінка тренування, її бере flow; m:… — прийом їжі.
    if (d.startsWith("o:")) return onboarding.callback(ctx);
    if (isLimitCb(d)) return onboarding.limitCallback(ctx); // e:g:… і e:plan - обмеження з болю й новий план
    if (isPainCb(d)) return flow.painCallback(ctx); // e:… — «Болить»; e:o і e:r перехоплено вище
    if (isWhyCb(d)) return why.callback(ctx); // h:<exercise_id> — «Чому ця вправа?»: довідка, до flow (його parseCb зняв би клавіатуру)
    if (isFoodCb(d)) return food.callback(ctx);
    if (isMealCb(d)) return meal.callback(ctx);
    if (isTrendCb(d)) return trend.callback(ctx); // n:a|d:… — пропозиція корекції норми за трендом
    if (isProposalCb(d)) return chat.callback(ctx); // i:y|n:<id> — пропозиція ШІ-тренера
    if (isNoveltyCb(d)) return flow.noveltyCallback(ctx); // z:l:<рівень> — новизна
    return isSettingsCb(d) ? settings.callback(ctx) : flow.callback(ctx);
  });
  bot.on("callback_query", (ctx) => ctx.answerCallbackQuery());
  // Текст, число — порядок із phase-2.md, розділ 2 (перший збіг виграє): 1) reply на нагадування про вагу; 1б) reply на питання про профіль для норми (phase-3.md); 2) вага підходу, що
  // чекає; 2б) грами прийому, що їх чекають (phase-3-photo.md); 3) анкета; 4) голе число при відкритому нагадуванні про вагу; 5) чат ШІ-тренера (phase-4-chat.md, розділ 2:
  // голе число й невідома команда в чат не йдуть); 6) «Не зрозумів» (+ підказка для чисел 30–300).
  bot.on("message:text", async (ctx) => {
    if (await weight.replyToReminder(ctx)) return;
    if (await food.replyToQuestion(ctx)) return;
    const awaits = await flow.awaitsWeight(ctx);
    if (!awaits) {
      if (await meal.gramsText(ctx)) return;
      if (await onboarding.text(ctx)) return;
      if (await weight.bareNumber(ctx)) return;
      if (await chat.text(ctx)) return;
    }
    await flow.text(ctx, awaits ? undefined : weight.hintFor(ctx));
  });
  bot.on("message:photo", (ctx) => meal.photo(ctx));
  bot.on("message:document", async (ctx) => {
    if (!(await meal.document(ctx))) await ctx.reply(NOT_UNDERSTOOD);
  });
  bot.on(["message:voice", "message:video_note"], (ctx) => ctx.reply(VOICE_NOT_UNDERSTOOD));
  bot.on("message", (ctx) => ctx.reply(NOT_UNDERSTOOD));

  return bot;
}

/**
 * N9: власнику — «Щось пішло не так», якщо відправка можлива. У вебхук-режимі grammY не кличе bot.catch
 * (лише handleUpdates для polling), а кидає BotError далі — тому цю функцію кличе код, що ловить помилку.
 */
export async function replyFailure(err: unknown): Promise<void> {
  if (!(err instanceof BotError) || !err.ctx.chat) return;
  try {
    await err.ctx.reply(SOMETHING_WRONG);
  } catch {
    // відправка неможлива — лишається лог
  }
}
