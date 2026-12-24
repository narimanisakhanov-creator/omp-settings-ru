[![HOL Guard](https://img.shields.io/endpoint?url=https%3A%2F%2Fhol.org%2Fapi%2Fregistry%2Fbadges%2Fplugin%3Fslug%3Dnarimanisakhanov-creator%252Fomp-settings-ru%26metric%3Drelease)](https://hol.org/registry/plugins/narimanisakhanov-creator%2Fomp-settings-ru?utm_source=hol_marketplace&utm_medium=plugins_badge&utm_campaign=plugins&utm_content=narimanisakhanov-creator%2Fomp-settings-ru&ref=plugin-author-6fdb66d7)

<p align="center"><a href="https://narimanisakhanov-creator.github.io/omp-settings-ru/"><img src="https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/main/assets/logo.svg" alt="" width="94"></a></p>
<h1 align="center">omp-settings-ru</h1>
<p align="center">Ищи настройки Oh My Pi по-русски и читай описания прямо в <code>/settings</code>.</p>
<p align="center">
<a href="https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest"><img src="https://img.shields.io/github/v/release/narimanisakhanov-creator/omp-settings-ru?label=release&color=bd3a80" alt="Release"></a>
<a href="https://github.com/narimanisakhanov-creator/omp-settings-ru/actions/workflows/check.yml"><img src="https://github.com/narimanisakhanov-creator/omp-settings-ru/actions/workflows/check.yml/badge.svg?branch=main" alt="CI"></a>
<!-- omp-badges:start -->
<img src="https://img.shields.io/badge/OMP-19.8.12--19.8.14-8a2be2" alt="OMP 19.8.12, 19.8.13, 19.8.14">
<!-- omp-badges:end -->
<!-- omp-coverage:start -->
<img src="https://img.shields.io/badge/перевод-548%2F548_(100%25)-brightgreen" alt="Покрытие каталога 548/548">
<!-- omp-coverage:end -->
</p>
<p align="center"><a href="#установка"><b>Установить</b></a> · <a href="https://narimanisakhanov-creator.github.io/omp-settings-ru/#demo">Сравнить переводы</a> · <a href="#поддерживаемые-версии-omp">Версии</a> · <a href="https://github.com/narimanisakhanov-creator/omp-settings-ru/blob/main/docs/faq.md">FAQ</a> · <a href="README.en.md">English</a></p>

![Переход с английского на русский в штатной панели Oh My Pi](https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/db7fa93810aad795f87c6773b9201a20e5c2764d/showcase/demo.gif)

**Что меняется в `/settings`?** Названия, описания, предупреждения и подписи статических вариантов будут на русском. Вкладки, группы и подсказки навигации останутся на английском. Значения, команды и идентификаторы моделей не меняются.

Сверь `omp --version` с [последним выпуском](https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest). [Таблица проверок](#поддерживаемые-версии-omp) относится к исходникам и может опережать Marketplace.

## Если плагин уже установлен

Не ставь вторую копию и не запускай `uninstall`: удаление стирает данные плагина.

- Актуальный каталог Marketplace (`releases/latest/download/marketplace.json`) — [обнови плагин](#обновление).
- Каталог из ветки `marketplace` — [сначала замени только каталог](https://github.com/narimanisakhanov-creator/omp-settings-ru/blob/main/docs/faq.md#я-добавлял-старый-каталог-из-ветки-marketplace).
- npm — [перенеси установку с сохранением настроек](CONTRIBUTING.md#переход-на-marketplace).

## Установка

Для [Oh My Pi](https://github.com/can1357/oh-my-pi) через Marketplace. Выполни в терминале:

```sh
omp plugin marketplace add https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest/download/marketplace.json
omp plugin install omp-settings-ru@omp-settings-ru
```

Начни новую сессию OMP и открой `/settings`. Введи **скорость**: «Скорость генерации» показывает число токенов в секунду, а не ускоряет модель. Уточни запрос до «скорость генерации», чтобы отделить её от темпа озвучивания.

## Как свериться с оригиналом

Выйди из панели. В основной строке OMP введи `/settings-language en` и снова открой `/settings`. Команда `/settings-language ru` вернёт перевод, а `/settings-language` откроет выбор языка. Язык меняется только в текущей сессии. Новая сессия с плагином начинается на русском.

<details>
<summary>Посмотреть поиск, варианты значений и возврат на английский</summary>

![Поиск «скорость генерации»](https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/db7fa93810aad795f87c6773b9201a20e5c2764d/showcase/search.gif)

![Выбор символов и иконок заголовка](https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/db7fa93810aad795f87c6773b9201a20e5c2764d/showcase/options.gif)

![Возврат к английскому](https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/db7fa93810aad795f87c6773b9201a20e5c2764d/showcase/english.gif)

[Статичные снимки и условия записи](https://github.com/narimanisakhanov-creator/omp-settings-ru/blob/main/docs/screenshots.md)
</details>

**Это расширение, не форк и не патч OMP.** Обработчики настроек остаются штатными.

Перевод работает в памяти, без сетевых запросов. Если путь, исходный текст или платформа не совпали с каталогом, строка останется на английском. Marketplace закрепляет тег и полный SHA коммита. [Как это устроено](https://github.com/narimanisakhanov-creator/omp-settings-ru/blob/main/docs/architecture.md) · [Безопасность](SECURITY.md)

<!-- omp-supported:start -->
## Поддерживаемые версии OMP

Сколько настроек переведено полностью / сколько проверено в этой ветке:

| OMP | Windows | Linux | macOS |
| --- | ---: | ---: | ---: |
| 19.8.12 | 548/548 | 548/548 | 548/548 |
| 19.8.13 | 548/548 | 548/548 | 548/548 |
| 19.8.14 | 548/548 | 548/548 | 548/548 |

Для установленной версии сверяйтесь с [выпуском](https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest). Вне таблицы полное покрытие не гарантируется.
[Манифест](https://github.com/narimanisakhanov-creator/omp-settings-ru/blob/main/test/fixtures/host-snapshots/supported-hosts.json) · [Проверки CI](https://github.com/narimanisakhanov-creator/omp-settings-ru/blob/main/.github/workflows/check.yml) · [Как проверяется панель](CONTRIBUTING.md#матрица-и-peer-диапазон)
<!-- omp-supported:end -->

## Обновление

Эти команды — только для актуального каталога Marketplace. Для старого каталога или npm [сначала выбери способ переноса](#если-плагин-уже-установлен). После обновления начни новую сессию.

```sh
omp plugin marketplace update omp-settings-ru
omp plugin upgrade omp-settings-ru@omp-settings-ru
```

Если хочешь получать обновления при старте OMP, рекомендую `omp config set marketplace.autoUpdate auto`. **Это общая настройка для всех расширений Marketplace пользователя и активного проекта.** Плагин не включает её сам. Обновление зависит от свежести каталога и доступа к сети.

## Отключение и удаление

Чтобы сохранить состояние, используй `omp plugin disable omp-settings-ru@omp-settings-ru`. Вернуть плагин можно через `omp plugin enable omp-settings-ru@omp-settings-ru`.

Для полного удаления сначала верни английский через `/settings-language en`, затем выполни `omp plugin uninstall omp-settings-ru@omp-settings-ru`. Удалятся собственные настройки и функции плагина. После изменения состава плагинов начни новую сессию.

## Обратная связь

[Сообщить об ошибке](https://github.com/narimanisakhanov-creator/omp-settings-ru/issues/new/choose) · [Обсудить термин](https://github.com/narimanisakhanov-creator/omp-settings-ru/discussions) · [Предложить перевод](CONTRIBUTING.md) · [Глоссарий](https://github.com/narimanisakhanov-creator/omp-settings-ru/blob/main/docs/glossary.md) · [Изменения](CHANGELOG.md) · [MIT](LICENSE)
