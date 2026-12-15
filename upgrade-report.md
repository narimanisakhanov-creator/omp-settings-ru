# OMP 19.6.1 → 19.7.0

Релиз 0.59.0. Сводка основана на каталогах базы и кандидата и снимках трёх платформ новой версии. Исторические переводы сохранены, но не перечислены.

## Новые настройки на русском (10)

| настройка | путь | sourceHash | платформы |
| --- | --- | --- | --- |
| Панель ввода | `composer.bar` | `63869a8ca4e910784a35deed20ef17dc74a85f7cf8578f8ddfa8c7dd5163455f` | win32, linux, darwin |
| Курсор агента на рабочем столе | `computer.agentCursor` | `31eaaf2930ad78107876e477a7781c56879123e81665d64c9cd00be184297d77` | win32, linux, darwin |
| Применять изменения инструментов сразу | `context.applyToolChangesImmediately` | `c3a945ddd33026840adebdbc910b3a0ce6b5faec3f69afb9adf4ce997692485f` | win32, linux, darwin |
| Шаг удаления изображений | `images.evictionStep` | `0c8668b0cc6771e87f50a401dc3efed26901a7f296532e1b12a7c2d48655425d` | win32, linux, darwin |
| Автоматическая регулировка усиления при звонках | `live.autoGain` | `39f666a14cd35adb36f2aba83a4aaf90ddc87ec1cc809db740f0ef6aa049d996` | win32, linux, darwin |
| Подавление эха во время звонка | `live.echoCancellation` | `52c0fb83f079037eb6aca52fac63435b524e9be695870e74f6482f2bd28c5a6b` | win32, linux, darwin |
| Микрофон для голосовых сеансов | `live.inputDevice` | `f0b5e37ce6a8b1397ce92668534f4510a68773a362389c4432eb58dea9635cbe` | win32, linux, darwin |
| Шумоподавление во время звонков | `live.noiseSuppression` | `010bfcedad1f2c5851e8ab04c368d7962194f53222a9726c6b3c21e3175ae89a` | win32, linux, darwin |
| Динамик для голосовых сессий | `live.outputDevice` | `501974f48f353e3508bcf8a8a5b7937b942a50559b30846207fecf2f4f9bda19` | win32, linux, darwin |
| Потоковая передача аргументов вызовов инструментов Gemini | `providers.geminiStreamToolArguments` | `ba0a91ecb56bc8f004c09268b00d3fe7248153855467184b9a275db31b23a77e` | win32, linux, darwin |

## Обновлены переводы изменившихся настроек (1)

| настройка | путь | новый sourceHash | платформы |
| --- | --- | --- | --- |
| Голос для сессий в реальном времени | `live.voice` | `73207991396cc4a53225c6abe13160e872bc803e6ea44c6d386d6cc5e5770101` | win32, linux, darwin |

## Больше не доступны в OMP 19.7.0 (1)

| настройка в OMP | путь | платформы старого хоста |
| --- | --- | --- |
| Append-Only Context | `provider.appendOnlyContext` | win32, linux, darwin |

## Покрытие каталога

| OMP | платформа | настройки |
| --- | --- | --- |
| 19.6.0 | win32 | 526/526 |
| 19.6.0 | linux | 526/526 |
| 19.6.0 | darwin | 526/526 |
| 19.6.1 | win32 | 525/525 |
| 19.6.1 | linux | 525/525 |
| 19.6.1 | darwin | 525/525 |
| 19.7.0 | win32 | 534/534 |
| 19.7.0 | linux | 534/534 |
| 19.7.0 | darwin | 534/534 |
