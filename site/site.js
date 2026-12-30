(() => {
  const page = document.documentElement.lang;
  const russian = page === "ru";
  const byId = id => document.getElementById(id);

  function metric(event) {
    document.dispatchEvent(new CustomEvent("jimmy:metric", { detail: { event } }));
  }

  let demoStarted = false;
  function startDemo() {
    if (demoStarted) return;
    demoStarted = true;
    metric("demo_start");
  }

  function enableCopy(command, index) {
    const code = command.querySelector("code");
    code.id = `command-${index}`;
    const button = document.createElement("button");
    const status = document.createElement("span");
    const label = russian ? "Копировать" : "Copy";
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-describedby", code.id);
    button.setAttribute("aria-live", "polite");
    status.setAttribute("role", "status");
    command.append(button, status);

    let reset;
    button.addEventListener("click", async () => {
      clearTimeout(reset);
      status.textContent = "";
      button.textContent = label;
      try {
        await navigator.clipboard.writeText(code.textContent);
      } catch {
        // Insecure origins and clipboard permissions can prevent a direct copy.
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        status.textContent = russian ? "Команда выделена. Скопируй её вручную." : "Command selected. Copy it manually.";
        return;
      }
      button.textContent = russian ? "Скопировано" : "Copied";
      if (command.closest("#install") && code.textContent.startsWith("omp plugin ")) metric("install_copy");
      reset = setTimeout(() => { button.textContent = label; }, 2400);
    });
  }

  function setupScreenshots() {
    const zoom = byId("zoom");
    if (!zoom.showModal) return;
    const viewport = zoom.querySelector("div");
    const image = new Image();
    viewport.append(image);
    for (const link of document.querySelectorAll(".shot")) {
      link.addEventListener("click", event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        image.src = link.href;
        image.alt = link.querySelector("img").alt;
        byId("zoom-title").textContent = link.querySelector("span > span").textContent;
        zoom.showModal();
        viewport.scrollTo(0, 0);
      });
    }
    zoom.addEventListener("click", event => {
      if (event.target === zoom) zoom.close();
    });
  }

  function fold(text) {
    return text.toLowerCase().replaceAll("ё", "е");
  }

  // A path or name match should appear before a passing mention in a description.
  function rank({ path, en, ru }, term) {
    const key = fold(path);
    const source = fold(en.label);
    const target = fold(ru.label);
    if (key === term || source === term || target === term) return 0;
    if (key.startsWith(term) || source.startsWith(term) || target.startsWith(term)) return 1;
    if (key.includes(term) || source.includes(term) || target.includes(term)) return 2;
    if (fold(en.description).includes(term) || fold(ru.description).includes(term)) return 3;
    return -1;
  }

  function setupDemo() {
    const note = byId("catalog-note");
    note.querySelector("span").textContent = russian ? "Загружаем каталог." : "Loading the catalog.";
    const query = byId("query");
    const results = byId("results");
    const panes = document.querySelectorAll(".pair > div");
    const other = russian ? "en" : "ru";
    let items = [];
    let choices;
    let active;

    function showSetting() {
      active = Number(results.value);
      const item = items[active];
      byId("path").textContent = item.path;
      for (const pane of panes) {
        const text = item[pane.lang];
        pane.querySelector("h3").textContent = text.label;
        pane.querySelector("p").textContent = text.description;
      }
    }

    function showLanguage() {
      const mode = document.querySelector('input[name="view"]:checked').value;
      for (const pane of panes) pane.hidden = mode !== "both" && pane.lang !== mode;
    }

    function search(preferredPath) {
      const term = fold(query.value.trim());
      let matches = choices;
      if (term) {
        const groups = [[], [], [], []];
        for (let i = 0; i < items.length; i++) {
          const priority = rank(items[i], term);
          if (priority >= 0) groups[priority].push(choices[i]);
        }
        matches = groups.flat();
      }
      results.replaceChildren(...matches);
      byId("count").textContent = russian ? `Найдено: ${matches.length} из ${items.length}` : `${matches.length} of ${items.length}`;
      results.disabled = matches.length === 0;
      byId("empty").hidden = !results.disabled;
      byId("translation").hidden = results.disabled;
      if (results.disabled) return;
      if (preferredPath) results.value = String(items.findIndex(item => item.path === preferredPath));
      else if (!term && active >= 0) results.value = String(active);
      else results.selectedIndex = 0;
      if (results.selectedIndex < 0) results.selectedIndex = 0;
      showSetting();
    }

    byId("finder").addEventListener("input", startDemo, { once: true });
    byId("finder").addEventListener("change", startDemo, { once: true });
    query.addEventListener("input", () => search());
    results.addEventListener("change", showSetting);
    for (const radio of document.querySelectorAll('input[name="view"]')) radio.addEventListener("change", showLanguage);
    byId("clear").addEventListener("click", () => {
      query.value = "";
      search();
      query.focus();
    });

    function display(catalog, fallback) {
      const preferredPath = items[active]?.path;
      items = catalog.items;
      choices = items.map((item, i) => new Option(`${item[page].label} / ${item[other].label} (${item.path})`, i));
      active = items.findIndex(item => item.path === "theme.dark");
      byId("version").textContent = catalog.version;
      byId("fallback").hidden = !fallback;
      showLanguage();
      search(preferredPath);
      note.hidden = true;
      byId("finder").hidden = false;
    }

    let fallbackStarted = false;
    function loadFallback() {
      if (fallbackStarted) return;
      fallbackStarted = true;
      function useLocal() {
        if (items.length) return;
        if (window.OMP_CATALOG?.items.length) {
          display(window.OMP_CATALOG, true);
          return;
        }
        note.querySelector("span").textContent = russian
          ? "Не удалось загрузить примеры. Попробуй обновить страницу."
          : "Examples are unavailable. Try reloading the page.";
      }
      if (window.OMP_CATALOG) return useLocal();
      const script = document.createElement("script");
      script.src = "catalog.js";
      script.onload = script.onerror = useLocal;
      document.head.append(script);
    }

    // Start the fallback clock even if the release script itself is still loading.
    const timer = setTimeout(loadFallback, 500);
    async function loadRelease() {
      const catalog = await window.JimmyReleases?.catalog?.();
      clearTimeout(timer);
      if (catalog?.items.length) display(catalog, false);
      else loadFallback();
    }
    if (window.JimmyReleases) loadRelease();
    else window.addEventListener("jimmy-releases", loadRelease, { once: true });
  }

  function revealMigration() {
    if (location.hash === "#migration") byId("migration").open = true;
  }

  for (const link of document.querySelectorAll('a[href="#install"]')) {
    link.addEventListener("click", () => metric("install_open"));
  }
  for (const link of document.querySelectorAll('a[href="#demo"]')) link.addEventListener("click", startDemo);
  document.querySelector("video").addEventListener("play", startDemo, { once: true });
  document.querySelectorAll(".command").forEach(enableCopy);
  setupScreenshots();
  revealMigration();
  window.addEventListener("hashchange", revealMigration);
  setupDemo();
})();
