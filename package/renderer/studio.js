"use strict";
(() => {
  const labels = {
    brand: ["PI PETS · 桌面伙伴", "PI PETS · DESKTOP COMPANIONS"],
    studio: ["宠物工作室", "Pet studio"], settings: ["设置", "Settings"],
    library: ["我的宠物", "My pets"], community: ["社区", "Community"],
    preferences: ["桌面偏好", "Desktop preferences"], collection: ["本地库", "Local library"],
    discover: ["社区图鉴", "Community field guide"],
    libraryHint: ["选用一只宠物，让它出现在桌面上。", "Choose a companion for your desktop."],
    communityHint: ["加入的宠物会保存在本地库，不会切换当前宠物。", "Add pets to your library without changing your desktop companion."],
    importTitle: ["导入宠物", "Import a pet"], source: ["代码来源", "Code source"],
    code: ["宠物代码或官方链接", "Pet code or official link"], importCode: ["导入代码", "Import code"],
    zip: ["或导入本地 ZIP（最多 8 MiB）", "Or import a local ZIP (up to 8 MiB)"],
    searchHint: ["搜索宠物", "Search pets"], search: ["搜索", "Search"], retry: ["重试", "Retry"],
    prev: ["上一页", "Previous"], next: ["下一页", "Next"], page: ["页码", "Page"],
    use: ["选用", "Use pet"], active: ["已选用", "In use"], add: ["加入本地库", "Add to library"],
    added: ["已加入", "Added"], adding: ["加入中…", "Adding…"], loading: ["正在读取…", "Loading…"],
    localEmpty: ["本地库暂无宠物，可从上方「导入宠物」添加。", "No pets yet. Add one from Import a pet above."],
    noLibrary: ["暂无可显示的宠物。", "No library available yet."],
    empty: ["没有找到宠物。试试其他关键词或来源。", "No pets found. Try another search or source."],
    catalogError: ["未能读取图鉴。", "Could not load this catalog."],
    sortBy: ["排序方式", "Sort order"], sortDefault: ["默认顺序", "Default order"],
    sortRecent: ["最新上架", "Newest listed"], sortInstalled: ["最多安装", "Most installed"],
    sortCreated: ["最新上传", "Newest upload"], sortLikes: ["最多点赞", "Most liked"],
    sortViews: ["最多浏览", "Most viewed"],
    working: ["正在导入宠物…", "Importing pet…"], decode: ["正在验证宠物图像…", "Checking the pet image…"],
    done: ["宠物已导入。", "Pet imported."], collected: ["已加入本地库，当前宠物未改变。", "Added to your library. Your desktop pet is unchanged."],
    noDescription: ["暂无简介", "No description"],
    statDownloads: ["下载", "Downloads"], statZip: ["ZIP 下载", "ZIP downloads"],
    statLikes: ["点赞", "Likes"], statViews: ["浏览", "Views"],
    staleLibrary: ["已导入，但未能刷新本地库。", "Imported, but the library could not be refreshed."],
    failed: ["导入失败。", "Import failed."], badZip: ["请选择非空且不超过 8 MiB 的 ZIP 文件。", "Choose a non-empty ZIP of up to 8 MiB."],
    badImage: ["无法解码宠物图像。", "The pet image could not be decoded."],
    invalid: ["响应格式不正确。", "Invalid response."], expired: ["导入任务已过期。", "This import job has expired."],
    timedOut: ["等待导入结果超时。", "Timed out waiting for the import result."],
  };
  const $ = id => document.getElementById(id);
  const all = selector => [...document.querySelectorAll(selector)];
  const t = key => labels[key][document.documentElement.lang.startsWith("zh") ? 0 : 1];
  const el = (tag, cls, value) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (value) n.textContent = value;
    return n;
  };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const maxZip = 8 * 1024 * 1024;
  // Each site names its own rank, so a value crosses the bridge unchanged and no site is offered a
  // rank it does not publish. The empty value is that site's own order.
  const sortOptions = {
    petdex: [["", "sortDefault"], ["recent", "sortRecent"], ["popular", "sortLikes"], ["installed", "sortInstalled"]],
    codex: [["", "sortDefault"], ["created_at", "sortCreated"], ["likes", "sortLikes"], ["views", "sortViews"]],
  };

  function mount({invoke, sourceLabel, choosePet, beginImport, endImport, reloadLibrary, removePet}) {
    let view = "library", snapshot = null, locked = true, localKey = null;
    let source = "petdex", query = "", page = 0, serial = 0, busyKey = null;
    // Each site remembers its own order, so switching back never sends a rank a site lacks.
    const chosen = {petdex: "", codex: ""};
    let catalog = {status: "idle", items: [], hasMore: false};
    let message = null;
    // Two signatures keep a reopen, a refresh or a redraw from rebuilding what is already mounted.
    let cardsKey = null, lockKey = null, mountKey = null;
    const gallery = window.PetGallery;
    gallery.configure({root: document.documentElement, row: 0, frames: 6});
    gallery.setImageSource(id => invoke("pet.image", {id}));
    gallery.setOpen(!document.hidden);

    function clearLocal() {
      const grid = $("localGrid");
      for (const canvas of grid.querySelectorAll("canvas")) gallery.forget(canvas);
      grid.replaceChildren();
      localKey = null;
    }

    function renderLocal() {
      if (view !== "library" || document.hidden) return;
      const grid = $("localGrid"), pets = snapshot?.pets || [];
      $("localCount").textContent = String(pets.length);
      const empty = $("localEmpty");
      empty.hidden = !!pets.length;
      empty.textContent = t(snapshot ? "localEmpty" : "noLibrary");
      const key = JSON.stringify([document.documentElement.lang, pets]);
      if (key !== localKey) {
        clearLocal();
        localKey = key;
        for (const pet of pets) {
          // The slot owns the grid cell, so the remove control can sit beside the card button.
          const slot = el("div", "localPetSlot");
          const card = el("button", "petCard");
          card.type = "button";
          card.dataset.id = pet.id;
          const tile = el("span", "tile");
          tile.setAttribute("aria-hidden", "true");
          const builtin = pet.id === "sprout";
          const thumb = builtin ? el("span", "moss") : el("canvas");
          tile.append(thumb);
          card.append(tile, el("strong", "", pet.name), el("small", "", sourceLabel(pet.source)), el("span", "useLabel"));
          if (pet.description) card.title = pet.description;
          card.onclick = () => void choosePet(pet.id);
          slot.append(card);
          grid.append(slot);
          if (!builtin) gallery.watch(thumb, pet.id);
        }
      }
      // Only the cards carry state; slots and the controls beside them are not pets.
      for (const card of grid.querySelectorAll("button.petCard[data-id]")) {
        const active = card.dataset.id === snapshot.active;
        const pressed = String(active);
        if (card.getAttribute("aria-pressed") !== pressed) card.setAttribute("aria-pressed", pressed);
        const label = card.querySelector(".useLabel"), text = t(active ? "active" : "use");
        if (label && label.textContent !== text) label.textContent = text;
        if (card.disabled !== locked) card.disabled = locked;
      }
      window.LocalRemove?.sync({grid, pets, locked, removePet});
    }

    function syncSubmit() {
      const button = $("importCode"), off = locked || !$("code").value.trim();
      if (button.disabled !== off) button.disabled = off;
    }

    function locks() {
      syncSubmit();
      const joined = new Set((snapshot?.pets || []).map(pet => pet.id));
      const buttons = [...$("catalogGrid").querySelectorAll("button[data-key]")];
      // Every write below is a function of this signature, so a keystroke or a redraw of the same
      // wall no longer touches each button again.
      let signature = (locked ? "1" : "0") + document.documentElement.lang + busyKey + catalog.status;
      for (const button of buttons)
        if (joined.has(button.dataset.libraryId)) signature += "|" + button.dataset.key;
      if (signature === lockKey) return;
      lockKey = signature;
      for (const id of ["zip", "source", "code"]) {
        const node = $(id);
        if (node.disabled !== locked) node.disabled = locked;
      }
      for (const button of buttons) {
        const collected = joined.has(button.dataset.libraryId);
        const off = locked || collected || catalog.status !== "ready";
        if (button.disabled !== off) button.disabled = off;
        const text = t(busyKey === button.dataset.key ? "adding" : collected ? "added" : "add");
        if (button.textContent !== text) button.textContent = text;
        const label = `${t(collected ? "added" : "add")}: ${button.dataset.name}`;
        if (button.getAttribute("aria-label") !== label) button.setAttribute("aria-label", label);
        // The card itself also reflects the state, so the wall can dim what is already collected.
        const entry = button.closest(".entry");
        if (entry && entry.dataset.added !== String(collected)) entry.dataset.added = String(collected);
      }
    }

    function renderMessage() {
      const out = $("importStatus");
      out.textContent = message ? [t(message.key), message.detail].filter(Boolean).join(" ") : "";
      out.dataset.state = message?.state || "idle";
    }
    function note(key, state, error) {
      message = {key, state, detail: error ? String(error.message || error).slice(0, 180) : ""};
      renderMessage();
    }

    function show(next) {
      if (next === view) return;
      view = next;
      for (const btn of viewButtons) {
        const current = btn.dataset.view === view;
        $(btn.dataset.view).hidden = !current;
        if (current) btn.setAttribute("aria-current", "page");
        else btn.removeAttribute("aria-current");
      }
      gallery.setOpen(view === "library" && !document.hidden);
      if (view === "library") renderLocal(); else clearLocal();
      if (view === "community") void loadCatalog();
      else ++serial; // Invalidate even a failure from the panel just left.
    }
    const viewButtons = all("[data-view]");
    for (const btn of viewButtons) btn.onclick = () => show(btn.dataset.view);
    document.addEventListener("visibilitychange", () => {
      gallery.setOpen(!document.hidden && view === "library");
      if (document.hidden) clearLocal(); else renderLocal();
    });
    window.addEventListener("pagehide", () => { gallery.setOpen(false); clearLocal(); });
    window.addEventListener("pageshow", () => {
      gallery.setOpen(view === "library" && !document.hidden);
      renderLocal();
    });

    function safeImage(value) {
      if (typeof value !== "string") return "";
      if (/^data:image\/(?:png|webp|jpeg|gif);base64,/i.test(value)) return value;
      try {
        const u = new URL(value);
        const allowed = ["petdex.dev", "assets.petdex.dev", "codex-pets.net"];
        if (u.protocol === "https:" && !u.username && !u.password && !u.port && allowed.includes(u.hostname)) return u.href;
      } catch { /* Missing or unsupported thumbnails use the monogram. */ }
      return "";
    }

    // One field per count: icon path, label, and Petdex's own word for downloads. A count no card
    // on this page publishes positively is noise (Petdex has no views, Codex reports every download
    // as zero), and a card whose counts are all zero or missing carries no row.
    const statFields = {
      downloads: ["M12 4v10.2m0 0 3.6-3.6M12 14.2 8.4 10.6M5 19.5h14", "statDownloads", "statZip"],
      likes: ["M12 20 4.8 12.8a4.7 4.7 0 0 1 6.6-6.7l.6.6.6-.6a4.7 4.7 0 0 1 6.6 6.7Z", "statLikes"],
      views: ["M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12Zm9.5-2.7a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4Z", "statViews"],
    };
    const statNames = Object.keys(statFields);
    const countOf = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
    // Icons are local paths, never a fetch, so the page's CSP stays untouched: each one is built
    // once and cloned onto every card that shows it.
    const statIcons = Object.fromEntries(statNames.map(name => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("class", "statIcon");
      svg.setAttribute("aria-hidden", "true");
      svg.innerHTML = `<path d="${statFields[name][0]}"/>`;
      return [name, svg];
    }));
    // The line shows the short form (12M) and the exact count is the title and accessible name.
    function compact(value) {
      if (value < 1000) return String(value);
      const [unit, scale] = value < 999500 ? ["k", 1e3] : value < 999500000 ? ["M", 1e6] : ["G", 1e9];
      const scaled = value / scale;
      return (scaled >= 10 ? Math.round(scaled) : Math.round(scaled * 10) / 10) + unit;
    }
    // One formatter for every count: both languages group integers in threes.
    const numberFormat = new Intl.NumberFormat();
    // One row per card, one slot per count the page publishes; data-count lets the CSS tighten a
    // three-count line before it can crowd the card. No number here is ever clipped or wrapped.
    function statRow(stats, origin, fields) {
      const shown = fields.map(name => [name, countOf(stats?.[name])]).filter(([, value]) => value !== null);
      if (!shown.some(([, value]) => value > 0)) return null;
      const row = el("div", "stats");
      row.dataset.count = String(shown.length);
      for (const [name, value] of shown) {
        const [, key, petdexKey] = statFields[name];
        const label = `${t((origin === "petdex" && petdexKey) || key)}: ${numberFormat.format(value)}`;
        const cell = el("span", "stat");
        cell.dataset.stat = name;
        cell.setAttribute("role", "img");
        cell.setAttribute("aria-label", label);
        cell.title = label;
        cell.append(statIcons[name].cloneNode(true), el("span", "statValue", compact(value)));
        row.append(cell);
      }
      return row;
    }
    // Frame sheets come in exactly three shapes: Petdex's six-frame preview strip and the 8-column
    // atlases Codex ships. Anything else — a 2 × 2 poster included — is one picture, shown whole.
    // The shape is measured, never guessed from the source: 600% for six frames, 800% for eight.
    const sheetWidths = {"1152x208": 600, "1536x1872": 800, "1536x2288": 800};
    function fitSheet(img) {
      const width = sheetWidths[img.naturalWidth + "x" + img.naturalHeight];
      img.classList.add(width ? "sheet" : "flat");
      if (width) img.style.width = width + "%";
    }
    // One picture per card, filled by the box itself: the frame is positioned over the monogram
    // cell, so a sheet can never be laid out beside the fallback letter and pushed under the
    // card's crop. The letter is only written when every candidate has failed, so a loading or a
    // transparent picture never shows it through. Petdex publishes a light six-frame preview and
    // its full atlas is only requested when that fails; Codex ships a single 192 × 208 poster and,
    // sometimes, a safety picture behind it.
    function portrait(item) {
      const tile = el("span", "portrait"), mono = el("span", "mono"), img = el("img");
      tile.setAttribute("aria-hidden", "true");
      tile.append(mono, img);
      const fail = () => {
        mono.textContent = Array.from(item.name)[0] || "π";
        tile.classList.add("failed");
      };
      const urls = [item.preview, item.image, item.fallbackImage].map(safeImage)
        .filter((url, index, list) => url && list.indexOf(url) === index);
      // Each candidate is requested once and the index only moves forward, so a broken source can
      // never turn into a retry loop.
      let index = 0;
      img.alt = ""; img.loading = "lazy"; img.decoding = "async";
      img.onerror = () => {
        if (++index < urls.length) img.src = urls[index];
        else { img.remove(); fail(); }
      };
      img.onload = () => fitSheet(img);
      if (urls.length) img.src = urls[0]; else { img.remove(); fail(); }
      return tile;
    }

    function pageLabel() {
      return document.documentElement.lang.startsWith("zh") ? `第 ${page + 1} 页` : `Page ${page + 1}`;
    }

    // One native select beside the section title, rebuilt only when the site or the language
    // changes: it costs no extra row and keeps the platform's own keyboard behaviour.
    function renderSorts() {
      const bar = $("sortBar");
      bar.setAttribute("aria-label", t("sortBy"));
      const key = source + "|" + document.documentElement.lang;
      if (bar.dataset.key !== key) {
        bar.replaceChildren();
        for (const [value, label] of sortOptions[source]) {
          const option = el("option", "", t(label));
          option.value = value;
          bar.append(option);
        }
        bar.dataset.key = key;
      }
      if (bar.value !== chosen[source]) bar.value = chosen[source];
    }

    // A rank change is a new first page of that site's globally ordered catalog. The serial bump
    // inside loadCatalog invalidates the running request, so a slower earlier page can never
    // overwrite the page the control is showing.
    function chooseSort(next) {
      if (chosen[source] === next || !sortOptions[source].some(([value]) => value === next)) return;
      chosen[source] = next;
      page = 0;
      void loadCatalog();
    }
    $("sortBar").onchange = () => chooseSort($("sortBar").value);

    function buildCards(items) {
      const list = $("catalogGrid"), origin = source;
      list.replaceChildren();
      const fields = statNames.filter(name => items.some(item => countOf(item.stats?.[name]) > 0));
      // One card per pet, first slug wins: a duplicated row in a page never becomes a second card.
      const shown = new Set();
      for (const item of items) {
        const key = origin + ":" + item.slug;
        if (shown.has(key)) continue;
        shown.add(key);
        const card = el("article", "entry");
        card.dataset.key = key;
        const body = el("div", "entryText");
        body.append(el("h3", "", item.name));
        if (item.author) body.append(el("small", "", item.author));
        if (item.description) {
          body.append(el("p", "", item.description));
          card.title = item.description;
        } else {
          body.append(el("p", "placeholder", t("noDescription")));
        }
        const stats = statRow(item.stats, origin, fields);
        if (stats) body.append(stats);
        const btn = el("button", "join");
        btn.type = "button";
        Object.assign(btn.dataset, {key, name: item.name, libraryId: item.libraryId});
        // Quick add: the pet lands in the local library while the desktop companion stays as it is.
        btn.onclick = () => void runImport(
          () => ({kind: "code", source: origin, code: item.slug, community: true}), key);
        body.append(btn);
        card.append(portrait(item), body);
        list.append(card);
      }
      // New buttons have never carried a lock or a join state.
      lockKey = null;
    }

    function renderCatalog() {
      const {status, items, hasMore} = catalog;
      const list = $("catalogGrid"), out = $("catalogStatus");
      list.setAttribute("aria-busy", String(status === "loading"));
      out.dataset.state = status;
      out.textContent = status === "loading" ? t("loading") : status === "error" ? t("catalogError")
        : status === "ready" && !items.length ? t("empty") : "";
      $("retryCatalog").hidden = status !== "error";
      $("pager").hidden = status !== "ready" || (!items.length && page === 0 && !hasMore);
      $("prev").disabled = page === 0 || status !== "ready";
      $("next").disabled = !hasMore || status !== "ready";
      $("pageNumber").textContent = pageLabel();
      for (const btn of all("[data-source]")) btn.setAttribute("aria-pressed", String(btn.dataset.source === source));
      renderSorts();
      // A refresh of the request already on screen may keep its cards; a new source, query, page
      // or order clears the wall at once, so no stale card can be read or clicked while it loads.
      const requestKey = source + "|" + query + "|" + page + "|" + chosen[source];
      const signature = status + "|" + requestKey + "|" + document.documentElement.lang +
        "|" + JSON.stringify(items);
      if (status === "loading") {
        if (requestKey !== mountKey) {
          mountKey = requestKey;
          cardsKey = lockKey = null;
          list.replaceChildren();
        }
      } else if (signature !== cardsKey) {
        mountKey = requestKey;
        cardsKey = signature;
        buildCards(status === "ready" ? items : []);
      }
      locks();
    }

    async function loadCatalog(scroll = false) {
      const request = ++serial;
      catalog = {status: "loading", items: [], hasMore: false};
      renderCatalog();
      try {
        const payload = {source, query, page};
        // The default request stays exactly what it was: no sort travels until one is picked.
        if (chosen[source]) payload.sort = chosen[source];
        const reply = await invoke("pet.catalog", payload);
        if (request !== serial) return;
        if (!reply || !Array.isArray(reply.items) || typeof reply.hasMore !== "boolean" ||
          !reply.items.every(i => i && typeof i.slug === "string" && i.slug && typeof i.name === "string"))
          throw Error(t("invalid"));
        catalog = {status: "ready", items: reply.items, hasMore: reply.hasMore};
      } catch {
        if (request !== serial) return;
        catalog = {status: "error", items: [], hasMore: false};
      }
      renderCatalog();
      // A page turn starts at the first card, not halfway down the previous wall.
      if (scroll && view === "community" && $("catalogGrid").childElementCount)
        $("catalogGrid").scrollIntoView({block: "start"});
    }
    for (const btn of all("[data-source]")) btn.onclick = () => {
      if (source === btn.dataset.source) return;
      source = btn.dataset.source; page = 0;
      void loadCatalog();
    };
    $("searchForm").onsubmit = event => {
      event.preventDefault(); query = $("query").value.trim(); page = 0;
      void loadCatalog();
    };
    $("prev").onclick = () => { if (page > 0) { --page; void loadCatalog(true); } };
    $("next").onclick = () => { if (catalog.hasMore) { ++page; void loadCatalog(true); } };
    $("retryCatalog").onclick = () => void loadCatalog();

    async function confirmImage(token) {
      let valid = false;
      try {
        const src = await invoke("pet.preview", {token});
        if (typeof src !== "string" || !src.startsWith("data:image/")) throw Error();
        const img = new Image();
        img.src = src;
        await img.decode();
        valid = img.naturalWidth > 0 && img.naturalHeight > 0;
      } catch { /* Always release a rejected preview on the host. */ }
      await invoke("pet.finish", {token, valid});
      if (!valid) throw Error(t("badImage"));
    }

    async function pollJob(token) {
      const until = Date.now() + 120000;
      let submitted = false;
      do {
        const job = await invoke("pet.job", {token});
        if (!job || job.token !== token) throw Error(t("expired"));
        switch (job.status) {
          case "done": return job.id;
          case "error": throw Error(job.message || t("failed"));
          case "decode":
            if (!submitted) {
              submitted = true;
              note("decode", "busy");
              await confirmImage(token);
              continue;
            }
            break;
          case "working": break;
          default: throw Error(t("invalid"));
        }
        await delay(250);
      } while (Date.now() < until);
      throw Error(t("timedOut"));
    }

    async function runImport(makePayload, communityKey = null) {
      if (!beginImport()) return false;
      // The card that started the import says so while the job runs; every other card stays put.
      busyKey = communityKey;
      locks();
      note("working", "busy");
      try {
        const payload = await makePayload();
        const job = await invoke("pet.import", {...payload, sidebar: true});
        if (typeof job?.token !== "string" || !job.token) throw Error(t("invalid"));
        await pollJob(job.token);
        const fresh = await reloadLibrary();
        note(fresh ? communityKey ? "collected" : "done" : "staleLibrary", fresh ? "saved" : "error");
        return true;
      } catch (error) {
        note("failed", "error", error);
        return false;
      } finally {
        busyKey = null;
        endImport();
      }
    }

    $("code").oninput = syncSubmit;
    $("codeForm").onsubmit = async event => {
      event.preventDefault();
      const code = $("code").value.trim(), origin = $("source").value;
      if (code && await runImport(() => ({kind: "code", source: origin, code}))) {
        $("code").value = "";
        locks();
      }
    };
    $("zip").onchange = async event => {
      const file = event.target.files[0];
      event.target.value = "";
      if (!file) return;
      if (!file.size || file.size > maxZip) return note("badZip", "error");
      await runImport(async () => {
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result.split(",")[1]);
          reader.onerror = reader.onabort = () => reject(reader.error || Error(t("badZip")));
          reader.readAsDataURL(file);
        });
        return {kind: "zip", base64};
      });
    };

    return {
      localize() {
        for (const node of all("[data-studio]")) node.textContent = t(node.dataset.studio);
        for (const node of all("[data-aria]")) node.setAttribute("aria-label", t(node.dataset.aria));
        for (const node of all("[data-placeholder]")) node.placeholder = t(node.dataset.placeholder);
        renderLocal(); renderCatalog(); renderMessage();
      },
      update(state, busy) {
        snapshot = state; locked = busy;
        renderLocal(); locks();
      },
    };
  }
  window.PetStudio = {mount};
})();
