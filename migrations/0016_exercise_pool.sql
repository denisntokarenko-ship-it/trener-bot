-- Фаза 7, завдання 7.1 (docs/spec/phase-7-catalog.md): пул вправ і каталог 31–56. Вправи 31–56 мають pattern NULL — getPlanCatalog їх не бачить,
-- тож план анкети не змінюється. Саме міграцією, а не сидом: сид створює програму людям без активної. Джерело рядків — scripts/seed-core.ts.
-- Вставки лише там, де каталог уже є: у порожню БД міграції не кладуть даних, інакше відновлення з дампу (міграції → імпорт) неможливе.
ALTER TABLE exercises ADD pool text CONSTRAINT exercises_pool CHECK (pool IS NULL OR pool IN ('squat','hinge','hpush','vpush','hpull','vpull','core','delt','legacc','arms'));
--> statement-breakpoint
UPDATE exercises SET pool = pattern WHERE pool IS NULL;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 31, 'barbell-front-squat', 'Фронтальні присідання', 'barbell', 5, 20, 'legs', 'Лікті високо, гриф на плечах, пальці лиш притримують
Корпус вертикальний, коліна за носками
Вставай, тиснучи всією стопою', 'https://www.youtube.com/watch?v=7pyxT5hqmQY', NULL, 'compound', 'gym', 2, 'knee,back,wrist,shoulder', 0, 'squat' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 32, 'bulgarian-split-squat', 'Болгарські присідання', 'dumbbell', 2, 2, 'legs', 'Лава стійка, спирайся на передню стопу
Опускайся прямо вниз, коліно за носком
Задню ногу не штовхай, вставай передньою', 'https://www.youtube.com/watch?v=hiLF_pF3EJM', NULL, 'accessory', 'gym', 2, 'knee', 1, 'squat' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 33, 'dumbbell-step-up', 'Підйоми на лаву', 'dumbbell', 2, 2, 'legs', 'Лава стійка, стопа на ній повністю
Штовхайся опорною ногою, не другою
Спускайся повільно, не падай униз', 'https://www.youtube.com/watch?v=sImm3v9-GDE', NULL, 'accessory', 'gym', 1, 'knee', 1, 'squat' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 34, 'dumbbell-sumo-squat', 'Присідання сумо', 'dumbbell', 2, 2, 'legs', 'Спина рівна, гантель тримай двома руками
Коліна в бік носків, не всередину
Сідай прямо між пʼятами, не нахиляйся', NULL, NULL, 'compound', 'both', 1, 'knee', 0, 'squat' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 35, 'barbell-hip-thrust', 'Підйом таза зі штангою', 'barbell', 5, 20, 'legs', 'Лава нерухома, гриф із накладкою
Не прогинай поперек угорі, підверни таз
Гомілки вертикальні, стискай сідниці', 'https://www.youtube.com/watch?v=WmtjP97PxgA', NULL, 'compound', 'gym', 2, 'back', 0, 'hinge' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 36, 'single-leg-glute-bridge', 'Місток на одній нозі', 'bodyweight', 0, 0, 'legs', 'Поперек не прогинай, живіт напружений
Тисни пʼятою, таз рівний
Опускайся повільно, без поштовху', 'https://www.youtube.com/watch?v=fUOB9VcyvYo', NULL, 'accessory', 'both', 1, '', 1, 'hinge' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 37, 'close-grip-bench-press', 'Жим вузьким хватом', 'barbell', 5, 20, 'chest', 'Хват на ширині плечей, запʼястя прямі
Лікті вздовж корпуса, гриф до низу грудей
Тисни без ривка від грудей', NULL, NULL, 'compound', 'gym', 2, 'shoulder,wrist', 0, 'hpush' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 38, 'decline-push-up', 'Віджимання, ноги на лаві', 'bodyweight', 0, 0, 'chest', 'Лава стійка, тіло рівне, прес напружений
Лікті під кутом близько 45°
Груди донизу, таз не піднімай', 'https://www.youtube.com/watch?v=gvCUCnIBkF8', NULL, 'accessory', 'gym', 2, 'wrist,shoulder', 0, 'hpush' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 39, 'dumbbell-floor-press', 'Жим гантелей з підлоги', 'dumbbell', 2, 2, 'chest', 'Лягай із гантелями біля грудей, без ривка
Торкайся підлоги тихо задньою частиною руки
Тисни вгору, гантелі не стукай', 'https://www.youtube.com/watch?v=riT31sLb8HU', NULL, 'compound', 'both', 1, 'shoulder', 0, 'hpush' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 40, 'chest-supported-row', 'Тяга гантелей на лаві', 'dumbbell', 2, 2, 'back', 'Груди притиснуті до лави весь підхід
Тягни лікті назад, зводь лопатки
Опускай гантелі повільно й повністю', 'https://www.youtube.com/watch?v=2R9azRGslnM', NULL, 'compound', 'gym', 1, '', 0, 'hpull' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 41, 'wide-grip-cable-row', 'Тяга блока, широкий хват', 'cable', 5, 5, 'back', 'Корпус рівний, не розгойдуйся
Тягни до верху живота, лікті вбік
Повертай вагу повільно', 'https://www.youtube.com/watch?v=jmcr5PmSXnw', NULL, 'compound', 'gym', 1, 'shoulder', 0, 'hpull' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 42, 'single-arm-cable-row', 'Тяга блока однією рукою', 'cable', 5, 5, 'back', 'Перевір карабін, коліна злегка зігнуті
Корпус не крути, веди лікоть назад
Відпускай вагу повільно', 'https://www.youtube.com/watch?v=CneYkLqb_JY', NULL, 'accessory', 'gym', 1, 'back', 1, 'hpull' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 43, 'two-dumbbell-row', 'Тяга двох гантелей', 'dumbbell', 2, 2, 'back', 'Спина рівна весь підхід, коліна зігнуті
Тягни лікті вздовж боків до пояса
Корпус нерухомий, опускай повільно', 'https://www.youtube.com/watch?v=Tm58w9JAv4A', NULL, 'compound', 'both', 1, 'back', 0, 'hpull' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 44, 'close-grip-pulldown', 'Верхній блок вузько', 'cable', 5, 5, 'back', 'Не відхиляйся назад, стегна під валиками
Тягни до верху грудей, лікті вниз
Повертай руківʼя повільно', 'https://www.youtube.com/watch?v=raO-DmVGjyk', NULL, 'compound', 'gym', 1, '', 0, 'vpull' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 45, 'single-arm-pulldown', 'Верхній блок, одна рука', 'cable', 5, 5, 'back', 'Сиди стійко, перевір карабін
Спершу опусти плече, тоді лікоть
Підіймай руку повільно', 'https://www.youtube.com/watch?v=PvD4rAkGi9o', NULL, 'compound', 'gym', 1, 'shoulder', 1, 'vpull' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 46, 'straight-arm-pulldown', 'Тяга прямими руками', 'cable', 5, 5, 'back', 'Бери легку вагу, живіт напружений
Лікті майже прямі, веди руки до стегон
Повертай повільно, не вище лоба', 'https://www.youtube.com/watch?v=4aFiNTYirL0', NULL, 'accessory', 'gym', 1, 'shoulder', 0, 'vpull' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 47, 'chin-up', 'Зворотні підтягування', 'bodyweight', 0, 0, 'back', 'Виси з активними плечима, без ривків
Тягнись грудьми до перекладини
Опускайся повільно майже до прямих рук', NULL, NULL, 'compound', 'gym', 2, 'shoulder,wrist', 0, 'vpull' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 48, 'arnold-press', 'Жим Арнольда', 'dumbbell', 2, 2, 'shoulders', 'Сиди рівно, поперек не прогинай
Крути долоні плавно під час жиму
Опускай тим самим шляхом, без кидка', 'https://www.youtube.com/watch?v=eFRUKB0pGKk', NULL, 'compound', 'gym', 2, 'shoulder', 0, 'vpush' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 49, 'single-arm-press', 'Жим однією рукою стоячи', 'dumbbell', 2, 2, 'shoulders', 'Прес і сідниці напружені, без нахилу
Тисни вгору біля вуха
Опускай гантель під контролем', 'https://www.youtube.com/watch?v=KUCdzpQyyqg', NULL, 'compound', 'both', 1, 'shoulder,back', 1, 'vpush' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 50, 'lying-leg-raise', 'Підйом ніг лежачи', 'bodyweight', 0, 0, 'core', 'Поперек притиснутий весь рух
Опускай ноги лише до відриву попереку
Без маху, повільно вниз', 'https://www.youtube.com/watch?v=fybBaPbateY', NULL, 'accessory', 'both', 1, 'back', 0, 'core' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 51, 'cable-woodchop', 'Дроворуб на блоці', 'cable', 5, 5, 'core', 'Легка вага, крутися грудьми, не попереком
Ноги стійко, стопа біля блока повертається
Назад повільно, не давай смикнути', 'https://www.youtube.com/watch?v=vI-oFsfZi0M', NULL, 'accessory', 'gym', 1, 'back', 1, 'core' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 52, 'toes-to-bar', 'Ноги до перекладини', 'bodyweight', 0, 0, 'core', 'Без махів, лопатки опущені
Підверни таз, тоді веди ноги
Опускайся повільно, не падай', NULL, NULL, 'accessory', 'gym', 3, 'shoulder,back', 0, 'core' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 53, 'dumbbell-calf-raise', 'Підйоми на носки', 'dumbbell', 2, 2, 'legs', 'Тримайся за опору, стій стійко
Опускай пʼяти повільно, без пружини
Вгорі затримайся на мить', 'https://www.youtube.com/watch?v=bgQltA1x7cY', NULL, 'accessory', 'both', 1, '', 0, 'legacc' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 54, 'dumbbell-curl', 'Біцепс з гантелями', 'dumbbell', 2, 2, 'shoulders', 'Корпус не гойдай, лікті біля боків
Згинай без ривка, долоні вперед
Опускай повільно, не кидай', 'https://www.youtube.com/watch?v=1TtyZ-WK_lQ', NULL, 'accessory', 'both', 1, 'wrist', 0, 'arms' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 55, 'triceps-pushdown', 'Трицепс на блоці', 'cable', 5, 5, 'shoulders', 'Лікті біля ребер, не рухай плечі
Тисни вниз до прямих рук, без ривка
Повертай вагу повільно', 'https://www.youtube.com/watch?v=XxvpqEyVRhs', NULL, 'accessory', 'gym', 1, '', 0, 'arms' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercises (id, slug, name_uk, equipment, weight_step_kg, min_weight_kg, muscle_group, cues_uk, video_url, pattern, kind, place, min_level, stress, unilateral, pool) SELECT 56, 'overhead-triceps', 'Трицепс з-за голови', 'dumbbell', 2, 2, 'shoulders', 'Перевір замки гантелі, бери легку вагу
Лікті вгору, поперек не прогинай
Опускай за голову повільно', 'https://www.youtube.com/watch?v=vUAxjyq0U4E', NULL, 'accessory', 'both', 1, 'shoulder,wrist', 0, 'arms' WHERE EXISTS (SELECT 1 FROM exercises WHERE id = 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'barbell-front-squat' AND s.slug = 'barbell-squat' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'barbell-front-squat' AND s.slug = 'leg-press' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'barbell-front-squat' AND s.slug = 'goblet-squat' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'bulgarian-split-squat' AND s.slug = 'dumbbell-lunge' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'bulgarian-split-squat' AND s.slug = 'dumbbell-step-up' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'bulgarian-split-squat' AND s.slug = 'goblet-squat' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-step-up' AND s.slug = 'dumbbell-lunge' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-step-up' AND s.slug = 'bulgarian-split-squat' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-step-up' AND s.slug = 'goblet-squat' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-sumo-squat' AND s.slug = 'goblet-squat' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-sumo-squat' AND s.slug = 'leg-press' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'barbell-hip-thrust' AND s.slug = 'glute-bridge' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'barbell-hip-thrust' AND s.slug = 'barbell-romanian-deadlift' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'single-leg-glute-bridge' AND s.slug = 'glute-bridge' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'single-leg-glute-bridge' AND s.slug = 'dumbbell-romanian-deadlift' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'close-grip-bench-press' AND s.slug = 'barbell-bench-press' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'close-grip-bench-press' AND s.slug = 'dumbbell-bench-press' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'decline-push-up' AND s.slug = 'push-up' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'decline-push-up' AND s.slug = 'dips' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-floor-press' AND s.slug = 'dumbbell-bench-press' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-floor-press' AND s.slug = 'push-up' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'chest-supported-row' AND s.slug = 'dumbbell-row' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'chest-supported-row' AND s.slug = 'seated-cable-row' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'wide-grip-cable-row' AND s.slug = 'seated-cable-row' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'wide-grip-cable-row' AND s.slug = 'chest-supported-row' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'single-arm-cable-row' AND s.slug = 'dumbbell-row' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'single-arm-cable-row' AND s.slug = 'seated-cable-row' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'two-dumbbell-row' AND s.slug = 'dumbbell-row' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'two-dumbbell-row' AND s.slug = 'barbell-row' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'close-grip-pulldown' AND s.slug = 'lat-pulldown' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'close-grip-pulldown' AND s.slug = 'chin-up' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'single-arm-pulldown' AND s.slug = 'lat-pulldown' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'single-arm-pulldown' AND s.slug = 'close-grip-pulldown' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'straight-arm-pulldown' AND s.slug = 'lat-pulldown' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'straight-arm-pulldown' AND s.slug = 'close-grip-pulldown' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'chin-up' AND s.slug = 'pull-up' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'chin-up' AND s.slug = 'close-grip-pulldown' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'arnold-press' AND s.slug = 'seated-dumbbell-press' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'arnold-press' AND s.slug = 'dumbbell-overhead-press' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'single-arm-press' AND s.slug = 'dumbbell-overhead-press' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'single-arm-press' AND s.slug = 'seated-dumbbell-press' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'lying-leg-raise' AND s.slug = 'dead-bug' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'lying-leg-raise' AND s.slug = 'hanging-knee-raise' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'cable-woodchop' AND s.slug = 'cable-crunch' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'cable-woodchop' AND s.slug = 'dead-bug' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'toes-to-bar' AND s.slug = 'hanging-leg-raise' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'toes-to-bar' AND s.slug = 'hanging-knee-raise' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-calf-raise' AND s.slug = 'leg-curl' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-calf-raise' AND s.slug = 'leg-extension' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-curl' AND s.slug = 'triceps-pushdown' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'dumbbell-curl' AND s.slug = 'overhead-triceps' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'triceps-pushdown' AND s.slug = 'overhead-triceps' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'triceps-pushdown' AND s.slug = 'dumbbell-curl' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'overhead-triceps' AND s.slug = 'triceps-pushdown' ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO exercise_substitutes (exercise_id, substitute_id) SELECT e.id, s.id FROM exercises e, exercises s WHERE e.slug = 'overhead-triceps' AND s.slug = 'dumbbell-curl' ON CONFLICT DO NOTHING;
