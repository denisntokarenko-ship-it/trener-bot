| id | файл | що ламає | очікування | результат | |
|---|---|---|---|---|---|
| R1 | `src/rest/timer-do.ts` | без delete попереднього повідомлення | killed | KILLED (16.6 с) | ✅ |
| R2 | `src/rest/timer-do.ts` | видалити не той id: щойно надісланий екран замість попереднього | killed | KILLED (16.8 с) | ✅ |
| R3 | `src/rest/timer-do.ts` | видалення до відправки: збій send лишає людину без кнопок | killed | KILLED (16.8 с) | ✅ |
| R4 | `src/rest/timer-do.ts` | помилка delete не ковтається | killed | KILLED (16.6 с) | ✅ |
| R5 | `src/rest/timer-do.ts` | видаляє, навіть коли людина натиснула кнопку під час відправки | killed | KILLED (16.9 с) | ✅ |
| R6 | `src/rest/timer-do.ts` | id нового екрана не запамʼятовано: друге нагадування видаляє не перше | killed | KILLED (16.6 с) | ✅ |
| R7 | `src/rest/timer-do.ts` | нагадування без клавіатури вправи | killed | KILLED (16.5 с) | ✅ |
| R8 | `src/rest/timer-do.ts` | екран замість підказки «введи вагу»: видаляє повідомлення, яке чекає текст | killed | KILLED (16.7 с) | ✅ |
| R9 | `src/bot/workout-flow.ts` | нагадування скидає вибір людини (повтори, вага, заміна) | killed | KILLED (16.8 с) | ✅ |
| R10 | `src/bot/workout-flow.ts` | вибір з іншого підходу переноситься (запізніле натискання паралельно з ✅) | killed | KILLED (17.0 с) | ✅ |
| R11 | `src/bot/workout-flow.ts` | /trening під час відпочинку: таймер не знає про новий екран і видаляє старий | killed | KILLED (17.0 с) | ✅ |
| R12 | `src/bot/workout-flow.ts` | натискання на щойно видаленому екрані → «Щось пішло не так» | killed | KILLED (17.2 с) | ✅ |
| R13 | `src/rest/timer-do.ts` | cancel лишає повідомлення з кнопками: відправка, що вже йде, видалила б його після дії людини | killed | KILLED (18.6 с) | ✅ |
| R14 | `src/bot/workout-flow.ts` | В1: видалений екран ковтається мовчки, нового немає | killed | KILLED (18.1 с) | ✅ |
| R15 | `src/bot/workout-flow.ts` | В1: новий екран не відстежено — таймер видаляє вже видалений | killed | KILLED (18.2 с) | ✅ |
| R16 | `src/bot/workout-flow.ts` | В1: вибір на новому екрані не доходить до нагадування | killed | KILLED (17.6 с) | ✅ |
| R17 | `src/rest/timer-do.ts` | В2: зайве нагадування лишається з кнопками | killed | KILLED (18.1 с) | ✅ |
| R18 | `src/rest/timer-do.ts` | В2: кнопки прибрано в того екрана, яким людина вже користується | killed | KILLED (17.8 с) | ✅ |
| R19 | `src/bot/workout-flow.ts` | В3: вага для вже записаного підходу приймається | killed | KILLED (17.0 с) | ✅ |
| R20 | `src/bot/workout-flow.ts` | Д3 (мутант X4 рецензента): розгорнута техніка не переходить у нагадування | killed | KILLED (17.8 с) | ✅ |
| R21 | `src/bot/workout-flow.ts` | В3: поточний екран після застарілої ваги не відстежено | killed | KILLED (17.0 с) | ✅ |

Підсумок: 21/21 як очікувалось. Логи: `C:\Users\USERPC~1\AppData\Local\Temp\mutate-v5mlre6k`
WRONG-KILL — тести впали, але у виводі немає `match` (впало не те). TIMEOUT вбитим не рахується.
