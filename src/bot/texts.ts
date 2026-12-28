// Єдине місце текстів бота (docs/spec/phase-1b.md, §6 «Гайд оформлення»). Тест-греп: українських літералів
// у src/bot/** поза цим файлом немає. Усе — для parse_mode HTML; користувацькі рядки (імʼя, нотатки, назви)
// проходять через esc(). Файл без I/O: лише рядки й чисті функції, що їх збирають.
//
// Тон: на «ти», коротко, тепло без награності. Помилка = що сталося + що робити.
// Емодзі: 🏋️ тренування · 🎯 ціль · 📋 програма · 📈 прогрес · ✅ записано · ⚠️ увага · ❌ помилка · 💡 техніка ·
//         🎥 відео · ⚖️ вага · 🔁 заміна · ⏭ пропуск · 🏆 рекорд · 🍽 їжа · 😴 сон.
import type { Exercise, ProfileRow, ProgramDay, StartWeight } from "../db/repo";
// `.ts` — бо scripts/set-webhook.ts і set-bot-profile.ts запускає голий node (зняття типів не дописує розширень): значення з src — лише з розширенням.
import { GUESTS_MAX, INVITES_PER_DAY, PAIN_KEEP_DAYS, SHORT_WORKOUT_MIN } from "../config.ts";
import type { Challenge, Novelty, Why } from "../domain/novelty.ts";
import { GOAL_LABELS, type Goal, type Limit, type Plan } from "../domain/plan.ts";
import type { PrescriptionReason } from "../domain/progression.ts";
import type { WarmupPulse } from "../domain/warmup.ts";
import { videoSourceFor, type VideoSource } from "../domain/video-source.ts";
import { NO_UNITS, kgUnit, quoted, repsTail, unitsNote, unitsOf, type ExerciseUnits } from "../domain/units.ts";
import type { RampSet } from "../domain/warmup.ts";

/** Пояснення одиниць із великої літери: «Вага — однієї гантелі · повтори — на кожну ногу»; null — звичайна вправа. */
function unitsHint(u: ExerciseUnits): string | null {
  const n = unitsNote(u);
  return n === null ? null : n.charAt(0).toUpperCase() + n.slice(1);
}

// --- Форматування ---

/** N6: ліміт тексту повідомлення Telegram. */
export const TELEGRAM_TEXT_MAX = 4096;

/** Екранування користувацьких рядків для parse_mode HTML (нотатки, імʼя, назви). */
export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Ліміт 4096. Тег ніколи не перетинає рядок, тож різати можна лише по межі рядка: так ні тег, ні HTML-сутність
 * не лишаються розірваними (Telegram відхилив би весь запит).
 */
export function clip(text: string): string {
  if (text.length <= TELEGRAM_TEXT_MAX) return text;
  const cut = text.slice(0, TELEGRAM_TEXT_MAX - 1);
  const nl = cut.lastIndexOf("\n");
  return `${nl > 0 ? cut.slice(0, nl) : cut.replace(/<[^>]*$|&[#a-z0-9]*$/i, "")}…`;
}

/** 42.5 → «42,5». */
export const fmtKg = (kg: number): string => String(kg).replace(".", ",");

/** 6240 → «6 240» . */
export const fmtInt = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

/** Назва дня для показу: `title`, інакше «День <code>». Код у callback_data лишається, назва туди не йде. */
export function dayName(d: { code: string; title: string | null }): string {
  return d.title && d.title.trim() !== "" ? d.title : `День ${d.code}`;
}

/** Групи мʼязів у підказці складу дня. Ключі = exercises.muscle_group. */
export const MUSCLE_UK: Record<string, string> = {
  legs: "ноги",
  chest: "груди",
  back: "спина",
  shoulders: "плечі",
  core: "кор",
};

/** Підказка складу дня: до 3 різних груп мʼязів за порядком вправ (детерміновано, з каталогу; у БД не зберігається). */
export function dayHint(slots: readonly { exercise: { muscleGroup: string } }[]): string {
  const seen: string[] = [];
  for (const s of slots) {
    const g = MUSCLE_UK[s.exercise.muscleGroup];
    if (g && !seen.includes(g)) seen.push(g);
  }
  return seen.slice(0, 3).join(", ");
}

/** Самодостатня назва дня: «Все тіло A (ноги, груди, спина)»; без слотів — лише назва. */
export function dayLabel(d: { code: string; title: string | null; slots?: readonly { exercise: { muscleGroup: string } }[] }): string {
  const h = d.slots ? dayHint(d.slots) : "";
  return h ? `${dayName(d)} (${h})` : dayName(d);
}

/** Єдиний підпис «що далі» для підсумку, програми й екрана після анкети. */
export const NEXT_WORKOUT = "Наступне тренування";

// --- Меню, опис, привітання ---

/** Меню команд (`setMyCommands`): імена без «/», опис ≤ 256 символів за вимогою Telegram. */
export const BOT_COMMANDS: ReadonlyArray<{ command: string; description: string }> = [
  { command: "start", description: "Почати" },
  { command: "trening", description: "Тренування" },
  { command: "prohrama", description: "Програма й наступне заняття" },
  { command: "progres", description: "Прогрес: вага, рекорди, e1RM" },
  { command: "vaga", description: "Записати вагу тіла" },
  { command: "profil", description: "Профіль і план" },
  { command: "nalashtuvannia", description: "Дні, час нагадувань, часовий пояс" },
  { command: "yizha", description: "Їжа за день і норма" },
];

/** `setMyDescription` ≤ 512 символів: показується в порожньому чаті до першого /start. */
export const BOT_DESCRIPTION =
  "Щоденник тренувань у Telegram. Дай відповіді на кілька питань — і бот складе план під твою ціль, рівень і обмеження. У залі лише натискаєш кнопки: бот підказує вагу й повтори, записує підходи та показує прогрес.";

/** `setMyShortDescription` ≤ 120 символів: рядок у профілі бота. */
export const BOT_SHORT_DESCRIPTION = "Щоденник тренувань: персональний план, ваги й повтори в кілька натискань.";

/** Юзернейм тестового (preview) бота. Скрипт `set-bot-profile` звіряє його з `getMe`, щоб тестове оформлення не потрапило на робочого й навпаки. */
export const PREVIEW_BOT_USERNAME = "Tokarenko_trener_preview_bot";

/** Профіль бота для середовища. Два бота мають відрізнятися з першого погляду (назва, опис, аватарка `assets/bot/`). `setMyName` ≤ 64 символів. */
export const BOT_PROFILES = {
  production: {
    name: "💪 Тренер",
    description: BOT_DESCRIPTION,
    shortDescription: BOT_SHORT_DESCRIPTION,
  },
  preview: {
    name: "🧪 Тренер · тест",
    description:
      "🧪 ТЕСТОВИЙ бот «Тренер»: тут перевіряють нові функції, дані можуть зникнути. Не записуй сюди справжні тренування — для них є робочий бот «💪 Тренер».",
    shortDescription: "🧪 ТЕСТ. Справжні тренування — у боті «💪 Тренер».",
  },
} as const;

export function greeting(firstName: string): string {
  const list = BOT_COMMANDS.map((c) => `/${c.command} — ${c.description}`).join("\n");
  return `👋 <b>Привіт, ${esc(firstName)}!</b>\nЯ записую твої тренування й підказую ваги.\n\n📷 Надішли фото їжі — оціню калорії й білок.\n💬 Напиши запитання — відповість ШІ-тренер.\n\n${list}`;
}

// --- Помилки й загальні відповіді ---

export const SOMETHING_WRONG = "❌ Щось пішло не так. Спробуй ще раз.";
export const NOT_UNDERSTOOD = "🤔 Не зрозумів. Обери команду з меню: /trening, /prohrama або /progres.";
export const VOICE_NOT_UNDERSTOOD = "🎙 Голосових поки не розумію. Напиши те саме текстом, і відповість ШІ-тренер.";
export const NO_PROGRAM = "❌ Програму не знайдено. Пройди анкету: /start.";
export const NO_WORKOUTS = "📈 Тренувань ще немає.\nПочни перше: /trening";

/** Відповіді answerCallbackQuery (N6: ≤ 200 символів). Без розмітки: тост показує текст як є. */
export const ANSWER = {
  stale: "Кнопка застаріла",
  staleShowCurrent: "Кнопка застаріла — показую поточний підхід",
  finished: "Тренування вже завершене. /trening — нове",
  ratedAlready: "Оцінку вже записано",
  recorded: "Записано",
  postponed: "Гаразд, повернемось до неї пізніше",
  started: "Тренування вже йде",
} as const;

// --- Кнопки (одна емодзі на кнопці, ≤ 24 символи) ---

export const BTN = {
  start: "▶️ Почати",
  back: "⬅️ Назад",
  skip: "⏭ Пропустити",
  next: "➡️ Далі",
  done: "✅ Готово",
  unknown: "🤷 Не знаю",
  enter: "✍️ Ввести",
  accept: "✅ Прийняти",
  otherVariant: "🔁 Інший варіант",
  changeDays: "✏️ Змінити дні",
  changeLimits: "🦵 Змінити обмеження",
  changeDuration: "⏱ Змінити тривалість",
  restart: "🔄 Спочатку",
  resume: "▶️ Продовжити",
  resumeSurvey: "▶️ Продовжити анкету",
  newPlan: "📝 Налаштувати план",
  again: "🔄 Пройти знову",
  survey: "📝 Пройти анкету",
  weight: "⚖️ Вага",
  swap: "🔁 Замінити",
  skipSet: "⏭ Пропустити",
  cues: "💡 Техніка",
  why: "❓ Чому ця вправа?",
  video: "🎥 Відео",
  cancel: "↩️ Скасувати",
  backToSet: "↩️ Назад",
  warmupDone: "✅ Розминку зроблено",
  more: "⋯ Ще",
  later: "⏳ Зробити пізніше",
  pain: "🩹 Болить",
  shorter: `⏱ Коротше, до ${SHORT_WORKOUT_MIN} хв`,
} as const;

// --- Тренування: екран вправи ---

export interface ScreenTextModel {
  dayName: string;
  slotIndex: number;
  slotCount: number;
  exercise: Pick<Exercise, "nameUk" | "equipment" | "cues" | "muscleGroup" | "unilateral" | "slug" | "videoUrl">;
  setNo: number;
  sets: number;
  weightKg: number;
  reps: number;
  calibration: boolean;
  easedFrom: { weightKg: number; targetReps: number } | null;
  /** Зроблені підходи минулої сесії цієї вправи; порожньо — історії немає. */
  last: ReadonlyArray<{ weightKg: number; reps: number }>;
  /** Сходинки розігріву перед першим підходом; порожньо чи немає — рядка немає. */
  ramp?: readonly RampSet[];
  /** Чому саме така вага; `reps` — призначені повтори ([−1]/[+1] їх не міняють); null — вагу обрала людина. */
  reason: { kind: PrescriptionReason | "short"; reps: number } | null;
  done: ReadonlyArray<{ setNo: number; weightKg: number | null; reps: number | null; skipped: boolean }>;
  showCues: boolean;
  /** Свіжа вправа замість звичної `base`; `why` — чому саме зараз; `surveyedKg` — вагу людина вже назвала в анкеті. */
  novelty?: { base: string; why: Why; surveyedKg: number | null } | null;
  /** Що з навантаженого цією вправою сьогодні вже боліло в іншій; порожньо чи немає - рядка немає. */
  strain?: readonly Limit[];
  /**
   * Минулого разу ця вправа боліла й спокійної ще не було; `lighter` - ціль на екрані справді легша, ніж була б. Або `back` - після 🛑
   * минуло одне спокійне тренування з двох: що ще не повне.
   */
  painBefore?: { sharp: boolean; lighter: boolean } | { back: "weight" | "reps" } | null;
}

const isBodyweight = (e: Pick<Exercise, "equipment">): boolean => e.equipment === "bodyweight";

const VIDEO_LANG_LABELS: Readonly<Record<VideoSource["lang"], string>> = { uk: "укр.", ru: "рос.", en: "англ." };

/** «🎥 Відео: E3 Rehab, фізіотерапевти (англ.)»; фах пишемо лише там, де його підтверджено. */
export function videoSourceLine(v: VideoSource): string {
  const who = !v.physio ? "" : v.team ? ", фізіотерапевти" : ", фізіотерапевт";
  return `🎥 Відео: ${esc(v.channel)}${who} (${VIDEO_LANG_LABELS[v.lang]})`;
}

/** Заняття після перерви, легше за рівень до неї: чому й до чого повертаємось. */
export function returnLine(full: { weightKg: number; targetReps: number }, bodyweight: boolean, u: ExerciseUnits): string {
  const goal = bodyweight ? `${full.targetReps} повт.${repsTail(u)}` : `${fmtKg(full.weightKg)} ${kgUnit(u)} × ${full.targetReps}${repsTail(u)}`;
  return `Після перерви йдемо легше, поступово повертаємось до ${goal}`;
}

/** «Минулого разу: 60 × 10, 10, 9»; зміна ваги посеред вправи — «60 × 10 · 55 × 9, 8»; вага тіла — лише повтори. */
export function lastTimeLine(last: ScreenTextModel["last"], bodyweight: boolean): string {
  const groups: { weightKg: number; reps: number[] }[] = [];
  for (const s of last) {
    const g = groups.at(-1);
    if (g && (bodyweight || g.weightKg === s.weightKg)) g.reps.push(s.reps);
    else groups.push({ weightKg: s.weightKg, reps: [s.reps] });
  }
  return `Минулого разу: ${groups.map((g) => (bodyweight ? `${g.reps.join(", ")} повт.` : `${fmtKg(g.weightKg)} × ${g.reps.join(", ")}`)).join(" · ")}`;
}

/**
 * Коротка причина призначення — лише коли вона точно правдива за показаними числами. Калібрування й повернення після
 * перерви мають власні рядки; слова «невдача» немає навмисно.
 */
export function reasonLine(m: Pick<ScreenTextModel, "last" | "reason" | "weightKg">, bodyweight: boolean, u: ExerciseUnits = NO_UNITS): string | null {
  const prev = m.last.at(-1);
  if (!prev || !m.reason) return null;
  const same = m.weightKg === prev.weightKg;
  const atWeight = m.last.filter((s) => s.weightKg === prev.weightKg).map((s) => s.reps);
  const target = m.reason.reps;
  const weight = bodyweight ? "" : "Вага та сама: ";
  const cap = (t: string): string => (bodyweight ? t.charAt(0).toUpperCase() + t.slice(1) : t);
  switch (m.reason.kind) {
    case "increase":
      return m.weightKg > prev.weightKg ? `Вага +${fmtKg(Math.round((m.weightKg - prev.weightKg) * 1000) / 1000)} ${kgUnit(u)}: минулого разу вийшли всі повтори` : null;
    case "reps":
      if (!same) return null;
      if (target > Math.max(...atWeight)) return weight + cap("додаємо повтори");
      return target > Math.min(...atWeight) ? weight + cap(`тягнемо всі підходи до ${target}`) : null;
    case "hold":
      return same ? weight + cap("минулого разу було на межі") : null;
    case "short":
      return "Було коротко, тож ціль та сама";
    case "deload":
      // Вага вже мінімальна або власна: легше нікуди, тож слова «легше» немає.
      if (m.weightKg < prev.weightKg) return "Трохи легше, щоб рушити далі";
      return same ? weight + cap(`спершу всі підходи по ${target}`) : null;
    default:
      return null;
  }
}

/**
 * «🆕 …» і «Чому: …» свіжої вправи (phase-7.md, розділи 9 і 11). Про «останню вагу» кажемо, лише коли вона справді
 * остання; після перерви вагу пояснює рядок перерви, двох пояснень не показуємо.
 */
function noveltyLines(m: ScreenTextModel, bodyweight: boolean): string[] {
  if (!m.novelty) return [];
  const { base, why, surveyedKg } = m.novelty;
  // Робочу вагу назвали в анкеті — вправа людині знайома, і ціль на екрані вже її.
  const first = why.code !== "back" && surveyedKg === null;
  const head = `🆕 Сьогодні ${first ? "нове" : "інше"} - замість ${esc(quoted(base))}.${first && !bodyweight ? " Почни з легкої ваги." : ""}`;
  if (m.easedFrom) return [head];
  // Повторів в анкеті замало чи вагу щойно змінили кнопкою — на екрані вже не анкетна.
  if (surveyedKg !== null) return [head, `<i>Чому: працює на те саме, що звична.${!bodyweight && m.weightKg === surveyedKg ? " Вага - з анкети." : ""}</i>`];
  return [head, `<i>${whyText(why, !bodyweight && m.last.at(-1)?.weightKg === m.weightKg)}</i>`];
}

function whyText(why: Why, sameWeight: boolean): string {
  switch (why.code) {
    case "arms":
      return "Чому: окремої вправи на руки в програмі немає.";
    case "back":
      if (why.weeks === 0) return "Чому: чергуємо, щоб не набридало.";
      if (why.weeks < 4) return `Чому: не робили ${why.weeks} тиж. Продовжуємо, де зупинились.`;
      return `Чому: не робили ${why.weeks} тиж.${sameWeight ? " Беремо останню вагу." : ""}`;
    default:
      return "Чому: ще не пробували, а працює на те саме, що звична.";
  }
}

/** «Розігрів, без запису: 30 кг × 8, 45 кг × 4»; одиниці вправи — у дужках наприкінці (phase-8-warmup.md). */
export function rampLine(sets: readonly RampSet[], u: ExerciseUnits): string {
  const notes = [...(u.dumbbell ? ["на гантель"] : []), ...(u.side ? [`на кожну ${u.side}`] : [])];
  return `Розігрів, без запису: ${sets.map((s) => `${fmtKg(s.weightKg)} кг × ${s.reps}`).join(", ")}${notes.length ? ` (${notes.join(", ")})` : ""}`;
}

export function screenText(m: ScreenTextModel): string {
  const u = unitsOf(m.exercise);
  const load = isBodyweight(m.exercise) ? "власна вага" : `${fmtKg(m.weightKg)} ${kgUnit(u)}`;
  const lines = [
    `🏋️ <i>${esc(m.dayName)} · вправа ${m.slotIndex + 1}/${m.slotCount}</i>`,
    `<b>${esc(m.exercise.nameUk)}</b>`,
    `Підхід ${m.setNo}/${m.sets} · ціль <b>${load} × ${m.reps}${repsTail(u)}</b>`,
  ];
  if (m.calibration && m.setNo === 1 && !isBodyweight(m.exercise)) {
    lines.push("<i>Калібрування: підбери робочу вагу кнопкою ⚖️ — таку, щоб лишалось 1–2 повтори в запасі</i>");
  }
  const bodyweight = isBodyweight(m.exercise);
  lines.push(...noveltyLines(m, bodyweight));
  if (m.last.length > 0) lines.push(`<i>${lastTimeLine(m.last, bodyweight)}</i>`);
  const why = m.setNo === 1 ? reasonLine(m, bodyweight, u) : null;
  if (why) lines.push(`<i>${why}</i>`);
  if (m.easedFrom && m.setNo === 1) lines.push(`<i>${returnLine(m.easedFrom, isBodyweight(m.exercise), u)}</i>`);
  if (m.painBefore && m.setNo === 1) lines.push(painBeforeLine(m.painBefore));
  if (m.strain?.length) lines.push(painStrainLine(m.strain));
  // Під поясненнями цілі й перед технікою: це перше, що людина зробить.
  if (m.ramp?.length) lines.push(`<i>${rampLine(m.ramp, u)}</i>`);
  for (const s of m.done) {
    lines.push(s.skipped ? `⏭ ${s.setNo}: пропущено` : `✅ ${s.setNo}: ${fmtKg(s.weightKg ?? 0)} × ${s.reps}`);
  }
  if (m.showCues) {
    lines.push("", "💡 <b>Техніка</b>", ...m.exercise.cues.map((c) => `• <i>${esc(c)}</i>`));
    const source = videoSourceFor(m.exercise.slug, m.exercise.videoUrl);
    if (source) lines.push(videoSourceLine(source));
  }
  return clip(lines.join("\n"));
}

// --- «Чому ця вправа?»: підписи розбору (docs/spec/exercise-guide.md); зміст — src/domain/exercise-guide.ts ---

export const GUIDE_LABEL = {
  personal: "🎯 <b>Для тебе:</b>",
  muscles: "💪 <b>Які мʼязи працюють</b>",
  main: "<b>Основні:</b>",
  assist: "<b>Допомагають:</b>",
  stabil: "<b>Утримують:</b>",
  benefits: "🌱 <b>Що це дає тілу</b>",
  versus: "🔍 <b>Чому саме вона, а не схожа</b>",
  when: "Обери її замість цієї, коли",
  how: "💡 <b>Як робити</b>",
  setup: "<b>Старт:</b>",
  move: "<b>Рух:</b>",
  breath: "<b>Дихання:</b>",
  tempo: "<b>Темп:</b>",
  feel: "<b>Де відчувати:</b>",
  mistakes: "⚠️ <b>Часті помилки</b>",
  scale: "🎚 <b>Легше чи важче</b>",
  easier: "<b>Легше:</b>",
  harder: "<b>Важче:</b>",
  caution: "🛑 <b>Обережно</b>",
} as const;

/** Загальне правило безпеки: однакове для всіх вправ, тому живе тут, а не в кожному розборі. */
export const GUIDE_STOP =
  "Гострий біль чи запаморочення: зупинись. Якщо не минає, звернись до лікаря. Біль або тиск у грудях: припини тренування й телефонуй 103.";

// --- Тренування: екран розминки (перед першою вправою нового тренування) ---

export function warmupText(dayName: string, home: boolean, pulse: WarmupPulse, canShorten = false, today: readonly string[] = [], stoppedLast = false, warning: string | null = null): string {
  const cardio = home
    ? "швидка ходьба або стрибки на місці"
    : "доріжка, велосипед або скакалка";
  const bpm = pulse.byAge ? `пульс ${pulse.min}–${pulse.max} уд/хв` : `пульс ≈ ${pulse.min}–${pulse.max} уд/хв`;
  return [
    `🔥 <b>Розминка</b> · <i>${esc(dayName)}</i>`,
    ...(stoppedLast ? ["🩹 Минулого разу зупинились через самопочуття. Не минуло - тренування почекає.", DOCTOR_FIRST] : []),
    ...(warning === null ? [] : [warning]),
    `<b>Кардіо, 5–7 хв:</b> ${cardio}. ${bpm}; дихання частішає, але можеш говорити реченнями.`,
    "<b>Суглоби, 2–3 хв:</b> кола плечима й тазом, 10 присідань без ваги, 10 ягідичних містків.",
    ...(today.length > 0 ? [`⏱ Сьогодні коротко, до ${SHORT_WORKOUT_MIN} хв: <b>${today.map(esc).join(", ")}</b>`] : canShorten ? ["Мало часу чи сил? Зробимо головне."] : []),
  ].join("\n");
}

// --- Таймер відпочинку (phase-5.md, розділ 5): підказка на екрані, нагадування 1 і 2 ---

/** Останній рядок екрана після ✅, що поставив таймер: `HH:MM` — локальний час кінця відпочинку. */
export const restHint = (hhmm: string): string => `⏱ Відпочинок до ${hhmm}`;

/** Екран із підказкою відпочинку останнім рядком (у межах ліміту Telegram). */
export const withRestHint = (screen: string, hhmm: string): string => clip(`${screen}\n${restHint(hhmm)}`);

/** Вагу ввели текстом, а той підхід уже записано з іншого екрана. */
export const WEIGHT_STALE = "Той підхід уже записано — вагу не застосовано. Ось поточний:";

/** Екран-нагадування: рядок «⏰ …» першим, під ним звичайний екран вправи (у межах ліміту Telegram). */
export const withRestReminder = (line: string, screen: string): string => clip(`${line}\n\n${screen}`);

/** Нагадування 1, у поточному слоті вже є підходи: `n/k` — номер підходу й `sets` слота. */
export const restRemind1Set = (nameUk: string, n: number, k: number): string => `⏰ Відпочинок минув — пора: ${esc(nameUk)}, підхід ${n}/${k}`;

/** Нагадування 1, поточний слот ще без підходів: `i/m` — номер вправи й кількість слотів дня. */
export const restRemind1Next = (nameUk: string, i: number, m: number): string => `⏰ Відпочинок минув — наступна вправа: ${esc(nameUk)} (вправа ${i}/${m})`;

/** Нагадування 2 (через `REST_REMIND2_AFTER_SEC` після першого), у поточному слоті вже є підходи. */
export const restRemind2Set = (nameUk: string, n: number, k: number): string => `⏰ Нагадую ще раз: ${esc(nameUk)}, підхід ${n}/${k} чекає`;

/** Нагадування 2, поточний слот ще без підходів. */
export const restRemind2Next = (nameUk: string, i: number, m: number): string => `⏰ Нагадую ще раз: чекає ${esc(nameUk)} (вправа ${i}/${m})`;

export const swapTitle = (name: string): string => `🔁 Чим замінити <b>${esc(name)}</b>?`;
/** Меню [⋯ Ще]; відкласти вправу вже не можна - питаємо загальніше. */
export const moreTitle = (name: string, canSwap: boolean, canPostpone = true): string =>
  !canPostpone ? "Що сталося?" : `⏳ <b>Зайнято чи незручно зараз?</b>\n${esc(name)}: зроби цю вправу останньою${canSwap ? " або візьми схожу" : ""}.`;
// --- «Болить» (docs/spec/phase-8-pain.md). Тексти звірено з джерелами спеки (розділ 10): міняти лише разом із нею. ---

export const PAIN_BTN = {
  sharp: "🛑 Є щось тривожне",
  mild: "🩹 Дискомфорт",
  finish: "🏁 Завершити",
  mistake: "↩️ Помилково",
  endExercise: "⏭ Закінчити вправу",
} as const;
export const painSofterBtn = (name: string): string => `🔁 ${name}`;
export const painLighterBtn = (kg: number): string => `🪶 Легша вага: ${fmtKg(kg)} кг`;

/** Е1. */
export const painAskText = (): string =>
  [
    "🩹 <b>Зупинись, підходи почекають.</b> Що відчуваєш?",
    "",
    "🛑 <b>Тривожне:</b> різкий чи сильний біль, оніміння, біль чи тиск у грудях, запаморочення, бракує повітря, раптова слабкість.",
    "🩹 <b>Дискомфорт:</b> тягне, ниє, неприємно рухатись.",
    "",
    "Вагаєшся - обирай 🛑. Біль або тиск у грудях: телефонуй 103.",
  ].join("\n");

const CALL_103 =
  "<b>Телефонуй 103</b> і не сідай за кермо, якщо болить або тисне в грудях, важко дихати, перекосило обличчя, плутається мова, ослабла чи оніміла одна сторона тіла або обидві ноги.";
const DOCTOR_TODAY = "Сильний біль, оніміння, рука чи нога не рухається: до лікаря сьогодні.";

/** Е2. Йде до будь-якого звернення до бази, тож не залежить ні від чого. */
export const painStopText = (): string =>
  [
    "🛑 <b>На сьогодні досить.</b> Сядь або ляж, не вставай різко.",
    "",
    CALL_103,
    "",
    DOCTOR_TODAY,
    "Запаморочення минуло - сьогодні більше не тренуйся; не минає або повертається - до лікаря.",
  ].join("\n");

/** /trening невдовзі після 🛑 (і вже після півночі): замість тренування - коротко те саме, що в Е2. */
export const stoppedRecentlyText = (): string =>
  [
    "🛑 <b>Поки не тренуйся</b>, навіть якщо вже минуло: після зупинки пройшло замало часу.",
    "",
    CALL_103,
    "",
    DOCTOR_TODAY,
    "Запаморочення не минає або повертається - теж до лікаря.",
    "Повертайся, коли нічого не болить.",
  ].join("\n");

/** Що небезпечне й тоді, коли вже минуло (джерела - phase-8-pain.md, розділ 10); стоїть скрізь, де далі кличемо тренуватись. */
const DOCTOR_FIRST = "Боліло чи тиснуло в грудях, важко дихалось, німіло, слабла рука чи нога, плуталась мова, перекосило обличчя - спершу лікар, навіть якщо минуло. Паморочилось і повертається - теж.";

/** Спливне вікно, коли сам текст Telegram не приймає; ліміт - 200 символів, без тегів. */
export const PAIN_ALERT = "🛑 Зупинись. Біль або тиск у грудях, важко дихати, перекосило обличчя, плутається мова: телефонуй 103. Інше сильне чи раптове: до лікаря сьогодні.";

/** Е3. Після 🛑 (`sharp`) - без «3 днів»: Е2 вище каже «103» або «до лікаря сьогодні». `repeats` - день не дороблено, `lighter` - наступного разу справді буде легше. */
export const painDoneText = (o: { sharp: boolean; repeats: boolean; lighter: boolean }): string =>
  [
    `Тренування зупинено, підходи збережено.${o.repeats ? " Цей день повториться наступного разу." : ""}`,
    o.sharp
      ? "Щось із написаного вище про тебе - не чекай: 103 або лікар сьогодні. Повертайся, коли нічого не болить."
      : "Повертайся, коли нічого не болить. Болить довше 3 днів - покажись лікарю.",
    `Памʼятатиму про це ${PAIN_KEEP_DAYS} днів${o.lighter ? ", щоб почати легше" : ""}.`,
  ].join("\n");

/** Е4. */
export const painWhichText = (): string => "Після якої вправи стало неприємно?";
/** Подію записано на попередню вправу `name`, на екрані - поточна. Легшати нікуди (`lighter` хибне) - не обіцяємо. */
export const withPainNote = (screen: string, name: string, lighter: boolean): string => clip(`${screen}\n🩹 Записав.${lighter ? ` Наступного разу ${esc(quoted(name))} почнемо легше.` : ""}`);

/** Е5. */
export const painMildText = (name: string, o: { again: boolean; noSofter: boolean; canEase: boolean }): string =>
  o.again
    ? "🩹 Уже полегшили, а неприємно досі. Краще закінчити цю вправу."
    : [
        `🩹 ${esc(quoted(name))}: через біль не продовжуй. ${o.canEase ? "Можна зробити легше або закінчити цю вправу." : "Краще закінчити цю вправу."}`,
        ...(o.noSofter ? ["Мʼякшої заміни для неї в мене немає."] : []),
        `<i>Збережу лише позначку «боліло», на ${PAIN_KEEP_DAYS} днів. ШІ її не бачить.</i>`,
      ].join("\n");
export const PAIN_ANSWER = {
  softer: "Гаразд, робимо мʼякшу",
  lighter: "Гаразд, легше. Знову болить - закінчуй",
  ended: "Гаразд, ця вправа на сьогодні все",
} as const;

/** Знахідний відмінок: «навантажує спину» (`LIMIT_LABELS` - називний). */
const STRAINED: Record<Limit, string> = { knee: "коліна", back: "спину", shoulder: "плечі", wrist: "запʼястя" };
/** Вправа з незакритою позначкою (phase-8-pain.md, розділ 3). Легше нікуди - про «легше» не кажемо. */
const PAIN_BACK = {
  weight: "🩹 Після зупинки повертаємо вагу поступово, сьогодні вона ще не повна. Заболить - зупинись.",
  reps: "🩹 Після зупинки повертаємо повтори поступово, сьогодні їх ще менше. Заболить - зупинись.",
} as const;
const painBeforeLine = (b: NonNullable<ScreenTextModel["painBefore"]>): string => ("back" in b ? PAIN_BACK[b.back] : painUnclosedLine(b));
const painUnclosedLine = ({ sharp, lighter }: { sharp: boolean; lighter: boolean }): string =>
  `🩹 Минулого разу тут ${sharp ? "зупинились" : "було неприємно"}${lighter ? ", починаємо легше" : ""}. ${sharp ? "Не минуло - пропусти й покажись лікарю." : "Заболить - зупинись."}`;

/** Картка програми після повторного болю (phase-8-pain.md, розділ 3); `softer` null - мʼякшої заміни немає. */
export const painCardText = (name: string, softer: { to: string; less: readonly Limit[] } | null): string => {
  const head = `🩹 ${esc(quoted(name))}: неприємно вже не вперше за ${PAIN_KEEP_DAYS} днів.`;
  return softer
    ? `${head} Замінити в програмі на ${esc(quoted(softer.to))}? Вона менше навантажує ${softer.less.map((x) => STRAINED[x]).join(", ")}.\nБолить і поза залом - покажись лікарю.`
    : `${head}\nМʼякшої заміни в мене немає. Покажи техніку тренеру, а болить і поза залом - лікарю.`;
};
/** Хоч раз зупинялись (🛑): без умови й без заміни - пораду Е2 не помʼякшуємо. */
export const painSharpCardText = (name: string): string => `🩹 ${esc(quoted(name))}: тут уже зупинялись через самопочуття. Покажись лікарю, перш ніж продовжувати.`;
/** [✅ Замінити] після 🛑: та сама порада й чому нічого не сталось. */
export const painSwapStoppedText = (advice: string): string => `${advice}\nПрограму поки не міняю.`;
export const PAIN_CARD_BTN = { yes: "✅ Замінити", no: "Лишити як є" } as const;

/** Картка обмеження (розділ 3): біль у двох різних вправах зі спільним навантаженням. */
export const painLimitText = (a: string, b: string, flag: Limit): string =>
  `🩹 За ${PAIN_KEEP_DAYS} днів неприємно було у вправах ${esc(quoted(a))} і ${esc(quoted(b))}, обидві навантажують ${STRAINED[flag]}. Додати обмеження й підібрати план без таких вправ? Спершу покажу план.\nБолить і поза залом - покажись лікарю.`;
export const PAIN_LIMIT_BTN = { yes: "Додати й показати план", no: "Лишити як є" } as const;

/** Борг [Z]: у програмі лишились вправи, що навантажують обмеження. */
export const limitWarningText = (c: { flags: readonly Limit[]; names: readonly string[] }): string =>
  clip(`⚠️ У програмі є вправи, що навантажують ${c.flags.map((x) => STRAINED[x]).join(", ")}: ${c.names.map((n) => esc(quoted(n))).join(", ")}.`);
/** Те саме на розминці: лише сьогоднішні вправи. Прийняти новий план посеред тренування не можна - кажемо, коли й де змінити. */
export const limitTodayText = (c: { flags: readonly Limit[]; names: readonly string[] }): string => `${limitWarningText(c)} Змінити після тренування: /prohrama`;
export const NEW_PLAN_PICK_BTN = "🔄 Підібрати новий план";

const painStrainLine = (l: readonly Limit[]): string => `🩹 Теж навантажує ${l.map((x) => STRAINED[x]).join(", ")}. Неприємно - пропусти.`;

/** Запас повторів — зрозуміла мірка для оцінки: 5 тримає вагу ще на раз (phase-1.md, правило 5). */
const EFFORT_HINT = "<i>1 — легко, 3 — лишалось 1–2 повтори в запасі, 5 — на межі.</i>";
export const RATING_TEXT = `✅ <b>Готово!</b> Наскільки було важко?\n${EFFORT_HINT}`;

/** Забута оцінка минулого тренування; `date` — локальна дата `YYYY-MM-DD`. */
export const lateRatingText = (dayName: string, date: string): string =>
  `Минуле тренування записано повністю, лишилась тільки оцінка:\n🏋️ <b>${esc(dayName)}</b> · ${date.slice(8, 10)}.${date.slice(5, 7)}\n\nНаскільки було важко?\n${EFFORT_HINT}`;

const weightHint = (e: Pick<Exercise, "weightStepKg" | "minWeightKg">): string =>
  `Крок ${fmtKg(e.weightStepKg)} кг, від ${fmtKg(e.minWeightKg)} кг`;
const weightExample = (e: Pick<Exercise, "weightStepKg" | "minWeightKg">): string => fmtKg(e.minWeightKg + e.weightStepKg * 5);

/** Гантельна вправа: нагадування, що йдеться про вагу однієї гантелі. */
const DUMBBELL_NOTE = "Вага однієї гантелі, не сума двох.";

export const weightPromptText = (e: Pick<Exercise, "nameUk" | "weightStepKg" | "minWeightKg" | "equipment">): string =>
  `⚖️ Яка вага ${e.equipment === "dumbbell" ? "<b>однієї гантелі</b> " : ""}для <b>${esc(e.nameUk)}</b>, кг?\n${weightHint(e)}. Наприклад: <code>${weightExample(e)}</code>${e.equipment === "dumbbell" ? `\n${DUMBBELL_NOTE}` : ""}`;

export const badWeightText = (e: Pick<Exercise, "weightStepKg" | "minWeightKg" | "equipment">): string =>
  `❌ Не схоже на вагу. ${weightHint(e)}. Наприклад: <code>${weightExample(e)}</code>${e.equipment === "dumbbell" ? `. ${DUMBBELL_NOTE}` : ""}`;

/** Підтвердження на місці запиту ваги після того, як вагу введено. */
export const weightEcho = (kg: number, u: ExerciseUnits = NO_UNITS): string => `⚖️ <b>${fmtKg(kg)} ${kgUnit(u)}</b>`;

// --- Тренування: підсумок ---

export interface SummaryTextModel {
  /** «➕ / ➖ підходів наступного разу» (phase-7.md, розділ 8). */
  notes?: string[];
  dayName: string;
  /** null — оцінку поставлено пізніше, тривалість невідома. */
  minutes: number | null;
  setsTotal: number;
  setsDone: number;
  setsSkipped: number;
  volumeKg: number;
  effort: number;
  /** Є скорочений слот («Коротше»). */
  shortened?: boolean;
  /** Готові рядки рекордів (`recordReps` / `recordWeight`). */
  records: string[];
  nextDayName: string;
}

export const recordReps = (name: string, reps: number, u: ExerciseUnits = NO_UNITS): string => `${esc(name)} — <b>${reps} повт.${repsTail(u)}</b>`;
export const recordWeight = (name: string, kg: number, reps: number, u: ExerciseUnits = NO_UNITS): string =>
  `${esc(name)} — <b>${fmtKg(kg)} ${kgUnit(u)} × ${reps}${repsTail(u)}</b>`;

export function summaryText(m: SummaryTextModel): string {
  const lines = [
    `🏋️ <b>${esc(m.dayName)}</b>${m.minutes === null ? "" : ` · ${m.minutes} хв`}`,
    m.setsSkipped > 0
      ? `Підходів: <b>${m.setsDone} з ${m.setsTotal}</b> (пропущено ${m.setsSkipped})`
      : `Підходів: <b>${m.setsDone} з ${m.setsTotal}</b>`,
    `Обсяг: <b>${fmtInt(m.volumeKg)} кг</b>`,
    `Складність: <b>${m.effort}/5</b>`,
    ...(m.shortened ? ["⏱ Коротке тренування: робимо головне."] : []),
  ];
  if (m.records.length > 0) lines.push("", "🏆 <b>Рекорди</b>", ...m.records.map((r) => `• ${r}`));
  if (m.notes?.length) lines.push("", ...m.notes);
  // Пізня оцінка: людина прийшла тренуватись, тож підказуємо, як почати.
  lines.push("", `${NEXT_WORKOUT}: <b>${esc(m.nextDayName)}</b>${m.minutes === null ? " — /trening" : ""}`);
  return clip(lines.join("\n"));
}

// --- /progres і /prohrama ---

export interface WorkoutBlockText {
  date: string;
  dayName: string;
  /** Оцінка тяжкості 1–5 для завершеного; null — обірване. */
  effort: number | null;
  /** Вправи: готові пари «назва», «підходи». */
  exercises: ReadonlyArray<{ name: string; sets: string }>;
}

export function workoutBlock(w: WorkoutBlockText): string {
  const head = `<b>${w.date} · ${esc(w.dayName)}</b> · ${w.effort !== null ? `${w.effort}/5` : "не завершене"}`;
  const body = w.exercises.map((e) => `${esc(e.name)} ${e.sets}`).join(" · ");
  return body ? `${head}\n${body}` : head;
}

export const progressTitle = "📈 <b>Останні тренування</b>";

// --- Повний /progres (docs/spec/phase-2.md, розділ 3) ---

export const PROGRESS_FULL_TITLE = "📈 <b>Прогрес</b>";
export const PROGRESS_EMPTY = "📈 Ще немає даних.\nПочни: /trening, вага: /vaga 78.4";
export const PROGRESS_RECENT_BTN = "📜 Останні тренування";
export const PROGRESS_BACK_BTN = "⬅️ Назад";

/** Підписи до чисел блоку ваги. */
export const WEIGHT_LABEL_PROFILE = "анкета";
export const weightLabelFirst = (date: string): string => `перший запис ${date}`;
export const weightLabelLast = (date: string): string => `остання ${date}`;
/** Середнє 7 днів; менше 3 зважувань — з приміткою (n зваж.). */
export const weightLabelAvg = (n: number): string => (n < 3 ? `середнє 7 днів · ${n} зваж.` : "середнє 7 днів");

export interface WeightBlockModel {
  /** Старт тренду: вага з анкети чи перший запис; null — немає. */
  start: { kg: string; label: string } | null;
  /** «Зараз»: середнє 7 днів (з приміткою, якщо зважувань < 3) або остання вага з датою. */
  now: { kg: string; label: string } | null;
  /** Зміна «зараз» проти старту, уже зі знаком; null — не показується. */
  total: string | null;
  /** Зміна до минулого тижня зі знаком; null — «—» не друкуємо. */
  weekChange: string | null;
  /** Середні W2 · W1 · W0 від старого до нового; вікна без записів пропущено. */
  windows: readonly string[];
}

/** Рядок(и) ваги тіла; без жодної цифри — порожній рядок. */
export function weightBlock(m: WeightBlockModel): string {
  const parts: string[] = [];
  if (m.start) parts.push(`${m.start.kg} (${m.start.label})`);
  if (m.now) parts.push(`${m.now.kg} (${m.now.label})`);
  if (parts.length === 0) return "";
  let head = `⚖️ Вага: ${parts.join(" → ")}`;
  if (m.total) head += ` · ${m.total} кг`;
  const second: string[] = [];
  if (m.weekChange) second.push(`Тиждень до тижня: ${m.weekChange} кг`);
  if (m.windows.length >= 2) second.push(`7-денні вікна: ${m.windows.join(" · ")}`);
  return second.length > 0 ? `${head}
   ${second.join(" · ")}` : head;
}

export interface ExerciseBlockModel {
  name: string;
  bodyweight: boolean;
  units: ExerciseUnits;
  start: { weightKg: number; reps: number };
  now: { weightKg: number; reps: number };
  record: { weightKg: number; reps: number; date: string };
  e1rm: number | null;
}

/** Блок вправи: «Старт 40 × 8 → зараз 60 × 8 · рекорд 62,5 × 6 (23.10)» + e1RM; для ваги тіла — лише повтори. */
export function exerciseBlock(m: ExerciseBlockModel): string {
  const fmt = (x: { weightKg: number; reps: number }): string => (m.bodyweight ? `${x.reps} повт.` : `${fmtKg(x.weightKg)} × ${x.reps}`);
  const note = unitsNote(m.units);
  const lines = [`<b>${esc(m.name)}</b>${note ? ` <i>(${note})</i>` : ""}`, `   Старт ${fmt(m.start)} → зараз ${fmt(m.now)} · рекорд ${fmt(m.record)} (${m.record.date})`];
  if (m.e1rm !== null) lines.push(`   e1RM ≈ ${fmtKg(m.e1rm)} кг`);
  return lines.join("\n");
}

export interface NextSlotLine {
  nameUk: string;
  bodyweight: boolean;
  units: ExerciseUnits;
  weightKg: number;
  targetReps: number;
}

export interface ProgramTextModel {
  name: string;
  days: ProgramDay[];
  next: { dayName: string; lines: NextSlotLine[] };
  /** Назва дня активного тренування, якщо воно є. */
  activeDayName: string | null;
  novelty?: Novelty;
  /** Вправи, які новизна не заступає (опори); є лише з рівнем `some`/`more`. */
  base?: ReadonlySet<number>;
}

export function programText(m: ProgramTextModel): string {
  const parts: string[] = [`📋 <b>${esc(m.name)}</b>`];
  for (const d of m.days) {
    const slots = d.slots.map((s, i) => `${i + 1}. ${esc(s.exercise.nameUk)} — ${s.sets} × ${s.repMin}–${s.repMax}${repsTail(unitsOf(s.exercise))}${m.base?.has(s.exercise.id) ? ` ${BASE_MARK}` : ""}`);
    const hint = dayHint(d.slots);
    parts.push([`<b>${esc(dayName(d))}</b>${hint ? ` · ${hint}` : ""}`, ...slots].join("\n"));
  }
  if (m.base?.size) parts.push(BASE_LEGEND);
  const next = m.next.lines.map(
    (l) => `${esc(l.nameUk)} — ${l.bodyweight ? "власна вага" : `${fmtKg(l.weightKg)} ${kgUnit(l.units)}`} × ${l.targetReps}${repsTail(l.units)}`,
  );
  parts.push([`➡️ <b>${NEXT_WORKOUT}: ${esc(m.next.dayName)}</b>`, ...next].join("\n"));
  if (m.novelty && m.novelty !== "off") parts.push(noveltyProgramLine(m.novelty));
  if (m.activeDayName) parts.push(`🏋️ Зараз триває: <b>${esc(m.activeDayName)}</b> — /trening, щоб продовжити`);
  return clip(parts.join("\n\n"));
}

// --- Анкета: питання з варіантами ---

export const SURVEY_TOTAL = 15;

export type EnumStep = "goal" | "level" | "days" | "minutes" | "place" | "sex" | "meals" | "sleep" | "activity";
export type EnumField = "goal" | "level" | "daysPerWeek" | "sessionMin" | "place" | "sex" | "mealsPerDay" | "sleepBand" | "activity";

export interface Opt {
  value: string;
  stored: string | number;
  text: string;
  emoji?: string;
}
export interface EnumQuestion {
  n: number;
  field: EnumField;
  title: string;
  hint?: string;
  cols: number;
  opts: readonly Opt[];
}

export const ENUMS: Record<EnumStep, EnumQuestion> = {
  goal: {
    n: 1, field: "goal", title: "🎯 Чого хочеш від тренувань?", cols: 2,
    opts: [
      { value: "lose_fat", stored: "lose_fat", text: "Схуднути", emoji: "🔥" },
      { value: "muscle", stored: "muscle", text: "Набрати мʼязи", emoji: "💪" },
      { value: "recomp", stored: "recomp", text: "Рекомпозиція", emoji: "🔄" },
      { value: "strength", stored: "strength", text: "Сила", emoji: "🏋️" },
      { value: "health", stored: "health", text: "Здоровʼя й форма", emoji: "❤️" },
      { value: "other", stored: "other", text: "Інше", emoji: "✍️" },
    ],
  },
  level: {
    n: 2, field: "level", title: "🌱 Який у тебе рівень?", hint: "Скільки ти тренуєшся регулярно.", cols: 1,
    opts: [
      { value: "novice", stored: "novice", text: "Новачок · до 6 міс" },
      { value: "mid", stored: "mid", text: "Середній · 6–24 міс" },
      { value: "adv", stored: "adv", text: "Досвідчений · 2+ роки" },
    ],
  },
  days: {
    n: 3, field: "daysPerWeek", title: "📅 Скільки днів на тиждень?", cols: 2,
    opts: [
      { value: "2", stored: 2, text: "2 дні" },
      { value: "3", stored: 3, text: "3 дні" },
      { value: "4", stored: 4, text: "4 дні" },
      { value: "5", stored: 5, text: "5 днів" },
    ],
  },
  minutes: {
    n: 4, field: "sessionMin", title: "⏱ Скільки триває заняття?", cols: 2,
    opts: [
      { value: "30", stored: 30, text: "30 хв" },
      { value: "45", stored: 45, text: "45 хв" },
      { value: "60", stored: 60, text: "60 хв" },
      { value: "90", stored: 90, text: "90 хв" },
    ],
  },
  place: {
    n: 5, field: "place", title: "📍 Де займаєшся?", cols: 1,
    opts: [
      { value: "gym", stored: "gym", text: "Зал", emoji: "🏢" },
      { value: "home", stored: "home", text: "Вдома з гантелями", emoji: "🏠" },
    ],
  },
  sex: {
    n: 8, field: "sex", title: "👤 Стать", hint: "Потрібна для норми калорій.", cols: 2,
    opts: [
      { value: "m", stored: "m", text: "Чоловік", emoji: "👨" },
      { value: "f", stored: "f", text: "Жінка", emoji: "👩" },
    ],
  },
  meals: {
    n: 12, field: "mealsPerDay", title: "🍽 Скільки разів на день їси?", cols: 3,
    opts: [
      { value: "1", stored: 1, text: "1" },
      { value: "2", stored: 2, text: "2" },
      { value: "3", stored: 3, text: "3" },
      { value: "4", stored: 4, text: "4" },
      { value: "5", stored: 5, text: "5+" },
    ],
  },
  sleep: {
    n: 14, field: "sleepBand", title: "😴 Скільки спиш?", cols: 2,
    opts: [
      { value: "lt6", stored: "lt6", text: "до 6 год" },
      { value: "6_7", stored: "6_7", text: "6–7 год" },
      { value: "7_8", stored: "7_8", text: "7–8 год" },
      { value: "8p", stored: "8p", text: "понад 8 год" },
    ],
  },
  activity: {
    n: 15, field: "activity", title: "🚶 Активність поза залом", cols: 1,
    opts: [
      { value: "low", stored: "low", text: "Сидяча робота", emoji: "🪑" },
      { value: "mid", stored: "mid", text: "Помірна", emoji: "🚶" },
      { value: "high", stored: "high", text: "Весь день на ногах", emoji: "🏃" },
    ],
  },
};

export const LIMIT_OPTS = [
  { flag: "knee", code: "kn", label: "Коліна", emoji: "🦵" },
  { flag: "back", code: "bk", label: "Спина", emoji: "🔙" },
  { flag: "shoulder", code: "sh", label: "Плечі", emoji: "💪" },
  { flag: "wrist", code: "wr", label: "Запʼястя", emoji: "✋" },
] as const;
export const LIMIT_LABELS: Record<string, string> = { knee: "коліна", back: "спина", shoulder: "плечі", wrist: "запʼястя" };

/** Нотатка для екрана профілю: скорочується до екранування, щоб clip() не різав HTML-сутність. */
export const short = (s: string, n = 100): string => (s.length > n ? `${[...s].slice(0, n).join("")}…` : s);
/** Шапка питання: назва жирним, номер курсивом. */
export const head = (n: number, title: string): string => `<b>${title}</b>\n<i>Питання ${n} з ${SURVEY_TOTAL}</i>`;

/** 1 прийом їжі · 2–4 прийоми · 5+ прийомів (відмінювання за числом). */
export const mealsText = (n: number): string => (n >= 5 ? "5+ прийомів їжі" : n === 1 ? "1 прийом їжі" : `${n} прийоми їжі`);

export const daysWord = (n: number): string => (n >= 5 ? "днів" : "дні");

export function welcomeText(intro = ""): string {
  return (
    (intro ? `${intro}\n\n` : "") +
    "🎯 <b>Налаштуємо тренування під тебе</b>\n" +
    "Кілька питань, ~3 хвилини: ціль, рівень, дні, обмеження. З відповідей я складу план, а ти його підтвердиш.\n" +
    "Відповіді можна змінити будь-коли в /profil."
  );
}

export function enumText(step: EnumStep, hint: string | undefined): string {
  const q = ENUMS[step];
  const lines = [hint, head(q.n, q.title), q.hint ? `<i>${q.hint}</i>` : ""].filter(Boolean);
  if (step === "goal") lines.push("Без цілі я не складу план, тому його не можна пропустити.");
  return lines.join("\n");
}

export function goalNoteText(other: boolean, current: string | null | undefined): string {
  const note = current ? `\nЗараз: <i>${esc(short(current))}</i>` : "";
  return (
    (other
      ? "✍️ <b>Опиши свою ціль</b>\nНапиши кількома словами, чого хочеш."
      : "✍️ <b>Хочеш уточнити?</b>\nМожеш описати ціль своїми словами (до 300 символів) або йти далі.") + note
  );
}

export const limitsText = (): string =>
  `${head(6, "🩹 Є обмеження чи травми?")}\n<i>Познач, що болить або заважає. Не включатиму вправи, що навантажують ці місця.</i>`;

export function noteText(isDiet: boolean, current: string | null): string {
  const title = isDiet ? head(13, "🍽 Харчові обмеження, алергії") : "📝 <b>Хочеш додати нотатку?</b>";
  const body = isDiet
    ? "Напиши одним повідомленням (до 300 символів) або пропусти."
    : "Напиши одним повідомленням (до 300 символів), що ще варто знати. Без діагнозів — я лише збережу її.";
  return `${title}\n${body}${current ? `\nЗараз: <i>${esc(current)}</i>` : ""}`;
}

export const NUMBER_SPECS = {
  birth: { n: 9, title: "🎂 Рік народження", example: "1995" },
  height: { n: 10, title: "📏 Зріст, см", example: "178" },
  weight: { n: 11, title: "⚖️ Вага тіла, кг", example: "80,5" },
} as const;

export function numberText(step: keyof typeof NUMBER_SPECS, current: number | null | undefined): string {
  const spec = NUMBER_SPECS[step];
  const cur = current != null ? `\nЗараз: <b>${fmtKg(current)}</b> ✅` : "";
  return `${head(spec.n, spec.title)}\nНапиши число, наприклад <code>${spec.example}</code>.${cur}`;
}

export function liftText(ex: Pick<Exercise, "nameUk" | "weightStepKg" | "equipment" | "muscleGroup" | "unilateral">, sub: number, total: number, current: StartWeight | null, prompt: boolean): string {
  const u = unitsOf(ex);
  const hint = unitsHint(u);
  const note = hint ? `\n<i>${hint}.</i>` : "";
  const cur = current ? `\nЗараз: <b>${fmtKg(current.weightKg)} ${kgUnit(u)} × ${current.reps}${repsTail(u)}</b> ✅` : "";
  const head7 = `⚖️ <b>Робочі ваги</b>\n<i>Питання 7 з ${SURVEY_TOTAL} · вправа ${sub + 1} з ${total}</i>`;
  return prompt
    ? `${head7}\n<b>${esc(ex.nameUk)}</b>\nНапиши вагу й повтори: <code>60x8</code> або <code>42,5x10</code>. Крок ваги — ${fmtKg(ex.weightStepKg)} кг.${note}${cur}`
    : `${head7}\nЗнаєш свою вагу у вправі <b>${esc(ex.nameUk)}</b>? Вона стане стартовою. Можеш одразу написати, наприклад, <code>60x8</code>.${note}${cur}`;
}

// --- Анкета: відповіді на ввід ---

export const MSG = {
  stale: "Це вже неактуально",
  pickGoal: "Обери ціль кнопкою 👇",
  otherNeedsNote: "Для «Інше» напиши кілька слів про ціль",
  badNote: "❌ Напиши від 1 до 300 символів — одним повідомленням.",
  badYear: "❌ Не схоже на рік народження. Напиши чотири цифри, наприклад <code>1995</code> (вік 14–80).",
  badHeight: "❌ Не схоже на зріст. Напиши число від 120 до 230, наприклад <code>178</code>.",
  badWeight: "❌ Не схоже на вагу. Напиши число від 30 до 300, наприклад <code>80,5</code>.",
  activeWorkout: "Спершу заверши тренування (/trening), потім повтори",
  failed: "Не вдалося застосувати план. Спробуй ще раз.",
  noText: "Зараз обери відповідь кнопкою.",
};

export function badLift(error: "format" | "weight" | "reps" | "min", ex: Pick<Exercise, "minWeightKg" | "weightStepKg" | "equipment" | "muscleGroup" | "unilateral">): string {
  const hint = unitsHint(unitsOf(ex));
  const base = `Напиши вагу й повтори, наприклад <code>${fmtKg(ex.minWeightKg + ex.weightStepKg * 5)}x8</code>.${hint ? ` ${hint}.` : ""}`;
  switch (error) {
    case "weight":
      return `❌ Вага має бути більшою за 0 і не більшою за 400 кг. ${base}`;
    case "reps":
      return `❌ Повторів має бути від 1 до 30. ${base}`;
    case "min":
      return `❌ У цій вправі мінімум ${fmtKg(ex.minWeightKg)} кг, крок ${fmtKg(ex.weightStepKg)} кг. ${base}`;
    default:
      return `❌ Не зрозумів. ${base}`;
  }
}

// --- Анкета: план ---

export interface PlanTextModel {
  plan: Plan;
  names: ReadonlyMap<number, string>;
  daysPerWeek: number;
  sessionMin: number;
  limits: readonly string[];
  variant: number;
  weightsUsed: number;
  weightsTotal: number;
}

export function planText(v: PlanTextModel): string {
  const lines = [`📋 <b>${esc(v.plan.name)}</b>`, `${v.daysPerWeek} ${daysWord(v.daysPerWeek)} на тиждень · ~${v.sessionMin} хв`];
  if (v.limits.length > 0) lines.push(`⚠️ Враховано: ${v.limits.map((l) => LIMIT_LABELS[l] ?? l).join(", ")}`);
  if (v.weightsTotal > 0) lines.push(`⚖️ Ваги враховано для ${v.weightsUsed} із ${v.weightsTotal}`);
  for (const day of v.plan.days) {
    lines.push("", `<b>${esc(day.title)}</b>`);
    for (const s of day.slots) lines.push(`• ${esc(v.names.get(s.exerciseId) ?? "?")} · ${s.sets}×${s.repMin}–${s.repMax}`);
  }
  lines.push("", `<i>Варіант ${v.variant + 1} з 3. Нічого не зміниться, поки не натиснеш «Прийняти».</i>`);
  return clip(lines.join("\n"));
}

export const EMPTY_DAY_TEXT =
  "⚠️ <b>Не вдалося скласти план із такими обмеженнями</b>\nДля одного з днів не вистачає вправ. Змінімо обмеження чи тривалість — або почнімо спочатку.";

export const planAcceptedText = (planName: string, nextDay: string): string =>
  `✅ <b>Готово!</b> Активовано: ${esc(planName)}.\n${NEXT_WORKOUT}: <b>${esc(nextDay)}</b>. Почати — /trening`;

export const RESUME_TEXT = "📝 <b>Анкета не завершена</b>\nПродовжити з місця, де зупинився, чи почати спочатку? Відповіді збережуться.";

// --- Профіль ---

const LEVEL_TEXT: Record<string, string> = { novice: "новачок", mid: "середній", adv: "досвідчений" };
const SLEEP_TEXT: Record<string, string> = { lt6: "до 6 год", "6_7": "6–7 год", "7_8": "7–8 год", "8p": "понад 8 год" };
const ACTIVITY_TEXT: Record<string, string> = { low: "сидяча", mid: "помірна", high: "на ногах" };

export function profileText(
  profile: ProfileRow | null,
  activePlanName: string | null,
  weights: { name: string; weight: StartWeight }[],
): string {
  const lines: string[] = ["👤 <b>Профіль</b>"];
  if (!profile?.goal) {
    lines.push("🎯 Ціль: не вказана");
  } else {
    lines.push(`🎯 Ціль: <b>${GOAL_LABELS[profile.goal as Goal]}</b>`);
    if (profile.goalNote) lines.push(`<i>${esc(profile.goalNote)}</i>`);
  }
  lines.push(`📋 Активний план: ${activePlanName ? `<b>${esc(activePlanName)}</b>` : "немає"}`);
  if (profile) {
    const facts: string[] = [];
    if (profile.level) facts.push(LEVEL_TEXT[profile.level] ?? profile.level);
    if (profile.daysPerWeek) facts.push(`${profile.daysPerWeek} ${daysWord(profile.daysPerWeek)}/тиж`);
    if (profile.sessionMin) facts.push(`${profile.sessionMin} хв`);
    if (profile.place) facts.push(profile.place === "gym" ? "зал" : "вдома");
    if (facts.length) lines.push(`🏋️ ${facts.join(" · ")}`);
    if (profile.limits !== null) {
      const l = profile.limits.split(",").filter(Boolean).map((x) => LIMIT_LABELS[x] ?? x);
      lines.push(`🩹 Обмеження: ${l.length ? l.join(", ") : "немає"}`);
    }
    if (profile.limitsNote) lines.push(`<i>${esc(short(profile.limitsNote))}</i>`);
    const body: string[] = [];
    if (profile.sex) body.push(profile.sex === "m" ? "чоловік" : "жінка");
    if (profile.birthYear) body.push(`${profile.birthYear} р. н.`);
    if (profile.heightCm) body.push(`${profile.heightCm} см`);
    if (profile.weightKg) body.push(`${fmtKg(profile.weightKg)} кг`);
    if (body.length) lines.push(`👤 ${body.join(" · ")}`);
    const life: string[] = [];
    if (profile.mealsPerDay) life.push(`${mealsText(profile.mealsPerDay)}`);
    if (profile.sleepBand) life.push(`сон ${SLEEP_TEXT[profile.sleepBand] ?? profile.sleepBand}`);
    if (profile.activity) life.push(`активність ${ACTIVITY_TEXT[profile.activity] ?? profile.activity}`);
    if (life.length) lines.push(`🍽 ${life.join(" · ")}`);
    if (profile.dietNote) lines.push(`<i>${esc(short(profile.dietNote))}</i>`);
  }
  if (weights.length) lines.push(`⚖️ Робочі ваги: ${weights.map((w) => `${esc(w.name)} ${fmtKg(w.weight.weightKg)}×${w.weight.reps}`).join("; ")}`);
  return clip(lines.join("\n"));
}

// --- Вага тіла (docs/spec/phase-2.md, розділ 2) ---

export const WEIGHT_HINT = "Вагу тіла записують так: /vaga 78.4";
export const WEIGHT_BAD = "Не схоже на вагу. Приклад: /vaga 78.4";
export const WEIGHT_NONE = "⚖️ Ще немає записів ваги.\nЗаписати: /vaga 78.4";

/** `(середнє за 7 днів: 78,9 кг)`; 1–2 записи — з приміткою `(n зваж.)`; 0 — «—». */
function avgLabel(avg: string | null, n: number): string {
  if (avg === null) return "—";
  return n < 3 ? `${avg} кг (${n} зваж.)` : `${avg} кг`;
}

export function weightSaved(a: { kg: string; replaced: string | null; avg: string | null; n: number; jump: string | null }): string {
  const lines = [`⚖️ ${a.kg} кг записано${a.replaced ? `, замінило ${a.replaced}` : ""} (середнє за 7 днів: ${avgLabel(a.avg, a.n)})`];
  if (a.jump) lines.push(`Різниця ${a.jump} кг — якщо помилка, надішли ще раз: /vaga 78.4`);
  return lines.join("\n");
}

export function weightLast(a: { kg: string; date: string; avg: string | null; n: number }): string {
  return `⚖️ Остання вага: ${a.kg} кг (${a.date})\nСереднє за 7 днів: ${avgLabel(a.avg, a.n)}\nЗаписати: /vaga 78.4`;
}

// --- Нагадування й недільний звіт (docs/spec/phase-2.md, розділ 4) ---

export const WEIGH_REMINDER = "⚖️ Доброго ранку! Вага? Надішли число у відповідь (наприклад 78.4) або /vaga 78.4";
/** Відповідь на нагадування про зважування за минулу дату (крок 1 маршрутизації числа). */
export const WEIGH_REMINDER_STALE = "Це нагадування за вчора. Надішли /vaga 78.4 — запишу на сьогодні";

// --- Корекція норми за трендом ваги (docs/spec/phase-3.md, розділ 4) ---

export const TREND_BTN_ACCEPT = "✅ Прийняти";
export const TREND_BTN_NO = "Ні";
export const TREND_ALREADY = "Вже застосовано";
export const TREND_STALE = "Пропозиція застаріла";
export const TREND_DECLINED = "Добре, норму не чіпаю";

export interface TrendTextInput {
  /** Середні `W1` → `W0` (уже відформатовані кг), темп (з мінусом-мінусом, без «%»). */
  from: string;
  to: string;
  pace: string;
  delta: 100 | -100;
  oldKcal: number;
  newKcal: number;
  carbsDeltaG: number;
}

/** `📈 За 14 днів: 80,0 → 79,4 кг (−0,75 %/тиж) — нижче, ніж треба для цілі. Пропоную 2480 → 2580 ккал (вуглеводи +25 г).` */
export function trendText(t: TrendTextInput): string {
  const where = t.delta > 0 ? "нижче" : "вище";
  const carbs = `${t.carbsDeltaG > 0 ? "+" : "−"}${Math.abs(t.carbsDeltaG)}`;
  return `📈 За 14 днів: ${t.from} → ${t.to} кг (${t.pace} %/тиж) — ${where}, ніж треба для цілі. Пропоную ${t.oldKcal} → ${t.newKcal} ккал (вуглеводи ${carbs} г).`;
}

/** Після [✅ Прийняти]: нова норма з дати. */
export function trendAppliedText(n: { validFrom: string; kcal: number; proteinG: number; fatG: number; carbsG: number }): string {
  return `✅ Нова норма від ${n.validFrom.slice(8, 10)}.${n.validFrom.slice(5, 7)}: ${n.kcal} ккал · Б ${n.proteinG} г · Ж ${n.fatG} г · В ${n.carbsG} г`;
}

export interface TrainReminderLine {
  nameUk: string;
  bodyweight: boolean;
  units: ExerciseUnits;
  weightKg: number;
  targetReps: number;
  /** Вправа без історії: показується «калібрування, старт ≈ N кг». */
  calibration: boolean;
}

function trainLine(l: TrainReminderLine): string {
  const reps = `${l.targetReps}${repsTail(l.units)}`;
  if (l.bodyweight) return `${esc(l.nameUk)} — власна вага × ${reps}`;
  const kg = `${fmtKg(l.weightKg)} ${kgUnit(l.units)}`;
  return l.calibration ? `${esc(l.nameUk)} — калібрування, старт ≈ ${kg} × ${reps}` : `${esc(l.nameUk)} — ${kg} × ${reps}`;
}

/** Останнє тренування зупинено через 🛑: початок нагадування й недільного звіту. */
const STOP_PENDING = `🩹 Минулого разу зупинились через самопочуття. Не минуло - не тренуйся, покажись лікарю.\n${DOCTOR_FIRST}`;
const ALL_CLEAR = "Було інше, і все минуло -";

/** Ранкове нагадування після 🛑: без ваг і вправ. */
export const stoppedReminderText = (day: string): string => `${STOP_PENDING}\n${ALL_CLEAR} сьогодні за планом <b>${esc(day)}</b>: /trening`;

/** Нагадування про тренування. Не влізло в 4096 — список різався з кінця (N6), «Почати» лишається. */
export function trainReminderText(m: { dayLabel: string; lines: readonly TrainReminderLine[] }): string {
  const head = `🏋️ <b>Сьогодні тренування — ${esc(m.dayLabel)}</b>`;
  const foot = "Почати: /trening";
  const lines = m.lines.map(trainLine);
  const join = (l: readonly string[]): string => [head, ...l, foot].join("\n");
  while (lines.length > 0 && join(lines).length > TELEGRAM_TEXT_MAX) lines.pop();
  return clip(join(lines));
}

const MONTHS_GEN = ["січня", "лютого", "березня", "квітня", "травня", "червня", "липня", "серпня", "вересня", "жовтня", "листопада", "грудня"];

/** `19–25 жовтня`; через місяць — `28 жовтня – 3 листопада` (родовий відмінок). */
export function weekRangeLabel(startDate: string, endDate: string): string {
  const day = (d: string): number => Number(d.slice(8));
  const month = (d: string): string => MONTHS_GEN[Number(d.slice(5, 7)) - 1]!;
  return startDate.slice(0, 7) === endDate.slice(0, 7)
    ? `${day(startDate)}–${day(endDate)} ${month(endDate)}`
    : `${day(startDate)} ${month(startDate)} – ${day(endDate)} ${month(endDate)}`;
}

export interface WeeklyReportTextModel {
  weekStart: string;
  weekEnd: string;
  workouts: number;
  planned: number;
  sets: number;
  volumeKg: number;
  /** Готові рядки рекордів (`recordWeight` / `recordReps`), ≤ 3. */
  records: string[];
  /** Середня вага, її кількість записів і зміна до минулого тижня — вже відформатовані; null — рядка немає. */
  weight: { avg: string; n: number; change: string | null } | null;
  next: string | null;
  /** Коментар ШІ (перевірений кодом, звичайний текст); немає — рядка немає. */
  comment?: string | null;
}

/**
 * `stopped` - останнє тренування зупинено через 🛑 (хай і ще відкрите): порада замість заклику; `resting` - тренуватись ще рано (`restingAfterStop`), тож і
 * наступного дня не називаємо. Окремо від моделі, бо її поля йдуть у запит до ШІ.
 */
export function weeklyReportText(m: WeeklyReportTextModel, stopped = false, resting = false): string {
  const lines = [`📊 <b>Тиждень ${weekRangeLabel(m.weekStart, m.weekEnd)}</b>`, ...(stopped ? [STOP_PENDING] : [])];
  const next = m.next && !stopped ? `${esc(m.next)} — /trening` : "";
  if (m.workouts === 0 && stopped) lines.push("Готових тренувань цього тижня не було.");
  else if (m.workouts === 0) {
    lines.push(`Цього тижня тренувань не було. Нічого страшного${next ? ` — далі: ${next}` : "."}`);
  } else {
    lines.push(`Тренувань: <b>${m.planned > 0 ? `${m.workouts} з ${m.planned}` : m.workouts}</b> · Підходів: <b>${m.sets}</b> · Обсяг: <b>${fmtInt(m.volumeKg)} кг</b>`);
    if (m.records.length > 0) lines.push(`🏆 Нові рекорди: ${m.records.join("; ")}`);
  }
  if (m.weight) {
    const note = m.weight.n < 3 ? ` (${m.weight.n} зваж.)` : "";
    lines.push(`⚖️ Середня вага <b>${m.weight.avg} кг</b>${note}${m.weight.change ? ` (${m.weight.change} до минулого тижня)` : ""}`);
  }
  if (m.comment) lines.push(`💬 ${esc(m.comment)}`);
  if (m.workouts > 0 && next) lines.push(`Далі: ${next}`);
  if (stopped && !resting && m.next) lines.push(`${ALL_CLEAR} далі: ${esc(m.next)}.`);
  return clip(lines.join("\n"));
}

// --- /nalashtuvannia (docs/spec/phase-2.md, розділ 5) ---

export const WEEKDAYS_UK = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Нд"] as const;

// --- Новизна (docs/spec/phase-7.md, розділ 11) ---

export const NOVELTY_LEVEL: Readonly<Record<Novelty, string>> = { off: "Без змін", some: "Трохи", more: "Більше" };
export const NOVELTY_BTN = NOVELTY_LEVEL;
export const NOVELTY_STALE = "Це вже неактуально";

/** Одноразова пропозиція; `canGrow` — чи може бот додати підхід хоч одній базовій (ні — не обіцяємо). */
export const noveltyOfferText = (canGrow: boolean): string =>
  [
    "🆕 <b>Додати трохи новизни?</b>",
    "Базові без твоєї згоди не міняю. Допоміжні інколи будуть іншими:",
    "<b>Трохи</b> - час від часу одна, ростимуть трохи повільніше.",
    "<b>Більше</b> - одна майже на кожному тренуванні, ростимуть помітно повільніше.",
    canGrow ? "Підходи базових бот підлаштує сам." : "Якщо двічі поспіль буде на межі, бот зніме один підхід.",
    "<i>Обмеження з анкети враховую: /profil</i>",
  ].join("\n");
export const noveltySavedText = (level: Novelty): string => `✅ Новизна: <b>${NOVELTY_LEVEL[level]}</b>. Змінити - /nalashtuvannia`;

/** Екран рівня в /nalashtuvannia. */
export const noveltySettingsText = (level: Novelty): string =>
  [
    `🆕 <b>Новизна: ${NOVELTY_LEVEL[level]}</b>`,
    "<b>Трохи</b> - час від часу одна допоміжна вправа буде іншою. Допоміжні ростуть трохи повільніше.",
    "<b>Більше</b> - одна інша майже на кожному тренуванні. Допоміжні ростуть помітно повільніше.",
    "<b>Без змін</b> - програма як є.",
    "<i>Базові без твоєї згоди не міняю. Діє з наступного тренування.</i>",
  ].join("\n");

// --- Картки після оцінки (phase-7.md, розділи 6, 7 і 11) ---

export const OFFER_BTN = {
  a: "Взяти А", b: "Взяти Б", keepBlock: "Лишити як є", take: "Спробувати", back: "Повернути", keep: "Лишити",
} as const;
export const OFFER_MSG = {
  already: "Вже вибрано",
  active: "Спершу закінчи тренування",
  changed: "Програма вже змінилась",
  expired: "Ця пропозиція вже неактуальна",
} as const;
export const OFFER_KEPT = "👌 Лишаємо як є.";

/** Виклик дня (phase-7-challenge.md): завдання й у чому рахуємо. */
export const CHALLENGE_TEXT: Record<Challenge["code"], string> = {
  pushup: "Віджимання поспіль",
  plank: "Планка на ліктях",
  wallsit: "«Стілець» біля стіни",
  squat60: "Присідання без ваги за 60 с",
  bridge60: "Сідничний місток за 60 с",
  calf: "Підйоми на носки поспіль",
};
/** Як робити, одним рядком під назвою завдання. */
const CHALLENGE_HOW: Record<Challenge["code"], string> = {
  pushup: "Тіло рівною лінією, груди майже до підлоги. Можна з колін.",
  plank: "Лікті під плечима, тіло рівною лінією, таз не провисає.",
  wallsit: "Спина до стіни, коліна під прямим кутом.",
  squat60: "Сідай, доки стегна не стануть паралельні підлозі, і вставай повністю.",
  bridge60: "Ляж на спину, ноги зігнуті: піднімай таз і опускай.",
  calf: "Піднімайся на носки якомога вище й повільно опускайся. Можна триматись за стіну.",
};
const challengeValue = (c: Challenge, v: number): string => `${v} ${c.unit === "sec" ? "с" : "повт."}`;
export const challengeText = (c: Challenge, record: number | null): string =>
  [
    `🎯 <b>Виклик дня</b>, за бажанням: ${CHALLENGE_TEXT[c.code]}`,
    CHALLENGE_HOW[c.code],
    ...(record === null ? [] : [`Твій рекорд: <b>${challengeValue(c, record)}</b>`]),
    `Зроби й натисни, скільки вийшло (${c.unit === "sec" ? "секунд" : "повторів"}).`,
    "Вийшло між числами - натисни менше.",
    "<i>Зупинись, щойно техніка псується або щось болить.</i>",
  ].join("\n");
export const challengeDoneText = (c: Challenge, v: number, record: number | null): string =>
  `🎯 ${CHALLENGE_TEXT[c.code]}: <b>${challengeValue(c, v)}</b>${record === null || v > record ? " 🏆 новий рекорд" : ""}`;
export const CHALLENGE_SKIPPED = "Гаразд, без виклику.";

/** Останній рядок /progres, коли не все влізло в повідомлення. */
export const progressHidden = (n: number): string => {
  const [d, dd] = [n % 10, n % 100];
  return `…і ще ${n} ${dd > 10 && dd < 15 ? "вправ" : d === 1 ? "вправа" : d >= 2 && d <= 4 ? "вправи" : "вправ"}`;
};

const workoutsWord = (n: number): string => {
  const [d, dd] = [n % 10, n % 100];
  return dd > 10 && dd < 15 ? "тренувань" : d === 1 ? "тренування" : d >= 2 && d <= 4 ? "тренування" : "тренувань";
};
type SwapNames = readonly { from: string; to: string }[];
const swapList = (swaps: SwapNames): string => swaps.map((s) => `${esc(s.from)} → <b>${esc(s.to)}</b>`).join("; ");
export const offerAppliedText = (swaps: SwapNames): string => `✅ Програму оновлено: ${swapList(swaps)}. Уся історія на місці.`;

/** `grown` — що виросло за блок; вага тіла — в повторах. */
export function blockOfferText(m: { workouts: number; grown: readonly { name: string; first: number; last: number; bodyweight: boolean }[]; a: SwapNames; b: SwapNames }): string {
  const grown = m.grown.map((g) => `${esc(g.name)} ${fmtKg(g.first)} → ${fmtKg(g.last)} ${g.bodyweight ? "повт." : "кг"}`);
  return clip(
    [
      `🔄 <b>${m.workouts} ${workoutsWord(m.workouts)} позаду</b>`,
      ...(grown.length ? [`Виросло: ${grown.join(" · ")}`] : []),
      "Оновимо допоміжні вправи? Базові лишаються.",
      "<i>Чому: ці вправи ти робиш найдовше без змін.</i>",
      `<b>А:</b> ${swapList(m.a)}`,
      ...(m.b.length ? [`<b>Б:</b> ${swapList(m.b)}`] : []),
    ].join("\n"),
  );
}

/** Картка про одну вправу; `easier` — порада з розбору нової вправи, як почати легше. */
export function offerText(why: Why, from: string, to: string, bodyweight: boolean, easier: string | null): string {
  const [a, b] = [`<b>${esc(from)}</b>`, `<b>${esc(to)}</b>`];
  switch (why.code) {
    case "ceiling":
      return [`💪 ${a}: верхня межа вже двічі. Готовий важчий варіант - ${b}.`, ...(easier ? [`Легше почати: ${esc(easier)}`] : []), `<i>Чому: двічі поспіль ${why.sets} × ${why.repMax}.</i>`].join("\n");
    case "easier":
      return [`↩️ ${a} поки заважко. Повернути ${b}?`, `<i>Чому: двічі не вийшло ${why.repMin} повторів.</i>`].join("\n");
    case "stall": {
      const reason = bodyweight ? "4 тренування без зростання повторів" : why.kind === "flat" ? `4 тренування без зростання, зараз ${fmtKg(why.weightKg)} кг` : `вага вдруге відкотилась, зараз ${fmtKg(why.weightKg)} кг`;
      return [`🔁 ${a} - давно без зростання. Можна змінити на ${b}.`, `<i>Чому: ${reason}.</i>`].join("\n");
    }
    default:
      return `🔁 ${a} → ${b}`;
  }
}

/** Рядок підсумку про зміну підходів базової. */
export const setsChangeLine = (name: string, from: number, to: number): string => {
  const next = `${esc(name)}: наступного разу ${to} ${to >= 5 ? "підходів" : "підходи"}`;
  return to > from ? `➕ ${next}` : `➖ ${next}, щоб відновитись`;
};

/** Рядок у /prohrama. */
export const noveltyProgramLine = (level: Exclude<Novelty, "off">): string =>
  level === "some" ? "🆕 Час від часу одна допоміжна вправа буде іншою" : "🆕 Майже на кожному тренуванні одна допоміжна вправа буде іншою";

/** Позначка базової вправи в /prohrama й пояснення до неї. */
export const BASE_MARK = "⭐";
export const BASE_LEGEND = `${BASE_MARK} базова вправа: без твоєї згоди її не міняю`;

export const SETTINGS_BTN = {
  days: "📅 Дні",
  remind: "🏋️ Час",
  weigh: "⚖️ Час",
  tz: "🌍 Пояс",
  profile: "👤 Профіль",
  done: "✅ Готово",
  back: "⬅️ Назад",
  off: "🔕 Вимкнути",
  /** Вимикач таймера відпочинку (phase-5.md, 5.2): кнопка несе цільове значення (`s:r:0` / `s:r:1`). */
  restOff: "⏱ Вимкнути таймер",
  restOn: "⏱ Увімкнути таймер",
  novelty: "🆕 Новизна",
} as const;

export const SETTINGS_MSG = {
  stale: "Це вже неактуально",
  lastDay: "Потрібен хоча б один день",
  failed: "Щось пішло не так",
  saved: "Збережено",
  tzBad: "Не знаю такого поясу. Приклад: Europe/Kyiv, Europe/Warsaw",
} as const;

export const settingsTzHint = (current: string): string => `Надішли: /nalashtuvannia Europe/Warsaw (зараз ${current})`;
export const settingsTzSaved = (tz: string): string => `🌍 Часовий пояс: <b>${esc(tz)}</b>`;
export const settingsDaysTitle = "📅 <b>Дні тренувань</b>\nНатисни день, щоб додати чи зняти.";
export const settingsTimeTitle = (kind: "remind" | "weigh", hour?: number): string =>
  `${kind === "remind" ? "🏋️ <b>Нагадування про тренування</b>" : "⚖️ <b>Нагадування про вагу</b>"}\n${hour === undefined ? "Обери годину." : `Година ${String(hour).padStart(2, "0")}:__ — обери хвилини.`}`;

/** Рядок налаштувань про таймер відпочинку (phase-5.md, розділ 5). */
export const settingsRestLine = (on: boolean): string => `⏱ Таймер відпочинку: ${on ? "увімкнено" : "вимкнено"}`;

export function settingsText(s: { days: readonly number[]; remindTime: string | null; weighTime: string | null; tz: string; planDays: number | null; restReminders: boolean; novelty?: Novelty }): string {
  const lines = [
    "⚙️ <b>Налаштування</b>",
    `📅 Дні тренувань: ${s.days.map((d) => WEEKDAYS_UK[d - 1]).join(", ")}`,
    `🏋️ Нагадування про тренування: ${s.remindTime ?? "вимкнено"}`,
    `⚖️ Нагадування про вагу: ${s.weighTime ?? "вимкнено"}`,
    settingsRestLine(s.restReminders),
    ...(s.novelty ? [`🆕 Новизна: ${NOVELTY_LEVEL[s.novelty]}`] : []),
    `🌍 Часовий пояс: ${esc(s.tz)}`,
  ];
  if (s.planDays !== null && s.planDays !== s.days.length) {
    lines.push("", `<i>План розрахований на ${s.planDays} дн., обрано ${s.days.length} — це лише нагадування.</i>`);
  }
  return lines.join("\n");
}

/** Рядок після активації плану з іншим числом днів: дні нагадувань скинуто. */
export const settingsDaysReset = (n: number, days: readonly number[]): string =>
  `📅 Дні нагадувань скинув під ${n} трен. на тиждень: ${days.map((d) => WEEKDAYS_UK[d - 1]).join(", ")}. Змінити — /nalashtuvannia`;

/** Після прийняття плану: про що й коли бот нагадуватиме. Обидва вимкнено — порожньо. */
export function remindersSetLine(s: { remindTime: string | null; weighTime: string | null } | null): string {
  if (!s) return "";
  const parts = [s.remindTime ? `у дні тренувань о ${s.remindTime}` : "", s.weighTime ? `про вагу щодня о ${s.weighTime}` : ""].filter(Boolean);
  return parts.length > 0 ? `\n🔔 Нагадаю ${parts.join(" і ")}. Змінити чи вимкнути — /nalashtuvannia` : "";
}

// --- Фаза 3: норма КБЖУ, питання про прогалини профілю, /yizha (docs/spec/phase-3.md, розділ 3) ---

export type FoodAskField = "goal" | "sex" | "birth_year" | "height_cm" | "activity" | "weight";

/** Заголовок питання — перший рядок повідомлення; за ним впізнається reply (стан не потрібен). */
export const FOOD_ASK_HEAD: Record<FoodAskField, string> = {
  goal: "🎯 Для норми калорій потрібна ціль",
  sex: "👤 Для норми калорій потрібна стать",
  birth_year: "🎂 Для норми калорій потрібен рік народження",
  height_cm: "📏 Для норми калорій потрібен зріст",
  activity: "🚶 Для норми калорій потрібна активність поза залом",
  weight: "⚖️ Для норми калорій потрібна вага",
};
export const FOOD_ASK_EXAMPLE = { birth_year: "1995", height_cm: "178", weight: "80,5" } as const;
export const FOOD_ASK_BAD = {
  birth_year: "❌ Рік народження — чотири цифри, від 1930 до 2020 (вік 14–80). Спробуй ще раз у reply на питання.",
  height_cm: "❌ Зріст — число від 120 до 230 см. Спробуй ще раз у reply на питання.",
  weight: "❌ Вага — число від 30 до 300 кг. Спробуй ще раз у reply на питання.",
} as const;
export const FOOD_ASK_STALE = "Це вже заповнено — зміни профіль через /profil.";
export const FOOD_ASK_SAVED = "✅ Записав";

/** Текст питання: для числових полів — прохання відповісти reply; для кнопкових кнопки йдуть окремо (f:go|sx|ac). */
export function foodAskText(field: FoodAskField): string {
  if (field === "birth_year" || field === "height_cm" || field === "weight") {
    return `${FOOD_ASK_HEAD[field]}\nНапиши відповіддю (reply) на це повідомлення число, наприклад <code>${FOOD_ASK_EXAMPLE[field]}</code>.`;
  }
  return FOOD_ASK_HEAD[field];
}

/** Поле питання за заголовком повідомлення, на яке відповіли (лише числові поля); інакше null. */
export function foodAskFieldOf(repliedText: string | undefined): "birth_year" | "height_cm" | "weight" | null {
  const first = (repliedText ?? "").split("\n", 1)[0];
  for (const f of ["birth_year", "height_cm", "weight"] as const) if (first === FOOD_ASK_HEAD[f]) return f;
  return null;
}

export const FOOD_PROFILE_CHECK = "⚠️ Перевір профіль: норма виходить за межі 800–6000 ккал. Зміни дані через /profil.";
export const FOOD_NOTHING_YET = "Сьогодні ще нічого не підтверджено.";

export interface YizhaView {
  /** Сума підтверджених за день: ккал, макроси — десяті грама. */
  total: { kcal: number; proteinDg: number; fatDg: number; carbsDg: number };
  norm: { kcal: number; proteinG: number; fatG: number; carbsG: number; validFrom: string } | null;
  /** Підтверджені прийоми: час «HH:MM» за tz користувача, позиції, ккал. */
  meals: { time: string; items: { nameUk: string; grams: number }[]; kcal: number }[];
  pending: number;
  profileCheck: boolean;
}

const YIZHA_MEALS_MAX = 12;
const gram = (dg: number): number => Math.round(dg / 10);

/** Підсумок дня проти норми, чинної на цю дату. Текст ≤ 4096 (clip). */
export function yizhaText(v: YizhaView): string {
  const lines: string[] = ["🍽 <b>Їжа за сьогодні</b>"];
  const { total, norm } = v;
  if (norm) {
    const pct = Math.round((total.kcal * 100) / norm.kcal);
    lines.push(`З'їдено <b>${fmtInt(total.kcal)} / ${fmtInt(norm.kcal)}</b> ккал (${pct} %)`);
    lines.push(`Б ${gram(total.proteinDg)} / ${norm.proteinG} г · Ж ${gram(total.fatDg)} / ${norm.fatG} г · В ${gram(total.carbsDg)} / ${norm.carbsG} г`);
    if (total.kcal > norm.kcal) lines.push(`⚠️ +${fmtInt(total.kcal - norm.kcal)} ккал понад норму`);
    lines.push(`<i>норма від ${norm.validFrom.slice(8)}.${norm.validFrom.slice(5, 7)}</i>`);
  } else {
    lines.push(`З'їдено <b>${fmtInt(total.kcal)}</b> ккал`);
    lines.push(`Б ${gram(total.proteinDg)} г · Ж ${gram(total.fatDg)} г · В ${gram(total.carbsDg)} г`);
    if (v.profileCheck) lines.push("", FOOD_PROFILE_CHECK);
  }
  if (v.meals.length === 0) {
    lines.push("", FOOD_NOTHING_YET);
  } else {
    lines.push("");
    for (const m of v.meals.slice(0, YIZHA_MEALS_MAX)) {
      lines.push(`• ${m.time} — ${m.items.map((i) => `${esc(i.nameUk)} ${i.grams} г`).join(", ")} · ${fmtInt(m.kcal)} ккал`);
    }
    if (v.meals.length > YIZHA_MEALS_MAX) lines.push(`…ще ${v.meals.length - YIZHA_MEALS_MAX}`);
  }
  if (v.pending > 0) lines.push("", `⏳ Не підтверджено: ${v.pending}`);
  return clip(lines.join("\n"));
}

// --- Фаза 3: фото їжі (docs/spec/phase-3-photo.md §1) ---

export const MEAL_NO_KEY = "Розпізнавання ще не підключене.";
export const MEAL_PHOTO_AS_FILE = "Надішли фото не файлом — так я його розпізнаю.";
export const MEAL_LIMIT = "Денний ліміт розпізнавання вичерпано. Спробуй завтра.";
export const MEAL_TIMEOUT = "⏳ Не встиг розпізнати. Надішли фото ще раз.";
export const MEAL_UNREADABLE = "Не вдалося прочитати фото.";
export const MEAL_INVALID = "Не вдалося розібрати відповідь. Спробуй ще раз.";
export const MEAL_NOT_FOOD = "🤔 Не бачу на фото їжі. Надішли фото тарілки.";
export const MEAL_BUSY = "Сервіс розпізнавання зайнятий, спробуй за хвилину.";
export const MEAL_UNAVAILABLE = "Розпізнавання тимчасово недоступне.";
/** Кошти чи ліміт витрат на ШІ вичерпано: причину пишемо лише в лог, людині — що робити. */
export const MEAL_FUNDS = "Розпізнавання фото зараз недоступне, повторювати не треба. Тренування, таймер і вага працюють як завжди.";
export const MEAL_ALREADY_CONFIRMED = "Вже підтверджено";
export const MEAL_ALREADY_CANCELLED = "Прийом уже скасовано";
export const MEAL_STALE = "Застаріло — надішли фото ще раз";
export const MEAL_GONE = "Цього прийому вже немає";
export const MEAL_CANCELLED = "❌ Прийом скасовано.";
export const MEAL_ALL_ZERO = "Усі позиції прибрати не можна — щоб скасувати прийом, натисни ❌ Скасувати.";
export const MEAL_BTN_CONFIRM = "✅ Вірно";
export const MEAL_BTN_GRAMS = "✏️ Грами";
export const MEAL_BTN_CANCEL = "❌ Скасувати";
export const MEAL_BTN_UNDO = "🗑 Скасувати прийом";

/** Позиція прийому для показу: значення вже пораховані за правилом знімка. */
export interface MealLine {
  nameUk: string;
  grams: number;
  kcal: number;
  low: boolean;
  estimate: boolean;
}
export interface MealTotal {
  kcal: number;
  proteinDg: number;
  fatDg: number;
  carbsDg: number;
}

const mealLine = (l: MealLine): string => `🍽 ${l.low ? "❓ " : ""}${l.estimate ? "🆕 " : ""}${esc(l.nameUk)} ~${l.grams} г · ${fmtInt(l.kcal)} ккал`;
const mealTotal = (t: MealTotal): string => `<b>Разом: ${fmtInt(t.kcal)} ккал</b> · Б ${gram(t.proteinDg)} · Ж ${gram(t.fatDg)} · В ${gram(t.carbsDg)}`;
function mealLegend(lines: readonly MealLine[]): string[] {
  const marks = [lines.some((l) => l.low) ? "❓ — не впевнений" : null, lines.some((l) => l.estimate) ? "🆕 — оцінка ШІ, не з таблиці" : null].filter((x) => x !== null);
  return marks.length ? [`<i>${marks.join(" · ")}</i>`] : [];
}

/** Пропозиція після розпізнавання (pending): позиції, «Разом» — сума цілих значень позицій. */
export function mealPreviewText(lines: readonly MealLine[], total: MealTotal): string {
  return clip(["📸 <b>Що бачу на фото</b>", ...lines.map(mealLine), mealTotal(total), ...mealLegend(lines), "", "Перевір і підтверди."].join("\n"));
}

/** Після [✅ Вірно]: підсумок і день прийому проти норми (або без норми); `date` — дата прийому, якщо він не сьогоднішній. */
export function mealConfirmedText(lines: readonly MealLine[], total: MealTotal, day: { kcal: number; normKcal: number | null; date: string | null }): string {
  const label = day.date === null ? "Сьогодні" : `За ${day.date.slice(8)}.${day.date.slice(5, 7)}`;
  const today = day.normKcal === null ? `${label}: ${fmtInt(day.kcal)} ккал` : `${label}: ${fmtInt(day.kcal)} / ${fmtInt(day.normKcal)} ккал`;
  return clip(["✅ <b>Записав</b>", ...lines.map(mealLine), mealTotal(total), "", today].join("\n"));
}

/** Після [✏️ Грами]: нумерований список за порядком показу. */
export function mealGramsPrompt(lines: readonly MealLine[]): string {
  const example = lines.map((l) => l.grams).join(" ");
  return clip(
    [
      `✏️ Надішли грами через пробіл: <code>${example}</code>`,
      ...lines.map((l, i) => `${i + 1}. ${esc(l.nameUk)} — ${l.grams} г`),
      "<i>0 — прибрати позицію.</i>",
    ].join("\n"),
  );
}

const chysla = (n: number): string => {
  const d = n % 10;
  const dd = n % 100;
  return d === 1 && dd !== 11 ? "число" : d >= 2 && d <= 4 && (dd < 12 || dd > 14) ? "числа" : "чисел";
};

/** Помилка введення грамів: очікування лишається. */
export function mealGramsHint(n: number, got: number | null): string {
  const head = got === null ? `Грами — цілі числа від 0 до 2000 через пробіл. Очікую ${n} ${chysla(n)}.` : `Очікую ${n} ${chysla(n)}, отримав ${got}.`;
  return `${head} Наприклад: <code>${Array.from({ length: n }, (_, i) => (i === 0 ? 200 : 150)).join(" ")}</code>`;
}

// --- Фаза 4: чат ШІ-тренера (docs/spec/phase-4-chat.md, розділи 2–3; phase-4.md, розділ 3) ---

export const CHAT_NO_KEY = "Чат ще не підключений.";
export const CHAT_TOO_LONG = "Напиши коротше (до 1000 символів).";
export const CHAT_BUSY_PREVIOUS = "Ще відповідаю на попереднє.";
export const CHAT_LIMIT = "Денний ліміт ШІ вичерпано. Спробуй завтра.";
export const CHAT_TIMEOUT = "Не встиг відповісти. Спробуй ще раз.";
export const CHAT_BUSY = "Сервіс ШІ зайнятий, спробуй за хвилину.";
export const CHAT_UNAVAILABLE = "ШІ тимчасово недоступний.";
export const CHAT_FUNDS = "ШІ-тренер зараз недоступний, повторювати не треба. Тренування, таймер і вага працюють як завжди.";
export const CHAT_INVALID = "Не вдалося отримати відповідь. Спробуй ще раз.";
export const CHAT_REFUSAL = "На це я відповісти не можу.";
export const CHAT_CUT = "(відповідь обірвано)";
export const CHAT_EMPTY = "Не вдалося сформулювати відповідь.";
export const CHAT_ITERATIONS = "Не вдалося зібрати відповідь. Спитай конкретніше.";
/** Статичний рядок після пропозиції: модель могла сказати «готово». */
/** Модель пообіцяла кнопку, а пропозиції немає: код каже правду (рев'ю preview 4.2, Д-А). */
export const CHAT_NO_PROPOSAL_NOTE = "ℹ️ Пропозицію не створено: кнопки немає, нічого не змінилось. Попроси ще раз.";
export const CHAT_CONFIRM_LINE = "👇 Підтверди кнопкою — без цього нічого не зміниться";

export const PROPOSAL_BTN_YES = "✅ Так";
export const PROPOSAL_BTN_NO = "Ні";
export const PROPOSAL_NEW_EXERCISE = "Нова вправа: калібрування на першому занятті";
export const PROPOSAL_APPLIED = "Застосовано";
export const PROPOSAL_REJECTED = "Відхилено";
export const PROPOSAL_GONE = "Не знайшов цю пропозицію.";
export const PROPOSAL_ALREADY_APPLIED = "Вже застосовано";
export const PROPOSAL_ALREADY_REJECTED = "Ти вже відхилив";
export const PROPOSAL_EXPIRED = "Застаріло";
export const PROPOSAL_BUSY = "Заверши тренування й натисни ще раз";
export const PROPOSAL_TARGET_TODAY = "Сьогодні норму вже змінено — натисни завтра";
export const PROPOSAL_DUPLICATE = "Така вправа вже є в цьому дні";
export const PROPOSAL_UNFIT = "Ця вправа не підходить твоїм обмеженням або місцю тренувань";
export const PROPOSAL_STALE = "Програма вже змінилась — попроси ще раз";

/** Картка пропозиції: підсумок збирає код з payload; пояснення моделі — лише показ (esc). `extra` — рядок про наслідок для ваг, порахований кодом. */
export function proposalCardText(summary: string, reason: string, extra: string | null): string {
  return [`💡 ${esc(summary)} · Чому (від ШІ): ${esc(reason)}`, ...(extra ? [esc(extra)] : [])].join("\n");
}

/** Після рішення кнопки знімаються: підсумок лишається з позначкою результату. */
export const proposalDecidedText = (mark: string, summary: string): string => `${mark}: ${esc(summary)}`;

/** «60 × 8» · «власна вага × 12» · «калібрування» — призначення в картці пропозиції. */
export function prescriptionText(p: { weightKg: number; targetReps: number; reason: string }, bodyweight: boolean, u: ExerciseUnits = NO_UNITS): string {
  if (p.reason === "calibration") return "калібрування";
  const reps = `${p.targetReps}${repsTail(u)}`;
  return bodyweight ? `власна вага × ${reps}` : `${fmtKg(p.weightKg)}${u.dumbbell ? " кг на гантель" : ""} × ${reps}`;
}
/** Рядок про наслідок зміни діапазону для ваг: прогресія міряє минулу сесію проти поточного слота. */
export const proposalWeightsLine = (was: string, will: string): string => `Наступне призначення: було ${was} → стане ${will}`;

// --- Фаза 6: гостьові запрошення (docs/spec/phase-6.md, розділ 9). `date` — останній день гостя `ДД.ММ.РРРР` (з константи). ---

export const INVITE_LINK = (link: string, date: string): string =>
  `🎟 Запрошення для однієї людини: ${link}\nДіє 72 год, доступ — до ${date} включно. Увійде той, хто натисне першим — не пересилай у групи.`;
/** Ліміт ковзний — «завтра» не годиться. */
export const INVITE_LIMIT = `За добу вже ${INVITES_PER_DAY} запрошень. Спробуй пізніше.`;
export const INVITE_FULL = `Гостей уже максимум (${GUESTS_MAX}). Нові запрошення не створюються.`;
export const INVITE_CLOSED = (date: string): string => `Гостьовий доступ закрито ${date}. Нові запрошення не створюються.`;
/** Єдиний текст на всі причини невдачі входу (битий, чужий, використаний, прострочений, після дати, ліміт, гість уже був). */
export const INVITE_INVALID = "Посилання не діє. Попроси нове в того, хто його надіслав.";
/** Приватність — перед звичайним екраном /start гостя. */
export const GUEST_WELCOME = (date: string): string =>
  `👋 Ти тут гостем до ${date} включно. Бот зберігає твоє ім'я в Telegram, відповіді анкети, тренування, вагу, їжу, позначки «болить» (${PAIN_KEEP_DAYS} днів) й листування з ШІ-тренером. ` +
  `Фото їжі й повідомлення ШІ-тренеру (разом із потрібними йому даними тренувань і харчування) бот передає в Anthropic для обробки; самих фото бот не зберігає. ` +
  `Після ${date} бот перестане відповідати, а дані залишаться, доки їх не видалять. Хочеш видалити раніше — напиши тому, хто дав посилання.`;
