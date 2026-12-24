// Крон `*/15 * * * *` (phase-2.md, розділ 4): прибирання Фази 1 і нагадування — два незалежні try/catch, збій одного
// не зупиняє другого; наприкінці — cron_state (навіть коли нагадування кидали) і один лог із лічильниками без текстів.
import { accessFilter, membersOnlyFilter } from "./access";
import { MEAL_PENDING_TTL_MS, PAIN_TTL_MS } from "./config";
import { createDb } from "./db/client";
import { createRepo, type Repo } from "./db/repo";
import type { Env } from "./env";
import { runReminders, type Counters, type ReminderOptions } from "./reminders";

/** Записи дедупу старші за цей вік видаляються (Telegram не повторює апдейт через 3 доби). */
export const PROCESSED_UPDATES_TTL_MS = 3 * 24 * 60 * 60 * 1000;

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

export async function runCron(env: Env, now: number, deps: { repo?: Repo } & ReminderOptions = {}): Promise<Counters> {
  const repo = deps.repo ?? createRepo(createDb(env.DB));
  let counters: Counters = { sent: 0, skipped: 0, released: 0, errors: 0 };
  let cleanupErrors = 0;
  try {
    // Прибирання по користувачах (repo приймає userId): збій одного кидає виняток і зупиняє решту кроків цього try.
    for (const id of await repo.getUserIds()) await repo.abandonStale(id, now);
    await repo.purgeProcessedUpdates(now - PROCESSED_UPDATES_TTL_MS);
  } catch (e) {
    cleanupErrors++;
    console.error("cron cleanup failed", { error: errorName(e) });
  }
  // Прострочені pending-прийоми → cancelled з чисткою каталогу (phase-3-photo.md, «Прострочення»); окремий try — збій не зупиняє інших кроків.
  try {
    await repo.expirePendingMeals(now - MEAL_PENDING_TTL_MS);
  } catch (e) {
    cleanupErrors++;
    console.error("cron meals expiry failed", { error: errorName(e) });
  }
  // Прострочені пропозиції ШІ (pending старші за 48 год) → expired (phase-4.md, розділ 3); окремий try — збій не зупиняє решту прибирання й нагадування.
  try {
    await repo.expireProposals(now);
  } catch (e) {
    cleanupErrors++;
    console.error("cron proposals expiry failed", { error: errorName(e) });
  }
  // Позначки «болить», старші за 60 днів (phase-8-pain.md, розділ 5); окремий try. Рівня й вправи в лозі немає.
  try {
    for (const id of await repo.getUserIds()) await repo.purgePain(id, now - PAIN_TTL_MS);
  } catch (e) {
    cleanupErrors++;
    console.error("cron pain purge failed", { error: errorName(e) });
  }
  // Одне джерело правди «хто має доступ» (Фаза 6, R2): учасники ∪ активні гості — один запит guest_access на тік.
  // Збій читання guest_access не гасить нагадувань учасникам (рев'ю 6.1, Д4): лише учасники, гостям — тиша; тік — з помилкою.
  let access: (userId: number) => boolean;
  try {
    access = await accessFilter(env, repo, now);
  } catch (e) {
    cleanupErrors++;
    console.error("cron access failed", { error: errorName(e) });
    access = membersOnlyFilter(env, now);
  }
  try {
    // access — після deps: тест його не перекриє.
    counters = await runReminders(repo, env.TELEGRAM_BOT_TOKEN, now, { anthropicApiKey: env.ANTHROPIC_API_KEY || undefined, ...deps, access });
  } catch (e) {
    counters.errors++;
    console.error("cron reminders failed", { error: errorName(e) });
  }
  counters.errors += cleanupErrors;
  try {
    // last_ok_at — лише для тіку без помилок (В1 рев'ю 2.3): інакше «крон живий» при мовчазному збої нагадувань.
    await repo.touchCron(now, counters.errors === 0);
  } catch (e) {
    counters.errors++;
    console.error("cron_state failed", { error: errorName(e) });
  }
  console.log("cron tick", counters);
  return counters;
}
