// V — відео техніки від фізіотерапевтів (docs/spec/phase-1b.md, §9).
import { beforeEach, describe, expect, it } from "vitest";
import research from "../docs/research/exercise-videos.md?raw";
import videoUrlsSql from "../scripts/ops/video-urls.sql?raw";
import { CATALOG, seedStatements } from "../scripts/seed-core";
import { VIDEOS } from "../scripts/seed-videos";
import { screenText, type ScreenTextModel } from "../src/bot/texts";
import { isVideoUrl } from "../src/domain/video";
import { VIDEO_SOURCES, videoSourceFor } from "../src/domain/video-source";
import { env, htmlProblems, resetDb } from "./helpers";

/** Вправи, для яких доброго відео від фізіотерапевта немає: зняти позначку можна лише разом із новим посиланням. */
const NOT_PHYSIO = ["hanging-knee-raise"];
/** Вправи 31–56 без надійного відео (null, рядок у «Борг»): прибрати звідси можна лише разом із посиланням. */
const NO_VIDEO = ["dumbbell-sumo-squat", "close-grip-bench-press", "chin-up", "toes-to-bar"];
/** Посилання вправ 1–30: їх несе в прод scripts/ops/video-urls.sql, а 31–56 — міграція 0016. */
const OLD_VIDEOS = Object.fromEntries(CATALOG.filter((e) => e.id <= 30).map((e) => [e.slug, VIDEOS[e.slug]]));

describe("V дані джерел відео", () => {
  it("V1 у кожної з 56 вправ каталогу є джерело, крім явно без відео; без фізіотерапевта — лише явно позначені", () => {
    const slugs = CATALOG.map((e) => e.slug).sort();
    expect(slugs).toHaveLength(56);
    expect(Object.keys(VIDEOS).sort()).toEqual(slugs);
    expect(slugs.filter((s) => VIDEOS[s] === null).sort()).toEqual([...NO_VIDEO].sort());
    expect(Object.keys(VIDEO_SOURCES).sort()).toEqual(slugs.filter((s) => !NO_VIDEO.includes(s)));
    const unconfirmed = Object.entries(VIDEO_SOURCES).filter(([, v]) => !v.physio).map(([slug]) => slug);
    expect(unconfirmed).toEqual(NOT_PHYSIO);
    for (const v of Object.values(VIDEO_SOURCES)) expect(v.channel.trim().length).toBeGreaterThan(0);
  });

  it("V2 посилання канонічні (watch?v=) й унікальні", () => {
    const urls = Object.values(VIDEOS).filter((u): u is string => u !== null);
    for (const url of urls) {
      expect(isVideoUrl(url)).toBe(true);
      expect(url).toMatch(/^https:\/\/www\.youtube\.com\/watch\?v=/);
    }
    expect(new Set(urls).size).toBe(52);
  });

  it.each(Object.keys(VIDEO_SOURCES))("V3 %s: джерело описує саме посилання з сиду", (slug) => {
    expect(VIDEO_SOURCES[slug]!.url).toBe(VIDEOS[slug]);
  });

  it("V4 чуже чи порожнє посилання — джерела немає", () => {
    const url = VIDEO_SOURCES["dips"]!.url;
    expect(videoSourceFor("dips", url)?.channel).toBe("E3 Rehab");
    expect(videoSourceFor("dips", "https://www.youtube.com/watch?v=DS_4Tq-nTKs")).toBeNull();
    expect(videoSourceFor("dips", null)).toBeNull();
    expect(videoSourceFor("constructor", url)).toBeNull();
  });
});

/** Рядки таблиці дослідження: друге, незалежне від коду місце, де записано канал кожної вправи. */
const TABLE = research
  .split(/\r?\n/)
  .filter((l) => l.includes("<br>`"))
  .map((l) => {
    const c = l.split("|").map((x) => x.trim());
    return { slug: c[1]!.split("`")[1]!, url: c[2]!, channel: c[3]!, proof: c[4]!, lang: c[5]!, length: c[6]! };
  });
const LANG: Readonly<Record<string, string>> = { uk: "укр.", ru: "рос.", en: "англ." };

describe("V таблиця docs/research/exercise-videos.md", () => {
  it("V9 усі 52: посилання, канал, мова й позначка фаху — ті самі, що в коді", () => {
    const fromCode = Object.entries(VIDEO_SOURCES).map(([slug, v]) => ({ slug, url: v.url, channel: v.channel, lang: LANG[v.lang], physio: v.physio }));
    const fromDoc = TABLE.map((r) => ({ slug: r.slug, url: r.url, channel: r.channel, lang: r.lang, physio: r.proof !== "не підтверджено" }));
    const bySlug = (a: { slug: string }, b: { slug: string }) => a.slug.localeCompare(b.slug);
    expect(fromDoc).toHaveLength(52);
    expect(fromDoc.sort(bySlug)).toEqual(fromCode.sort(bySlug));
  });

  it("V10 довше 8 хв — лише dips (виняток §9)", () => {
    const seconds = (t: string) => t.split(":").reduce((a, x) => a * 60 + Number(x), 0);
    for (const r of TABLE) expect(r.length, r.slug).toMatch(/^\d+:\d\d$/);
    expect(TABLE.filter((r) => seconds(r.length) > 480).map((r) => r.slug)).toEqual(["dips"]);
  });
});

describe("V scripts/ops/video-urls.sql", () => {
  const statements = videoUrlsSql.split(/\r?\n/).filter((l) => l.trim() !== "" && !l.startsWith("--"));

  it("V11 рівно 30 UPDATE одного лише video_url, посилання — як у сиді", () => {
    const pairs = statements.map((l) => l.match(/^UPDATE exercises SET video_url = '([^']+)' WHERE slug = '([a-z-]+)';$/));
    expect(statements).toHaveLength(30);
    expect(pairs.every((m) => m !== null)).toBe(true);
    expect(Object.fromEntries(pairs.map((m) => [m![2]!, m![1]!]))).toEqual(OLD_VIDEOS);
  });

  it("V12 на наявній БД міняє лише video_url, повторний прогін нічого не додає", async () => {
    await resetDb();
    await env.DB.batch(seedStatements(1).map((s) => env.DB.prepare(s)));
    await env.DB.prepare("UPDATE exercises SET video_url = NULL WHERE id <= 30").run();
    const rest = async () => (await env.DB.prepare("SELECT * FROM exercises ORDER BY id").all()).results.map((r) => ({ ...r, video_url: null }));
    const before = await rest();
    for (let run = 0; run < 2; run++) await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
    const rows = (await env.DB.prepare("SELECT slug, video_url FROM exercises WHERE id <= 30").all<{ slug: string; video_url: string }>()).results;
    expect(Object.fromEntries(rows.map((r) => [r.slug, r.video_url]))).toEqual(OLD_VIDEOS);
    expect(await rest()).toEqual(before);
  });
});

function screen(slug: string, o: { showCues?: boolean; videoUrl?: string | null } = {}): string {
  const e = CATALOG.find((x) => x.slug === slug)!;
  const model: ScreenTextModel = {
    dayName: "Ноги",
    easedFrom: null, last: [], reason: null,
    slotIndex: 0,
    slotCount: 1,
    exercise: {
      slug: e.slug,
      nameUk: e.nameUk,
      equipment: e.equipment,
      cues: e.cues,
      muscleGroup: e.group,
      unilateral: e.unilateral,
      videoUrl: o.videoUrl === undefined ? e.videoUrl : o.videoUrl,
    },
    setNo: 1,
    sets: 3,
    weightKg: 20,
    reps: 8,
    calibration: false,
    done: [],
    showCues: o.showCues ?? true,
  };
  return screenText(model);
}

describe("V рядок джерела на екрані «💡 Техніка»", () => {
  it.each([
    ["barbell-squat", "🎥 Відео: Squat University, фізіотерапевт (англ.)"],
    ["dips", "🎥 Відео: E3 Rehab, фізіотерапевти (англ.)"],
    ["glute-bridge", "🎥 Відео: Bob &amp; Brad, фізіотерапевти (англ.)"],
    ["hanging-knee-raise", "🎥 Відео: Борис Краснов (рос.)"],
  ])("V5 %s: останній рядок блоку — «%s», HTML цілий", (slug, line) => {
    const text = screen(slug);
    expect(text.split("\n").at(-1)).toBe(line);
    expect(htmlProblems(text)).toEqual([]);
  });

  it("V6 без «Техніка» рядка джерела немає", () => {
    expect(screen("dips", { showCues: false })).not.toContain("🎥");
  });

  it("V7 у БД ще старе посилання (сид не пройшов) — чужий канал не називаємо", () => {
    const text = screen("dips", { videoUrl: "https://www.youtube.com/watch?v=DS_4Tq-nTKs" });
    expect(text).toContain("💡");
    expect(text).not.toContain("🎥");
  });
});

describe("V сид приносить нові посилання в наявну БД", () => {
  beforeEach(resetDb);

  it("V8 повторний сид переписує video_url уже наявного рядка", async () => {
    const seed = (now: number) => env.DB.batch(seedStatements(now).map((s) => env.DB.prepare(s)));
    await seed(1);
    await env.DB.prepare("UPDATE exercises SET video_url = 'https://www.youtube.com/watch?v=DS_4Tq-nTKs' WHERE slug = 'dips'").run();
    await seed(2);
    const row = await env.DB.prepare("SELECT video_url FROM exercises WHERE slug = 'dips'").first<{ video_url: string }>();
    expect(row?.video_url).toBe("https://www.youtube.com/watch?v=vPfSIBf0OWw");
  });
});
