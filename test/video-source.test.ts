// V — відео техніки від фізіотерапевтів (docs/spec/phase-1b.md, §9).
import { beforeEach, describe, expect, it } from "vitest";
import { CATALOG, seedStatements } from "../scripts/seed-core";
import { VIDEOS } from "../scripts/seed-videos";
import { screenText, type ScreenTextModel } from "../src/bot/texts";
import { isVideoUrl } from "../src/domain/video";
import { VIDEO_SOURCES, videoSourceFor } from "../src/domain/video-source";
import { env, htmlProblems, resetDb } from "./helpers";

/** Вправи, для яких доброго відео від фізіотерапевта немає: зняти позначку можна лише разом із новим посиланням. */
const NOT_PHYSIO = ["hanging-knee-raise"];

describe("V дані джерел відео", () => {
  it("V1 у кожної з 30 вправ каталогу є джерело; без фізіотерапевта — лише явно позначені", () => {
    const slugs = CATALOG.map((e) => e.slug).sort();
    expect(slugs).toHaveLength(30);
    expect(Object.keys(VIDEO_SOURCES).sort()).toEqual(slugs);
    const unconfirmed = Object.entries(VIDEO_SOURCES).filter(([, v]) => !v.physio).map(([slug]) => slug);
    expect(unconfirmed).toEqual(NOT_PHYSIO);
    for (const v of Object.values(VIDEO_SOURCES)) expect(v.channel.trim().length).toBeGreaterThan(0);
  });

  it("V2 посилання канонічні (watch?v=) й унікальні", () => {
    const urls = Object.values(VIDEOS);
    for (const url of urls) {
      expect(isVideoUrl(url)).toBe(true);
      expect(url).toMatch(/^https:\/\/www\.youtube\.com\/watch\?v=/);
    }
    expect(new Set(urls).size).toBe(30);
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

function screen(slug: string, o: { showCues?: boolean; videoUrl?: string | null } = {}): string {
  const e = CATALOG.find((x) => x.slug === slug)!;
  const model: ScreenTextModel = {
    dayName: "Ноги",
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
