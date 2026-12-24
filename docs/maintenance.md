# сопровождение: распространение, источники, автоматизация, выпуск

runbook для сопровождающего: эти действия могут скачивать, устанавливать и публиковать.
это не runtime плагина — код перевода работает офлайн на живых метаданных хоста.
границы runtime описаны в [SECURITY.md](../SECURITY.md); участие и проверки — в [CONTRIBUTING.md](../CONTRIBUTING.md); термины — в [glossary.md](glossary.md).

## распространение и auto

`private:true` остаётся: релиз публикуется как GitHub release с архивом и `SHA256SUMS`, публикации в npm registry нет. Каталог marketplace — ассет `marketplace.json` внутри выпуска. `main` — единственная постоянная ветвь; hosted maintenance создаёт только собственную временную `upgrade/omp-<version>` и PR. Runtime перевода сети не получает.

выпуск идёт в два шага. `.github/workflows/release.yml` принимает push тега `vX.Y.Z` и `workflow_dispatch` на tag ref: тег обязателен, annotated tag dereferences в commit, checkout идёт на этот точный SHA с `persist-credentials: false`, `package.json` этого commit обязан совпасть с версией тега. Read-only job без write token прогоняет `bun run check` на нативном хосте и складывает в один artifact архив, `SHA256SUMS`, `marketplace.json` из dereferenced commit (`bun scripts/marketplace-catalog.ts --build --version <version> --commit <sha> --output <file>`) и манифест ассетов. Отдельный privileged job на свежем runner исполняет только код принятого `main`: он проверяет originating run (репозиторий, `.github/workflows/release.yml`, событие, success, tag из `head_branch` и dereferenced SHA), неизменяемый artifact id и attempt, выведенный из самого имени artifact, хеши скачанных байтов и ancestry release commit к `main`, затем создаёт **draft** release. Draft не является `latest`, поэтому каталог нельзя увидеть в отрыве от остальных ассетов.

`.github/workflows/marketplace-index.yml` запускается после release и дожидается успешного exact-commit прогона `check` для merge/main SHA, который доказал принятие изменений; `check.yml` не запускается на тегах, поэтому tag check не является отдельным required gate. Read-only prepublish job работает без write-capable секрета: `prepublish-source` доказывает успешный release run на точном tag SHA, успех job `draft` текущего attempt и единственный artifact, после чего prepublish связывает `release.json` с репозиторием, тегом, версией, commit, run и attempt и пересчитывает hashes.

проверка каталога и канала:

```text
bun scripts/marketplace-catalog.ts --validate --tag v<version> --check-run <run-id> --catalog <downloaded marketplace.json>
bun scripts/marketplace-catalog.ts --served
bun scripts/marketplace-catalog.ts --wait-check-run --tag v<version> --timeout-ms 1800000
bun scripts/marketplace-catalog.ts --generate --tag v<version> --check-run <run-id> --output <catalog.json>
```

`--validate` сверяет каталог с живым выпуском, `--served` печатает identity обслуженного канала, `--wait-check-run` ждёт прогон, `--generate` собирает каталог из живого выпуска. Команда dereferences annotated tag, скачивает archive/`SHA256SUMS` и сверяет hashes; рукописный файл каталога так не публикуется.

prepublication proof без чтения draft API (read-only токен):

```text
bun scripts/release-actions.ts prepublish-source --tag v<version> --repository <owner/repo> --checkout .
gh run download <releaseRunId> --repo <owner/repo> --name <artifactName> --dir <download-dir>
bun scripts/release-actions.ts prepublish --tag v<version> --repository <owner/repo> --checkout . --assets <download-dir> --run-id <releaseRunId> --run-attempt <releaseRunAttempt> --artifact-name <artifactName> --output <absolute-dir> --timeout-ms 1800000
```

`prepublish-source` печатает JSON `{tag, releaseRunId, releaseRunAttempt, tagSha, artifactName, hostVersion}` и пишет те же значения в `GITHUB_OUTPUT`; `releaseRunAttempt` — attempt, вписанный в имя artifact (не обязательно текущий attempt run). `prepublish` требует, чтобы `--run-attempt` совпал с именем artifact, и без `--assets` из этого artifact публикация не продвигается.

переход уже установленных пользователей со старого каталога — `plugin marketplace remove <name>`, затем `add <новый URL>` и `plugin marketplace update <name>`: состояние (enabled, features, settings, install record) сохраняется. Повторный `add` того же имени отклоняется, а `uninstall` ради перехода стирает собственные settings/features и потому не годится.

`bun run smoke:distribution --catalog <verified-catalog.json>` ставит настоящий выпуск нативным marketplace-каналом, проверяет русскую панель и отказ по неверному SHA с сохранением установленной identity/state; legacy npm-копия создаётся только как предусловие отказа от коллизии и одностороннего перехода npm → marketplace с сохранением `null` и `[]` features, после чего прогоняет `off/notify/auto` на stale каталоге с двумя настоящими выпусками и вторым fixture-плагином. `bun run smoke:source` проверяет именно текущий checkout: собирает package allowlist в реальный локальный Git-репозиторий, ставит его нативным marketplace-каналом и сверяет content hash, затем открывает русскую панель. Оба — channel proof, отдельный от старого link-based `smoke:installed`; сетевые ошибки git-транспорта сообщаются как `network-transport-failed` с сохранённым backup, а не как дефект канала.

## обновление источников и rolling-окно

1. Зафиксируй точную стабильную upstream-версию и commit. `bun scripts/upgrade-host.ts <version> --dry-run` не меняет checkout; без `--dry-run` это ручной maintainer-инструмент. Hosted pipeline работает от принятого `main` и выбирает следующую отсутствующую версию из трёх последних stable npm-версий.
2. `versions` в `supported-hosts.json` — ровно активное окно (не более трёх версий, числовой порядок); `historical` — неизменяемый архив прежних rows и snapshots. История не входит в devDependencies, peer range или native CI jobs, но участвует в проверке marker/catalog identity. Не удаляй historical snapshots и не меняй их bytes, hashes или translation identities.
3. Поддержка догоняется последовательно: один upstream-кандидат за цикл, без перескока через отсутствующую версию и без публикации будущего окна в README. `completeSupport` добавляет кандидата, оставляет три последних active rows, переносит точный overflow в `historical` и удаляет только соответствующие exact aliases. `upgrade-host.ts` подготавливает pin/snapshots, но не выполняет ротацию.
4. просмотри пины разработки, lockfile, снимки в `test/fixtures/host-snapshots/` и `upgrade-report.md`. скрипт использует сеть; peer-диапазон и исторические алиасы автоматически не расширяет. снимки пишутся в канонический каталог `test/fixtures/host-snapshots/`; `baseline/` в checkout — локальная копия, которую Git игнорирует, и обновлять её вместо канонической нельзя.
5. экспортируй точную пару версии/платформы из матрицы. `--output` записывает снимок без полей происхождения, поэтому отдельно сохрани stdout экспорта:

```text
bun run source:export 18.8.4 win32
bun run source:export 18.8.4 win32 --output test/fixtures/host-snapshots/18.8.4-win32.json
```

6. сравни источник с предыдущим снимком до принятия экспорта: added/removed/changed требуют ручного ревью. перезапись снимка не должна скрывать изменение английского текста; `sha256` в `supported-hosts.json` обновляется тем же шагом.

7. повтори проверку для каждой active записи матрицы. `native-package-registry` означает реестр пакета на текущей ОС; `source-derived` — извлечённые платформенные ветки. оба статуса отличаются от установленной панели.

### экспорт матрицы из исходников

Перед переключением `process.platform` worker заранее загружает `@oh-my-pi/pi-utils`, разрешённые из каталога реестра и каталога worker. При экспорте Windows на другой ОС он также прогревает вложенные копии из собственного `node_modules`: модуль `env` вычисляет каталог проекта при инициализации и иначе может попытаться загрузить Windows native addon. Сохраняй статус `source-derived`; проверяй каждый экспорт версии/платформы полным сравнением с каноническим снимком, включая `sourceHash`. Это не доказательство работы установленной панели.

## автоматизация сопровождения

`.github/workflows/upstream-watch.yml` выполняет hosted pipeline: discover, prepare, translate, verify, publish-candidate и finalize. Prepare/verify работают на свежих secret-free runners; model secret доступен только translate, scoped maintenance PAT — только publish/finalize.

Prepare создаёт disposable worktree от точного accepted base, запускает trusted upgrade/export и сохраняет snapshots, bounded JSON manifest и hashes. Verify принимает только allowlisted data, создаёт candidate commit, ancestry-bound git bundle и patch. Publish повторно проверяет origin, run/attempt, schema, paths, hashes и ancestry перед созданием или возобновлением owned `upgrade/omp-<version>` PR.

Активное окно измеряется только по `versions` после ротации; historical snapshots остаются для identity, marker provenance и catalog delta, но не расширяют CI. Verify пишет управляемый README-блок только из измеренных active pairs, без live registry queue. Последовательная догонка описывает цель окна отдельно от уже доказанной поддержки.

Finalize ждёт exact-head checks полной active-матрицы, `shared` и `hygiene`, блокирует base drift, выполняет merge с match-head и создаёт `v<releaseVersion>` на проверенном merge SHA, который обязан быть предком текущего `main` (сдвиг `main` после merge не блокирует выпуск, расхождение — `release-tag-not-ancestor`). После merge требуется новый успешный push `check.yml` на exact merge SHA; check кандидата не заменяет merge proof. `check.yml` не имеет tag trigger, поэтому release/catalog не требуют отдельного tag check.

Компонентный `smoke:panel` выбирает реализацию по установленному пакету OMP: современное окно, если оно есть, иначе старый селектор, если есть он. Если оба отсутствуют или выбранная реализация не работает, smoke блокирует выпуск. E2E проверяет корневой dev-пин и отдельно закреплённые версии обеих панелей. Алиасы `omp-api-*` и `omp-tui-*` предназначены для smoke и не входят в ротацию `omp-host-*`; их наличие не расширяет окно поддержки плагина.

Installed smoke отдельно ждёт стартовую подсказку и обязательный маркер `no-model`, не заменяя offline-инвариант готовностью composer. Оба PTY-драйвера очищают накопленный вывод общим helper: OSC заканчивается на первом BEL или ST (`ESC \`), иначе жадное удаление до последнего ST стирает уже выведенный status line между гиперссылками последующих перерисовок welcome banner. Это потеря наблюдения при очистке, а не доказанная задержка готовности status line; анимации и проверка UI остаются включены. Если маркер не появился за 15 секунд, installed smoke завершается timeout с очищенным хвостом вывода.

Нативные PTY smoke запускают OMP без `--no-tools`: в OMP 19.2.1 этот флаг отключает не только инструменты, но и обнаружение extensions, включая установленный перевод. Проверки используют отдельный HOME и не отправляют запросы модели.

В режимах `--exercise` и `--startup-only` проверка панели удаляет свой временный HOME и при успехе, и при ошибке. На Windows она ждёт освобождения занятых файлов до 25 секунд. Если не удались и проверка, и очистка, сообщение содержит обе причины. Каталог из `--cwd` остаётся у вызывающей стороны. Предварительный `plugin link` использует отдельный именованный профиль в исходном HOME команды, поэтому запускайте всю `smoke:installed` в одноразовом окружении.

Owned fixtures нативного updater удаляют локальные Unix-сокеты, оставшиеся при завершении, и по-прежнему не переходят по symlinks/junctions.

Если GitHub ещё не показывает автоматический запуск `release.yml` по тегу или `marketplace-index.yml` после успешной сборки, контроллер ждёт не менее 60 секунд с первой проверки каждого этапа (`await-trigger`). Затем ещё раз проверяет список и только при подтверждённом отсутствии запуска отправляет один резервный dispatch на этап за эту финализацию. Уже замеченный запуск не дублируется, даже если временно пропал из списка. Ожидание входит в общий срок публикации.

Recovery publisher-run принимает `workflow_run` и manual dispatch на `main` только по prepublish artifact: неизменяемое имя задаёт производящий attempt, успешный `prepublish` job этого attempt и sealed receipt связывают репозиторий, tag и SHA с успешным release run. Promote-only rerun использует прежний artifact, но лимит повторов остаётся на текущем `run_attempt` того же run id. REST inputs не требуются; exact display title — лишь запрет дублирующего dispatch (включая pending/requested), не publication proof. Неизвестная привязка ожидается до deadline, а не заменяется новым run.

Для failed/cancelled check допускается только `gh run rerun <id> --failed`. После третьей обычной неудачи повторы останавливаются. Если все неуспешные задания отменены до первого шага и GitHub подтвердил нехватку машин macOS ARM64, такая попытка не расходует обычный лимит. Результат `deferred / macos-capacity-cooldown` означает, что кандидат ждёт следующего тика не раньше чем через час после последней такой отмены. Отдельный предел — шесть инфраструктурных повторов на один run. `retry_blocked` не сокращает ожидание. Если доказательств не хватает или одновременно упал тест, действует обычный лимит.

При повторе задания Darwin в том же run чётные попытки используют стандартную macOS 26 ARM64, нечётные — macOS 15 ARM64. Имя обязательной проверки остаётся прежним; фактическая система видна в метке runner и в журнале задания. Архитектура проверяется до установки зависимостей. Уже начатые до обновления прогоны используют исходную версию workflow.

Required set берётся только из выбранного exact run id, ветки и текущего workflow attempt; authoritative `jobs?filter=latest` может включать успешные jobs прежнего attempt, чей собственный attempt сохраняется отдельно. Job-набор не собирается из разных runs одного SHA. На выполнение задания macOS отведено 45 минут, на Windows и Linux — 15 минут. Это не гарантия выделения машины. Контроллер ждёт каждый фактически наблюдаемый новый run/attempt до 60 минут с учётом очереди; отправка POST этот срок не продлевает. Принятый POST и already-running отказ одинаково ожидают новый attempt до 60 секунд, без второго POST; отсутствие attempt блокирует. Action-required, permissions, missing workflow и skipped/neutral required job не обходятся. Это повтор неизменных bytes, не обход semantic/content gates.

Каждый цикл после выбора точной версии сохраняет `maintenance-selection-<version>-<runId>-<attempt>` и bounded `maintenance-outcome-<runId>-<attempt>` (90 дней). Discover читает только completed attempts `upstream-watch.yml` того же репозитория, accepted base и `main`, проверяет exact имя, origin, срок хранения и JSON; prepared/translated bundles не скачиваются для этой проверки. Если outcome отсутствует или истёк, точный успешный шаг `Record translate model-http-402 …` или `Record translate model-http-403 …` в завершившемся ошибкой job `translate` подтверждает только этот отказ, выбранную версию и ручной флаг сброса той же попытки. Это работает, пока GitHub возвращает метаданные этой попытки. Доступный outcome проверяется как прежде; маркер не заменяет некорректный артефакт. Без доказательства отказа отсутствующий или истёкший outcome выбранного цикла по-прежнему даёт `maintenance-outcome-unavailable`. При сбое загрузки selection факт выбора восстанавливается из имени шага jobs API.

Один неповторяемый или два обычных повторяемых сбоя блокируют новую подготовку. Обычный бюджет расходуют типизированный таймаут, HTTP 429/5xx, подтверждённое отсутствие companion-пакета или нативного ассета на этапе discovery, а также точная ошибка `translate-failed:translate:translation-technical-literal-mismatch` на этапе translate при `retryable:true`. Если такая ошибка возникла первой, разрешён ещё один запуск подготовки. Старый outcome с этой ошибкой и `retryable:false` по-прежнему блокирует повтор. Ответы 402/403 на этапе translate разрешают повтор и не расходуют бюджет подготовки даже при `retryable:false` в старом outcome.

После 402/403 на этапе translate следующая автоматическая подготовка той же версии на том же base допускается через шесть часов от `run_started_at` отказавшей попытки GitHub. До этого и schedule, и обычный dispatch завершают discovery с `deferred / translation-access-cooldown`: без подготовки, запроса к модели и публикации. Проверки не продлевают паузу. Если время начала недоступно, пауза не применяется. Готовый кандидат по-прежнему возобновляется сразу. Ручной `workflow_dispatch` с `retry_blocked=true` обходит паузу и начинает новый бюджет подготовки (`retryBlocked:true` в outcome). Schedule не передаёт этот флаг. Лимит попыток CI сохраняется. Новый accepted base ведёт отдельную историю.

Для повтора подготовки или перевода перезапускай весь workflow с discovery. Частичный повтор не может использовать допуск прошлой попытки. `deferred / fresh-discovery-required` означает, что новой попытки перевода не было. Повтор одного сборщика outcome не продлевает паузу после отказа.

Сборщик outcome выполняется через `always()` на trusted main без ключа модели и токена записи. Он сохраняет только нормализованный код ошибки, признак повтора и результаты jobs. Таймаут и отмена приводят к блокировке. Retirement записывается отдельно от релиза. Сырые сообщения translate не попадают в артефакты.

Новый 402/403-outcome и его резервный маркер сохраняют число обычных ошибок, учтённых при допуске этой попытки (0 или 1). Discover проверяет список запусков текущего base. Если у более старого запуска есть повторная попытка, счётчик отбрасывается, а исходы читаются от новых run ID к старым и от новых попыток к старым внутри запуска. Discover не использует счётчик самого повтора. Ручной сброс очищает предыдущий бюджет, но попытка старого запуска, начавшаяся после сброса, учитывается. Частичный повтор не наследует счётчик или сброс из предыдущего допуска. Если GitHub обрезал список, в том числе на лимите 1000 запусков, или время повторной попытки относительно сброса установить нельзя, автоматическая подготовка останавливается.

Ошибки translate сохраняют только фиксированный allowlist-код собственного валидатора (`translation-response-fields`, `translation-marker-mismatch`, `translation-technical-literal-mismatch` и другие), без пути настройки, option keys и текста ответа. Остальные `Error` остаются обезличенными; это диагностическая различимость, не ослабление валидации и не разрешение повторять заблокированный перевод. При failed translate `requests.json` остаётся только на runner и не загружается: публичные prepared/outcome artifacts не содержат отвергнутого ответа.

Для новой строки модель получает список обязательных технических литералов по полям. При ошибке проверки перевода, включая форму ответа, допускаются ещё два запроса исправления той же строки (всего три попытки). Каждый ответ проходит одну и ту же проверку. Третий отказ блокирует кандидата. Ошибки HTTP не запускают этот цикл. В `requests.json` попадают только принятые ответы.

Slash-пары обычных слов допускают перевод и в lowercase, и в Titlecase; ALLCAPS-сокращения, пути с `/`, `./`, `../`, расширением файла и backtick-литералы по-прежнему требуют точного сохранения.

Отдельные последовательности из трёх обратных кавычек сохраняются как литералы; прозу между ними можно переводить. Содержимое обычных фрагментов inline-кода по-прежнему сохраняется дословно.

Prepare, включая preflight до создания worktree, сообщает только фиксированные `prepare-failed:<stage>:<class-or-system-code>` (либо allowlist-код собственной preflight-проверки), без путей и сырых stdout/stderr дочерних команд; ошибка очистки записывается отдельно и не заменяет первичную ошибку. Диагностика остальных потребителей `runTrusted` не меняется.

При ошибке verify `build-smoke` outcome содержит фиксированный неповторяемый код `verify-build-smoke-failed`, без вывода команды. В журнале шага остаются ограниченные фрагменты stdout/stderr возле ошибок тестов; строки skip не вытесняют причину. Управляющие символы экранируются, строки получают префикс. Prepare и translate такой вывод не публикуют.

Worker экспорта реестра требует абсолютный путь результата четвёртым аргументом и создаёт JSON-файл эксклюзивно (`wx`). Вызывающий владеет временным файлом/каталогом и очищает его в `finally`; полный файл разбирается строгим JSON-парсером, stdout не является машинным каналом. Отсутствующий, существующий либо невалидный результат не подменяется строками логов. Выгрузка измерений использует временный каталог вне измеряемого дерева.

В логах GitHub Actions ищи `maintenance-diagnostic` в упавшем шаге. События показывают решение discover, подготовку снимков, попытки перевода, проверку кандидата и ход публикации. При `github-read-unavailable` смотри последнее событие GitHub: оно указывает операцию, шаблон маршрута, длительность и HTTP-статус или класс сетевого сбоя, если они доступны. Итоги задач видны в шаге `Write bounded maintenance outcome`. Новые события не содержат ключей, аргументов команд, подписанных ссылок, тел ответов и текстов переводов. Они не меняют правила повторов или публикации.

Перед первым ручным обновлением из архива с `README.en.md` обновите исходники инструмента до актуального `main`. Обновлятор из 0.57.0 отклоняет такой архив с `package-unexpected-file` до установки. На штатное обновление через Marketplace это не влияет.

`.github/dependabot.yml` держит `open-pull-requests-limit: 0`, поэтому обновления запиненных actions вносятся руками и `dependabot/*` ветки не появляются.

`scripts/maintenance.ts` — ручной pinned updater, а не PR-контроллер. Он принимает подготовленный pin и архив, проверяет активацию и возвращает receipt:

```text
bun scripts/maintenance.ts --pin <release-pin.json> --package <archive.tgz> --state-dir <dir> --executable <omp> [--activate --accepted --profile <name>]
```

`--activate` ручного обновлятора требует явного `--accepted` и named `--profile`; иначе отказ до действий. Обновлятор не создаёт веток и не пишет ref. Секция `controller` в `maintenance.config.json` сохраняет identity/base/branch/allowlist/check/deadline policy; trusted команды читают её из принятого `origin/main`.

### настройка hosted pipeline

Владелец задаёт Secrets `MAINTENANCE_API_KEY`, `MAINTENANCE_GH_TOKEN` и Variables `MAINTENANCE_BASE_URL`, `MAINTENANCE_MODEL`. API — OpenAI-compatible HTTPS root (включая `/v1`, если нужен провайдеру). Translation step делает только stateless translator-запросы, не запускает subprocess и не получает GitHub token. Independent reviewer не вызывается вовсе: второй модели, verdict и comparison в pipeline нет. Ни один другой step не получает model key. Verify получает read-only `GITHUB_TOKEN` только для metadata публичного OMP release; candidate subprocess запускаются через `secretFreeEnvironment` и этого токена не видят.

Fine-grained PAT принадлежит закреплённому `controllerLogin` типа User и ограничен этим репозиторием: Contents RW, Pull requests RW, Actions RW, Checks Read. Он доступен только publish/finalize; git использует временный askpass вне checkout, gh получает token только в собственном env. Checkout всегда `persist-credentials: false`.

`upstream-tick.yml` каждые 10 минут сравнивает публичный тег с версией плагина в `main`. Неопубликованный merge требует продолжения даже при совпадении версий OMP. Если тег актуален, частый тик сверяет npm `latest` с закреплённой версией OMP, а почасовой резерв `17 * * * *` и ручной тик сверяют три последние стабильные версии. Оба расписания зависят от GitHub Actions и могут задерживаться. При расхождении и отсутствии активного выпуска таймер запрашивает обычный запуск без сброса блокировок. Повтор после ошибки на том же коммите — не раньше чем через час, после трёх сбоев — через сутки. После `released` контроллер сразу запрашивает проверку следующей версии на новом `main`. При отсутствии работы, блокировке или ошибке цепочка прекращается.

Запуск без `version` выбирает очередного отсутствующего участника целевого окна. Явный `version` разрешён только если он равен следующему кандидату; иначе возвращается `requested-version-not-next`. Manual ref не main не допускается к secret jobs. `discover` сначала ищет незавершённый собственный выпуск, затем registry window и возвращает `no-work|prepare|resume|blocked`. `no-work` не вызывает модель и не мутирует GitHub. Артефакт `maintenance-<hostVersion>-<runId>-<runAttempt>` проверяется по originating workflow/run/attempt; собственные hashes не являются аутентификацией.

Production dispatch требует отдельного разрешения. Локальные тесты не подтверждают настройку secrets или публичный выпуск. Внешний Orca в `smoke-installed-host.ts` — отдельный ручной PTY smoke, не orchestration path.

Измерители выполняются из временного доверенного корня: код/конфигурация — принятые байты, зависимости — независимо пересчитанный lock с `--frozen-lockfile --ignore-scripts`. Из candidate читаются только JSON-данные и snapshots; исторические identity/translation hashes сохраняются и вся матрица измеряется заново.

При installed native PTY timeout `smoke-installed-worker.ts` печатает JSON-сводку: позиции и число `no-model`, prompt hint и `Setup step` в raw/очищенной истории и raw/очищенном текущем окне, текущий offset, общее число setup-reset и последние восемь переходов `{at,from,to}`. Marker tuples имеют порядок `count,first,last`; `at` — миллисекунды от создания сессии; позиции/длины — UTF-16 code units, не байты и не экранные колонки. Поле `head` фокусируется на footer перед первым prompt hint (до 1000 символов перед ним и 100 после); без hint сохраняется начало до 1200 символов. `excerptKind` определяет режим, `excerptStart` — начало фрагмента в уже очищенном и отредактированном display text. Также сохраняются хвост до 400 символов и до восьми описаний управляющих последовательностей около первого доступного маркера: тип, исходные offsets и terminator, без raw payload. До JSON serialization из текстовых фрагментов удаляются complete/incomplete OSC и другие string-control payloads, а owned HOME, plugin и source paths заменяются маркером. Marker indices рассчитываются по исходным данным до редактирования. JSON ограничен 2600 символами для внешнего `stderr.slice(-4000)`; при сокращении prompt-context отбрасывается его дальнее начало, а не соседний footer. Это промежуточная диагностика, не доказательство причины сбоя и не его исправление; distribution driver не изменён. Literal `no-model`, credential isolation, deadlines и retry policy не ослаблены. Bun-воркер запускается с `--no-env-file`: без флага Bun сам читает `.env` из cwd и добавляет его ключи в `process.env` в обход явного allowlist. `test/installed-startup.test.ts` проверяет эту границу на временном cwd, чей `.env` содержит только nonsecret `OMP_SMOKE_PRIVATE_SENTINEL`. Для отдельного воспроизведения сохраняют полный raw только из disposable secret-free HOME/profile, вместе с точным digest host asset, PTY dimensions и chunk/reset chronology.

Изолированный HOME и отсутствие AWS keys не исключают ambient Bedrock: upstream `hasAwsCredentialSource()` считает EC2 DMI либо `AWS_EC2_METADATA_SERVICE_ENDPOINT` признаком instance role и возвращает registry auth sentinel без получения реальных credentials. Поэтому AWS-hosted runner может выбрать `Opus 5.5 (US)` вместо `no-model`, хотя тот же smoke на не-EC2 машине проходит. На границе native child воркер создаёт отдельный env из своего allowlist-окружения и принудительно задаёт стандартный `AWS_EC2_METADATA_DISABLED=true` как для native CLI, так и для `PtySession.startArgv`. Это действует только внутри owned smoke HOME/profile; настройки пользователя, глобальный env и provider config не меняются. Hardware-independent regression запускает настоящий worker/native host с `AWS_EC2_METADATA_DISABLED=false` и owned loopback IMDS endpoint (только 404, без credentials), требует literal `no-model`, настоящий settings panel и отсутствие обращений к IMDS. Сервер обслуживается параллельно async child spawn; запросов генерации нет.

### локальная проверка каждые 10 минут (Windows)

`scripts/maintenance-watch.ps1` — необязательный локальный инициатор: он не выпускает и не публикует, а решает, есть ли у hosted pipeline работа, и один раз вызывает `gh workflow run upstream-watch.yml --repo <owner/repo> --ref main` **без** input версии. Выбор версии, prepare/translate/verify/publish остаются hosted: локальный тик не пишет releaseVersion, не делает rerun/merge/tag и не читает модель.

Тик (`-Once`, режим по умолчанию) по порядку: named mutex, имя которого выводится из runtime-корня (`Local\omp-settings-ru-maintenance-<hash>`; занят — выход 0, abandoned принимается), `gh auth status` из credential store текущего пользователя, состояние workflow и repository variable `MAINTENANCE_PAUSED` (отсутствие = `false`, `true` = пауза, иное значение — `maintenance-pause-invalid`, недоступный список — `maintenance-pause-unreadable`), активный run (queued/in_progress/waiting/pending/requested), затем `main`, `package.json`, `supported-hosts.json` и npm packument. Окно считается теми же правилами, что hosted selector (три максимальные stable, prerelease исключён, `dist-tags.latest` не расширяет окно). `no-work` требует одновременно: ни одного незавершённого owned `upgrade/omp-*` (включая merged-unreleased; merged legacy PR без maintenance-маркеров игнорируются), active `versions` совпадают с окном реестра, pin `devDependencies["@oh-my-pi/pi-coding-agent"]` равен старшей версии окна. Иначе — один dispatch.

Повторные POST запрещены: перед dispatch атомарно пишется intent, 60-минутный cooldown применяется к последнему run, intent и dispatch, а при неопределённом ответе (`dispatch-uncertain`) второй POST в этом тике не отправляется. `MAINTENANCE_GH_TOKEN` в окружении отвергается: локальный тик использует только пользовательский credential store. `-DryRun` делает лишь GET и не пишет state/log/task; `-Status` печатает локальный state и состояние задачи без сетевых записей. Любая ошибка чтения GitHub/registry — код ошибки и exit 1, а не пустой список и не `no-work`.

Исключение для подтверждённой нехватки macOS: оба таймера ориентируются на `retryAt` — время отмены плюс один час в миллисекундах Unix. Проверка очереди до этого срока не сдвигает его. В первый доступный тик после срока Windows запрашивает `upstream-tick.yml`, чтобы локальный и серверный таймеры прошли одну очередь и повторную проверку активного выпуска. После слияния срок связан с SHA проверяемого merge-коммита. Новый неподтверждённый запрос по-прежнему защищён от повтора.

Каждый вызов `gh` ограничен 30 секундами. stdout и stderr читаются параллельно, поэтому команда не может заблокироваться на заполненном буфере. По истечении срока watcher сначала завершает owned дерево через `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F` по захваченному PID, без поиска по имени процесса, пока корневой процесс ещё жив, затем делает ограниченный прямой `Kill()` fallback; запуск taskkill и его stdout/stderr тоже ограничены. Гарантия дерева — native `gh` или Scoop shim, который ждёт child; если корень уже завершился, Windows теряет ancestry и потомки не гарантированы. Если stdout/stderr не удалось дочитать за отведённое время, результат тоже `TimedOut` с ненулевым Code, а не успех с пустым выводом. Таймаут чтения — `github-command-timeout` и exit 1, а не `gh-auth-failed`, `read-failed:404`, пустой список или `no-work`; таймаут release lookup не считается отсутствующим релизом. Таймаут dispatch сохраняет `dispatch-uncertain` без второго POST. Таймаут outcome artifact — тоже `github-command-timeout`, exit 1 и ноль POST: зависшее скачивание не доказывает отсутствие block.

Runtime-копия, `config.json`, `state.json` и JSONL-журнал живут в `%LOCALAPPDATA%\omp-settings-ru\maintenance`; журнал ротируется при 1 MiB в один backup. Изменяемый checkout из задачи не исполняется, git pull/reset в рабочем дереве не выполняется, Bun для тика не нужен. Мьютекс привязан к runtime-корню, поэтому изолированный каталог (тестовая фикстура, второй профиль) не конкурирует с реальной задачей, а два тика одного корня по-прежнему сериализуются.

Перед dispatch тик читает outcome последнего завершённого прогона на текущем `base` (`maintenance-outcome-<runId>-<runAttempt>`). `blocked` с `retryable:false` останавливает dispatch с причиной `outcome-blocked:<reason>`. При обновлённой runtime-копии старые исходы `translate / model-http-402` и `translate / model-http-403` на том же `base` допускают dispatch в следующий доступный по cooldown тик. Шестичасовую паузу перед новым переводом проверяет сам GitHub при discovery. Отсутствующий или нечитаемый артефакт сохраняет обычное решение тика. Таймаут скачивания останавливает тик с ошибкой.

`scripts/install-maintenance-watch.ps1` регистрирует задачу `omp-settings-ru-upstream-watch` только если принятый `main` содержит те же байты watcher: absolute пути `gh`/`powershell` разрешаются при установке, runtime-копия обновляется только установщиком. Задача работает от текущего пользователя (Interactive/Limited, без пароля и SYSTEM), повтор каждые 10 минут, `StartWhenAvailable`, `MultipleInstances=IgnoreNew`, лимит 10 минут, без пробуждения ПК и без изменения ExecutionPolicy. Задача с тем же именем, но другим action/account/run level — `scheduled-task-ownership-conflict`, а не перезапись. `-Uninstall` удаляет только задачу и сохраняет state/журнал; `-WhatIf` печатает план и ничего не меняет.

Локальный тик дополняет расписания GitHub и не нужен для их работы. Общий выключатель — `MAINTENANCE_PAUSED`, не локальный файл. Параллельные тики одного runtime-корня ограничены его mutex-ом, гонка с hosted concurrency разрешается hosted `discover` (no-work/resume), поэтому дублирующий dispatch не создаёт второго кандидата.


### смысловое ревью отключено

`semanticReview: "disabled"` фиксируется в `candidate.json`, `proof.json` и `src/translations/variant-review.json`: independent reviewer не вызывается, поэтому для новых identity и platform extension нет reviewer verdict, `comparison` и response bytes.

Для новых вариантов строка ревью не создаётся: в режиме `disabled` `verifyVariantReviews` пропускает только `unreviewed-*` для новых вариантов, а остальные проверки сохраняются — строгая схема `variant-review.json`, `translationFieldsHash`, platform/`observedIn` provenance, исторические identity и точные hashes. Исторические строки `independently-confirmed` не переписываются: они сверяются с неизменяемой историей и сохраняют `comparison`, `reviewTask` и `evidence`. Смысловая ошибка нового перевода автоматическим gate не ловится — это принятое ограничение; технические литералы, strict JSON, hashes и native smoke остаются обязательными.

## Сайт и демонстрации

GitHub Pages собирается из `site/` при изменении страниц, ресурсов или данных перевода в `main`. Для локальной сборки выполните `bun scripts/build-site.ts <путь-к-showcase>` из корня проекта. В `dist/site` попадут обе страницы, видео и примеры из последнего поддерживаемого снимка Windows. Динамические описания требуют работающего OMP и в примеры не входят. Не редактируйте `catalog.js` вручную.

Записи интерфейса закреплены тегом `showcase-media-1`, отдельно от выпусков `v*`. Для замены сохраните новые записи под новым тегом и обновите SHA в `.github/workflows/pages.yml` и ссылках README. Существующие теги не перемещайте.

## Публичные тексты

Для README, документации и заметок к выпуску используй `unslop-ui`. Если скилл не установлен, следуй этим правилам:

- Сначала скажи, что изменилось или что нужно сделать. Убери слоганы, декоративные значки и подписи, которые повторяют заголовок, таблицу или скриншот.
- Пиши короткими фразами. Используй одно название для каждого понятия. Сохраняй команды, ссылки, предупреждения и факты, которые можно проверить.
- В заметках к выпуску перечисляй изменения для пользователя, версии OMP и измеренное покрытие. Не описывай процесс редактуры или внутренние операции.
- Управляемые блоки README и тексты будущих выпусков правь в `scripts/maintenance/release-content.ts`. Логику проверок, шаблоны перевода плагина и строки в `src/translations/` не меняй ради правки документации.

## выпуск

1. Версия плагина увеличивается отдельно от версии хоста: hosted pipeline готовит следующий minor через проверенный PR; ручной выпуск остаётся maintainer-операцией.
2. Перед фиксацией номера проверь, что версия `package.json`, соответствующий заголовок `CHANGELOG.md`, установочная команда и незанятый Git tag согласованы. release.yml берёт release notes из заголовка `## <version>` в `CHANGELOG.md`.
3. Получи независимое ревью выпуска человеком или отдельным агентом (semantic reviewer отключён); на финальном состоянии пройди `bun run check`, `npm pack --dry-run --json --ignore-scripts`, `bun run release:check` и полный exact-SHA GitHub CI.
4. Проверь публичные тексты, release notes, reachable Git history, PNG и итоговый пакет pinned secret scanner-ом; ограниченный поиск паттернов не гарантирует обнаружение любого секрета.
5. Убедись, что smoke проверил установку и удаление точного выпускаемого артефакта в одноразовом профиле; никогда не меняй произвольный личный профиль.
6. Не переписывай существующие теги и не применяй force push. Тег `v<version>` на `main` создаёт draft release; канал продвигается только workflow-ом после успешного exact-commit `check`, и вручную ничего пушить не нужно. Повторный запуск release workflow догружает только отсутствующие ассеты того же draft; совпавшие не перезаписываются, а несовпавшие или уже опубликованные блокируют выпуск. Незавершённый marketplace-index повторяется через `gh run rerun <id> --failed`; если прогона нет, dispatch идёт на `main` с input `tag`, а release — только на tag ref (`gh workflow run release.yml --ref v<version>`), без input версии.
7. После продвижения проверь GitHub Release, три ассета (архив, `SHA256SUMS`, `marketplace.json`), SHA-256 и доступность точной install-команды; отдельно проверь, что URL каталога отдаёт `marketplace.json`. Сумма рядом с архивом подтверждает совпадение, не независимую подпись.

внешние инструменты сопровождения используют сеть; runtime перевода — нет.
не переносить в runtime Stats, PATH-установщики, autocomplete или чтение сессий.
уязвимости — по [SECURITY.md](../SECURITY.md).
