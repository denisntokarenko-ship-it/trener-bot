// Бот для тестів потоку /trening: повідомлення, натискання, останній екран і ціла програма дій `play`.
import type { Update } from "grammy/types";
import { seedStatements } from "../scripts/seed-core";
import { handleRequest, telegramHandler } from "../src/app";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { OWNER, botInfo, env, fakeTelegram, resetDb, textUpdate, webhookRequest } from "./helpers";

export const T0 = 1_760_000_000_000;
export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;

export interface Button {
  text: string;
  callback_data?: string;
}

export function createFlowBot(opts: { noveltyEnabled?: boolean } = {}) {
  let updateId = 1;
  const send = async (update: Update): Promise<void> => {
    await handleRequest(webhookRequest(update), bot.env, telegramHandler(bot.env, { fetch: bot.fetch ?? bot.tg.fetch, botInfo, now: () => bot.now, noveltyEnabled: bot.noveltyEnabled }));
  };
  const bot = {
    env,
    now: T0,
    tg: fakeTelegram(),
    /** Підмінений Telegram (збої відправки); типово — `tg`. */
    fetch: undefined as typeof fetch | undefined,
    noveltyEnabled: opts.noveltyEnabled,

    /** Чиста БД: власник і програма A/B. */
    async fresh(): Promise<void> {
      await resetDb();
      bot.tg = fakeTelegram();
      bot.fetch = undefined;
      bot.env = env;
      bot.now = T0;
      updateId = 1;
      await createRepo(createDb(env.DB)).upsertUser(OWNER, "Денис", 0);
      await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
    },
    say: (text: string, from = OWNER): Promise<void> => send(textUpdate(updateId++, from, text)),
    tap: (data: string, from = OWNER): Promise<void> =>
      send({
        update_id: updateId++,
        callback_query: {
          id: "cb" + updateId,
          from: { id: from, is_bot: false, first_name: "Денис" },
          chat_instance: "ci",
          data,
          message: { message_id: 7, date: 0, chat: { id: from, type: "private", first_name: "Денис" }, text: "екран" },
        },
      } as Update),
    view(): { text: string; buttons: Button[] } {
      const call = [...bot.tg.calls].reverse().find((c) => c.method === "sendMessage" || c.method === "editMessageText")!;
      const markup = call.payload.reply_markup as { inline_keyboard: Button[][] } | undefined;
      return { text: String(call.payload.text), buttons: (markup?.inline_keyboard ?? []).flat() };
    },
    answer: (): unknown => [...bot.tg.calls].reverse().find((c) => c.method === "answerCallbackQuery")!.payload.text,
    dataOf(prefix: string): string {
      const b = bot.view().buttons.find((x) => x.text.includes(prefix));
      if (!b?.callback_data) throw new Error(`немає кнопки «${prefix}»:\n${bot.view().text}`);
      return b.callback_data;
    },
    async press(prefix: string): Promise<void> {
      bot.now += MIN;
      await bot.tap(bot.dataOf(prefix));
    },
    /** /trening і розминка — до екрана першої вправи. */
    async start(): Promise<void> {
      await bot.say("/trening");
      await bot.press("Пропустити");
    },
    /** ✅ до екрана оцінки. */
    async finish(): Promise<void> {
      for (let i = 0; i < 40 && !bot.view().text.startsWith("✅ <b>Готово!</b>"); i++) await bot.press("✅");
    },

    /** Три тренування з усіма діями екрана вправи; `prepare` — що зробити зі знімком одразу після старту. */
    async play(prepare: () => Promise<unknown> = async () => undefined, before: () => Promise<unknown> = async () => undefined): Promise<{ calls: unknown[]; sets: unknown[] }> {
      await bot.fresh();
      await before();
      for (let workout = 0; workout < 3; workout++) {
        await bot.say("/trening");
        await prepare();
        await bot.press("Пропустити"); // розминка
        await bot.press("✅");
        const stale = bot.dataOf("✅");
        await bot.press("+1");
        await bot.press("✅");
        await bot.tap(stale); // уже записаний підхід
        await bot.press("⚖️ Вага");
        await bot.say("45");
        await bot.press("✅");
        await bot.press("🔁 Замінити");
        await bot.tap(bot.view().buttons.find((b) => b.callback_data?.startsWith("y:"))!.callback_data!);
        await bot.press("Техніка");
        await bot.press("−1");
        await bot.press("✅");
        const skip = bot.dataOf("⏭");
        await bot.press("⏭");
        await bot.tap(skip); // повтор пропуску
        await bot.say("/trening"); // той самий екран новим повідомленням
        await bot.finish();
        const rate = bot.view().buttons[2]!.callback_data!;
        if (workout === 2) bot.now += 5 * 60 * MIN; // оцінку забуто: закриється за часом
        if (workout === 2) await bot.say("/trening");
        await bot.tap(rate);
        await bot.tap(rate); // повторна оцінка
        bot.now += 2 * DAY;
      }
      await bot.say("/prohrama");
      await bot.say("/progres");
      await bot.press("Останні тренування");
      const sets = (await env.DB.prepare("SELECT * FROM workout_sets ORDER BY id").all()).results;
      return { calls: bot.tg.calls.map((c) => ({ method: c.method, payload: c.payload })), sets };
    },
  };
  return bot;
}

/** Ті самі виклики без «Коротше», [⋯ Ще] і рядка про них. */
export function withoutControls<T>(played: T): T {
  const isNew = (b: Button): boolean => b.text === "⋯ Ще" || b.text.startsWith("⏱ Коротше");
  return JSON.parse(JSON.stringify(played), (key, v: unknown) => {
    if (key === "inline_keyboard") return (v as Button[][]).map((r) => r.filter((b) => !isNew(b))).filter((r) => r.length > 0);
    return key === "text" && typeof v === "string" ? v.replace("\nМало часу чи сил? Зробимо головне.", "") : v;
  }) as T;
}
