// scripts/ops/guide-texts.sql: прод оновлюється точковими UPDATE, а не сидом (сид створює програму людям без активної).
import { beforeEach, expect, it } from "vitest";
import sql from "../scripts/ops/guide-texts.sql?raw";
import { seedStatements } from "../scripts/seed-core";
import { env, resetDb } from "./helpers";

const statements = sql.split(/\r?\n/).filter((l) => l.trim() !== "" && !l.startsWith("--"));
const table = async () => (await env.DB.prepare("SELECT * FROM exercises ORDER BY id").all()).results;

beforeEach(resetDb);

it("після старих назв і підказок таблиця дорівнює каталогу; повторний прогін нічого не міняє", async () => {
  await env.DB.batch(seedStatements(1).map((s) => env.DB.prepare(s)));
  const want = await table();
  await env.DB.prepare(`UPDATE exercises SET cues_uk = 'а' || char(10) || 'б' || char(10) || 'в' WHERE slug IN ('barbell-squat', 'goblet-squat')`).run();
  await env.DB.prepare("UPDATE exercises SET name_uk = 'Ягодичний місток' WHERE slug = 'glute-bridge'").run();
  for (let i = 0; i < 2; i++) {
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
    expect(await table()).toEqual(want);
  }
});
