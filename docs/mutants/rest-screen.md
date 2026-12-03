| id | файл | що ламає | очікування | результат | |
|---|---|---|---|---|---|
| R1 | `src/rest/timer-do.ts` | без delete попереднього повідомлення | killed | KILLED (15.6 с) | ✅ |
| R2 | `src/rest/timer-do.ts` | видалити не той id: щойно надісланий екран замість попереднього | killed | KILLED (15.7 с) | ✅ |
| R3 | `src/rest/timer-do.ts` | видалення до відправки: збій send лишає людину без кнопок | killed | KILLED (15.5 с) | ✅ |
| R4 | `src/rest/timer-do.ts` | помилка delete не ковтається | killed | KILLED (15.4 с) | ✅ |
| R5 | `src/rest/timer-do.ts` | видаляє, навіть коли людина натиснула кнопку під час відправки | killed | KILLED (15.7 с) | ✅ |
| R6 | `src/rest/timer-do.ts` | id нового екрана не запамʼятовано: друге нагадування видаляє не перше | killed | KILLED (15.3 с) | ✅ |
| R7 | `src/rest/timer-do.ts` | нагадування без клавіатури вправи | killed | KILLED (15.5 с) | ✅ |
| R8 | `src/rest/timer-do.ts` | екран замість підказки «введи вагу»: видаляє повідомлення, яке чекає текст | killed | KILLED (15.5 с) | ✅ |
| R9 | `src/bot/workout-flow.ts` | нагадування скидає вибір людини (повтори, вага, заміна) | killed | KILLED (16.0 с) | ✅ |
| R10 | `src/bot/workout-flow.ts` | вибір з іншого підходу переноситься: еквівалентний, бо arm після ✅ скидає view | survived | SURVIVED (15.6 с) | ✅ |
| R11 | `src/bot/workout-flow.ts` | /trening під час відпочинку: таймер не знає про новий екран і видаляє старий | killed | KILLED (15.6 с) | ✅ |
| R12 | `src/bot/workout-flow.ts` | натискання на щойно видаленому екрані → «Щось пішло не так» | killed | KILLED (15.7 с) | ✅ |
| R13 | `src/rest/timer-do.ts` | cancel лишає повідомлення з кнопками: відправка, що вже йде, видалила б його після дії людини | killed | KILLED (15.5 с) | ✅ |

Підсумок: 13/13 як очікувалось. Логи: `C:\Users\USERPC~1\AppData\Local\Temp\mutate-44dzi7y0`
WRONG-KILL — тести впали, але у виводі немає `match` (впало не те). TIMEOUT вбитим не рахується.
