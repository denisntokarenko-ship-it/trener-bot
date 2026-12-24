// Персональний рядок розбору вправи (docs/spec/exercise-guide.md, розділ 4): роль вправи в дні людини й у її цілі.
// Лише факти з програми й профілю; чиста функція без I/O і без ШІ. Повертає текст без розмітки — екранує рендер.
import { GOAL_LABELS, type ExerciseKind, type Goal } from "./plan";
import { NO_UNITS, repsTail, type ExerciseUnits } from "./units";

export interface RoleSlot {
  exerciseId: number;
  nameUk: string;
  muscleGroup: string;
  kind: ExerciseKind | null;
  sets: number;
  repMin: number;
  repMax: number;
}

export interface RoleDay {
  code: string;
  name: string;
  /** За position. */
  slots: readonly RoleSlot[];
}

/** Вправа слота сьогоднішнього дня, на місці якої стоїть або може стати ця. */
export interface RoleSwap {
  nameUk: string;
  /** Номер слота в дні, від 1. */
  position: number;
  slotCount: number;
  sets: number;
  repMin: number;
  repMax: number;
  /** true — заміну вже зроблено (є записані підходи); false — її лише пропонує поточний слот. */
  done: boolean;
}

export interface RoleInput {
  exerciseId: number;
  kind: ExerciseKind | null;
  /** Вправа з вагою тіла: сила росте повторами, а не кілограмами. */
  bodyweight?: boolean;
  units?: ExerciseUnits;
  days: readonly RoleDay[];
  /** День активного тренування. Порядок: вправа цього дня → заміна в ньому → інший день плану. */
  activeDayCode: string | null;
  /** Заміна в активному дні; null — ні зробленої, ні можливої. */
  swap: RoleSwap | null;
  goal: Goal | null;
}

/** Межа назви дня: рядок має лишатись коротким за будь-яких даних. */
export const ROLE_NAME_MAX = 40;
const short = (s: string): string => ([...s].length <= ROLE_NAME_MAX ? s : `${[...s].slice(0, ROLE_NAME_MAX - 1).join("")}…`);

/** Назва в лапках; «Мертвий жук» у каталозі вже в них. */
export const quoted = (name: string): string => (name.startsWith("«") ? name : `«${name}»`);

/** Групи мʼязів у знахідному відмінку: «вправа на спину». */
const GROUP_ACC: Record<string, string> = { legs: "ноги", chest: "груди", back: "спину", shoulders: "плечі", core: "кор" };

/** Що вправа такого виду робить для цілі. Ціль «інше» пояснення не має: вигадувати нічого. */
const GOAL_ROLE: Record<Exclude<Goal, "other">, Record<ExerciseKind, string>> = {
  lose_fat: {
    compound: "велика вправа допомагає зберегти мʼязи, поки їжа робить свою частину",
    accessory: "додає роботи мʼязам, які хочеться зберегти під час схуднення",
  },
  muscle: {
    compound: "такі вправи дають основну частину роботи, від якої ростуть мʼязи",
    accessory: "добирає роботу там, де великих вправ замало",
  },
  recomp: {
    compound: "великі вправи дають тілу головний привід нарощувати мʼязи",
    accessory: "точково додає роботи мʼязам, які великі вправи зачепили менше",
  },
  strength: {
    compound: "саме в таких рухах росте робоча вага",
    accessory: "зміцнює мʼязи, що допомагають у важких рухах",
  },
  health: {
    compound: "одна вправа тренує кілька великих груп і береже твій час",
    accessory: "закриває мʼязи, яким у великих вправах дістається мало",
  },
};

/** «Сила» для великих вправ із вагою тіла: робочої ваги, що росте, у них немає. */
const STRENGTH_BODYWEIGHT = "вага тіла майже стала, тож силу видно з нових повторів";

/** null — сказати про людину нічого (немає програми й цілі). */
export function roleLine(x: RoleInput): string | null {
  const parts: string[] = [];
  const tail = repsTail(x.units ?? NO_UNITS);
  const days = x.days.filter((d) => d.slots.some((s) => s.exerciseId === x.exerciseId));
  const today = days.find((d) => d.code === x.activeDayCode);
  const day = today ?? (x.swap ? undefined : days[0]);
  if (day) {
    const i = day.slots.findIndex((s) => s.exerciseId === x.exerciseId);
    const slot = day.slots[i]!;
    const reps = `${slot.sets} × ${slot.repMin}–${slot.repMax}${tail}`;
    const other = x.activeDayCode !== null && !today ? "в іншому дні плану: " : "";
    parts.push(`${other}«${short(day.name)}», вправа ${i + 1} з ${day.slots.length}, ${reps}.`);
    if (slot.kind === "compound") {
      const group = GROUP_ACC[slot.muscleGroup];
      const same = day.slots.filter((s) => s.kind === "compound" && s.muscleGroup === slot.muscleGroup).length;
      if (i === 0) parts.push("Стоїть першою, поки сил найбільше.");
      else if (group && same === 1) parts.push(`Єдина велика вправа на ${group} ${other ? "того" : "цього"} дня.`);
    }
  } else if (x.swap) {
    const s = x.swap;
    const place = `вправа ${s.position} з ${s.slotCount}, ${s.sets} × ${s.repMin}–${s.repMax}${tail}.`;
    parts.push(s.done ? `сьогодні вона стоїть замість ${quoted(short(s.nameUk))}: ${place}` : `сьогодні вона може замінити ${quoted(short(s.nameUk))}: ${place}`);
  } else if (x.days.length > 0) {
    parts.push("зараз її немає у твоєму плані.");
  }
  if (x.goal && x.goal !== "other") {
    const kind = x.kind ?? "accessory";
    const why = x.goal === "strength" && kind === "compound" && x.bodyweight ? STRENGTH_BODYWEIGHT : GOAL_ROLE[x.goal][kind];
    parts.push(`${parts.length > 0 ? "Ціль" : "ціль"} «${GOAL_LABELS[x.goal]}»: ${why}.`);
  }
  return parts.length > 0 ? parts.join(" ") : null;
}
