// Розгорнутий розбір «Чому ця вправа?» (docs/spec/exercise-guide.md, розділ 6): дані, рендер, рядок «Для тебе», потік у боті.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Update } from "grammy/types";
import { CATALOG, seedStatements } from "../scripts/seed-core";
import { handleRequest, telegramHandler } from "../src/app";
import { GUIDE_TEXT_MAX, guideText } from "../src/bot/guide-view";
import { GUIDE_STOP } from "../src/bot/texts";
import { createWhyFlow } from "../src/bot/why-flow";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { GUIDES, GUIDE_NAMES, guideTexts, type ExerciseGuide } from "../src/domain/exercise-guide";
import { WHY_UK } from "../src/domain/exercise-why";
import { ROLE_NAME_MAX, roleLine, type RoleDay, type RoleInput } from "../src/domain/guide-role";
import { GOALS } from "../src/domain/plan";
import { OWNER, botInfo, env, fakeTelegram, htmlProblems, outgoingProblems, resetDb, scriptedTelegram, textUpdate, webhookRequest, type TelegramStep } from "./helpers";

const SLUGS = CATALOG.map((e) => e.slug);
const nameOf = new Map(CATALOG.map((e) => [e.slug, e.nameUk]));

/** Поля-абзаци (повні речення) і поля-фрагменти, які рендер сам закінчує крапкою. */
const paragraphs = (g: ExerciseGuide): string[] => [
  ...Object.values(g.muscles), g.benefits, g.pick, ...g.versus.map((v) => v.diff), ...Object.values(g.how), g.easier, g.harder, g.caution,
];
const fragments = (g: ExerciseGuide): string[] => [...g.versus.map((v) => v.when), ...g.mistakes.map((m) => m.fix)];

describe("G1 повнота: обхід усього каталогу", () => {
  it("розбір є рівно для кожної вправи каталогу", () => {
    expect(SLUGS.length).toBeGreaterThanOrEqual(30);
    expect(Object.keys(GUIDES).sort()).toEqual([...SLUGS].sort());
  });

  it.each(SLUGS)("%s: усі поля заповнені, 2–3 порівняння, 3–4 помилки", (slug) => {
    const g = GUIDES[slug]!;
    expect(Object.keys(g).sort()).toEqual(["benefits", "caution", "easier", "harder", "how", "mistakes", "muscles", "pick", "versus"]);
    expect(Object.keys(g.muscles).sort()).toEqual(["assist", "main", "stabil"]);
    expect(Object.keys(g.how).sort()).toEqual(["breath", "feel", "move", "setup", "tempo"]);
    expect([2, 3]).toContain(g.versus.length);
    expect([3, 4]).toContain(g.mistakes.length);
    for (const t of guideTexts(g)) {
      expect(t.trim(), slug).toBe(t);
      expect(t.length, `${slug}: «${t}»`).toBeGreaterThanOrEqual(10);
      expect(t, slug).not.toMatch(/[\n<>]/);
    }
    for (const t of paragraphs(g)) expect(t, slug).toMatch(/[.?]$/);
    for (const t of fragments(g)) expect(t, slug).toMatch(/^[^А-ЯҐЄІЇ].*[^.!?]$/);
    // Розгорнутий, а не відписка: нижня межа зі стандарту.
    expect(guideTexts(g).join("").length, slug).toBeGreaterThanOrEqual(1700);
  });

  it("guideTexts не губить жодного рядка структури", () => {
    const deep = (v: unknown): string[] => (typeof v === "string" ? [v] : Object.values(v as object).flatMap(deep));
    for (const [slug, g] of Object.entries(GUIDES)) {
      const strings = deep(g).filter((s) => !g.versus.some((v) => v.slug === s));
      expect([...guideTexts(g)].sort(), slug).toEqual(strings.sort());
    }
  });
});

describe("G2 порівняння", () => {
  it("назви GUIDE_NAMES = назви каталогу", () => {
    expect(GUIDE_NAMES).toEqual(Object.fromEntries(nameOf));
  });

  it.each(SLUGS)("%s: названі вправи існують, різні й не вона сама", (slug) => {
    const alts = GUIDES[slug]!.versus.map((v) => v.slug);
    for (const a of alts) expect(nameOf.has(a), `${slug} → ${a}`).toBe(true);
    expect(new Set(alts).size).toBe(alts.length);
    expect(alts).not.toContain(slug);
  });
});

describe("G3 мова", () => {
  const sentences = (t: string): string[] => t.split(/(?<=[.?!])\s+/).map((s) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim());

  it("жодне речення не повторюється ні між вправами, ні всередині", () => {
    const seen = new Map<string, string>();
    const repeats: string[] = [];
    for (const [slug, g] of Object.entries(GUIDES)) {
      for (const s of guideTexts(g).flatMap(sentences)) {
        if (seen.has(s)) repeats.push(`${slug} і ${seen.get(s)}: ${s}`);
        seen.set(s, slug);
      }
    }
    expect(seen.size).toBeGreaterThan(600);
    expect(repeats).toEqual([]);
  });

  it("немає російських літер, чужих апострофів і довгих тире", () => {
    for (const [slug, g] of Object.entries(GUIDES)) {
      for (const t of guideTexts(g)) expect(t, slug).not.toMatch(/[ыэъё'’`—]/i);
    }
  });
});

// --- Рядок «Для тебе» ---

const slot = (exerciseId: number, over: Partial<RoleDay["slots"][number]> = {}): RoleDay["slots"][number] => ({
  exerciseId, nameUk: `Вправа ${exerciseId}`, muscleGroup: "legs", kind: "compound", sets: 3, repMin: 6, repMax: 10, ...over,
});
const dayA: RoleDay = { code: "A", name: "Все тіло A", slots: [slot(1), slot(2, { muscleGroup: "chest" }), slot(5, { muscleGroup: "core", kind: "accessory", sets: 2, repMin: 10, repMax: 15 })] };
const dayB: RoleDay = { code: "B", name: "Все тіло B", slots: [slot(6), slot(7), slot(2, { muscleGroup: "chest", sets: 4 })] };
const role = (over: Partial<RoleInput>): string | null =>
  roleLine({ exerciseId: 2, kind: "compound", days: [dayA, dayB], activeDayCode: null, replaces: null, goal: null, ...over });

describe("G4 roleLine: лише факти людини", () => {
  it("місце в дні, підходи й повтори, єдина велика на групу", () => {
    expect(role({})).toBe("«Все тіло A», вправа 2 з 3, 3 × 6–10. Єдина велика вправа на груди цього дня.");
  });
  it("день активного тренування важливіший за перший у програмі", () => {
    expect(role({ activeDayCode: "B" })).toBe("«Все тіло B», вправа 3 з 3, 4 × 6–10. Єдина велика вправа на груди цього дня.");
  });
  it("перша в дні; друга на ту саму групу «єдиною» не названа; допоміжна — без ролі великої", () => {
    expect(role({ exerciseId: 1 })).toBe("«Все тіло A», вправа 1 з 3, 3 × 6–10. Стоїть першою, поки сил найбільше.");
    expect(role({ exerciseId: 7 })).toBe("«Все тіло B», вправа 2 з 3, 3 × 6–10.");
    expect(role({ exerciseId: 5, kind: "accessory" })).toBe("«Все тіло A», вправа 3 з 3, 2 × 10–15.");
    // Домашній день може починатися з допоміжної: «першою, поки сил найбільше» — не про неї.
    const home: RoleDay = { ...dayA, slots: [slot(19, { muscleGroup: "chest", kind: "accessory" }), slot(1)] };
    expect(role({ exerciseId: 19, kind: "accessory", days: [home] })).toBe("«Все тіло A», вправа 1 з 2, 3 × 6–10.");
  });
  it("одностороння: повтори на кожну ногу", () => {
    expect(role({ exerciseId: 7, units: { dumbbell: true, side: "ногу" } })).toContain("3 × 6–10 на кожну ногу.");
  });
  it("ціль: своє пояснення для великої й допоміжної; «інше» й порожня — без цілі", () => {
    expect(role({ goal: "strength" })).toMatch(/ Ціль «сила»: саме в таких рухах росте робоча вага\.$/);
    expect(role({ goal: "strength", exerciseId: 5, kind: "accessory" })).toMatch(/ Ціль «сила»: зміцнює мʼязи, що допомагають у важких рухах\.$/);
    expect(role({ goal: "other" })).toBe(role({ goal: null }));
  });
  it("не в плані: заміна названа, інакше чесно «немає»; без програми й цілі — null", () => {
    expect(role({ exerciseId: 11, replaces: "Жим ногами" })).toBe("у твоєму плані її немає, сьогодні вона може замінити «Жим ногами».");
    expect(role({ exerciseId: 11 })).toBe("зараз її немає у твоєму плані.");
    expect(role({ days: [], goal: "health" })).toMatch(/^ціль «здоровʼя й форма»: /);
    expect(role({ days: [] })).toBeNull();
  });
});

/** Найдовший можливий рядок «Для тебе»: усі цілі × види × місця, назви на межі. */
function longestRole(): string {
  const name = "Щ".repeat(ROLE_NAME_MAX + 30);
  const all: string[] = [];
  for (const goal of GOALS) {
    for (const kind of ["compound", "accessory"] as const) {
      for (const muscleGroup of ["legs", "chest", "back", "shoulders", "core"]) {
        const s = slot(1, { muscleGroup, kind, sets: 10, repMin: 10, repMax: 50 });
        const units = { dumbbell: true, side: "сторону" } as const;
        for (const slots of [[s, slot(9, { kind: "accessory" })], [slot(9, { kind: "accessory" }), s]]) {
          all.push(roleLine({ exerciseId: 1, kind, units, days: [{ code: "A", name, slots }], activeDayCode: "A", replaces: null, goal })!);
        }
        all.push(roleLine({ exerciseId: 2, kind, units, days: [{ code: "A", name, slots: [s] }], activeDayCode: "A", replaces: name, goal })!);
      }
    }
  }
  return all.sort((a, b) => b.length - a.length)[0]!;
}

describe("G5 рендер", () => {
  const LONG = longestRole();

  it("межа назви діє: рядок «Для тебе» скінченний за будь-якої назви дня", () => {
    expect(LONG).toContain("…»");
    expect(LONG.length).toBeLessThanOrEqual(260);
  });

  it.each(SLUGS)("%s: з найдовшим рядком людини ≤ 3900, HTML прийняв би Telegram, ≤ 100 сутностей", (slug) => {
    const text = guideText(nameOf.get(slug)!, WHY_UK[slug]!, GUIDES[slug]!, LONG);
    expect(GUIDE_TEXT_MAX).toBeLessThanOrEqual(3900);
    expect(text.length).toBeLessThanOrEqual(GUIDE_TEXT_MAX);
    expect(htmlProblems(text)).toEqual([]);
    expect(text.match(/<(b|i|blockquote expandable)>/g)!.length).toBeLessThanOrEqual(100);
  });

  it("зверху коротка відповідь і рядок людини, решта — у 7 згорнутих цитатах; показано кожен текст", () => {
    const g = GUIDES["dips"]!;
    const text = guideText("Віджимання на брусах", WHY_UK["dips"]!, g, "роль");
    const [top, ...rest] = text.split("<blockquote expandable>");
    expect(top).toBe(`❓ <b>Віджимання на брусах</b>\n${WHY_UK["dips"]}\n\n🎯 <b>Для тебе:</b> роль\n\n`);
    expect(rest).toHaveLength(7);
    for (const part of rest) expect(part).toMatch(/<\/blockquote>\n?$/);
    for (const t of guideTexts(g)) expect(text).toContain(t);
    for (const v of g.versus) expect(text).toContain(`<b>${nameOf.get(v.slug)}.</b>`);
    expect(text).toContain(GUIDE_STOP);
    expect(guideText("Х", "Y.", g, null)).not.toContain("🎯");
  });

  it("усі рядки екрановано", () => {
    const EVIL = "<b>&</i>";
    const evil: ExerciseGuide = {
      muscles: { main: EVIL, assist: EVIL, stabil: EVIL }, benefits: EVIL, pick: EVIL, versus: [{ slug: EVIL, diff: EVIL, when: EVIL }],
      how: { setup: EVIL, move: EVIL, breath: EVIL, tempo: EVIL, feel: EVIL }, mistakes: [{ wrong: EVIL, fix: EVIL }], easier: EVIL, harder: EVIL, caution: EVIL,
    };
    const text = guideText(EVIL, EVIL, evil, EVIL);
    expect(htmlProblems(text)).toEqual([]);
    expect(text.split("&lt;b&gt;&amp;&lt;/i&gt;")).toHaveLength(21 + 1);
    expect(text).not.toContain(EVIL);
  });

  it("перевірка HTML ловить вкладену й незакриту цитату (позитивний контроль)", () => {
    expect(htmlProblems("<blockquote expandable>а<blockquote>б</blockquote></blockquote>")).toContain("вкладена цитата");
    expect(htmlProblems("<blockquote expandable>а")).toEqual(["незакриті теги: blockquote"]);
    expect(htmlProblems("<b expandable>а</b>")).toHaveLength(1);
  });
});

// --- Бот ---

const repo = createRepo(createDb(env.DB));
let tg: { calls: { method: string; payload: Record<string, unknown> }[]; fetch: typeof fetch } = fakeTelegram();
let updateId = 1;
interface Button { text: string; callback_data: string }

const send = (update: Update) => handleRequest(webhookRequest(update), env, telegramHandler(env, { fetch: tg.fetch, botInfo, now: () => 1_760_000_000_000 }));
const tap = (data: string, from = OWNER) =>
  send({
    update_id: updateId++,
    callback_query: {
      id: "cb" + updateId, from: { id: from, is_bot: false, first_name: "Денис" }, chat_instance: "ci", data,
      message: { message_id: 7, date: 0, chat: { id: from, type: "private", first_name: "Денис" }, text: "екран" },
    },
  } as Update);
const lastScreen = () => {
  const call = [...tg.calls].reverse().find((c) => c.method === "sendMessage" || c.method === "editMessageText")!;
  return { text: String(call.payload.text), rows: (call.payload.reply_markup as { inline_keyboard: Button[][] }).inline_keyboard };
};
/** /trening без розминки: екран першої вправи. */
async function trening(): Promise<void> {
  await send(textUpdate(updateId++, OWNER, "/trening"));
  await tap(lastScreen().rows.flat().find((b) => b.text.includes("Пропустити"))!.callback_data);
}
/** Відповідь бота на натискання: лише нові виклики. */
async function after(data: string, from = OWNER) {
  const n = tg.calls.length;
  await tap(data, from);
  return tg.calls.slice(n);
}
const methods = (calls: { method: string }[]) => calls.map((c) => c.method);
const dbState = async () =>
  Promise.all(["workouts", "workout_sets", "user_profiles", "program_exercises"].map(async (t) => (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results));

beforeEach(async () => {
  await resetDb();
  tg = fakeTelegram();
  updateId = 1;
  await repo.upsertUser(OWNER, "Денис", 0);
  await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(outgoingProblems(tg.calls)).toEqual([]);
});

describe("G6 потік", () => {
  it("екран вправи не змінився: текст і всі кнопки дослівно", async () => {
    await trening();
    const s = lastScreen();
    expect(s.text).toBe("🏋️ <i>Все тіло A · вправа 1/5</i>\n<b>Присідання зі штангою</b>\nПідхід 1/3 · ціль <b>20 кг × 6</b>\n<i>Калібрування: підбери робочу вагу кнопкою ⚖️</i>");
    expect(s.rows.slice(0, 3).map((r) => r.map((b) => b.text))).toEqual([["✅ 6", "−1", "+1"], ["⚖️ Вага", "🔁 Замінити", "⏭ Пропустити"], ["💡 Техніка", "❓ Чому ця вправа?"]]);
  });

  it("h:<e>: одне нове повідомлення з розбором і [↩️ Назад], відповідь без тексту, без edit*, БД без змін", async () => {
    await trening();
    await repo.upsertProfile(OWNER, { goal: "muscle" }, 0);
    const before = await dbState();
    const calls = await after("h:2");
    expect(methods(calls)).toEqual(["sendMessage", "answerCallbackQuery"]);
    expect(calls[1]!.payload.text).toBeUndefined();
    const role = "«Все тіло A», вправа 2 з 5, 3 × 6–10. Єдина велика вправа на груди цього дня. Ціль «набрати мʼязи»: такі вправи дають основну частину роботи, від якої ростуть мʼязи.";
    expect(calls[0]!.payload.text).toBe(guideText("Жим лежачи", WHY_UK["barbell-bench-press"]!, GUIDES["barbell-bench-press"]!, role));
    expect((calls[0]!.payload.reply_markup as { inline_keyboard: Button[][] }).inline_keyboard).toEqual([[{ text: "↩️ Назад", callback_data: "h:x" }]]);
    expect(await dbState()).toEqual(before);
  });

  it("кожна вправа каталогу відкривається", async () => {
    for (const e of CATALOG) {
      const calls = await after(`h:${e.id}`);
      expect(methods(calls), e.slug).toEqual(["sendMessage", "answerCallbackQuery"]);
      expect(String(calls[0]!.payload.text), e.slug).toContain(GUIDES[e.slug]!.muscles.main);
    }
  });

  it("заміна сьогоднішнього слота названа; без активного тренування — «немає у твоєму плані»", async () => {
    expect((await after("h:11"))[0]!.payload.text).toContain("Для тебе:</b> зараз її немає у твоєму плані.");
    await trening(); // день A: гоблет-присідання — заміна присідання зі штангою
    expect((await after("h:11"))[0]!.payload.text).toContain("сьогодні вона може замінити «Присідання зі штангою».");
  });

  it("чужа програма й ціль у рядок не потрапляють", async () => {
    await repo.upsertProfile(OWNER, { goal: "strength" }, 0);
    const text = String((await after("h:2", 222))[0]!.payload.text);
    expect(text).toContain(WHY_UK["barbell-bench-press"]!);
    expect(text).not.toContain("🎯");
  });

  it("збій читання плану: розбір є, рядка «Для тебе» немає", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const reply = vi.fn(async () => ({}));
    const answerCallbackQuery = vi.fn(async () => true);
    const broken = { ...repo, getProfile: async () => { throw new Error("D1"); } } as typeof repo;
    await createWhyFlow(broken).callback({ callbackQuery: { data: "h:2" }, from: { id: OWNER }, reply, answerCallbackQuery } as never);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(String((reply.mock.calls[0] as unknown[])[0])).not.toContain("🎯");
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
  });

  it("[↩️ Назад] видаляє розбір, екран вправи не чіпає", async () => {
    const calls = await after("h:x");
    expect(methods(calls)).toEqual(["deleteMessage", "answerCallbackQuery"]);
    expect(calls[0]!.payload.message_id).toBe(7);
  });

  it.each([
    ["старше 48 годин: знято лише кнопку", [400, "ok"]],
    ["повідомлення вже немає", [400, 400]],
  ] as [string, TelegramStep[]][])("[↩️ Назад], %s: відповідь рівно одна", async (_name, steps) => {
    tg = scriptedTelegram(steps);
    const calls = await after("h:x");
    expect(methods(calls)).toEqual(["deleteMessage", "editMessageReplyMarkup", "answerCallbackQuery"]);
  });
});
