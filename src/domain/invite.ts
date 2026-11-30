// Запрошення (docs/spec/phase-6.md, розділи 2–3): код, його хеш, строк дії, дата в текстах. Без I/O; час — параметром.
import { GUEST_ACCESS_UNTIL_MS, INVITE_TTL_MS } from "../config";
import { localDate } from "./time";

/** Довжина коду: 16 байт → base64url без `=`. */
export const INVITE_CODE_LENGTH = 22;
/** Параметр `/start`, що його Telegram пропускає (deep linking): лише ці символи, до 64. */
export const START_PARAM_RE = /^\/start ([A-Za-z0-9_-]{1,64})$/;

/** 16 випадкових байт (128 біт) → 22 символи `[A-Za-z0-9_-]`. */
export function generateInviteCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** sha256(код) — hex нижнім регістром, 64 символи. У БД лише він. */
export async function inviteHash(code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Посилання діє `INVITE_TTL_MS`, але не довше за межу гостьового доступу. */
export function inviteExpiresAt(now: number): number {
  return Math.min(now + INVITE_TTL_MS, GUEST_ACCESS_UNTIL_MS);
}

/** Останній день гостя `ДД.ММ.РРРР` за Києвом — з константи, не літерал. */
export function guestLastDay(): string {
  const [y, m, d] = localDate(GUEST_ACCESS_UNTIL_MS - 1, "Europe/Kyiv").split("-");
  return `${d}.${m}.${y}`;
}
