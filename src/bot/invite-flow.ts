// Команда /zaproshennia (docs/spec/phase-6.md, розділ 7): учасник отримує одноразове посилання. Перевірку «учасник чи гість»
// робить bot.ts (предикат isMember) — гість сюди не доходить і бачить відповідь на невідому команду.
import type { Context } from "grammy";
import { GUEST_ACCESS_UNTIL_MS, GUESTS_MAX, INVITES_PER_DAY } from "../config";
import type { Repo } from "../db/repo";
import { generateInviteCode, guestLastDay, inviteExpiresAt, inviteHash } from "../domain/invite";
import { INVITE_CLOSED, INVITE_FULL, INVITE_LIMIT, INVITE_LINK } from "./texts";

export function createInviteFlow(repo: Repo, now: () => number) {
  return {
    async command(ctx: Context): Promise<void> {
      const memberId = ctx.from?.id;
      if (memberId === undefined) return;
      const t = now();
      if (t >= GUEST_ACCESS_UNTIL_MS) {
        await ctx.reply(INVITE_CLOSED(guestLastDay()));
        return;
      }
      // М'яка перевірка: жорстка межа — у redeemInvite (count < GUESTS_MAX у тому самому UPDATE).
      if ((await repo.countGuests()) >= GUESTS_MAX) {
        await ctx.reply(INVITE_FULL);
        return;
      }
      const code = generateInviteCode();
      if (!(await repo.createInvite(memberId, await inviteHash(code), t, inviteExpiresAt(t), INVITES_PER_DAY))) {
        await ctx.reply(INVITE_LIMIT);
        return;
      }
      // Ім'я бота — з getMe (preview і прод різні). Код бачить лише учасник, у лог не пишеться.
      await ctx.reply(INVITE_LINK(`https://t.me/${ctx.me.username}?start=${code}`, guestLastDay()));
    },
  };
}
