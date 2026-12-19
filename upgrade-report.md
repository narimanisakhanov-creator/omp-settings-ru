# OMP 19.8.2 → 19.8.3

Релиз 0.64.0. Сводка основана на каталогах базы и кандидата и снимках трёх платформ новой версии. Исторические переводы сохранены, но не перечислены.

## Новые настройки на русском (1)

| настройка | путь | sourceHash | платформы |
| --- | --- | --- | --- |
| Дельта-туннель | `providers.deltaTunnel` | `7129ba0a9e42b83b8134d42c869bf84487b3f3880e4c0552e58dcd326b3cb57e` | win32, linux, darwin |

## Обновлены переводы изменившихся настроек (3)

| настройка | путь | новый sourceHash | платформы |
| --- | --- | --- | --- |
| Порядок методов компактизации в простое | `compaction.idleMethodOrder` | `7d7841cfc21bc011bd25f1272e1a36f81bc22f56c67b8167cf5c489b043b3ba2` | win32, linux, darwin |
| Прогрев кэша | `providers.cacheWarming` | `15aa32bb9953f55b67655fcc6e1898965da97ffa8f367eb121fc3ff6a419f0af` | win32, linux, darwin |
| Эксперимент Spotlight | `spotlight.experiment.enabled` | `890f0f58fed3e5c3e5e99aa31b785b6b35aaea078c4aaa4c29d37604e93ef0fd` | win32, linux, darwin |

## Больше не доступны в OMP 19.8.3 (1)

| настройка в OMP | путь | платформы старого хоста |
| --- | --- | --- |
| Stencil Delta Tunnel | `providers.stencilDeltaTunnel` | win32, linux, darwin |

## Покрытие каталога

| OMP | платформа | настройки |
| --- | --- | --- |
| 19.8.1 | win32 | 536/536 |
| 19.8.1 | linux | 536/536 |
| 19.8.1 | darwin | 536/536 |
| 19.8.2 | win32 | 540/540 |
| 19.8.2 | linux | 540/540 |
| 19.8.2 | darwin | 540/540 |
| 19.8.3 | win32 | 540/540 |
| 19.8.3 | linux | 540/540 |
| 19.8.3 | darwin | 540/540 |
