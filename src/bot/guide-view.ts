// Екран «Чому ця вправа?» (docs/spec/exercise-guide.md): коротка відповідь зверху, розбір — у згорнутих цитатах.
// Чиста функція. Не проходить через clip(): той різав би цитату посередині; довжину тримає тест на GUIDE_TEXT_MAX.
import { InlineKeyboard } from "grammy";
import { guideName, type ExerciseGuide } from "../domain/exercise-guide";
import { BTN, GUIDE_LABEL as L, GUIDE_STOP, esc } from "./texts";

/** Запас до 4096: рахуємо разом із тегами, хоча Telegram рахує після їх розбору. */
export const GUIDE_TEXT_MAX = 3900;

/** `callback_data` кнопки, що прибирає розбір. */
export const GUIDE_CLOSE_CB = "h:x";

const fold = (lines: readonly string[]): string => `<blockquote expandable>${lines.join("\n")}</blockquote>`;

export function guideText(nameUk: string, short: string, g: ExerciseGuide, personal: string | null): string {
  const top = [`❓ <b>${esc(nameUk)}</b>`, esc(short)];
  if (personal) top.push("", `${L.personal} ${esc(personal)}`);
  return [
    ...top,
    "",
    fold([L.muscles, `${L.main} ${esc(g.muscles.main)}`, `${L.assist} ${esc(g.muscles.assist)}`, `${L.stabil} ${esc(g.muscles.stabil)}`]),
    fold([
      L.versus,
      esc(g.pick),
      ...g.versus.map((v) => `• <b>${esc(guideName(v.slug))}.</b> ${esc(v.diff)} <i>${L.when} ${esc(v.when)}.</i>`),
      L.benefits,
      esc(g.benefits),
    ]),
    fold([
      L.how,
      `${L.setup} ${esc(g.how.setup)}`,
      `${L.move} ${esc(g.how.move)}`,
      `${L.breath} ${esc(g.how.breath)}`,
      `${L.tempo} ${esc(g.how.tempo)}`,
      `${L.feel} ${esc(g.how.feel)}`,
      L.scale,
      `${L.easier} ${esc(g.easier)}`,
      `${L.harder} ${esc(g.harder)}`,
    ]),
    fold([L.mistakes, ...g.mistakes.map((m) => `• ${esc(m.wrong)} → ${esc(m.fix)}.`)]),
    // Згорнута цитата показує перші 3 рядки: застереження саме цієї вправи важливіше за спільне правило.
    fold([L.caution, esc(g.caution), GUIDE_STOP]),
  ].join("\n");
}

export const guideKeyboard = (): InlineKeyboard => new InlineKeyboard().text(BTN.backToSet, GUIDE_CLOSE_CB);
