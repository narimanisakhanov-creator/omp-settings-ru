# OMP 19.8.16 → 19.9.0

Релиз 0.77.0. Сводка основана на каталогах базы и кандидата и снимках трёх платформ новой версии. Исторические переводы сохранены, но не перечислены.

## Новые настройки на русском (4)

| настройка | путь | sourceHash | платформы |
| --- | --- | --- | --- |
| Адрес приёма сводки по замерам CPU | `dev.perfPush.endpoint` | `e4ee59e3bb6e04ec4b100deeb9f636f224e2e9b91989c85ba620522bc57bf026` | win32, linux, darwin |
| Токен для сводки по выборкам CPU | `dev.perfPush.token` | `cbb36ba401e72bfe95584652cff0cefee22846082abdcc25c8c86eaa08e41d98` | win32, linux, darwin |
| Переход к форме вопроса | `features.yieldToAsk` | `dd356efd13622a07e54d1430082cd9943d9179ac6e6af774cd478717325099bf` | win32, linux, darwin |
| Мультимедиа | `media.enabled` | `c9cbac00b978e68b26e3c7a0f65634c32e4e5ea789f63fde078ccce10e023d7f` | win32, linux, darwin |

## Обновлены переводы изменившихся настроек (2)

| настройка | путь | новый sourceHash | платформы |
| --- | --- | --- | --- |
| Предпочитать файл для больших вставок | `paste.autoFileThreshold` | `f95a5def7f766d6b345ae606b997d89dc7e9fb03268341b92f99e1b30acded8b` | win32, linux, darwin |
| Скорость локального TTS | `tts.localSpeed` | `a8dc052da88a932672d82fe8481ccb2fe3e454eca135351daeaa4739df5f5b09` | win32, linux, darwin |

## Больше не доступны в OMP 19.9.0 (2)

| настройка в OMP | путь | платформы старого хоста |
| --- | --- | --- |
| Generate Image | `generate_image.enabled` | win32, linux, darwin |
| Speech Generation | `speechgen.enabled` | win32, linux, darwin |

## Покрытие каталога

| OMP | платформа | настройки |
| --- | --- | --- |
| 19.8.15 | win32 | 549/549 |
| 19.8.15 | linux | 549/549 |
| 19.8.15 | darwin | 549/549 |
| 19.8.16 | win32 | 550/550 |
| 19.8.16 | linux | 550/550 |
| 19.8.16 | darwin | 550/550 |
| 19.9.0 | win32 | 552/552 |
| 19.9.0 | linux | 552/552 |
| 19.9.0 | darwin | 552/552 |
