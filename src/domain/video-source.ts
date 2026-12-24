// Хто знімав відео техніки (docs/spec/phase-1b.md, §9): показуємо в блоці «💡 Техніка».
// Константа, не колонка D1 (як exercise-why.ts): текст лише показується, його не читають ні SQL, ні ШІ.
// url повторює scripts/seed-videos.ts (тест звіряє): рядок джерела показуємо, лише коли в БД саме це посилання.
// Докази фаху, тривалість і що саме перевірено — docs/research/exercise-videos.md.

export type VideoLang = "uk" | "ru" | "en";

export interface VideoSource {
  url: string;
  /** Назва каналу чи клініки, як її показуємо людині. */
  channel: string;
  lang: VideoLang;
  /** Фізіотерапевт підтверджений; false — позначка «доброго від фізіотерапевта не знайдено», фах на екрані не пишемо. */
  physio: boolean;
  /** Канал команди чи клініки, а не однієї людини — лише форма слова на екрані. */
  team?: boolean;
}

const yt = (id: string): string => `https://www.youtube.com/watch?v=${id}`;

export const VIDEO_SOURCES: Readonly<Record<string, VideoSource>> = {
  "barbell-squat": { url: yt("7v_V6xiA_AA"), channel: "Squat University", lang: "en", physio: true },
  "barbell-bench-press": { url: yt("GdFoVkuZZ24"), channel: "El Paso Manual Physical Therapy", lang: "en", physio: true, team: true },
  "lat-pulldown": { url: yt("RTNmVfnRitA"), channel: "Physical Therapy First", lang: "en", physio: true, team: true },
  "seated-dumbbell-press": { url: yt("tT-g-0cHIbo"), channel: "Physical Therapy First", lang: "en", physio: true, team: true },
  "cable-crunch": { url: yt("ZW3LZj-HkTk"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "barbell-romanian-deadlift": { url: yt("5bJEigM5iVg"), channel: "Squat University", lang: "en", physio: true },
  "leg-press": { url: yt("4eTMx8Epkks"), channel: "Dr. Dave Candy", lang: "en", physio: true },
  "seated-cable-row": { url: yt("432xTSQpaG0"), channel: "BeFit Training Physio", lang: "en", physio: true, team: true },
  "machine-chest-press": { url: yt("q8BvWzOCpyg"), channel: "Jonathan DiLauri", lang: "en", physio: true },
  "hanging-leg-raise": { url: yt("Pr1ieGZ5atk"), channel: "ATHLEAN-X (Jeff Cavaliere)", lang: "en", physio: true },
  "goblet-squat": { url: yt("NkIhyGcLhLk"), channel: "DocJenFit", lang: "en", physio: true },
  "dumbbell-bench-press": { url: yt("EipJ3n7934s"), channel: "Physical Therapy First", lang: "en", physio: true, team: true },
  "pull-up": { url: yt("I3vH43n7n2Q"), channel: "Mission Move Physical Therapy", lang: "en", physio: true, team: true },
  "barbell-overhead-press": { url: yt("d2uus7QUt4c"), channel: "Squat University", lang: "en", physio: true },
  "dumbbell-romanian-deadlift": { url: yt("JhFruY4iQZA"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "dumbbell-row": { url: yt("qbJwhhZRy9w"), channel: "Physical Therapy First", lang: "en", physio: true, team: true },
  dips: { url: yt("vPfSIBf0OWw"), channel: "E3 Rehab", lang: "en", physio: true, team: true },
  // Доброго відео від фізіотерапевта немає (docs/research/exercise-videos.md) — лишено попереднє.
  "hanging-knee-raise": { url: yt("eJv8lDUllmQ"), channel: "Борис Краснов", lang: "ru", physio: false },
  "push-up": { url: yt("FbMnR0MDENQ"), channel: "Northwest Physiotherapy Group", lang: "en", physio: true, team: true },
  "dumbbell-lunge": { url: yt("__15s9ATX0A"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "glute-bridge": { url: yt("3Puis5JAGKs"), channel: "Bob & Brad", lang: "en", physio: true, team: true },
  "dumbbell-overhead-press": { url: yt("L3pAAMuUbBw"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "dumbbell-lateral-raise": { url: yt("t2STWRkoGi0"), channel: "A Physio Named Jonah", lang: "en", physio: true },
  "incline-dumbbell-press": { url: yt("yHPyX2yZyxw"), channel: "Dr. Jason Won PT", lang: "en", physio: true },
  "leg-curl": { url: yt("laAIsrZTiew"), channel: "Jonathan DiLauri", lang: "en", physio: true },
  "leg-extension": { url: yt("h1Bmng2VFvA"), channel: "Jonathan DiLauri", lang: "en", physio: true },
  "face-pull": { url: yt("ljgqer1ZpXg"), channel: "ATHLEAN-X (Jeff Cavaliere)", lang: "en", physio: true },
  "barbell-row": { url: yt("RYXr5yKbu2E"), channel: "Revival Performance Physical Therapy", lang: "en", physio: true, team: true },
  "dead-bug": { url: yt("8NBNM8haZx0"), channel: "ChoosePT", lang: "en", physio: true, team: true },
  "dumbbell-reverse-fly": { url: yt("Qv2eOyTLARE"), channel: "DNA Physical Therapy", lang: "en", physio: true, team: true },
  "barbell-front-squat": { url: yt("7pyxT5hqmQY"), channel: "Squat University", lang: "en", physio: true },
  "bulgarian-split-squat": { url: yt("hiLF_pF3EJM"), channel: "ATHLEAN-X (Jeff Cavaliere)", lang: "en", physio: true },
  "dumbbell-step-up": { url: yt("sImm3v9-GDE"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "barbell-hip-thrust": { url: yt("WmtjP97PxgA"), channel: "ProForm Physical Therapy", lang: "en", physio: true, team: true },
  "single-leg-glute-bridge": { url: yt("fUOB9VcyvYo"), channel: "Hinge Health", lang: "en", physio: true, team: true },
  "decline-push-up": { url: yt("gvCUCnIBkF8"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "dumbbell-floor-press": { url: yt("riT31sLb8HU"), channel: "[P]rehab", lang: "en", physio: true, team: true },
  "chest-supported-row": { url: yt("2R9azRGslnM"), channel: "Sports Rehab Expert", lang: "en", physio: true },
  "wide-grip-cable-row": { url: yt("jmcr5PmSXnw"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "single-arm-cable-row": { url: yt("aaXDVnLQOQc"), channel: "Vital Performance Physical Therapy", lang: "en", physio: true, team: true },
  "two-dumbbell-row": { url: yt("Tm58w9JAv4A"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "close-grip-pulldown": { url: yt("raO-DmVGjyk"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "single-arm-pulldown": { url: yt("PvD4rAkGi9o"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "straight-arm-pulldown": { url: yt("4aFiNTYirL0"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "arnold-press": { url: yt("eFRUKB0pGKk"), channel: "DNA Physical Therapy", lang: "en", physio: true, team: true },
  "single-arm-press": { url: yt("KUCdzpQyyqg"), channel: "Keep It Moving Physical Therapy", lang: "en", physio: true, team: true },
  "lying-leg-raise": { url: yt("gdYnPbQcbtk"), channel: "ReBalance Physiotherapy", lang: "en", physio: true, team: true },
  "cable-woodchop": { url: yt("vI-oFsfZi0M"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "toes-to-bar": { url: yt("qHfkG2A-kDo"), channel: "The Barbell Physio", lang: "en", physio: true },
  "dumbbell-calf-raise": { url: yt("bgQltA1x7cY"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "dumbbell-curl": { url: yt("1TtyZ-WK_lQ"), channel: "Physical Therapy First", lang: "en", physio: true, team: true },
  "triceps-pushdown": { url: yt("XxvpqEyVRhs"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
  "overhead-triceps": { url: yt("vUAxjyq0U4E"), channel: "Trident Physical Therapy", lang: "en", physio: true, team: true },
};

/** Джерело відео за slug — лише якщо в БД саме те посилання, для якого воно записане (сид міг ще не пройти). */
export function videoSourceFor(slug: string, videoUrl: string | null): VideoSource | null {
  if (!Object.hasOwn(VIDEO_SOURCES, slug)) return null;
  const source = VIDEO_SOURCES[slug]!;
  return source.url === videoUrl ? source : null;
}
