# OMP 19.4.1 → 19.4.2

Релиз 0.45.0. Сводка основана на каталогах базы и кандидата и снимках трёх платформ новой версии. Исторические переводы сохранены, но не перечислены.

## Новые настройки на русском (4 настройки, 5 вариантов)

| настройка | путь | sourceHash | платформы |
| --- | --- | --- | --- |
| Сохранять исходный размер изображений | `images.noAutoResize` | `0c2c30ae637ffe80b1a0f4e64e048f9a5000ec93fd7930b03718d54f12e566b3` | win32, linux, darwin |
| Подтверждение выхода | `input.confirmExit` | `2a66b878eacc6f0b948e14fee3bc5ea6776c713a152e20b1c294b45da50ff68e` | darwin |
| Подтверждение выхода | `input.confirmExit` | `f3638f0fa8904672fc62652245c228297bca67c889ba9b83eab821b2a64d570e` | win32, linux |
| Тайм-аут ожидания судьи в режиме Escalate | `prewalk.escalateTimeoutMs` | `1183ef074fe89fd073e4aede47a6c6c86a090de331e2e71bf90e60f4045f1c0b` | win32, linux, darwin |
| Веб-поиск OpenAI в реальном времени | `providers.openaiExternalWebAccess` | `41596ee8aeb4fa67bd6c7f07987535a7a277beb1ad88f5ec37d768894b06967c` | win32, linux, darwin |

## Обновлены переводы изменившихся настроек (2)

| настройка | путь | новый sourceHash | платформы |
| --- | --- | --- | --- |
| Напоминание о вызове инструмента \(защита от циклов\) | `model.loopGuard.toolCallReminder` | `5257b0e22a680fb255abb8bdad24ee2ed3d67da9db5bac213248a8206cfe80da` | win32, linux, darwin |
| Скрывать секреты | `secrets.enabled` | `9158ddbd1966c79de124a1bcd8a2ac26b0af52625a8602dacd4f36ecc71b06a5` | win32, linux, darwin |

## Больше не доступны в OMP 19.4.2 (1)

| настройка в OMP | путь | платформы старого хоста |
| --- | --- | --- |
| Auto-Resize Images | `images.autoResize` | win32, linux, darwin |

## Покрытие каталога

| OMP | платформа | настройки |
| --- | --- | --- |
| 19.4.0 | win32 | 502/502 |
| 19.4.0 | linux | 502/502 |
| 19.4.0 | darwin | 502/502 |
| 19.4.1 | win32 | 504/504 |
| 19.4.1 | linux | 504/504 |
| 19.4.1 | darwin | 504/504 |
| 19.4.2 | win32 | 507/507 |
| 19.4.2 | linux | 507/507 |
| 19.4.2 | darwin | 507/507 |
