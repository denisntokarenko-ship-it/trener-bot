// Кроки 2 і 4 порядку обробки (phase-0.md) і одна функція доступу (phase-6.md, розділ 5).
// Цей файл — ЄДИНИЙ читач секрету ALLOWED_TELEGRAM_IDS: вебхук, крон і alarm таймера питають лише функції нижче.
import type { Update } from "grammy/types";
import { GUEST_ACCESS_UNTIL_MS } from "./config";
import type { Repo } from "./db/repo";
import type { Env } from "./env";

const encoder = new TextEncoder();

/** Порівняння за сталий час. Порожній чи не заданий секрет у env — доступу немає нікому. */
export function secretMatches(given: string | null, expected: string | undefined): boolean {
  if (!expected || given === null) return false;
  const a = encoder.encode(given);
  const b = encoder.encode(expected);
  if (a.byteLength !== b.byteLength) {
    // Однаковий час незалежно від довжини: порівнюємо a саме з собою й відкидаємо результат.
    return !crypto.subtle.timingSafeEqual(a, a);
  }
  return crypto.subtle.timingSafeEqual(a, b);
}

/** "111, 222" → {"111","222"}. Порожній чи не заданий список — порожня множина (fail closed). */
function parseAllowedIds(raw: string | undefined): Set<string> {
  const ids = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const id = part.trim();
    if (/^\d+$/.test(id)) ids.add(id);
  }
  return ids;
}

/** ID відправника, лише якщо апдейт — message чи callback_query з приватного чату. */
export function privateSenderId(update: Update): number | undefined {
  if (update.message) {
    return update.message.chat.type === "private" ? update.message.from?.id : undefined;
  }
  if (update.callback_query) {
    return update.callback_query.message?.chat.type === "private" ? update.callback_query.from.id : undefined;
  }
  return undefined;
}

/** Учасники — розбір секрету `ALLOWED_TELEGRAM_IDS`. */
export function memberIds(env: Pick<Env, "ALLOWED_TELEGRAM_IDS">): Set<string> {
  return parseAllowedIds(env.ALLOWED_TELEGRAM_IDS);
}

/** Учасник (у секреті) чи ні — для команди запрошень і `GUEST_WELCOME` (обробник секрету не читає). */
export function isMember(env: Pick<Env, "ALLOWED_TELEGRAM_IDS">, userId: number): boolean {
  return memberIds(env).has(String(userId));
}

/**
 * Чисте правило доступу. Порожній перелік учасників — доступу немає нікому, гостям теж (fail closed).
 * Гість — доки `now < min(guestUntil, GUEST_ACCESS_UNTIL_MS)`: константа сильніша за знімок у рядку.
 */
export function canAccess(userId: number, members: ReadonlySet<string>, guestUntil: number | null, now: number): boolean {
  if (members.size === 0) return false;
  if (members.has(String(userId))) return true;
  return guestUntil !== null && now < Math.min(guestUntil, GUEST_ACCESS_UNTIL_MS);
}

/** Доступ одного користувача: учасник — без запиту до D1; інакше один SELECT guest_access за ключем. Виняток D1 летить далі. */
export async function hasAccess(env: Pick<Env, "ALLOWED_TELEGRAM_IDS">, repo: Pick<Repo, "getGuestUntil">, userId: number, now: number): Promise<boolean> {
  const members = memberIds(env);
  if (members.has(String(userId))) return true;
  return canAccess(userId, members, await repo.getGuestUntil(userId), now);
}

/** Запасний предикат крону, коли guest_access не прочитати (рев'ю 6.1, Д4): лише учасники, гостям — тиша (fail closed). */
export function membersOnlyFilter(env: Pick<Env, "ALLOWED_TELEGRAM_IDS">, now: number): (userId: number) => boolean {
  const members = memberIds(env);
  return (userId) => canAccess(userId, members, null, now);
}

/** Предикат доступу для крону: один запит guest_access на тік, далі `canAccess` для кожного. */
export async function accessFilter(env: Pick<Env, "ALLOWED_TELEGRAM_IDS">, repo: Pick<Repo, "getGuestUntils">, now: number): Promise<(userId: number) => boolean> {
  const members = memberIds(env);
  const guests = await repo.getGuestUntils();
  return (userId) => canAccess(userId, members, guests.get(userId) ?? null, now);
}
