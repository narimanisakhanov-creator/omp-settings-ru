# Безопасность

## Сообщить об уязвимости

[Откройте приватный отчёт на GitHub](https://github.com/narimanisakhanov-creator/omp-settings-ru/security/advisories/new). Укажите версии плагина и OMP, ОС, минимальные шаги и возможные последствия. Замените ключи и личные данные вымышленными примерами. Не прикладывайте профиль, конфигурацию целиком или содержимое сессий.

Если форма недоступна, не публикуйте детали уязвимости в Issues или Discussions.

English: [Report vulnerabilities privately](https://github.com/narimanisakhanov-creator/omp-settings-ru/security/advisories/new). Do not post sensitive details publicly.

Обычные ошибки перевода или поведения — в [Issues](https://github.com/narimanisakhanov-creator/omp-settings-ru/issues), вопросы — в [Discussions](https://github.com/narimanisakhanov-creator/omp-settings-ru/discussions). Перед публикацией проверьте снимки и вывод команд на наличие ключей и личных путей.

## Граница runtime

Плагин меняет только отображаемый текст `/settings` в памяти. Он не меняет значения и обработчики, не обращается к сети, не отправляет телеметрию и не читает ключи или содержимое сессий.

Это относится к коду перевода, а не ко всему процессу. OMP может обращаться к сети и сохранять настройки, которые вы меняете в панели. Менеджер плагинов и инструменты сопровождения используют сеть.

## Версия и пределы проверки

- Сверьте версию OMP с [таблицей совместимости](README.md#поддерживаемые-версии-omp). [Проверки выпуска](CONTRIBUTING.md#матрица-и-peer-диапазон) относятся к конкретному коммиту. [Снимки панели](docs/screenshots.md) показывают указанную при съёмке сборку.
- В [выпуске](https://github.com/narimanisakhanov-creator/omp-settings-ru/releases) используйте фиксированный тег. Для скачанного архива сравните SHA-256 с записью в `SHA256SUMS` того же выпуска. Совпадение подтверждает целостность относительно списка, но не заменяет независимую подпись автора.
- Проверка состава пакета и поиск известных шаблонов секретов не выявляют все возможные утечки. Автообновление OMP не повторяет проверки выпуска проекта.

[README на русском](README.md) · [English README](README.en.md) · [Сайт](https://narimanisakhanov-creator.github.io/omp-settings-ru/)
