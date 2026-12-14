<p align="center"><a href="https://narimanisakhanov-creator.github.io/omp-settings-ru/en.html"><img src="https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/main/assets/logo.svg" alt="" width="94"></a></p>
<h1 align="center">omp-settings-ru</h1>
<p align="center">Search Oh My Pi settings in Russian and read the descriptions without leaving <code>/settings</code>.</p>
<p align="center">
<a href="https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest"><img src="https://img.shields.io/github/v/release/narimanisakhanov-creator/omp-settings-ru?label=release&color=bd3a80" alt="Release"></a>
<a href="https://github.com/narimanisakhanov-creator/omp-settings-ru/actions/workflows/check.yml"><img src="https://github.com/narimanisakhanov-creator/omp-settings-ru/actions/workflows/check.yml/badge.svg?branch=main" alt="CI"></a>
</p>
<p align="center"><a href="#install"><b>Install</b></a> · <a href="https://narimanisakhanov-creator.github.io/omp-settings-ru/en.html#demo">Compare translations</a> · <a href="#compatibility">Compatibility</a> · <a href="README.md">Русский</a></p>

![Switching the built-in Oh My Pi settings panel from English to Russian](https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/db7fa93810aad795f87c6773b9201a20e5c2764d/showcase/demo.gif)

## Install

This is an independent Marketplace plugin for [Oh My Pi](https://github.com/can1357/oh-my-pi), not a fork or a binary patch. Run these commands in your terminal:

```sh
omp plugin marketplace add https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest/download/marketplace.json
omp plugin install omp-settings-ru@omp-settings-ru
```

Start a new OMP session and open `/settings`. Type **скорость** (speed). Narrow the search to **скорость генерации** to find **Generation Rate**. The description explains where OMP displays tokens per second. It doesn't change how fast the model runs.

**Already installed?** Don't load two copies. If you added the old raw GitHub catalog, run `omp plugin marketplace remove omp-settings-ru`, add the new catalog with the first command above and follow [Update](#update). Removing a catalog preserves plugin state; uninstalling the plugin does not. For a legacy npm installation, follow the [one-time migration guide in Russian](CONTRIBUTING.md#переход-на-marketplace) before installing.

## Compare the wording

Close the panel. Run `/settings-language en` at the OMP prompt and reopen `/settings`. Use `/settings-language ru` to switch back, or `/settings-language` to choose interactively. The choice lasts for the session. A new session starts in Russian while the plugin is enabled.

The plugin translates labels, descriptions, warnings and static option labels in memory. Tabs, groups, keyboard hints and dynamic lists remain under OMP's control. For example, **Boring** under **Title Icons** becomes **Без украшений** (no decorations). The value is still `boring`. Commands, model IDs and handlers stay unchanged.

[Russian search](https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/db7fa93810aad795f87c6773b9201a20e5c2764d/showcase/search.gif) · [Option labels](https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/db7fa93810aad795f87c6773b9201a20e5c2764d/showcase/options.gif) · [Back to English](https://raw.githubusercontent.com/narimanisakhanov-creator/omp-settings-ru/db7fa93810aad795f87c6773b9201a20e5c2764d/showcase/english.gif) · [Still images](https://github.com/narimanisakhanov-creator/omp-settings-ru/blob/main/docs/screenshots.md)

## Compatibility

Check `omp --version` against the [latest release](https://github.com/narimanisakhanov-creator/omp-settings-ru/releases/latest). The [live source matrix](README.md#поддерживаемые-версии-omp) lists fully translated settings versus total settings for Windows, Linux and macOS. It describes this branch, which may be ahead of the published release.

**Why is a setting still in English?** The plugin matches the setting path, source metadata and platform. Unrecognized text stays in English rather than showing an outdated translation. Translation itself requires no network access. The Marketplace catalog pins the release tag and commit SHA.

## Update

```sh
omp plugin marketplace update omp-settings-ru
omp plugin upgrade omp-settings-ru@omp-settings-ru
```

Restart your session. For automatic updates at startup, I recommend `omp config set marketplace.autoUpdate auto` **only if you want this for all Marketplace plugins in your user and active project scopes**. The plugin never changes that setting. Checks depend on catalog freshness and network access.

## Disable or uninstall

Use `omp plugin disable omp-settings-ru@omp-settings-ru` to keep plugin state. To restore it, run `omp plugin enable omp-settings-ru@omp-settings-ru`.

To remove it, switch to English first, then run `omp plugin uninstall omp-settings-ru@omp-settings-ru`. This deletes the plugin's own settings and features. Start a new session after changing installed plugins.

## Feedback

[Report a problem](https://github.com/narimanisakhanov-creator/omp-settings-ru/issues/new/choose) · [Discuss a translation](https://github.com/narimanisakhanov-creator/omp-settings-ru/discussions) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [FAQ](https://narimanisakhanov-creator.github.io/omp-settings-ru/en.html#faq) · [MIT license](LICENSE)
