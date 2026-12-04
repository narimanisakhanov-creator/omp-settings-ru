# OMP 19.4.2 → 19.4.3

Релиз 0.46.0. Сводка основана на каталогах базы и кандидата и снимках трёх платформ новой версии. Исторические переводы сохранены, но не перечислены.

## Новые настройки на русском (11 настроек, 12 вариантов)

| настройка | путь | sourceHash | платформы |
| --- | --- | --- | --- |
| Подтверждение очистки ввода | `input.confirmClear` | `183cc6e3b722ebd7a36fe95c5304177e55ec07d582387e635d40d82f8f5e31fa` | darwin |
| Подтверждение очистки | `input.confirmClear` | `6df514d815df3f5c4435d53c4823f9c7e97397e5ae63cc7afe3623d21417db96` | win32, linux |
| Подтверждение остановки хода | `input.confirmInterrupt` | `81c82226af1c81999cc86069ace66e1f9c29a03001472df994d139ddf781c018` | win32, linux, darwin |
| Предотвращение сна во время звонка | `live.sleepPrevention` | `992d9ccb08c6227a4a966cef9573bc48cfd4f3e0321ee4af87b82c2cd5f13c78` | win32, linux, darwin |
| Исполняемые файлы LSP из каталогов проекта | `lsp.localBinaries` | `1edb601063e0efac04d024248f3e57b4944b8cab8483b9362cde50b287d3bf73` | win32, linux, darwin |
| Конфигурация LSP проекта | `lsp.projectConfig` | `96ff586a0799c0dc85ae3cbbc78875f71e10a9e56fe40e5c5be1d379f6d31d1a` | win32, linux, darwin |
| Диагностика рабочей области | `lsp.workspaceDiagnostics` | `f89cf686731a417c6a566433bced96da92027ff3e1782218adfa2800033ccf92` | win32, linux, darwin |
| Поддержание кэша Anthropic | `providers.anthropic.cacheKeepalive` | `e0f977a07d65aa7a5fa3402ffb88dc6f1dbb3d9bc12c9d2c403c8d95d4160e82` | win32, linux, darwin |
| Обмен сообщениями субагентов | `task.peerMessaging` | `aa8d0ef5151c8947741570e13abb193915ccac4ceb8bb721a9f8b25e3ea6c24c` | win32, linux, darwin |
| Заметки о ходе работы вместо сводок | `thinkingProgressUpdates` | `3f49238a9f90800fcda22e144a777f6127d6eb7001bbab296501479efc79ed1f` | win32, linux, darwin |
| Клавиши ответа на запрос подтверждения | `tools.approvalKeys` | `489dd7dc6ba1d8f5da9160f0101e15820b16c3affc0fe07c384bf52f17e26562` | win32, linux, darwin |
| Префикс заголовка терминала | `tui.titlePrefix` | `a93ab0fba30190334e6408ffcca8a275ca6574dcf3f6c82655ea09f5389587aa` | win32, linux, darwin |

## Покрытие каталога

| OMP | платформа | настройки |
| --- | --- | --- |
| 19.4.1 | win32 | 504/504 |
| 19.4.1 | linux | 504/504 |
| 19.4.1 | darwin | 504/504 |
| 19.4.2 | win32 | 507/507 |
| 19.4.2 | linux | 507/507 |
| 19.4.2 | darwin | 507/507 |
| 19.4.3 | win32 | 518/518 |
| 19.4.3 | linux | 518/518 |
| 19.4.3 | darwin | 518/518 |
