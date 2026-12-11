# omp-settings-ru

Русская панель `/settings` для [Oh My Pi](https://github.com/can1357/oh-my-pi). Это marketplace-расширение, а не форк OMP или патч `omp.exe`.

<div align="center">

<img src="./banner.png" alt="omp-settings-ru — русская локализация /settings для Oh My Pi" width="100%">

<p>
  <a href="https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest"><img src="https://img.shields.io/github/v/release/narimanisakhanov-creator/omp-settings-ru?label=release&color=ff2a85" alt="Release"></a>
  <a href="https://github.com/narimanisakhanov-creator/omp-settings-ru/actions/workflows/check.yml?query=branch%3Amain"><img src="https://github.com/narimanisakhanov-creator/omp-settings-ru/actions/workflows/check.yml/badge.svg?branch=main" alt="проверка main"></a>
  <!-- omp-badges:start -->
<img src="https://img.shields.io/badge/OMP-19.4.10--19.5.0-8a2be2" alt="OMP 19.4.10, 19.4.11, 19.5.0">
<!-- omp-badges:end -->
</p>

  <!-- omp-coverage:start -->
<img src="https://img.shields.io/badge/перевод-526%2F526_(100%25)-brightgreen" alt="Покрытие каталога 526/526">
<!-- omp-coverage:end -->

<p>
  <a href="#%D1%83%D1%81%D1%82%D0%B0%D0%BD%D0%BE%D0%B2%D0%BA%D0%B0">Установка</a> ·
  <a href="#%D0%BF%D0%BE%D0%B4%D0%B4%D0%B5%D1%80%D0%B6%D0%B8%D0%B2%D0%B0%D0%B5%D0%BC%D1%8B%D0%B5-%D0%B2%D0%B5%D1%80%D1%81%D0%B8%D0%B8-omp">Совместимость</a> ·
  <a href="docs/screenshots.md">Скриншоты</a> ·
  <a href="CHANGELOG.md">Изменения</a> ·
  <a href="https://github.com/narimanisakhanov-creator/omp-settings-ru/issues">Сообщить об ошибке</a>
</p>

</div>

![OMP 18.13.3 / Windows — русская панель Settings](docs/screenshots/settings-ru.png)

[О снимке и его происхождении](docs/screenshots.md).

Плагин переводит названия, описания, предупреждения и статические подписи вариантов. Он не меняет значения, пути, идентификаторы моделей и обработчики. Вкладки, группы, динамические списки и остальная TUI остаются у хоста. Во время работы плагин не обращается к сети.

<details>
<summary>Поиск и английское сравнение</summary>

![Поиск «скорость» в русской панели](docs/screenshots/settings-ru-search.png)

![Та же панель на английском](docs/screenshots/settings-en.png)

</details>

## Установка

Установи плагин через marketplace OMP:

```text
omp plugin marketplace add https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest/download/marketplace.json
omp plugin install omp-settings-ru@omp-settings-ru
```

<details>
<summary>Технические детали сборки и безопасности</summary>

Не добавляй вторую копию через `-e`, `--plugin-dir` или расширения, прописанные в настройках.

Каталог закрепляет коммит выпуска полным `source.sha` и тегом `source.ref`; архив и `SHA256SUMS` находятся в том же выпуске. Отдельной ветки каталога нет. `private:true`, `omp.extensions` и `npm pack` относятся к упаковке и происхождению релиза, а не к установке. Запуск `-e` из рабочей копии нужен только для разработки.

</details>

> [!WARNING]
> Следующая команда — `omp config set marketplace.autoUpdate auto` — включает общий режим `marketplace.autoUpdate=auto` для **всех** marketplace-плагинов пользователя и активного проекта, а не только для перевода.

После установки начни новую сессию. Плагин не меняет конфигурацию сам.

### Переход со старого каталога

Старый URL каталога (`raw.githubusercontent.com/.../marketplace/...`) больше не обслуживается. Чтобы добавить новый URL, сначала удали старое имя каталога: повторное `marketplace add` того же имени будет отклонено. Состояние плагина сохранится:

```text
omp plugin marketplace remove omp-settings-ru
omp plugin marketplace add https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest/download/marketplace.json
omp plugin marketplace update omp-settings-ru
```

> [!WARNING]
> Не удаляй плагин ради перехода: `uninstall` стирает собственные настройки и функции плагина, а `remove` каталога их сохраняет.

Установка через npm из GitHub больше не поддерживается. Одноразовый переход с одной прежней пользовательской установки через npm без потери состояния описан в [CONTRIBUTING](CONTRIBUTING.md#переход-на-marketplace); обратный переход на npm не поддерживается.

## Язык и удаление

Команды вводятся из основного промпта, а не из поиска панели:

- `/settings-language ru` — русский;
- `/settings-language en` — исходный английский;
- `/settings-language` — выбор языка.

После переключения закрой и заново открой `/settings`. Язык относится к текущей сессии и не записывается в конфигурацию. Следующая основная сессия с плагином начинает с русского.

Для возврата в текущей сессии сначала выполни `/settings-language en`, затем удали плагин:

```text
omp plugin uninstall omp-settings-ru@omp-settings-ru
```

Новая сессия без плагина использует исходные тексты; если задавал явные каталоги расширений, убери и их.

`uninstall` удаляет собственные настройки и функции плагина. Чтобы отключить плагин без потери состояния, выполни `omp plugin disable omp-settings-ru@omp-settings-ru`; обратный переход на npm не поддерживается.

## Обновление

`notify` — штатный режим без установки; `off` — без проверки; `auto` — установка обновлений на старте, когда каталог устарел. **Это общая настройка OMP для всех marketplace-плагинов пользователя и активного проекта, а не только для перевода.**

По анализу исходного кода OMP 18.8.7 каталог обновляется после 24 часов, а хост подавляет ошибки обновлятора при запуске. Поэтому `auto` не проверяет обновления при каждом запуске и не гарантирует установку при сетевой ошибке. Плагин не меняет эту настройку.

```text
omp config get marketplace.autoUpdate
omp config set marketplace.autoUpdate auto
```

Для немедленной проверки выполни команды и начни новую сессию:

```text
omp plugin marketplace update omp-settings-ru
omp plugin upgrade omp-settings-ru@omp-settings-ru
```

`auto` не проходит собственный release gate проекта; [SECURITY](SECURITY.md) описывает границы.

<!-- omp-supported:start -->
## Поддерживаемые версии OMP

Цель — поддерживать три последние стабильные npm-версии OMP. Новые версии проходят проверки и добавляются последовательно; таблица показывает только измеренную поддержку.

| OMP | Windows | Linux | macOS |
| --- | ---: | ---: | ---: |
| 19.4.10 | 524/524 | 524/524 | 524/524 |
| 19.4.11 | 525/525 | 525/525 | 525/525 |
| 19.5.0 | 526/526 | 526/526 | 526/526 |

В ячейках — измеренное покрытие для каждой пары «версия × платформа» (`bun scripts/check-coverage.ts <версия> <платформа>`). Разные числа отражают разные измерения, а не округление.
Таблица относится к текущей копии репозитория. Совместимость опубликованного пакета определяется тегом его выпуска.
Источники: [манифест поддержанных хостов](test/fixtures/host-snapshots/supported-hosts.json) и CI для точного коммита [check.yml](.github/workflows/check.yml). Для платформ вне CI-раннера покрытие проверяется статически по исходникам пакета, без запуска нативной панели TUI.

Для версий OMP вне таблицы полная совместимость не гарантируется, даже если некоторые строки совпадают. Неизвестный путь или изменившийся источник остаётся английским. Уровни доказательств описаны в [CONTRIBUTING](CONTRIBUTING.md#матрица-и-peer-диапазон).
<!-- omp-supported:end -->

## Подробнее

[FAQ](docs/faq.md) · [Глоссарий](docs/glossary.md) · [Архитектура](docs/architecture.md) · [Сопровождение](CONTRIBUTING.md) · [Изменения](CHANGELOG.md) · [Безопасность](SECURITY.md).

[Лицензия MIT](LICENSE) · [Нормы поведения](CODE_OF_CONDUCT.md).
