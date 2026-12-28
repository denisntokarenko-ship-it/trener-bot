// Потік /trening (phase-1-flow.md). Стан тренування — лише в D1: позиція рахується з рядків workout_sets,
// тож перезапуск клієнта, повтор доставки й подвійне натискання нічого не гублять і не дублюють (N3).
import { GrammyError, type Context } from "grammy";
import type { Exercise, ProgramDay, Repo, Slot, Workout, WorkoutDay, WorkoutDaySlot, WorkoutSetRow } from "../db/repo";
import { NOVELTY_ENABLED, STALE_AFTER_MS } from "../config";
import { noveltyLevel, referenceExercises, shortPlan } from "../domain/novelty";
import { nextDayCode } from "../domain/progression";
import { MAX_WEIGHT_KG, parseCb, type Cb } from "./callbacks";
import { restingAfterStop, sharedStress } from "../domain/pain";
import { chooseFresh, createNoveltyFlow } from "./novelty-flow";
import { createPainCard, parseCardCb } from "./pain-card";
import { limitKeyboard, limitLine, todayLimitLine } from "./limit-warning";
import { createPainFlow, isStopped, mildPain, type FlowDay } from "./pain-flow";
import type { Signal } from "./pain-send";
import { position } from "./position";
import { prescribeSlot, type SlotPrescription } from "./prescribe";
import { buildProgress } from "../domain/records";
import { addDays, localDate } from "../domain/time";
import { ageFromBirthYear, heavyGroup, rampSets, warmupPulse } from "../domain/warmup";
import { unitsOf } from "../domain/units";
import { PROGRESS_BACK_CB, PROGRESS_RECENT_CB, fullProgressText, programText, progressKeyboard, progressText, recentKeyboard, weightModel } from "./progress-view";
import { NOVELTY_STALE, PROGRESS_EMPTY, WEIGHT_STALE, lateRatingText, recordReps, recordWeight, stoppedRecentlyText, weightEcho, withRestHint } from "./texts";
import { restDueAt, restHhmm, slotOrder, type RestTimerPort, type ScreenView } from "../domain/rest";
import {
  ANSWER,
  NOT_UNDERSTOOD,
  NO_PROGRAM,
  RATING_TEXT,
  badWeight,
  dayLabel,
  dayName,
  moreMenu,
  ratingKeyboard,
  screenKeyboard,
  screenText,
  summaryText,
  swapMenu,
  warmupScreen,
  weightPrompt,
  type ScreenModel,
  type SummaryModel,
} from "./workout-view";
import type { InlineKeyboard } from "grammy";

interface Rendered {
  text: string;
  /** Без клавіатури — Telegram прибирає її при редагуванні тексту. */
  keyboard?: InlineKeyboard;
}

type Memo = Map<string, Promise<SlotPrescription>>;

interface ScreenOpts {
  memo?: Memo;
  /** Вправа-заміна, якщо в слоті ще немає підходів. */
  exercise?: Exercise;
  /** Вага в десятих кг з кнопки. */
  g?: number;
  r?: number;
  cues?: boolean;
}

interface Resolved {
  slot: WorkoutDaySlot;
  rows: WorkoutSetRow[];
  exercise: Exercise;
}

interface AwaitState {
  p: number;
  e: number;
  n: number;
  r: number;
  /** message_id екрана, що став підказкою. */
  m: number;
}

function isNotModified(err: unknown): boolean {
  return err instanceof GrammyError && err.description.includes("message is not modified");
}

function isGone(err: unknown): boolean {
  return err instanceof GrammyError && err.description.includes("message to edit not found");
}

function parseAwait(raw: string | null): AwaitState | null {
  if (!raw) return null;
  try {
    const a = JSON.parse(raw) as Partial<AwaitState>;
    const ok = [a.p, a.e, a.n, a.r, a.m].every((v) => typeof v === "number" && Number.isSafeInteger(v));
    return ok ? (a as AwaitState) : null;
  } catch {
    return null;
  }
}

export function createWorkoutFlow(repo: Repo, now: () => number, rest?: RestTimerPort, noveltyEnabled: boolean = NOVELTY_ENABLED, waitUntil: (p: Promise<unknown>) => void = (p) => void p) {
  const novelty = createNoveltyFlow(repo, now, noveltyEnabled);
  const painCard = createPainCard(repo, now);

  /**
   * Таймер відпочинку (phase-5.md, 3.1): `arm` після запису ✅, до редагування екрана; виняток не зупиняє запис і відповідь (Г17).
   * Повертає `HH:MM` для підказки лише після успішного `arm`. Вимикач (5.2) вимкнено — `arm` не викликається, підказки немає.
   */
  async function armRest(userId: number, a: { workoutId: number; rows: number; dueAt: number; messageId?: number }): Promise<string | null> {
    if (!rest) return null;
    try {
      if (!(await repo.getRestReminders(userId))) return null;
      await rest.arm(userId, a);
    } catch (e) {
      console.warn("rest_timer_arm_failed", { error: e instanceof Error ? e.name : typeof e });
      return null;
    }
    // Підказка — необов'язкова: збій читання tz лише прибирає її, екран і відповідь ідуть далі (рев'ю 5.1, Д2).
    try {
      return restHhmm(a.dueAt, (await repo.getUserTz(userId)) ?? "Europe/Kyiv");
    } catch (e) {
      console.warn("rest_hint_failed", { error: e instanceof Error ? e.name : typeof e });
      return null;
    }
  }

  /** `cancel` — після перевірок кнопки, до запису в D1 (рев'ю 5.0, В6); виняток лише логується, дія виконується далі. */
  async function cancelRest(userId: number): Promise<void> {
    if (!rest) return;
    try {
      await rest.cancel(userId);
    } catch (e) {
      console.warn("rest_timer_cancel_failed", { error: e instanceof Error ? e.name : typeof e });
    }
  }

  /** memo — на один апдейт: призначення вправи в межах натискання рахується один раз (рев'ю Фази 1, В2). */
  const prescribe = (userId: number, exercise: Exercise, slot: Slot, memo?: Memo): Promise<SlotPrescription> => {
    const key = `${exercise.id}:${slot.id}`;
    const hit = memo?.get(key);
    if (hit) return hit;
    const p = prescribeSlot(repo, userId, exercise, slot, now(), noveltyEnabled);
    memo?.set(key, p);
    return p;
  };

  /**
   * Почату вправу доробляють за призначенням першого підходу: зміна рівня новизни посеред неї діє з наступного
   * тренування, інакше вага підходу 1 зійшлась би з повторами іншого призначення.
   */
  const started = (rows: readonly WorkoutSetRow[], p: SlotPrescription): SlotPrescription =>
    rows[0] ? { ...p, weightKg: rows[0].prescribedWeightKg, targetReps: rows[0].prescribedReps } : p;

  /** День разом із позначками «болить»: від них залежать вага, заміни й те, чи показувати вправу взагалі. */
  async function loadDay(userId: number, workout: Workout): Promise<FlowDay | null> {
    const [day, pain] = await Promise.all([repo.getWorkoutDay(userId, workout), repo.getWorkoutPain(userId, workout.id)]);
    return day && { ...day, pain };
  }

  /** У слоті сьогодні не вправа програми: свіжа або мʼякша через біль. Заміни тоді рахуємо від звичної. */
  const replaced = (day: FlowDay, slot: WorkoutDaySlot): boolean => slot.fresh || (day.pain.length > 0 && slot.exercise.id !== slot.base.id);

  /**
   * Заміни, доступні слоту: каталог мінус вправи дня (і звичні свіжих слотів: до них можна повернутись) мінус уже виконані
   * в тренуванні й ті, що сьогодні боліли. У свіжому слоті перша — звична вправа, далі її заміни.
   */
  async function available(userId: number, day: FlowDay, sets: readonly WorkoutSetRow[], slot: WorkoutDaySlot): Promise<Exercise[]> {
    const others = day.slots.filter((s) => s.id !== slot.id).flatMap((s) => [s.exercise.id, s.base.id]);
    const used = new Set([slot.exercise.id, ...others, ...sets.map((s) => s.exerciseId), ...day.pain.map((p) => p.exerciseId)]);
    const usual = replaced(day, slot) ? [slot.base] : [];
    return [...usual, ...(await repo.getSubstitutes(userId, usual.length ? slot.base.id : slot.exercise.id))].filter((x) => !used.has(x.id));
  }

  /** Заміни вправі на екрані: у свіжому слоті до звичної вже могли повернутись — її саму замінити на неї не пропонуємо. */
  const swapsFor = async (userId: number, day: FlowDay, sets: readonly WorkoutSetRow[], slot: WorkoutDaySlot, shown: number): Promise<Exercise[]> =>
    (await available(userId, day, sets, slot)).filter((x) => !replaced(day, slot) || x.id !== shown);

  /** Вправа слота за id без запиту: сьогоднішня або звична. */
  const inSlot = (slot: WorkoutDaySlot, id: number): Exercise | null => [slot.exercise, slot.base].find((e) => e.id === id) ?? null;

  /** Перевірка p/e з кнопки за таблицею «Перевірка кнопки»; null — «Кнопка застаріла». */
  async function resolve(userId: number, day: FlowDay, sets: readonly WorkoutSetRow[], p: number, e: number): Promise<Resolved | null> {
    const slot = day.slots.find((s) => s.id === p);
    if (!slot) return null;
    const rows = sets.filter((s) => s.programExerciseId === slot.id);
    const first = rows[0];
    if (first) {
      if (e !== first.exerciseId) return null; // заміну закріплено першим записаним підходом
      const exercise = inSlot(slot, first.exerciseId) ?? (await repo.getExercise(first.exerciseId));
      return exercise ? { slot, rows, exercise } : null;
    }
    if (e === slot.exercise.id) return { slot, rows, exercise: slot.exercise };
    const sub = (await available(userId, day, sets, slot)).find((x) => x.id === e);
    return sub ? { slot, rows, exercise: sub } : null;
  }

  /**
   * Кнопка пише лише в поточний слот. Викликається останньою, після «Записано» й перевірки номера: поки порядок слотів
   * сталий, вона нічого не міняє, а після перестановки стара кнопка інакше записала б підхід не в ту вправу, що на екрані.
   */
  const isCurrent = (day: WorkoutDay, sets: readonly WorkoutSetRow[], slot: Slot): boolean => position(day, sets)?.slot.id === slot.id;

  /** Відкласти можна вправу без підходів, коли далі є ще незроблений слот. */
  const canPostpone = (day: WorkoutDay, sets: readonly WorkoutSetRow[], slot: Slot): boolean => {
    const undone = day.slots.filter((s) => sets.filter((r) => r.programExerciseId === s.id).length < s.sets);
    return noveltyEnabled && undone.length > 1 && !sets.some((r) => r.programExerciseId === slot.id);
  };

  /** Підходи «Коротше» за програмою: порядок сьогоднішній («Зробити пізніше») опор не міняє. */
  const shortened = (day: WorkoutDay, wasCut: ReadonlySet<number>): Map<number, number> =>
    shortPlan(
      [...day.slots].sort((a, b) => a.planPosition - b.planPosition).map((s) => ({ id: s.id, planSets: s.planSets, kind: s.base.kind, unilateral: s.base.unilateral, lower: s.base.muscleGroup === "legs" })),
      wasCut,
    );

  /** Розминка нового тренування; «Коротше» — лише коли день справді стане коротшим. `today` — вправи вже скороченого. */
  function warmup(workoutId: number, day: WorkoutDay, about: { profile: Awaited<ReturnType<Repo["getProfile"]>>; tz: string }, today: string[] = [], stoppedLast = false, warning: string | null = null): Rendered {
    const age = ageFromBirthYear(about.profile?.birthYear, Number(localDate(now(), about.tz).slice(0, 4)));
    const plan = shortened(day, new Set());
    const canShorten = noveltyEnabled && day.slots.some((s) => plan.get(s.id)! < s.planSets);
    return warmupScreen(dayName(day), about.profile?.place === "home", workoutId, warmupPulse(age), canShorten, today, stoppedLast, warning);
  }

  /** Вага наступного підходу: остання зроблена, інакше призначена; заболіло після неї - та легша, яку людина обрала. */
  const nextWeight = (day: FlowDay, exercise: Exercise, last: WorkoutSetRow | undefined, prescribedKg: number): number => {
    const kg = last?.weightKg ?? prescribedKg;
    const hurt = mildPain(day, exercise.id);
    return hurt && (last?.setNo ?? 0) <= hurt.setsDone ? (hurt.lighterKg ?? kg) : kg;
  };

  /** Що з навантаженого цією вправою сьогодні вже боліло в іншій. */
  async function strain(day: FlowDay, exerciseId: number): Promise<ReturnType<typeof sharedStress>> {
    const hurt = day.pain.map((p) => p.exerciseId);
    if (hurt.length === 0 || hurt.includes(exerciseId)) return [];
    const stress = await repo.getStress([exerciseId, ...hurt]);
    return sharedStress(stress.get(exerciseId) ?? null, hurt.map((id) => stress.get(id) ?? null));
  }

  async function model(userId: number, w: Workout, day: FlowDay, sets: readonly WorkoutSetRow[], o: ScreenOpts): Promise<ScreenModel | null> {
    const pos = position(day, sets);
    if (!pos) return null;
    const { slot, rows } = pos;
    const order = slotOrder(day.slots, slot.id);
    const first = rows[0];
    const exercise = first
      ? (inSlot(slot, first.exerciseId) ?? (await repo.getExercise(first.exerciseId)) ?? slot.exercise)
      : (o.exercise ?? slot.exercise);
    const pres = started(rows, await prescribe(userId, exercise, slot, o.memo));
    // Свіжа, доки її не почали й не повернули звичну; підпис — з тих самих даних, що й у нагадуванні таймера.
    const fresh = slot.fresh && rows.length === 0 && exercise.id === slot.exercise.id ? { base: slot.base.nameUk, why: pres.why, surveyedKg: pres.surveyedKg } : null;
    const lastWorked = rows.filter((r) => !r.skipped).at(-1);
    const weightKg = o.g !== undefined ? o.g / 10 : nextWeight(day, exercise, lastWorked, pres.weightKg);
    // Остання сесія випала як скорочена: «ціль та сама» — лише коли це правда, інакше без причини.
    // Після болю призначення рахується без тієї сесії, тож «минулого разу» його не пояснює; перерву пояснює окремий рядок (`easedFrom`).
    const why =
      pres.afterPain || pres.pain ? null : !pres.short || pres.reason === "return" ? pres.reason : pres.short.weightKg === pres.weightKg && pres.short.reps === pres.targetReps ? ("short" as const) : null;
    return {
      workoutId: w.id,
      dayName: dayName(day),
      slotIndex: order.index,
      slotCount: order.count,
      programExerciseId: slot.id,
      sets: slot.sets,
      exercise,
      setNo: rows.length + 1,
      weightKg,
      reps: o.r ?? pres.targetReps,
      calibration: pres.reason === "calibration",
      easedFrom: pres.easedFrom,
      last: pres.last,
      // Людина поставила свою вагу — пояснення призначеної вже не про неї.
      reason: weightKg === pres.weightKg && why ? { kind: why, reps: pres.targetReps } : null,
      // Перед першим підходом і лише доки сьогодні не було базової вправи на ту саму групу.
      ramp: rows.length === 0 && !sets.some((r) => !r.skipped && r.compoundGroup === exercise.muscleGroup) ? rampSets(weightKg, exercise) : [],
      done: [...rows].sort((a, b) => a.setNo - b.setNo),
      canSwap: rows.length === 0 && (await swapsFor(userId, day, sets, slot, exercise.id)).length > 0,
      canPostpone: canPostpone(day, sets, slot),
      strain: await strain(day, exercise.id),
      // Свою більшу вагу поставила людина - «починаємо легше» вже неправда.
      painBefore: pres.pain?.back ? (weightKg <= pres.weightKg ? { back: pres.pain.back } : null) : pres.pain && { sharp: pres.pain.level === "sharp", lighter: pres.pain.lighter && weightKg <= pres.weightKg },
      novelty: fresh,
      // Нової вправи людина ще не бачила: техніку показуємо одразу.
      showCues: o.cues ?? (fresh !== null && pres.last.length === 0),
    };
  }

  async function screen(userId: number, w: Workout, day: FlowDay, sets: readonly WorkoutSetRow[], o: ScreenOpts = {}): Promise<Rendered> {
    const m = await model(userId, w, day, sets, o);
    if (!m) return { text: RATING_TEXT, keyboard: ratingKeyboard(w.id) };
    return render(m);
  }

  /** Єдиний рендер екрана вправи: потік /trening і нагадування таймера (`exerciseScreen`). */
  const render = (m: ScreenModel): Rendered => ({ text: screenText(m), keyboard: screenKeyboard(m) });

  /** `view` — вибір на екрані `r`: потрібен таймеру, якщо екран піде новим повідомленням. */
  async function edit(ctx: Context, r: Rendered, view: ScreenView | null = null, signal?: Signal): Promise<void> {
    try {
      await ctx.editMessageText(r.text, { reply_markup: r.keyboard }, signal);
    } catch (err) {
      if (isNotModified(err)) return;
      if (!isGone(err)) throw err;
      // Нагадування таймера видалило це повідомлення в момент натискання: той самий екран — новим повідомленням (рев'ю RS, В1).
      const sent = await ctx.reply(r.text, { reply_markup: r.keyboard }, signal);
      const workoutId = parseCb(ctx.callbackQuery?.data ?? "")?.w;
      if (r.keyboard && workoutId !== undefined) await trackScreen(ctx.from!.id, workoutId, sent.message_id, view);
    }
  }

  /**
   * Повідомлення з кнопками вправи змінилось — таймер має знати, яке заміняти нагадуванням і що на ньому обрано.
   * Без відпочинку DO нічого не робить; виняток лише логується.
   */
  async function trackScreen(userId: number, workoutId: number, messageId: number | undefined, view: ScreenView | null): Promise<void> {
    if (!rest || !messageId) return;
    try {
      await rest.screen(userId, { workoutId, messageId, view });
    } catch (e) {
      console.warn("rest_timer_screen_failed", { error: e instanceof Error ? e.name : typeof e });
    }
  }

  async function dropKeyboard(ctx: Context): Promise<void> {
    try {
      await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
    } catch (err) {
      if (!isNotModified(err)) throw err;
    }
  }

  async function summary(userId: number, w: Workout, day: WorkoutDay, sets: readonly WorkoutSetRow[], notes: string[] = []): Promise<string> {
    const worked = sets.filter((s) => !s.skipped);
    const program = await repo.getActiveProgram(userId);
    const records: string[] = [];
    const seen = new Set<number>();
    // Рекорд — по всій історії без вікна, тим самим агрегатом, що /progres і недільний звіт (спека §3; R-2 В2).
    // Попередні підходи — без цього тренування; немає жодного → перша сесія вправи (калібрування), рекорду немає.
    const history = (await repo.getProgressSets(userId)).filter((x) => x.workoutId !== w.id);
    for (const s of worked) {
      if (seen.has(s.exerciseId)) continue;
      seen.add(s.exerciseId);
      const exercise = day.slots.find((x) => x.exercise.id === s.exerciseId)?.exercise ?? (await repo.getExercise(s.exerciseId));
      if (!exercise) continue;
      const prev = history.filter((x) => x.exerciseId === exercise.id);
      if (prev.length === 0) continue;
      const mine = worked.filter((x) => x.exerciseId === exercise.id && (x.reps ?? 0) >= 1);
      if (mine.length === 0) continue;
      if (exercise.equipment === "bodyweight") {
        const cur = Math.max(...mine.map((x) => x.reps ?? 0));
        if (cur > Math.max(-1, ...prev.map((x) => x.reps ?? 0))) records.push(recordReps(exercise.nameUk, cur, unitsOf(exercise)));
      } else {
        const cur = Math.max(...mine.map((x) => x.weightKg ?? 0));
        if (cur > Math.max(-1, ...prev.map((x) => x.weightKg ?? 0))) {
          const reps = Math.max(...mine.filter((x) => x.weightKg === cur).map((x) => x.reps ?? 0));
          records.push(recordWeight(exercise.nameUk, cur, reps, unitsOf(exercise)));
        }
      }
    }
    const nextCode = program && program.days.length > 0 ? nextDayCode({ dayCode: w.dayCode }, program.days) : w.dayCode;
    const nextDay = program?.days.some((d) => d.code === nextCode) ? await repo.getProgramDay(userId, nextCode) : null;
    const model: SummaryModel = {
      dayName: dayName(day),
      // Оцінка наступного дня: час між стартом і оцінкою — не тривалість тренування.
      minutes: (w.finishedAt ?? now()) - w.startedAt > STALE_AFTER_MS ? null : Math.floor(((w.finishedAt ?? now()) - w.startedAt) / 60000),
      // Рядки самого тренування, а не програма: інакше повторний показ після зміни підходів показав би «14 з 15».
      setsTotal: sets.length,
      setsDone: worked.length,
      setsSkipped: sets.length - worked.length,
      volumeKg: worked.reduce((a, s) => a + (s.weightKg ?? 0) * (s.reps ?? 0), 0),
      effort: w.effort ?? 0,
      records,
      shortened: day.slots.some((s) => s.sets < s.planSets),
      notes,
      nextDayName: nextDay ? dayLabel(nextDay) : dayLabel(day),
    };
    return summaryText(model);
  }

  /** Екран /progres: вага, агрегат за вправами за всю історію й (кнопкою) останні 5 тренувань. */
  async function progressScreen(userId: number): Promise<Rendered> {
    const tz = (await repo.getUserTz(userId)) ?? "Europe/Kyiv";
    const today = localDate(now(), tz);
    const [sets, recent, first, last, profile] = await Promise.all([
      repo.getProgressSets(userId),
      repo.getWeights(userId, addDays(today, -20), today),
      repo.getFirstWeight(userId),
      repo.getLastWeight(userId),
      repo.getProfile(userId),
    ]);
    const exercises = buildProgress(sets);
    const weight = weightModel({ profileKg: profile?.weightKg ?? null, recent, first, last, today });
    const text = fullProgressText(exercises, weight, tz);
    // Порожній екран («Ще немає даних») — без кнопки.
    return { text, keyboard: text !== PROGRESS_EMPTY ? progressKeyboard() : undefined };
  }

  /** [📜 Останні тренування] ↔ [⬅️ Назад]: редагують те саме повідомлення. */
  async function progressNav(ctx: Context, data: string): Promise<void> {
    const userId = ctx.from!.id;
    if (data === PROGRESS_RECENT_CB) {
      const [workouts, tz] = await Promise.all([repo.getRecentWorkouts(userId, 5), repo.getUserTz(userId)]);
      await edit(ctx, { text: progressText(workouts, tz ?? "Europe/Kyiv"), keyboard: recentKeyboard() });
    } else {
      await edit(ctx, await progressScreen(userId));
    }
  }

  async function dispatch(ctx: Context): Promise<string | undefined> {
    const userId = ctx.from!.id;
    const cb = parseCb(ctx.callbackQuery?.data ?? "");
    if (!cb) return ANSWER.stale;
    if (!noveltyEnabled && (cb.a === "d" || cb.a === "b")) return NOVELTY_STALE;
    const workout = await repo.getWorkout(userId, cb.w);
    if (!workout) {
      await dropKeyboard(ctx);
      return ANSWER.finished;
    }
    const day = await loadDay(userId, workout);
    if (!day) {
      await dropKeyboard(ctx);
      return ANSWER.finished;
    }
    const sets = await repo.getWorkoutSets(userId, workout.id);

    if (workout.status !== "active") {
      if (cb.a === "f" && workout.status === "done") {
        await edit(ctx, { text: await summary(userId, workout, day, sets) });
        return ANSWER.ratedAlready;
      }
      // Забута оцінка: тренування пройдено до кінця, але закрито за часом (phase-1-flow.md).
      if (cb.a === "f") {
        const rated = await repo.finishWorkout(userId, workout.id, cb.q, now());
        const done = await repo.getWorkout(userId, workout.id);
        if (done?.status === "done") {
          // Пізня оцінка: підходи за прогресом міняємо, карток не шлемо — людина прийшла тренуватись, а не вирішувати.
          const after = rated ? await novelty.afterRating(userId, done, sets, { late: true, hurt: day.pain.length > 0, guard: await painCard.guard(userId) }) : null;
          await edit(ctx, { text: await summary(userId, done, day, sets, after?.notes) });
          return rated ? undefined : ANSWER.ratedAlready;
        }
      }
      await dropKeyboard(ctx);
      return ANSWER.finished;
    }

    // 🛑 без відповіді: жодна кнопка вправи не продовжує тренування.
    if (isStopped(day)) {
      await dropKeyboard(ctx);
      await pain.showStop(ctx, workout, day, sets);
      return undefined;
    }

    /** Показати поточний екран замість застарілого й відповісти text. */
    const memo: Memo = new Map();
    const current = async (text: string): Promise<string> => {
      await edit(ctx, await screen(userId, workout, day, sets, { memo }));
      return text;
    };

    /** Порядок чи підходи щойно змінились (тут або в паралельному натисканні): екран — з перечитаного дня. */
    const fromDb = async (text: string | undefined): Promise<string | undefined> => {
      const [d, s] = await Promise.all([loadDay(userId, workout), repo.getWorkoutSets(userId, workout.id)]);
      await edit(ctx, await screen(userId, workout, d ?? day, s));
      return text;
    };

    const messageId = ctx.callbackQuery?.message?.message_id;
    /** Натиснуте повідомлення тепер показує цей слот із цим вибором (`v` null — звичайний екран). */
    const track = (view: ScreenView | null): Promise<void> => trackScreen(userId, workout.id, messageId, view);

    switch (cb.a) {
      case "s":
        return recordSet(ctx, userId, cb, workout, day, sets, current, memo);
      case "k":
        return skip(ctx, userId, cb, workout, day, sets, current, memo);
      case "v": {
        const v = await resolve(userId, day, sets, cb.p, cb.e);
        if (!v || v.exercise.equipment === "bodyweight") return current(ANSWER.stale);
        if (cb.n !== v.rows.length + 1) return current(ANSWER.staleShowCurrent);
        if (!isCurrent(day, sets, v.slot)) return current(ANSWER.stale);
        const state: AwaitState = { p: cb.p, e: cb.e, n: cb.n, r: cb.r, m: messageId ?? 0 };
        await repo.setAwaitInput(userId, workout.id, JSON.stringify(state));
        const prompt = weightPrompt(v.exercise, workout.id);
        await track(null);
        await edit(ctx, prompt);
        return undefined;
      }
      case "c":
        await repo.setAwaitInput(userId, workout.id, null);
        await track(null);
        await edit(ctx, await screen(userId, workout, day, sets));
        return undefined;
      case "x": {
        const v = await resolve(userId, day, sets, cb.p, cb.e);
        if (!v || v.rows.length > 0 || !isCurrent(day, sets, v.slot)) return current(ANSWER.stale);
        const m = await model(userId, workout, day, sets, { exercise: v.exercise, g: cb.g, r: cb.r });
        if (!m) return current(ANSWER.stale);
        const view: ScreenView = { p: cb.p, n: m.setNo, e: cb.e, g: cb.g, r: cb.r };
        await track(view);
        await edit(ctx, swapMenu(m, await swapsFor(userId, day, sets, v.slot, v.exercise.id)), view);
        return undefined;
      }
      case "j": {
        const v = await resolve(userId, day, sets, cb.p, cb.e);
        if (!v || cb.n !== v.rows.length + 1 || !isCurrent(day, sets, v.slot)) return current(ANSWER.stale);
        const m = await model(userId, workout, day, sets, { memo, exercise: v.exercise, g: cb.g, r: cb.r });
        if (!m) return current(ANSWER.stale);
        const view: ScreenView = { p: cb.p, n: cb.n, e: cb.e, g: cb.g, r: cb.r };
        await track(view);
        await edit(ctx, moreMenu(m), view);
        return undefined;
      }
      case "d": {
        const slot = day.slots.find((s) => s.id === cb.p);
        if (!slot || !isCurrent(day, sets, slot) || !canPostpone(day, sets, slot)) return current(ANSWER.stale);
        const moved = await repo.postponeSlot(userId, workout.id, slot.id, slot.position);
        await track(null);
        return fromDb(moved ? ANSWER.postponed : ANSWER.stale);
      }
      case "b": {
        if (sets.length > 0) return current(ANSWER.started);
        const plan = shortened(day, await repo.getLastCutSlots(userId, workout.id));
        if (!(await repo.shortenWorkout(userId, workout.id, plan))) return fromDb(ANSWER.started);
        // Розминка лишається: вона — третина короткого тренування.
        const [profile, tz] = await Promise.all([repo.getProfile(userId), repo.getUserTz(userId)]);
        const today = day.slots.filter((s) => plan.get(s.id)! > 0).map((s) => s.base);
        await edit(ctx, warmup(workout.id, day, { profile, tz: tz ?? "Europe/Kyiv" }, today.map((e) => e.nameUk), await repo.wasLastStopped(userId), await todayLimitLine(repo, profile, today)));
        return undefined;
      }
      case "y": {
        const v = await resolve(userId, day, sets, cb.p, cb.e);
        if (!v || v.rows.length > 0 || v.exercise.id === v.slot.exercise.id || !isCurrent(day, sets, v.slot)) return current(ANSWER.stale);
        const view: ScreenView = { p: cb.p, n: 1, e: cb.e };
        await track(view);
        await edit(ctx, await screen(userId, workout, day, sets, { exercise: v.exercise }), view);
        return undefined;
      }
      case "a":
      case "t": {
        const v = await resolve(userId, day, sets, cb.p, cb.e);
        if (!v) return current(ANSWER.stale);
        if (cb.n !== v.rows.length + 1) return current(ANSWER.staleShowCurrent);
        if (!isCurrent(day, sets, v.slot)) return current(ANSWER.stale);
        const cues = cb.a === "t" && cb.t === 1;
        const view: ScreenView = { p: cb.p, n: cb.n, e: cb.e, g: cb.g, r: cb.r, cues };
        await track(view);
        await edit(ctx, await screen(userId, workout, day, sets, { exercise: v.exercise, g: cb.g, r: cb.r, cues }), view);
        return undefined;
      }
      case "u":
        // Розминка нічого не пише: перемальовуємо поточну позицію, тож повтор і стара кнопка безпечні.
        await edit(ctx, await screen(userId, workout, day, sets, { memo }));
        return undefined;
      case "f": {
        if (position(day, sets)) return current(ANSWER.stale);
        await cancelRest(userId);
        if (!(await repo.finishWorkout(userId, workout.id, cb.q, now()))) return ANSWER.ratedAlready;
        const done = (await repo.getWorkout(userId, workout.id)) ?? workout;
        // Картка одна: є що сказати про біль - новизна цього разу мовчить (`guard.quiet`), і підходу не додає теж.
        const { card, guard } = await painCard.after(userId, done);
        const after = await novelty.afterRating(userId, done, sets, { late: false, hurt: day.pain.length > 0, guard });
        try {
          await edit(ctx, { text: await summary(userId, done, day, sets, after.notes) });
        } catch (e) {
          await after.cancel();
          throw e;
        }
        await card?.send(ctx);
        await after.sendCard(ctx);
        return undefined;
      }
    }
  }

  async function recordSet(
    ctx: Context,
    userId: number,
    cb: Cb,
    workout: Workout,
    day: FlowDay,
    sets: readonly WorkoutSetRow[],
    current: (text: string) => Promise<string>,
    memo: Memo,
  ): Promise<string | undefined> {
    const v = await resolve(userId, day, sets, cb.p, cb.e);
    if (!v) return current(ANSWER.stale);
    const { slot, rows, exercise } = v;
    // set_no — з кнопки, а не з лічильника в БД: повторне натискання влучає в той самий рядок.
    const setNo = cb.n;
    const existing = sets.find((x) => x.exerciseId === cb.e && x.setNo === setNo);
    if (existing) {
      const same = !existing.skipped && existing.reps === cb.r && Math.round((existing.weightKg ?? -1) * 10) === cb.g;
      return current(same ? ANSWER.recorded : ANSWER.staleShowCurrent);
    }
    if (setNo !== rows.length + 1 || setNo > slot.sets) return current(ANSWER.staleShowCurrent);
    if (!isCurrent(day, sets, slot)) return current(ANSWER.stale);
    const pres = started(rows, await prescribe(userId, exercise, slot, memo));
    const row: WorkoutSetRow = {
      programExerciseId: slot.id,
      exerciseId: exercise.id,
      setNo,
      weightKg: cb.g / 10,
      reps: cb.r,
      skipped: false,
      prescribedWeightKg: pres.weightKg,
      prescribedReps: pres.targetReps,
      compoundGroup: heavyGroup(exercise),
    };
    const after = [...sets, row];
    const next = position(day, after);
    // ✅, що закриває останній слот (далі екран оцінки), знімає таймер до запису в D1.
    if (!next) await cancelRest(userId);
    const ok = await repo.upsertSet(userId, { workoutId: workout.id, position: slot.position, ...toInput(row) });
    if (!ok) return current(ANSWER.stale);
    // Новий рядок, далі є слот: відпочинок «підхід» або «між вправами» (✅ завершило слот).
    const messageId = ctx.callbackQuery?.message?.message_id;
    const hhmm = next ? await armRest(userId, { workoutId: workout.id, rows: after.length, dueAt: restDueAt(now(), exercise.kind, setNo === slot.sets), messageId }) : null;
    const r = await screen(userId, workout, day, after, { memo });
    await edit(ctx, hhmm ? { ...r, text: withRestHint(r.text, hhmm) } : r);
    return undefined;
  }

  async function skip(
    ctx: Context,
    userId: number,
    cb: Cb,
    workout: Workout,
    day: FlowDay,
    sets: readonly WorkoutSetRow[],
    current: (text: string) => Promise<string>,
    memo: Memo | undefined,
    /** День для екрана після пропуску: з позначкою, яку щойно записали. */
    after: FlowDay = day,
  ): Promise<string | undefined> {
    const v = await resolve(userId, day, sets, cb.p, cb.e);
    if (!v) return current(ANSWER.stale);
    const { slot, rows, exercise } = v;
    if (cb.n === rows.length + 1 && cb.n <= slot.sets) {
      if (!isCurrent(day, sets, slot)) return current(ANSWER.stale);
      const pres = started(rows, await prescribe(userId, exercise, slot, memo));
      // Пропуск не запускає відпочинку й знімає поточний — до запису пропуску (phase-5.md, 3.1).
      await cancelRest(userId);
      const added: WorkoutSetRow[] = [];
      for (let n = cb.n; n <= slot.sets; n++) {
        const row: WorkoutSetRow = {
          programExerciseId: slot.id,
          exerciseId: exercise.id,
          setNo: n,
          weightKg: null,
          reps: null,
          skipped: true,
          prescribedWeightKg: pres.weightKg,
          prescribedReps: pres.targetReps,
          compoundGroup: heavyGroup(exercise),
        };
        if (!(await repo.upsertSet(userId, { workoutId: workout.id, position: slot.position, ...toInput(row) }))) return current(ANSWER.stale);
        added.push(row);
      }
      await edit(ctx, await screen(userId, workout, after, [...sets, ...added], { memo }));
      return undefined;
    }
    // Повтор: підходи cb.n…sets уже пропущено — нічого не пишемо.
    const tail = rows.filter((r) => r.setNo >= cb.n);
    const repeated = cb.n <= slot.sets && tail.length === slot.sets - cb.n + 1 && tail.every((r) => r.skipped);
    return current(repeated ? ANSWER.recorded : ANSWER.staleShowCurrent);
  }

  const pain = createPainFlow(repo, now, {
    loadDay, resolve, isCurrent, available, model, screen, dropKeyboard, cancelRest, waitUntil,
    edit: (ctx, r, signal) => edit(ctx, r, null, signal),
    skip: (ctx, userId, cb, w, day, sets, current, after) => skip(ctx, userId, cb, w, day, sets, current, undefined, after),
  });

  return {
    /** [🩹 Болить] і 🛑: текст із 103 не чекає бази, тож іде повз спільні middleware (bot.ts). */
    painUrgent: (ctx: Context): Promise<void> => pain.urgent(ctx),
    /** Решта кнопок `e:…`. */
    painCallback: (ctx: Context): Promise<void> => {
      const card = parseCardCb(ctx.callbackQuery?.data ?? "");
      return card ? novelty.answerCard(ctx, card.id, card.yes) : pain.callback(ctx);
    },

    /** Кнопки `z:…` (рівень новизни з картки). */
    noveltyCallback: (ctx: Context): Promise<void> => novelty.callback(ctx),

    /**
     * Екран поточної вправи для нагадування таймера — той самий `screen`, що й у /trening. `view` (вибір людини на екрані)
     * діє лише для того ж слота й номера підходу. Повертає й назву вправи на екрані — для рядка «⏰ …».
     */
    async exerciseScreen(userId: number, w: Workout, plain: WorkoutDay, sets: readonly WorkoutSetRow[], view: ScreenView | null): Promise<Rendered & { exerciseName: string } | null> {
      const day: FlowDay = { ...plain, pain: await repo.getWorkoutPain(userId, w.id) };
      // Таймер не вдалося зняти, а людина натиснула 🛑: кликати на підхід не можна.
      if (isStopped(day)) return null;
      const pos = position(day, sets);
      if (!pos) return null;
      let o: ScreenOpts = {};
      if (view && pos.slot.id === view.p && pos.rows.length + 1 === view.n) {
        const v = await resolve(userId, day, sets, view.p, view.e);
        if (v) o = { exercise: v.exercise, g: view.g, r: view.r, cues: view.cues };
      }
      const m = await model(userId, w, day, sets, o);
      return m ? { ...render(m), exerciseName: m.exercise.nameUk } : null;
    },

    /** /prohrama: обидва дні, наступний день із призначеннями й, якщо є, поточне тренування. */
    async prohrama(ctx: Context): Promise<void> {
      const userId = ctx.from!.id;
      await repo.abandonStale(userId, now());
      const program = await repo.getActiveProgram(userId);
      if (!program || program.days.length === 0) {
        await ctx.reply(NO_PROGRAM);
        return;
      }
      const days: ProgramDay[] = [];
      for (const d of program.days) {
        const day = await repo.getProgramDay(userId, d.code);
        if (day) days.push(day);
      }
      const nextCode = nextDayCode(await repo.getLastDoneWorkout(userId), program.days);
      const nextDay = days.find((d) => d.code === nextCode);
      if (!nextDay) {
        await ctx.reply(NO_PROGRAM);
        return;
      }
      const lines = [];
      for (const slot of nextDay.slots) {
        const p = await prescribe(userId, slot.exercise, slot);
        lines.push({ nameUk: slot.exercise.nameUk, bodyweight: slot.exercise.equipment === "bodyweight", units: unitsOf(slot.exercise), weightKg: p.weightKg, targetReps: p.targetReps });
      }
      const active = await repo.getActiveWorkout(userId);
      const activeDay = active ? days.find((d) => d.code === active.dayCode) : undefined;
      const level = noveltyEnabled ? noveltyLevel((await repo.getNovelty(userId)).novelty, true) : "off";
      const context = level === "off" ? null : await repo.getNoveltyContext(userId);
      const base = context ? referenceExercises(context.program, context.catalog) : undefined;
      await ctx.reply(programText({ novelty: level, base, name: program.name, days, next: { dayName: dayLabel(nextDay), lines }, activeDayName: activeDay ? dayName(activeDay) : null }));
      const warning = await limitLine(repo, userId);
      if (warning !== null) await ctx.reply(warning, { reply_markup: limitKeyboard() });
    },

    /** /progres: вага тіла + вправи (старт → зараз, рекорд, e1RM); історія тренувань — кнопкою. */
    async progres(ctx: Context): Promise<void> {
      const { text, keyboard } = await progressScreen(ctx.from!.id);
      await ctx.reply(text, keyboard ? { reply_markup: keyboard } : undefined);
    },

    /** /trening: старт наступного дня або продовження active — завжди новим повідомленням-екраном. */
    async trening(ctx: Context): Promise<void> {
      const userId = ctx.from!.id;
      await repo.abandonStale(userId, now());
      let workout = await repo.getActiveWorkout(userId);
      let fresh = false;
      // Профіль і пояс потрібні розминці нового тренування; рівень новизни читається тим самим запитом.
      let about: { profile: Awaited<ReturnType<Repo["getProfile"]>>; tz: string } | null = null;
      if (!workout) {
        // 🛑 сьогодні чи менш як 12 годин тому: нового тренування не починаємо (Е2 каже те саме).
        const stop = await repo.getStopState(userId);
        if (restingAfterStop(stop.lastAt, now(), stop.tz ?? "Europe/Kyiv")) {
          await ctx.reply(stoppedRecentlyText());
          return;
        }
        // Останнє пройдено до кінця, та оцінку забуто: спершу вона, інакше тренування випало б зі звіту.
        const unrated = await repo.getUnratedWorkout(userId);
        const unratedDay = unrated ? await repo.getWorkoutDay(userId, unrated) : null;
        if (unrated && unratedDay) {
          const tz = (await repo.getUserTz(userId)) ?? "Europe/Kyiv";
          await ctx.reply(lateRatingText(dayName(unratedDay), localDate(unrated.startedAt, tz)), { reply_markup: ratingKeyboard(unrated.id) });
          return;
        }
        const program = await repo.getActiveProgram(userId);
        if (!program || program.days.length === 0) {
          await ctx.reply(NO_PROGRAM);
          return;
        }
        const code = nextDayCode(await repo.getLastDoneWorkout(userId), program.days);
        const next = await repo.getProgramDay(userId, code);
        // Конфлікт workouts_one_active повертає наявне тренування — продовження.
        const [profile, saved] = await Promise.all([repo.getProfile(userId), repo.getNovelty(userId)]);
        about = { profile, tz: saved.tz ?? "Europe/Kyiv" };
        const picks = next ? await chooseFresh(repo, userId, noveltyLevel(saved.novelty, noveltyEnabled), next.id, profile, now()) : [];
        const started = next ? await repo.startWorkout(userId, next.id, now(), picks) : null;
        if (!started) {
          await ctx.reply(NO_PROGRAM);
          return;
        }
        workout = started.workout;
        // Розминка — лише для щойно створеного тренування; конфлікт workouts_one_active — продовження.
        fresh = started.created;
      }
      if (workout.awaitInput) await repo.setAwaitInput(userId, workout.id, null);
      const day = await loadDay(userId, workout);
      if (!day) {
        await ctx.reply(NO_PROGRAM);
        return;
      }
      if (isStopped(day)) {
        await pain.showStop(ctx, workout, day, await repo.getWorkoutSets(userId, workout.id));
        return;
      }
      if (fresh && about) {
        const w = warmup(workout.id, day, about, [], await repo.wasLastStopped(userId), await todayLimitLine(repo, about.profile, day.slots.map((s) => s.exercise)));
        await ctx.reply(w.text, { reply_markup: w.keyboard });
        return;
      }
      const r = await screen(userId, workout, day, await repo.getWorkoutSets(userId, workout.id));
      const sent = await ctx.reply(r.text, { reply_markup: r.keyboard });
      await trackScreen(userId, workout.id, sent.message_id, null);
    },

    /** Кожне натискання: рівно один answerCallbackQuery (P1.5.6), навіть коли обробка впала. */
    async callback(ctx: Context): Promise<void> {
      let text: string | undefined;
      try {
        const data = ctx.callbackQuery?.data ?? "";
        if (data === PROGRESS_RECENT_CB || data === PROGRESS_BACK_CB) await progressNav(ctx, data);
        else text = await dispatch(ctx);
      } finally {
        await ctx.answerCallbackQuery(text ? { text } : undefined);
      }
    },

    /** Чи тренування чекає вагу тексту: тоді текст належить підходу, не анкеті. */
    async awaitsWeight(ctx: Context): Promise<boolean> {
      const workout = await repo.getActiveWorkout(ctx.from!.id);
      return parseAwait(workout?.awaitInput ?? null) !== null;
    },

    /** Будь-яка команда при очікуванні ваги знімає його (і виконується далі). */
    async clearAwait(ctx: Context): Promise<void> {
      const userId = ctx.from!.id;
      const w = await repo.getActiveWorkout(userId);
      if (w?.awaitInput) await repo.setAwaitInput(userId, w.id, null);
    },

    /** Не-команда: вага, якщо чекаємо її; інакше підказка про команди (+ `hint`: «вагу тіла записують так…»). */
    async text(ctx: Context, hint?: string | null): Promise<void> {
      const userId = ctx.from!.id;
      const workout = await repo.getActiveWorkout(userId);
      const state = parseAwait(workout?.awaitInput ?? null);
      if (!workout || !state) {
        if (workout?.awaitInput) await repo.setAwaitInput(userId, workout.id, null);
        await ctx.reply(hint ? `${NOT_UNDERSTOOD}\n${hint}` : NOT_UNDERSTOOD);
        return;
      }
      const day = await loadDay(userId, workout);
      const sets = await repo.getWorkoutSets(userId, workout.id);
      if (day && isStopped(day)) {
        await repo.setAwaitInput(userId, workout.id, null);
        await pain.showStop(ctx, workout, day, sets);
        return;
      }
      const v = day ? await resolve(userId, day, sets, state.p, state.e) : null;
      if (!day || !v) {
        await repo.setAwaitInput(userId, workout.id, null);
        await ctx.reply(hint ? `${NOT_UNDERSTOOD}\n${hint}` : NOT_UNDERSTOOD);
        return;
      }
      // Підказку відкрито для підходу, який уже записано (✅ на іншому екрані): застаріло, як у кнопці «Вага» (рев'ю RS, В3).
      if (state.n !== v.rows.length + 1 || !isCurrent(day, sets, v.slot)) {
        await repo.setAwaitInput(userId, workout.id, null);
        await ctx.reply(WEIGHT_STALE);
        const current = await screen(userId, workout, day, sets);
        const sent = await ctx.reply(current.text, { reply_markup: current.keyboard });
        await trackScreen(userId, workout.id, sent.message_id, null);
        return;
      }
      const raw = (ctx.message?.text ?? "").trim();
      const grams = /^\d{1,3}([.,]\d{1,2})?$/.test(raw) ? Math.round(Number(raw.replace(",", ".")) * 1000) : NaN;
      const { minWeightKg, weightStepKg } = v.exercise;
      const valid =
        Number.isFinite(grams) &&
        weightStepKg > 0 &&
        grams >= Math.round(minWeightKg * 1000) &&
        grams <= MAX_WEIGHT_KG * 1000 &&
        grams % Math.round(weightStepKg * 1000) === 0;
      if (!valid) {
        await ctx.reply(badWeight(v.exercise));
        return;
      }
      await repo.setAwaitInput(userId, workout.id, null);
      const kg = grams / 1000;
      try {
        await ctx.api.editMessageText(ctx.chat!.id, state.m, weightEcho(kg, unitsOf(v.exercise)));
      } catch (err) {
        if (!isNotModified(err) && !isGone(err)) throw err;
      }
      const g = Math.round(kg * 10);
      const r = await screen(userId, workout, day, sets, { exercise: v.exercise, g, r: state.r });
      const sent = await ctx.reply(r.text, { reply_markup: r.keyboard });
      await trackScreen(userId, workout.id, sent.message_id, { p: state.p, n: state.n, e: state.e, g, r: state.r });
    },
  };
}

function toInput(row: WorkoutSetRow) {
  return {
    programExerciseId: row.programExerciseId,
    exerciseId: row.exerciseId,
    setNo: row.setNo,
    weightKg: row.weightKg,
    reps: row.reps,
    prescribedWeightKg: row.prescribedWeightKg,
    prescribedReps: row.prescribedReps,
    skipped: row.skipped,
  };
}
