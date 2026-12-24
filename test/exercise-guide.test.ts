// Розгорнутий розбір «Чому ця вправа?» (docs/spec/exercise-guide.md, розділ 6): дані, рендер, рядок «Для тебе», потік у боті.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrammyError } from "grammy";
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
import { ROLE_NAME_MAX, roleLine, type RoleDay, type RoleInput, type RoleSwap } from "../src/domain/guide-role";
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

  // Напрям `when` (рев'ю 7.1): «Обери її замість цієї» - «її» це названа вправа. Очікуване написане руками, не з GUIDES.
  it.each([
    ["close-grip-bench-press", "Віджимання на брусах", "вільної лави немає, а плечі спокійно переносять глибоке опускання"],
    ["barbell-front-squat", "Присідання зі штангою", "хочеш узяти найбільшу вагу або запʼястя не дають тримати гриф спереду"],
    ["decline-push-up", "Віджимання від підлоги", "таз провисає або запʼястям і плечам заважко"],
    ["overhead-triceps", "Трицепс на блоці", "плечам чи запʼястям незручно з вагою над головою"],
    ["toes-to-bar", "Підйом колін у висі", "плечі чи хват поки не тримають довгого вису"],
    ["bulgarian-split-squat", "Підйоми на лаву", "розтягнення спереду стегна задньої ноги неприємне"],
    ["leg-press", "Розгинання ніг у тренажері", "сідниці вже втомлені, а квадрицепсу треба ще підхід"],
  ])("напрям: %s → %s", (slug, alt, when) => {
    const line = guideText("Х", "Y.", GUIDES[slug]!, null).split("\n").find((l) => l.startsWith(`• <b>${alt}.</b>`));
    expect(line?.endsWith(`<i>Обери її замість цієї, коли ${when}.</i>`), line).toBe(true);
  });

  it("напрям: «обладнання немає» не веде на вправу з тим самим обладнанням", () => {
    const MISSING: Array<[RegExp, string]> = [
      [/штанг\S* немає|немає штанг|стійка зайнята/, "barbell"],
      [/гантел\S* немає|немає гантел/, "dumbbell"],
      [/блока? немає|немає блок/, "cable"],
    ];
    const equipment = new Map(CATALOG.map((e) => [e.slug, e.equipment]));
    let seen = 0;
    for (const [slug, g] of Object.entries(GUIDES))
      for (const v of g.versus)
        for (const [re, eq] of MISSING)
          if (re.test(v.when)) {
            seen++;
            expect(equipment.get(v.slug), `${slug} → ${v.slug}: «${v.when}»`).not.toBe(eq);
          }
    expect(seen).toBeGreaterThanOrEqual(3);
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
  roleLine({ exerciseId: 2, kind: "compound", days: [dayA, dayB], activeDayCode: null, swap: null, goal: null, ...over });
const SWAP: RoleSwap = { nameUk: "Жим ногами", position: 2, slotCount: 5, sets: 3, repMin: 8, repMax: 12, done: false };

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
  it("сила для вправи з вагою тіла: про повтори, а не про вагу", () => {
    expect(role({ goal: "strength", bodyweight: true })).toMatch(/ Ціль «сила»: вага тіла майже стала, тож силу видно з нових повторів\.$/);
    expect(role({ goal: "muscle", bodyweight: true })).toBe(role({ goal: "muscle" }));
  });
  it("порядок: вправа активного дня → заміна в ньому → інший день", () => {
    expect(role({ activeDayCode: "A", swap: SWAP })).toMatch(/^«Все тіло A», вправа 2 з 3/);
    expect(role({ exerciseId: 7, activeDayCode: "A", swap: SWAP })).toBe("сьогодні вона може замінити «Жим ногами»: вправа 2 з 5, 3 × 8–12.");
    expect(role({ exerciseId: 7, activeDayCode: "A" })).toBe("в іншому дні плану: «Все тіло B», вправа 2 з 3, 3 × 6–10.");
    const pull: RoleDay = { code: "B", name: "Все тіло B", slots: [slot(6), slot(13, { muscleGroup: "back" })] };
    expect(role({ exerciseId: 13, activeDayCode: "A", days: [dayA, pull] })).toContain("Єдина велика вправа на спину того дня.");
  });
  it("не в плані: заміна можлива чи зроблена названа, інакше чесно «немає»; без програми й цілі — null", () => {
    expect(role({ exerciseId: 11, swap: SWAP })).toBe("сьогодні вона може замінити «Жим ногами»: вправа 2 з 5, 3 × 8–12.");
    expect(role({ exerciseId: 11, swap: { ...SWAP, done: true } })).toBe("сьогодні вона стоїть замість «Жим ногами»: вправа 2 з 5, 3 × 8–12.");
    expect(role({ exerciseId: 11, swap: SWAP, units: { dumbbell: true, side: "ногу" } })).toContain("3 × 8–12 на кожну ногу.");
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
          all.push(roleLine({ exerciseId: 1, kind, units, days: [{ code: "A", name, slots }], activeDayCode: "A", swap: null, goal })!);
        }
        all.push(roleLine({ exerciseId: 2, kind, units, days: [{ code: "A", name, slots: [s] }], activeDayCode: "A", swap: { nameUk: name, position: 10, slotCount: 10, sets: 10, repMin: 10, repMax: 50, done: true }, goal })!);
        all.push(roleLine({ exerciseId: 1, kind, units, days: [{ code: "B", name, slots: [slot(9, { kind: "accessory" }), s] }], activeDayCode: "A", swap: null, goal })!);
      }
    }
  }
  return all.sort((a, b) => b.length - a.length)[0]!;
}

// Еталон набраний текстом, а не зібраний з GUIDES: інакше переплутані підписи чи розділи тест повторив би за кодом.
const LEG_CURL_SCREEN = `❓ <b>Згинання ніг у тренажері</b>
Задня поверхня стегна. Ізолює її на згинанні коліна, чого тяги майже не дають, і врівноважує силу передньої поверхні.

🎯 <b>Для тебе:</b> роль

<blockquote expandable>💪 <b>Які мʼязи працюють</b>
<b>Основні:</b> Мʼязи задньої поверхні стегна згинають коліно. Коротка голівка біцепса стегна перетинає лише колінний суглоб, тому тяги її майже не дістають.
<b>Допомагають:</b> Литковий мʼяз допомагає згинати коліно, кравецький і стрункий мʼязи тягнуть зсередини.
<b>Утримують:</b> Сідниці й живіт утримують таз на місці, щоб він не допомагав.</blockquote>
<blockquote expandable>🔍 <b>Чому саме вона, а не схожа</b>
Лише згинання коліна під опором завантажує всі частини задньої поверхні стегна. Заразом поперек відпочиває після важких нахилів.
• <b>Румунська тяга зі штангою.</b> Тяга розтягує стегно в тазі, тренажер згинає коліно. Повний розвиток дають обидва рухи. <i>Обери її замість цієї, коли у плані ще немає жодного нахилу.</i>
• <b>Сідничний місток.</b> Місток більше про сідниці, згинання спрямоване в стегно ззаду. <i>Обери її замість цієї, коли тренажера поруч немає.</i>
• <b>Розгинання ніг у тренажері.</b> Розгинання вантажить стегно спереду. Для рівноваги коліна корисно мати в плані обидва рухи. <i>Обери її замість цієї, коли відстає саме квадрицепс.</i>
🌱 <b>Що це дає тілу</b>
Коліно отримує сильну підтримку ззаду, а не лише спереду. Це корисно тим, хто бігає, грає у футбол або багато присідає. Під час гальмування й різкої зупинки саме ці мʼязи стримують гомілку, тож сила тут пригодиться на полі й на сходах.</blockquote>
<blockquote expandable>💡 <b>Як робити</b>
<b>Старт:</b> Вісь тренажера навпроти колін, валик трохи вище пʼят. Є вибір між сидячим і лежачим? У дослідженні сидячий дав більший приріст.
<b>Рух:</b> Зігни коліна до кінця без ривка, потім випрямляй майже повністю.
<b>Дихання:</b> На згинанні видих, на розгинанні вдих.
<b>Темп:</b> Секунда туди, секунда стискання, 3 секунди назад.
<b>Де відчувати:</b> Задня частина стегна від сідниці до підколінної ямки. Судома в литці зникне, якщо розслабити стопу.
🎚 <b>Легше чи важче</b>
<b>Легше:</b> Зменш вагу й працюй у середній частині амплітуди.
<b>Важче:</b> Згинай двома ногами, а опускай одною.</blockquote>
<blockquote expandable>⚠️ <b>Часті помилки</b>
• Таз відривається від опори → притисни його й зніми одну плитку.
• Вага падає на зворотному шляху → порахуй до трьох, поки ноги випрямляються.
• Колінна вісь не збігається з тренажером → посунь спинку чи валик, перш ніж додавати вагу.</blockquote>
<blockquote expandable>🛑 <b>Обережно</b>
Після розтягнення задньої поверхні стегна повертайся до вправи поступово й без різкого випрямлення. Тягне під коліном? Скороти кінець розгинання.
Гострий біль чи запаморочення: зупинись. Якщо не минає, звернись до лікаря. Біль або тиск у грудях: припини тренування й телефонуй 103.</blockquote>`;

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

  it("зверху коротка відповідь і рядок людини, решта — у 5 згорнутих цитатах; показано кожен текст", () => {
    const g = GUIDES["dips"]!;
    const text = guideText("Віджимання на брусах", WHY_UK["dips"]!, g, "роль");
    const [top, ...rest] = text.split("<blockquote expandable>");
    expect(top).toBe(`❓ <b>Віджимання на брусах</b>\n${WHY_UK["dips"]}\n\n🎯 <b>Для тебе:</b> роль\n\n`);
    expect(rest).toHaveLength(5);
    for (const part of rest) expect(part).toMatch(/<\/blockquote>\n?$/);
    for (const t of guideTexts(g)) expect(text).toContain(t);
    for (const v of g.versus) expect(text).toContain(`<b>${nameOf.get(v.slug)}.</b>`);
    expect(text).toContain(GUIDE_STOP);
    expect(guideText("Х", "Y.", g, null)).not.toContain("🎯");
  });

  it("еталон: повний рендер однієї вправи дослівно", () => {
    expect(guideText(nameOf.get("leg-curl")!, WHY_UK["leg-curl"]!, GUIDES["leg-curl"]!, "роль")).toBe(LEG_CURL_SCREEN);
  });

  it("«Обережно» починається із застереження саме цієї вправи, спільне правило — після нього", () => {
    for (const slug of SLUGS) {
      const text = guideText("Х", "Y.", GUIDES[slug]!, null);
      expect(text, slug).toContain(`🛑 <b>Обережно</b>\n${GUIDES[slug]!.caution}\n${GUIDE_STOP}</blockquote>`);
    }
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
/** Останній екран вправи: розбори (починаються з «❓») пропускаються. */
const lastScreen = () => {
  const call = [...tg.calls].reverse().find((c) => (c.method === "sendMessage" || c.method === "editMessageText") && !String(c.payload.text).startsWith("❓"))!;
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
    expect(s.text).toBe("🏋️ <i>Все тіло A · вправа 1/5</i>\n<b>Присідання зі штангою</b>\nПідхід 1/3 · ціль <b>20 кг × 6</b>\n<i>Калібрування: підбери робочу вагу кнопкою ⚖️ — таку, щоб лишалось 1–2 повтори в запасі</i>");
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

  const personal = async (data: string) => String((await after(data))[0]!.payload.text).split("🎯 <b>Для тебе:</b> ")[1]!.split("\n")[0];
  const press = async (label: string) => tap(lastScreen().rows.flat().find((b) => b.text.startsWith(label))!.callback_data);

  it("без активного тренування: день плану або чесне «немає»", async () => {
    expect(await personal("h:11")).toBe("зараз її немає у твоєму плані.");
    expect(await personal("h:7")).toBe("«Все тіло B», вправа 2 з 5, 3 × 8–12.");
  });

  it("h:7 у дні A до першого підходу: це заміна присідань, а не «Все тіло B»", async () => {
    await trening();
    expect(await personal("h:7")).toBe("сьогодні вона може замінити «Присідання зі штангою»: вправа 1 з 5, 3 × 6–10.");
  });

  it("h:7 у дні A після зробленої заміни: «стоїть замість», зокрема коли слот уже закрито", async () => {
    await trening();
    await press("🔁");
    await press("Жим ногами");
    await press("✅");
    const made = "сьогодні вона стоїть замість «Присідання зі штангою»: вправа 1 з 5, 3 × 6–10.";
    expect(await personal("h:7")).toBe(made);
    await press("✅");
    await press("✅");
    expect(lastScreen().text).toContain("Жим лежачи");
    expect(await personal("h:7")).toBe(made);
  });

  it("h:7 у дні A, коли присідання вже почато: замінити не можна, вправа — з іншого дня плану", async () => {
    await trening();
    await press("✅");
    expect(await personal("h:7")).toBe("в іншому дні плану: «Все тіло B», вправа 2 з 5, 3 × 8–12.");
  });

  it("заміну, що не підходить обмеженням людини, рядок не обіцяє", async () => {
    await repo.upsertProfile(OWNER, { limits: "knee" }, 0);
    await trening();
    expect(await personal("h:7")).toBe("в іншому дні плану: «Все тіло B», вправа 2 з 5, 3 × 8–12.");
  });

  it("слот — той, на якому людина, а не перший підхожий", async () => {
    await env.DB.prepare("INSERT INTO exercise_substitutes (exercise_id, substitute_id) VALUES (2, 11)").run();
    await trening();
    expect(await personal("h:11")).toContain("«Присідання зі штангою»: вправа 1 з 5");
    for (let i = 0; i < 3; i++) await press("✅");
    expect(await personal("h:11")).toContain("«Жим лежачи»: вправа 2 з 5");
  });

  it("одиниці й вага тіла доходять до рядка: тяга гантелі — на кожну руку, підтягування для сили — про повтори", async () => {
    await repo.upsertProfile(OWNER, { goal: "strength" }, 0);
    await trening();
    for (let i = 0; i < 6; i++) await press("✅"); // третій слот — тяга верхнього блока
    expect(await personal("h:16")).toContain("«Тяга верхнього блока»: вправа 3 з 5, 3 × 8–12 на кожну руку.");
    expect(await personal("h:13")).toContain("Ціль «сила»: вага тіла майже стала");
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

  const fakeCtx = (data: string, over: Record<string, unknown>) => ({
    callbackQuery: { data }, from: { id: OWNER }, reply: vi.fn(async () => ({})), deleteMessage: vi.fn(async () => true),
    editMessageReplyMarkup: vi.fn(async () => true), answerCallbackQuery: vi.fn(async () => true), ...over,
  });
  const boom = (msg: string) => vi.fn(async () => { throw new TypeError(msg); });

  it("збій відправки розбору: помилка йде далі, у відповіді немає «Кнопка застаріла»", async () => {
    const ctx = fakeCtx("h:2", { reply: boom("network") });
    await expect(createWhyFlow(repo).callback(ctx as never)).rejects.toThrow("network");
    expect(ctx.answerCallbackQuery.mock.calls).toEqual([[undefined]]);
  });

  it("«Назад»: не-Telegram помилку не проковтнуто, відповідь рівно одна", async () => {
    const del = fakeCtx("h:x", { deleteMessage: boom("bug") });
    await expect(createWhyFlow(repo).callback(del as never)).rejects.toThrow("bug");
    expect(del.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(del.answerCallbackQuery).toHaveBeenCalledTimes(1);
    const gone = new GrammyError("x", { ok: false, error_code: 400, description: "message can't be deleted" }, "deleteMessage", {});
    const edit = fakeCtx("h:x", { deleteMessage: vi.fn(async () => { throw gone; }), editMessageReplyMarkup: boom("bug2") });
    await expect(createWhyFlow(repo).callback(edit as never)).rejects.toThrow("bug2");
    expect(edit.answerCallbackQuery).toHaveBeenCalledTimes(1);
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
