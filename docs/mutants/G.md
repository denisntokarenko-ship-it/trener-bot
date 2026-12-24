| id | файл | що ламає | очікування | результат | |
|---|---|---|---|---|---|
| G1 | `src/domain/exercise-guide.ts` | немає розбору для вправи каталогу | killed | KILLED (10.3 с) | ✅ |
| G2 | `src/domain/exercise-guide.ts` | порожнє поле | killed | KILLED (12.1 с) | ✅ |
| G3 | `src/domain/exercise-guide.ts` | перевірки не бачать поля harder | killed | KILLED (8.4 с) | ✅ |
| G4 | `src/domain/exercise-guide.ts` | назва порівняння розійшлася з каталогом | killed | KILLED (6.7 с) | ✅ |
| G5 | `src/domain/exercise-guide.ts` | названо вправу, якої немає | killed | KILLED (7.4 с) | ✅ |
| G6 | `src/domain/exercise-guide.ts` | речення з іншої вправи | killed | KILLED (7.0 с) | ✅ |
| G7 | `src/domain/exercise-guide.ts` | чужий апостроф | killed | KILLED (7.1 с) | ✅ |
| G8 | `src/domain/guide-role.ts` | день активного тренування ігнорується | killed | KILLED (7.2 с) | ✅ |
| G9 | `src/domain/guide-role.ts` | номер вправи з нуля | killed | KILLED (7.5 с) | ✅ |
| G10 | `src/domain/guide-role.ts` | перша вправа дня не названа першою | killed | KILLED (7.1 с) | ✅ |
| G11 | `src/domain/guide-role.ts` | «єдина» за двох вправ на групу | killed | KILLED (7.1 с) | ✅ |
| G12 | `src/domain/guide-role.ts` | допоміжну названо великою | killed | KILLED (6.7 с) | ✅ |
| G13 | `src/domain/guide-role.ts` | одиниці сторони загублено | killed | KILLED (6.9 с) | ✅ |
| G14 | `src/domain/guide-role.ts` | пояснення цілі не залежить від виду вправи | killed | KILLED (6.5 с) | ✅ |
| G15 | `src/domain/guide-role.ts` | заміну не названо | killed | KILLED (7.8 с) | ✅ |
| G16 | `src/domain/guide-role.ts` | назва дня без межі | killed | KILLED (7.6 с) | ✅ |
| G17 | `src/bot/guide-view.ts` | екран довший за межу | killed | KILLED (8.5 с) | ✅ |
| G18 | `src/bot/guide-view.ts` | поле harder не показано | killed | KILLED (13.0 с) | ✅ |
| G19 | `src/bot/guide-view.ts` | цитати не згорнуті: екран на кілька прокруток | killed | KILLED (10.8 с) | ✅ |
| G20 | `src/bot/guide-view.ts` | рядок без екранування | killed | KILLED (7.4 с) | ✅ |
| G21 | `test/helpers.ts` | перевірка HTML не бачить вкладеної цитати | killed | KILLED (7.1 с) | ✅ |
| G22 | `src/bot/texts.ts` | екран вправи став довшим | killed | KILLED (7.0 с) | ✅ |
| G23 | `src/bot/why-flow.ts` | розбір чіпає екран вправи | killed | KILLED (6.9 с) | ✅ |
| G24 | `src/bot/why-flow.ts` | поверх розбору ще й тост | killed | KILLED (8.4 с) | ✅ |
| G25 | `src/domain/exercise-guide.ts` | одна вправа не відкривається | killed | KILLED (7.8 с) | ✅ |
| G26 | `src/bot/why-flow.ts` | заміна не шукається | killed | KILLED (8.1 с) | ✅ |
| G27 | `src/bot/why-flow.ts` | чужа ціль у рядку «Для тебе» | killed | KILLED (8.1 с) | ✅ |
| G28 | `src/bot/why-flow.ts` | збій плану забирає весь розбір | killed | KILLED (8.0 с) | ✅ |
| G29 | `src/bot/why-flow.ts` | «Назад» не прибирає розбір | killed | KILLED (8.0 с) | ✅ |
| G30 | `src/bot/why-flow.ts` | повторне «Назад» падає | killed | KILLED (6.9 с) | ✅ |
| G31 | `src/bot/why-flow.ts` | «Назад» пішло в потік тренування | killed | KILLED (7.4 с) | ✅ |

Підсумок: 31/31 як очікувалось (G12 — після додаткового тесту, окремим прогоном). Логи: `C:\Users\USERPC~1\AppData\Local\Temp\mutate-cbzyje1y`
WRONG-KILL — тести впали, але у виводі немає `match` (впало не те). TIMEOUT вбитим не рахується.
