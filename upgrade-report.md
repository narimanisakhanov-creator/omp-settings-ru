# OMP 19.4.9 → 19.4.10

Релиз 0.53.0. Сводка основана на каталогах базы и кандидата и снимках трёх платформ новой версии. Исторические переводы сохранены, но не перечислены.

## Новые настройки на русском (6)

| настройка | путь | sourceHash | платформы |
| --- | --- | --- | --- |
| Браузер для Browser Relay | `browser.relayBrowser` | `128bfe553ed3da59945905b681316620257daa953d5a085f3efea213222b875f` | win32, linux, darwin |
| Порядок методов компактизации в простое | `compaction.idleMethodOrder` | `345ef6bd866acb62399bfee6f899a1f362537275c4d074ef1d1fbbb1b4f9a3f2` | win32, linux, darwin |
| Целевой бюджет токенов Spotlight | `compaction.spotlightTargetTokens` | `592cd77db5b393647f3984a716ff546e7199fcb484b8966bfb31d4db5175cd1b` | win32, linux, darwin |
| Время ожидания предсказания | `composer.predictionTimeoutMs` | `b7aea98e22712cef6bff1c32d647e5c370ccb38aec8012d951485851f331b5c4` | win32, linux, darwin |
| Фоновое профилирование CPU | `dev.perfSampling` | `ee00cf2d5f3ef8a6205349218ac2f8e1df3662abd64adaf5677080784ce9dda7` | win32, linux, darwin |
| Максимум простаивающих субагентов | `task.maxIdleAgents` | `88f1fa4a0291b6e5305c35ca81b5ecd94dde264c6c977c027eaacdff12c45a9d` | win32, linux, darwin |

## Обновлены переводы изменившихся настроек (5)

| настройка | путь | новый sourceHash | платформы |
| --- | --- | --- | --- |
| Пробуждать сессию в режиме печати при получении результатов заданий | `async.printWake` | `05a2e7484159165c608f8da93e12788b222452346c9b22be66536a513a82f15f` | win32, linux, darwin |
| Уплотнение в простое | `compaction.idleEnabled` | `8639f670977281dbbf6c46848abf96ab3bf2ea7716a955f075079ad5fb31148b` | win32, linux, darwin |
| Порядок методов уплотнения | `compaction.methodOrder` | `ac389e8c2f3d75fbbc5271672eac16cde63d7bcffe952a94dd00bb3297a6a58a` | win32, linux, darwin |
| TTL простоя агента | `task.agentIdleTtlMs` | `6690050cd035cf538ea9a847e7fb670ed81061bd5c93c2429c35558249a30ac4` | win32, linux, darwin |
| Пакетные вызовы task | `task.batch` | `693443730497c7da73ae55b0397dd3e4cf4533aefa6dd0c1c324da28b2e90564` | win32, linux, darwin |

## Больше не доступны в OMP 19.4.10 (4)

| настройка в OMP | путь | платформы старого хоста |
| --- | --- | --- |
| Async Execution | `async.enabled` | win32, linux, darwin |
| Bash Auto-Background | `bash.autoBackground.enabled` | win32, linux, darwin |
| Reap Background Processes | `bash.reapBackground` | win32, linux, darwin |
| Eval Auto-Background | `eval.autoBackground.enabled` | win32, linux, darwin |

## Покрытие каталога

| OMP | платформа | настройки |
| --- | --- | --- |
| 19.4.8 | win32 | 521/521 |
| 19.4.8 | linux | 521/521 |
| 19.4.8 | darwin | 521/521 |
| 19.4.9 | win32 | 522/522 |
| 19.4.9 | linux | 522/522 |
| 19.4.9 | darwin | 522/522 |
| 19.4.10 | win32 | 524/524 |
| 19.4.10 | linux | 524/524 |
| 19.4.10 | darwin | 524/524 |
