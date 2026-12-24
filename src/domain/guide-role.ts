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

export interface RoleInput {
  exerciseId: number;
  kind: ExerciseKind | null;
  units?: ExerciseUnits;
  days: readonly RoleDay[];
  /** День активного тренування: його роль важливіша за інші дні. */
  activeDayCode: string | null;
  /** Вправа плану, яку ця може замінити сьогодні; має сенс, лише коли самої вправи в плані немає. */
  replaces: string | null;
  goal: Goal | null;
}

/** Межа назви дня: рядок має лишатись коротким за будь-яких даних. */
export const ROLE_NAME_MAX = 40;
const short = (s: string): string => ([...s].length <= ROLE_NAME_MAX ? s : `${[...s].slice(0, ROLE_NAME_MAX - 1).join("")}…`);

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

/** null — сказати про людину нічого (немає програми й цілі). */
export function roleLine(x: RoleInput): string | null {
  const parts: string[] = [];
  const days = x.days.filter((d) => d.slots.some((s) => s.exerciseId === x.exerciseId));
  const day = days.find((d) => d.code === x.activeDayCode) ?? days[0];
  if (day) {
    const i = day.slots.findIndex((s) => s.exerciseId === x.exerciseId);
    const slot = day.slots[i]!;
    const reps = `${slot.sets} × ${slot.repMin}–${slot.repMax}${repsTail(x.units ?? NO_UNITS)}`;
    parts.push(`«${short(day.name)}», вправа ${i + 1} з ${day.slots.length}, ${reps}.`);
    if (slot.kind === "compound") {
      const group = GROUP_ACC[slot.muscleGroup];
      const same = day.slots.filter((s) => s.kind === "compound" && s.muscleGroup === slot.muscleGroup).length;
      if (i === 0) parts.push("Стоїть першою, поки сил найбільше.");
      else if (group && same === 1) parts.push(`Єдина велика вправа на ${group} цього дня.`);
    }
  } else if (x.replaces) {
    parts.push(`у твоєму плані її немає, сьогодні вона може замінити «${short(x.replaces)}».`);
  } else if (x.days.length > 0) {
    parts.push("зараз її немає у твоєму плані.");
  }
  if (x.goal && x.goal !== "other") {
    const why = GOAL_ROLE[x.goal][x.kind ?? "accessory"];
    parts.push(`${parts.length > 0 ? "Ціль" : "ціль"} «${GOAL_LABELS[x.goal]}»: ${why}.`);
  }
  return parts.length > 0 ? parts.join(" ") : null;
}
