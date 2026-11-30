// Таймер відпочинку (docs/spec/phase-5.md, розділи 1–4): Durable Object, одна інстанція на користувача
// (`idFromName(String(userId))`). Джерело правди — D1: DO лише будить і перевіряє, у D1 нічого не пише.
// Рішення «що робити» — чисті функції src/domain/rest.ts; тут — сховище DO, читання D1 через repo і відправка.
import { DurableObject } from "cloudflare:workers";
import { hasAccess } from "../access";
import { restRemind1Next, restRemind1Set, restRemind2Next, restRemind2Set } from "../bot/texts";
import { TELEGRAM_SEND_TIMEOUT_MS } from "../config";
import { createDb } from "../db/client";
import { createRepo } from "../db/repo";
import { isPremature, restAlarmDecision, restPosition, type RestFacts, type RestState } from "../domain/rest";
import type { Env } from "../env";
import { sendMessage } from "../reminders";

/** Ключ стану поточного відпочинку. */
const STATE = "t";
/** Лічильник постановок: монотонний на все життя об'єкта, `cancel` його не скидає (ABA, рев'ю 5.0, В1). */
const GEN = "g";

const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

export interface ArmInput {
  userId: number;
  workoutId: number;
  rows: number;
  dueAt: number;
}

export class RestTimer extends DurableObject<Env> {
  /** Годинник alarm (Фаза 6, розділ 5): прод — Date.now; тести ставлять `i.clock = () => T` у runInDurableObject. */
  clock: () => number = Date.now;

  /** Нова постановка: `g + 1` → `t` етапу 1 → alarm на `dueAt` (поверх наявного — замінює). */
  async arm(a: ArmInput): Promise<void> {
    if (!isId(a.userId) || !isId(a.workoutId) || !Number.isSafeInteger(a.rows) || a.rows < 0 || !Number.isSafeInteger(a.dueAt)) {
      throw new RangeError("rest timer: bad arm input");
    }
    const gen = ((await this.ctx.storage.get<number>(GEN)) ?? 0) + 1;
    await this.ctx.storage.put(GEN, gen);
    const t: RestState = { v: 1, userId: a.userId, workoutId: a.workoutId, rows: a.rows, gen, stage: 1, dueAt: a.dueAt };
    await this.ctx.storage.put(STATE, t);
    await this.ctx.storage.setAlarm(a.dueAt);
  }

  /** Зняти відпочинок; `g` лишається. Повторний виклик — без помилки. */
  async cancel(): Promise<void> {
    await this.ctx.storage.delete(STATE);
    await this.ctx.storage.deleteAlarm();
  }

  /** Обробник за розділом 4. До захоплення етапу (крок 5) помилка D1 летить далі — платформа повторить; після — не кидає. */
  async alarm(): Promise<void> {
    // 1. Стан.
    const s0 = await this.ctx.storage.get<RestState>(STATE);
    if (!s0) return;
    const now = this.clock();
    // 2. Передчасний запуск (повтор доставки після успішного етапу): лише переставити alarm.
    if (isPremature(now, s0.dueAt)) {
      await this.ctx.storage.setAlarm(s0.dueAt);
      return;
    }
    // 3. D1 через repo за s₀.userId; текст — теж тут, щоб між повторним читанням і записом не було зовнішнього I/O.
    const { facts, text } = await this.load(s0, now);
    // 4–5. Рішення й захоплення етапу: повторне читання й запис — без зовнішнього I/O між ними.
    const s1 = (await this.ctx.storage.get<RestState>(STATE)) ?? null;
    const d = restAlarmDecision(s0, s1, facts);
    if (d.write.op === "delete") await this.ctx.storage.delete(STATE);
    else if (d.write.op === "put") {
      await this.ctx.storage.put(STATE, d.write.state);
      await this.ctx.storage.setAlarm(d.write.state.dueAt);
    }
    // 6. Відправка. Після кроку 5 обробник не кидає: щонайбільше одне повідомлення на етап.
    if (!d.send || text === null) return;
    try {
      const token = this.env.TELEGRAM_BOT_TOKEN;
      const res = token
        ? await sendMessage(token, s0.userId, text, (input, init) => fetch(input, init), TELEGRAM_SEND_TIMEOUT_MS)
        : ({ ok: false, definite: true, status: null } as const);
      if (res.ok) return;
      console.warn("rest_reminder_not_sent", { status: res.status });
      if (res.status === 403) {
        // Бот заблоковано — наступного етапу не буде. Стан нового `arm` (інший gen) не чіпаємо.
        const s2 = await this.ctx.storage.get<RestState>(STATE);
        if (s2 && s2.gen === s0.gen) {
          await this.ctx.storage.delete(STATE);
          await this.ctx.storage.deleteAlarm();
        }
      }
    } catch (e) {
      console.warn("rest_reminder_not_sent", { status: null, error: errorName(e) });
    }
  }

  /** Крок 3: тренування, його рядки, позиція (і текст нагадування етапу `s₀.stage` за нею), вимикач, доступ (`hasAccess` на `now`). */
  private async load(s0: RestState, now: number): Promise<{ facts: RestFacts; text: string | null }> {
    const repo = createRepo(createDb(this.env.DB));
    const workout = await repo.getWorkout(s0.userId, s0.workoutId);
    const sets = workout ? await repo.getWorkoutSets(s0.userId, workout.id) : [];
    const day = workout ? await repo.getProgramDay(s0.userId, workout.dayCode) : null;
    const pos = day ? restPosition(day.slots, sets) : null;
    const remindersOn = await repo.getRestReminders(s0.userId);
    const [remindSet, remindNext] = s0.stage === 1 ? [restRemind1Set, restRemind1Next] : [restRemind2Set, restRemind2Next];
    let text: string | null = null;
    if (day && pos) {
      if (pos.done > 0) {
        // Заміну закріплено першим записаним підходом слота — назва фактичної вправи.
        const id = pos.firstExerciseId;
        const exercise = id === null || id === pos.slot.exercise.id ? pos.slot.exercise : ((await repo.getExercise(id)) ?? pos.slot.exercise);
        text = remindSet(exercise.nameUk, pos.done + 1, pos.slot.sets);
      } else {
        // Слот без рядків — вправа слота, доки заміну не закріплено (як /trening).
        text = remindNext(pos.slot.exercise.nameUk, pos.index + 1, day.slots.length);
      }
    }
    return {
      facts: {
        now,
        workout: workout ? { status: workout.status, startedAt: workout.startedAt } : null,
        rowCount: sets.length,
        hasPosition: pos !== null,
        remindersOn,
        allowed: await hasAccess(this.env, repo, s0.userId, now),
      },
      text,
    };
  }
}
