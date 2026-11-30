# OMP 19.2.1 → 19.3.0

Релиз 0.42.0. Сводка собрана из принятого каталога базы, каталога кандидата и снимков трёх платформ новой версии; исторические переводы сохранены и не перечисляются.

## Новые настройки на русском (18)

| настройка | путь | sourceHash | платформы |
| --- | --- | --- | --- |
| Codex: спасение сбросов перед истечением срока | `codexResets.expirySalvage` | `1aae74f9a7db163379468d229ef4d4e50d274c3e64f0d3ed933c731836aee591` | win32, linux, darwin |
| Передача \(Handoff\): тайм-аут | `compaction.handoffTimeoutSeconds` | `09b3146e86898290319c490bdbd8fe50f54eba1fdd35551914f3876b1076e348` | win32, linux, darwin |
| Активность инструментов | `display.toolActivity` | `e123ae03c106b30133c3849c3b00e3b433d93b7d385cbd9e25fbd27b27290451` | win32, linux, darwin |
| Тайм-аут find | `find.timeoutMs` | `49f57e06921bea462aa602ac39e4e3a180bb0b0592fd543e89ba5cf8170748af` | win32, linux, darwin |
| Обнаружение дочернего репозитория | `git.childRepoDiscovery` | `05e5e326ad6c2db0cada72632191a728b4a442c0cd616c7c07cc4103c7c4a347` | win32, linux, darwin |
| GitLab CLI | `gitlab.enabled` | `bc50b302347ca9443a2045e5e20cd25d3c85a4bf61ce8227ffe1d2a709b460b1` | win32, linux, darwin |
| Маршрутизация вопросов по изображениям | `images.questionRouting` | `d2a6d7c92c0e3bc357b0bd48d7ba3e48edcc31d23bd597149f19a6520c880f68` | win32, linux, darwin |
| Облачное озвучивание речи | `speech.cloud` | `3e78c9168e077168f21ccc2b57c0a4642f6db49973f68171acd6733cb7c4f230` | win32, linux, darwin |
| Уведомление об ограничении набора моделей | `startup.modelScopeNotice` | `a377bf475d3affe9acf4ff28c0146aa28bfa0facd3a6ddba1d5604dfbf30f8a0` | win32, linux, darwin |
| Уровень обслуживания — Devin | `tier.devin` | `6ae41f2b62d704bd0c98e0101e3111b3290eae94f3388ea6f53be7a59935d00c` | win32, linux, darwin |
| Копирование при выделении в полноэкранном режиме | `tui.copyOnSelect` | `e2cd3537a5a62aa544668e602999c0703fa007ca0e6c63a34365a6a3988f8d09` | win32, linux, darwin |
| Вывод стенограммы при выходе из полноэкранного режима | `tui.exitTranscript` | `bc40c0a57d064e059a5c431262429731541505f29011174d5eec1e014f44653f` | win32, linux, darwin |
| Мышь в полноэкранном режиме | `tui.fullscreenMouse` | `8962a2ce191a2fba7dcad32ae5b0d99c1555cbcec2e5fbbff8a44fb9d51aa1ff` | win32, linux, darwin |
| Экран | `tui.screen` | `db3a7b51718a2f0e209158dad049795c359cb3df40a0158c80f96ac6b935e15c` | win32, linux, darwin |
| Полоса прокрутки в полноэкранном режиме | `tui.scrollbar` | `f694fc490ec1e500f7c88cca93df8ce919e18da417826c83cc56b5767bfa729f` | win32, linux, darwin |
| Адреса ссылок | `tui.showLinkUrl` | `5972bbde589ac604c0f4e0d4af4959bdf569bf69b1218281af3953262dc5fe46` | win32, linux, darwin |
| Строки прокрутки колёсиком в полноэкранном режиме | `tui.wheelLines` | `d3e0e1bf1e88ade4045456435827c99038a318ae0109b6bc120fd8cbc58ca1d9` | win32, linux, darwin |
| Тайм-аут ожидания при отсутствии активности | `wait.idleTimeout` | `11ff18e68918be6b3e31db4609af1d3eb7ebaa703eab0b0c0448cea0694452f7` | win32, linux, darwin |

## Обновлены переводы изменившихся настроек (21)

| настройка | путь | новый sourceHash | платформы |
| --- | --- | --- | --- |
| Пробуждать режим печати по результатам заданий | `async.printWake` | `037ae6d818fd753565da67161557ff02b39d86a62bd90425291a05a0ae4eded6` | win32, linux, darwin |
| Провайдеры с возобновлённой работой | `auth.unpausedProviders` | `d8ad9c9ad9fda9974082b72c098c1c11af756b849f12b6db08f26d0815874605` | win32, linux, darwin |
| Автозагрузка direnv | `bash.direnv` | `d64f55238973bbb24a69edf3870af530bae5ddcb4e36e01aed377eda4d2a5a7f` | win32, linux, darwin |
| Тайм-аут загрузки direnv \(мс\) | `bash.direnvLoadTimeoutMs` | `a534a74bbe0ca1b7f1fcfd51a7964eee1e300ea5883e74435e05ad6b657e6287` | win32, linux, darwin |
| Защита Git | `bash.gitGuard` | `cffd9bcdc8db1143ecef7786d1e280dcaad15864b36978b62554cf2cbc81d68a` | win32, linux, darwin |
| Порог уплотнения | `compaction.thresholdPercent` | `ac34bbd1540a8d2e55026fc02ace0d3eb157b9fd6e00d81f93ff83e9b9a901fc` | win32, linux, darwin |
| Уведомление о завершении | `completion.notify` | `ddc2fdcad9b217fa5212ec9de179214118c54cb2109a53bbfcb9ee5cfb5a3650` | win32, linux, darwin |
| Голос в реальном времени | `live.voice` | `c32fac05d55da0425867b51c6254395a18bf27de09c27c5e5dcd42b781c623a5` | win32, linux, darwin |
| Режим LLM Mnemopi | `mnemopi.llmMode` | `a7881b58ad11ab1c69d44f1a977ded32413d3d4e85cc1e4313987664d2380e52` | win32, linux, darwin |
| Защита от циклов вызовов инструментов | `model.toolCallLoopGuard.enabled` | `adccb1ad999cea8d03702593aaf8470575e3eb2dba7bb4b288868ffabc74bff6` | win32, linux, darwin |
| Порог циклов вызовов инструментов | `model.toolCallLoopGuard.threshold` | `ac3d7b6d614a77922cb7b8c2cf7d1bc989f822ead89afb0d8df2df1eecc274cb` | win32, linux, darwin |
| Провайдер загрузки | `providers.fetch` | `ba93d86e172e3d9f8bd8114e32b243331e766841e247fc59bec342aae0ac016b` | win32, linux, darwin |
| Цепочки отката при повторных попытках | `retry.fallbackChains` | `a48eb3ad91361ca48fa5713e6d3d2a4e0b1db8da4cba04cab9a633ba4122a00a` | win32, linux, darwin |
| Компоновка кадра Snapcompact | `snapcompact.shape` | `080c83c41200084bc5f7a34dfdb199598473f9748ed06db46995877482f7037b` | win32, linux, darwin |
| Разделитель строки состояния | `statusLine.separator` | `ba8013fdd1b9a0a15326a6a1ca4fd4cd8c07196e20a109a7795174884f9b86a6` | win32, linux, darwin |
| Обмен сообщениями агентов между экземплярами | `task.crossInstance` | `bd639d164f1393f1a29ac9bcaef37b453c21fbe08e13dc555b9d756c229d564f` | win32, linux, darwin |
| Максимальная рекурсия задач | `task.maxRecursionDepth` | `3607a96f079b4fbea9f358888f5eefe43c18faf68b766df3a9035e8174e6e3fe` | win32, linux, darwin |
| Безопасная для IME компоновка промпта | `tui.imeSafeCursor` | `02b697d04dc866e24c594814d7d204a74c4b409ec9179dbebcf97ea077dec1f9` | win32, linux, darwin |
| Фокус по щелчку мыши | `tui.mouse` | `a68899903591913b965c855d9cf236a36810dfd952378254e965e2f1468575f8` | win32, linux, darwin |
| Спиннер в заголовке терминала | `tui.titleSpinner` | `f55f47a85e46f39b5907600126c0751711352391eb386d9e032373c5cb08e735` | win32, linux, darwin |
| Клонировать рабочую копию в рабочие деревья | `worktree.clone` | `f98f43c7bc4298cbd18bfa0d5e07dd8ab38a04f6d0e273c02b51c8b4495c2519` | win32, linux, darwin |

## Больше не доступны в OMP 19.3.0 (6)

| настройка в OMP | путь | платформы старого хоста |
| --- | --- | --- |
| Claude User Commands | `commands.enableClaudeUser` | win32, linux, darwin |
| OpenCode User Commands | `commands.enableOpencodeUser` | win32, linux, darwin |
| Hide Tool Activity | `display.hideToolActivity` | win32, linux, darwin |
| Antigravity Endpoint Mode | `providers.antigravityEndpoint` | win32, linux, darwin |
| Experimental Speculative Execution | `tools.speculativeExecution.enabled` | win32, linux, darwin |
| Speculative Execution Concurrency | `tools.speculativeExecution.maxInFlight` | win32, linux, darwin |

## Покрытие каталога

| OMP | платформа | настройки |
| --- | --- | --- |
| 19.2.0 | win32 | 486/486 |
| 19.2.0 | linux | 486/486 |
| 19.2.0 | darwin | 486/486 |
| 19.2.1 | win32 | 487/487 |
| 19.2.1 | linux | 487/487 |
| 19.2.1 | darwin | 487/487 |
| 19.3.0 | win32 | 499/499 |
| 19.3.0 | linux | 499/499 |
| 19.3.0 | darwin | 499/499 |
