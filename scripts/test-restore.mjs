#!/usr/bin/env node
// Репетиція відновлення (R-2 В1) на локальній D1 справжнім wrangler: міграції → дані (сид, тренування, підходи, вага,
// заявка нагадування) → scripts/backup-prod.sh (wrangler підмінено: --remote → --local) → рецепт RUNBOOK
// «Відкат пізніше ніж за 7 днів»: міграції в чисту БД → scripts/import-data.mjs <дамп даних> → лічильники всіх таблиць = джерело.
// Два дампи: знятий ПІСЛЯ міграції 0016 і знятий ДО неї (без pool і вправ 31–56). Другий відновлюють у схему свого часу
// (міграції без 0016), а потім звичайна `migrations apply` накочує 0016 на вже наповнений каталог — вправи й заміни
// дорівнюють джерелу після 0016, повторний запуск нічого не робить.
// Файл імпорту без PRAGMA defer_foreign_keys, тож локальна D1 перевіряє FK так само суворо, як remote (перенос 2026-11-22:
// сирий дамп remote D1 відкидає — дочірні таблиці в ньому раніше батьківських).
// Запуск: node scripts/test-restore.mjs (у npm run test:scripts). Нічого не пише в remote D1.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { seedSql } from './seed-core.ts';

const repo = resolve(import.meta.dirname, '..');
const wranglerJs = join(repo, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const tmp = mkdtempSync(join(tmpdir(), 'restore-test-'));
const DB = 'trener-preview';
/** Шлях для bash і wrangler-конфігу: прямі слеші й на Windows. */
const fwd = (p) => p.split(String.fromCharCode(92)).join('/');

const MIGRATIONS = join(repo, 'migrations');
/** Міграції, якими був проєкт до 7.1 (без 0016 і пізніших). */
const BEFORE_0016 = join(tmp, 'migrations-before-0016');
mkdirSync(BEFORE_0016);
for (const f of readdirSync(MIGRATIONS)) {
  if (/^\d{4}_.*\.sql$/.test(f) && f < '0016') copyFileSync(join(MIGRATIONS, f), join(BEFORE_0016, f));
}

/** Конфіг проєкту: яка локальна D1 і з якої теки її міграції (зміна теки = «перейшли на новіший код»). */
function configure(dir, migrations) {
  const config = { name: 'restore-test', compatibility_date: '2026-10-19', d1_databases: [{ binding: 'DB', database_name: DB, database_id: '00000000-0000-0000-0000-000000000000', migrations_dir: fwd(migrations) }] };
  writeFileSync(join(dir, 'wrangler.json'), JSON.stringify(config));
}
/** Окремий «проєкт» зі своєю локальною D1 (.wrangler/state поруч із конфігом). */
function project(name, migrations = MIGRATIONS) {
  const dir = join(tmp, name);
  mkdirSync(dir);
  configure(dir, migrations);
  return dir;
}
function wrangler(dir, args) {
  const r = spawnSync(process.execPath, [wranglerJs, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } });
  if (r.status !== 0) throw new Error(`wrangler ${args.join(' ')} → ${r.status}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}
const sql = (dir, command) => wrangler(dir, ['d1', 'execute', DB, '--local', '--command', command]);
function counts(dir) {
  const tables = JSON.parse(wrangler(dir, ['d1', 'execute', DB, '--local', '--json', '--command', "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name"]))[0].results.map((r) => r.name);
  const q = 'SELECT ' + tables.map((t) => `(SELECT count(*) FROM "${t}") AS "${t}"`).join(', ');
  return JSON.parse(wrangler(dir, ['d1', 'execute', DB, '--local', '--json', '--command', q]))[0].results[0];
}

function counts1(dir, command) {
  return JSON.parse(wrangler(dir, ['d1', 'execute', DB, '--local', '--json', '--command', command]))[0].results;
}
/** Каталог і заміни так, як їх бачить бот: для звірки відновлення з джерелом. */
const catalog = (dir) => [
  counts1(dir, 'SELECT * FROM exercises ORDER BY id'),
  counts1(dir, 'SELECT exercise_id, substitute_id FROM exercise_substitutes ORDER BY exercise_id, substitute_id'),
];

/** Дані «як на проді»: FK у різні боки (exercise_substitutes → exercises, workout_sets → workouts → program_days). */
function fill(dir, { before0016 }) {
  wrangler(dir, ['d1', 'migrations', 'apply', DB, '--local']);
  sql(dir, "INSERT INTO users (id, first_name, created_at) VALUES (369, 'Власник', 0)");
  writeFileSync(join(tmp, 'seed.sql'), seedSql(0));
  wrangler(dir, ['d1', 'execute', DB, '--local', '--file', join(tmp, 'seed.sql')]);
  // Стан прода до 0016: вправ 31–56, стовпця pool і всього, що додали пізніші міграції, ще немає.
  if (before0016) {
    sql(dir, 'DELETE FROM exercise_substitutes WHERE exercise_id > 30 OR substitute_id > 30; DELETE FROM exercises WHERE id > 30; ALTER TABLE exercises DROP COLUMN pool; DROP TABLE workout_slots; DROP TABLE pain_events; DROP TABLE novelty_offers; DROP TABLE challenges; ALTER TABLE users DROP COLUMN novelty; ALTER TABLE users DROP COLUMN novelty_offered_at;');
  }
  sql(dir, `INSERT INTO workouts (user_id, program_day_id, status, started_at, finished_at, effort)
  SELECT 369, id, 'done', 1000, 2000, 3 FROM program_days WHERE code = 'A' LIMIT 1;
INSERT INTO workout_sets (workout_id, program_exercise_id, exercise_id, set_no, weight_kg, reps, prescribed_weight_kg, prescribed_reps, skipped)
  SELECT w.id, pe.id, pe.exercise_id, n.n, 60, 8, 60, 8, 0 FROM workouts w JOIN program_exercises pe ON pe.program_day_id = w.program_day_id AND pe.position = (SELECT MIN(position) FROM program_exercises WHERE program_day_id = w.program_day_id)
  JOIN (SELECT 1 AS n UNION ALL SELECT 2) n;
INSERT INTO body_weights (user_id, local_date, weight_dg, updated_at) VALUES (369, '2026-11-20', 935, 1);
INSERT INTO reminders_sent (user_id, kind, local_date, sent_at, message_id) VALUES (369, 'weigh', '2026-11-21', 1, 42);
INSERT INTO chat_turns (user_id, role, text, created_at) VALUES (369, 'user', 'рядок 1;' || char(10) || 'рядок 2 ''в лапках''; "ще"', 1);`);
  if (!before0016) {
    sql(dir, 'INSERT INTO workout_slots (workout_id, program_exercise_id, position, exercise_id, sets, plan_sets) SELECT w.id, pe.id, pe.position, pe.exercise_id, pe.sets, pe.sets FROM workouts w JOIN program_exercises pe ON pe.program_day_id = w.program_day_id;');
    sql(dir, "INSERT INTO pain_events (user_id, workout_id, exercise_id, level, sets_done, created_at) SELECT w.user_id, w.id, s.exercise_id, 'mild', 1, 1500 FROM workouts w JOIN workout_sets s ON s.workout_id = w.id AND s.set_no = 1;");
  }
  const n = counts(dir);
  for (const t of [...(before0016 ? [] : ['workout_slots', 'pain_events']), 'users', 'exercises', 'exercise_substitutes', 'programs', 'workouts', 'workout_sets', 'body_weights', 'reminders_sent', 'chat_turns']) {
    if (!(n[t] > 0)) throw new Error(`фікстура: у джерелі ${t} = ${n[t]}`);
  }
  return n;
}

/** Бекап справжнім скриптом; wrangler — стаб, що переводить --remote/--env у --local цього проєкту. Повертає дамп даних. */
function backup(dir, name) {
  const stub = join(tmp, `${name}-npx.sh`);
  writeFileSync(stub, `#!/usr/bin/env bash
shift # "wrangler"
args=()
while [ $# -gt 0 ]; do
  case "$1" in --remote) args+=(--local) ;; --env) shift ;; *) args+=("$1") ;; esac
  shift
done
cd "${fwd(dir)}" && exec "${fwd(process.execPath)}" "${fwd(wranglerJs)}" "\${args[@]}"
`);
  chmodSync(stub, 0o755);
  const outDir = join(tmp, `${name}-backups`);
  const b = spawnSync('bash', [join(repo, 'scripts', 'backup-prod.sh'), 'preview'], { cwd: repo, encoding: 'utf8', env: { ...process.env, NPX: stub, BACKUP_DIR: outDir, CI: '1' } });
  if (b.status !== 0) throw new Error(`backup-prod.sh → ${b.status}\n${b.stdout}\n${b.stderr}`);
  const dataFile = readdirSync(outDir).find((f) => f.endsWith('-data.sql'));
  if (!dataFile) throw new Error('немає дампу даних');
  return join(outDir, dataFile);
}

const importData = (dataFile, dir) =>
  spawnSync(process.execPath, [join(repo, 'scripts', 'import-data.mjs'), dataFile, '--local', dir], { cwd: repo, encoding: 'utf8' });

/** Рецепт RUNBOOK: міграції в нову БД → крон нового Worker уже записав cron_state → import-data.mjs (звіряє й вміст). */
function restore(dataFile, name, migrations) {
  const dir = project(name, migrations);
  wrangler(dir, ['d1', 'migrations', 'apply', DB, '--local']);
  sql(dir, 'INSERT INTO cron_state (id, last_tick_at, last_ok_at) VALUES (1, 1, 1)');
  const imp = importData(dataFile, dir);
  if (imp.status !== 0) throw new Error(`import-data.mjs → ${imp.status}\n${imp.stdout}\n${imp.stderr.slice(-2000)}`);
  return dir;
}

let failed = 0;
function report(title, want, got) {
  const diff = Object.keys({ ...want, ...got }).filter((t) => want[t] !== got[t]);
  if (diff.length > 0) failed++;
  console.log(`${diff.length === 0 ? 'ok  ' : 'FAIL'} ${title}: ${Object.entries(want).map(([t, n]) => `${t}=${n}→${got[t]}`).join(' ')}`);
}

// 1. Дамп, знятий після 0016.
const src = project('src');
const before = fill(src, { before0016: false });
const dataFile = backup(src, 'src');
const dst = restore(dataFile, 'dst');
report('відновлення дампу даних у чисту БД', before, counts(dst));
// Охорона: у непорожню БД import-data.mjs не пише.
const again = importData(dataFile, dst);
if (again.status !== 1 || !again.stderr.includes('Ціль не порожня')) throw new Error(`повторний імпорт мав відмовити: ${again.status}\n${again.stderr.slice(-500)}`);

// 2. Дамп, знятий до 0016 (RUNBOOK): імпорт у схему свого часу, потім міграції нового коду накочують 0016.
const old = project('old');
const beforeOld = fill(old, { before0016: true });
const oldDst = restore(backup(old, 'old'), 'old-dst', BEFORE_0016);
report('відновлення дампу, знятого до 0016', beforeOld, counts(oldDst));
configure(oldDst, MIGRATIONS);
for (let run = 0; run < 2; run++) wrangler(oldDst, ['d1', 'migrations', 'apply', DB, '--local']);
// Знімків і позначок «болить» (0021) у старому дампі немає: таблицю знімків створює 0017, і заповнення в ній немає навмисно.
report('після міграцій 0016+ (двічі) — як джерело після 0016', { ...before, workout_slots: 0, pain_events: 0 }, counts(oldDst));
const same = JSON.stringify(catalog(oldDst)) === JSON.stringify(catalog(src));
if (!same) failed++;
console.log(`${same ? 'ok  ' : 'FAIL'} вправи й заміни після міграції 0016 побайтно ті самі, що в джерелі`);
process.exit(failed === 0 ? 0 : 1);
