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
    localEmpty: ["本地库暂无宠物，可从下方导入。", "No pets yet. Import one below."],
    noLibrary: ["暂无可显示的宠物。", "No library available yet."],
    empty: ["没有找到宠物。试试其他关键词或来源。", "No pets found. Try another search or source."],
    catalogError: ["未能读取图鉴。", "Could not load this catalog."],
    sortBy: ["排序方式", "Sort order"], sortDefault: ["默认顺序", "Default order"],
    sortRecent: ["最新上架", "Newest listed"], sortPopular: ["最多点赞", "Most liked"],
    sortInstalled: ["最多安装", "Most installed"], sortCreated: ["最新上传", "Newest upload"],
    sortDownloads: ["最多下载", "Most downloaded"], sortLikes: ["最多点赞", "Most liked"],
    sortViews: ["最多浏览", "Most viewed"],
    working: ["正在导入宠物…", "Importing pet…"], decode: ["正在验证宠物图像…", "Checking the pet image…"],
    done: ["宠物已导入。", "Pet imported."], collected: ["已加入本地库，当前宠物未改变。", "Added to your library. Your desktop pet is unchanged."],
    noDescription: ["暂无简介", "No description"],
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
  // Both sites rank their own catalog: Petdex names an order, Codex names a counter. The value
  // crosses the bridge unchanged and each site only accepts its own, so the page never offers a
  // rank the host would reject. The empty value is the site's own order, which is the default.
  const sortOptions = {
    petdex: ["", "recent", "popular", "installed"],
    codex: ["", "created_at", "downloads", "likes", "views"],
  };
  const sortLabels = {
    "": "sortDefault", recent: "sortRecent", popular: "sortPopular", installed: "sortInstalled",
    created_at: "sortCreated", downloads: "sortDownloads", likes: "sortLikes", views: "sortViews",
  };

  function mount({invoke, sourceLabel, choosePet, beginImport, endImport, reloadLibrary, removePet}) {
    let view = "library", snapshot = null, locked = true, localKey = null;
    let source = "petdex", query = "", page = 0, serial = 0, busyKey = null;
    // Each site remembers its own order: switching back and forth never sends a rank to a site
    // that does not have it.
    const chosen = {petdex: "", codex: ""};
    let catalog = {status: "idle", items: [], hasMore: false};
    let message = null;
    const gallery = window.PetGallery;
    gallery.configure({root: document.documentElement, row: 0, frames: 6});
    gallery.setImageSource(id => invoke("pet.image", {id}));
    gallery.setOpen(!document.hidden);

    function clearLocal() {
      for (const canvas of $("localGrid").querySelectorAll("canvas")) gallery.forget(canvas);
      $("localGrid").replaceChildren();
      localKey = null;
    }

    function renderLocal() {
      if (view !== "library" || document.hidden) return;
      const pets = snapshot?.pets || [];
      $("localCount").textContent = String(pets.length);
      $("localEmpty").hidden = !!pets.length;
      $("localEmpty").textContent = t(snapshot ? "localEmpty" : "noLibrary");
      const key = JSON.stringify([document.documentElement.lang, pets]);
      if (key !== localKey) {
        clearLocal();
        localKey = key;
        for (const pet of pets) {
          // The card keeps its own button, but it no longer owns its grid cell: a slot element is
          // what the wall lays out, so a second control (the remove affordance) can sit beside the
          // card without nesting one button inside another.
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
          $("localGrid").append(slot);
          if (!builtin) gallery.watch(thumb, pet.id);
        }
      }
      // Only the cards carry state; the slots and any sibling control next to them are not pets.
      for (const card of $("localGrid").querySelectorAll("button.petCard[data-id]")) {
        const active = card.dataset.id === snapshot.active;
        card.setAttribute("aria-pressed", String(active));
        const label = card.querySelector(".useLabel");
        if (label) label.textContent = t(active ? "active" : "use");
        card.disabled = locked;
      }
      // The remove affordance is a separate script; it decorates exactly what is on screen now.
      window.LocalRemove?.sync({grid: $("localGrid"), pets, locked, removePet});
    }

    function locks() {
      for (const id of ["zip", "source", "code"]) $(id).disabled = locked;
      $("importCode").disabled = locked || !$("code").value.trim();
      for (const button of $("catalogGrid").querySelectorAll("button[data-key]")) {
        const joined = !!snapshot?.pets.some(pet => pet.id === button.dataset.libraryId);
        const key = button.dataset.key;
        button.disabled = locked || joined;
        button.textContent = t(busyKey === key ? "adding" : joined ? "added" : "add");
        button.setAttribute("aria-label", `${t(joined ? "added" : "add")}: ${button.dataset.name}`);
        // The card itself also reflects the state, so the wall can dim what is already collected.
        button.closest(".entry")?.setAttribute("data-added", String(joined));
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
      for (const btn of all("[data-view]")) {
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
    for (const btn of all("[data-view]")) btn.onclick = () => show(btn.dataset.view);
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
        const allowed = ["petdex.dev", "assets.petdex.dev", "codex-pet.org", "assets.codex-pet.org"];
        if (u.protocol === "https:" && !u.username && !u.password && !u.port && allowed.includes(u.hostname)) return u.href;
      } catch { /* Missing or unsupported thumbnails use the monogram. */ }
      return "";
    }

    // A community card is either one idle frame of an 8-column 192x208 atlas (both catalogs ship
    // that layout) or a plain picture. Anything that is not shaped like an atlas is shown whole
    // rather than as a random corner of itself.
    function portrait(item) {
      const tile = el("span", "portrait", Array.from(item.name)[0] || "π");
      tile.setAttribute("aria-hidden", "true");
      const url = safeImage(item.image);
      if (!url) return tile;
      const img = el("img");
      img.alt = ""; img.loading = "lazy"; img.decoding = "async";
      img.onerror = () => {
        img.remove();
        tile.textContent = Array.from(item.name)[0] || "π";
      };
      img.onload = () => {
        const frame = img.naturalWidth / 8;
        const rows = frame ? img.naturalHeight / (frame * 208 / 192) : 0;
        if (frame < 32 || Math.abs(rows - Math.round(rows)) > 0.02) img.classList.add("flat");
      };
      img.src = url;
      tile.append(img);
      return tile;
    }

    function pageLabel() {
      return document.documentElement.lang.startsWith("zh") ? `第 ${page + 1} 页` : `Page ${page + 1}`;
    }

    // One native select beside the section title, rebuilt only when the site or the language
    // changes: it costs no extra row, keeps keyboard and screen-reader behaviour from the platform,
    // and every option's value is exactly the rank the host accepts for that site.
    function renderSorts() {
      const bar = $("sortBar");
      bar.setAttribute("aria-label", t("sortBy"));
      const key = source + "|" + document.documentElement.lang;
      if (bar.dataset.key !== key) {
        bar.replaceChildren();
        for (const value of sortOptions[source]) {
          const option = el("option", "", t(sortLabels[value]));
          option.value = value;
          bar.append(option);
        }
        bar.dataset.key = key;
      }
      if (bar.value !== chosen[source]) bar.value = chosen[source];
    }

    // A rank change is a new first page of that site's globally ordered catalog. The running
    // request is invalidated by the serial bump inside loadCatalog, so a slower earlier page can
    // never overwrite the page the control is actually showing.
    function chooseSort(value) {
      if (!sortOptions[source].includes(value) || chosen[source] === value) return;
      chosen[source] = value;
      page = 0;
      void loadCatalog();
    }
    $("sortBar").onchange = () => chooseSort($("sortBar").value);

    function renderCatalog() {
      const {status, items, hasMore} = catalog;
      const list = $("catalogGrid"), out = $("catalogStatus");
      list.replaceChildren();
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

      // One card per pet, first slug wins: a duplicated row in a page never becomes a second card.
      const shown = new Set();
      for (const item of items) {
        const origin = source;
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
          // Both catalogs can omit the blurb; say so instead of inventing one.
          body.append(el("p", "placeholder", t("noDescription")));
        }
        const btn = el("button", "join");
        btn.type = "button";
        btn.dataset.key = key;
        btn.dataset.name = item.name;
        btn.dataset.libraryId = item.libraryId;
        // Quick add: the pet lands in the local library while the desktop companion stays as it is.
        btn.onclick = () => void runImport(
          () => ({kind: "code", source: origin, code: item.slug, community: true}), key);
        body.append(btn);
        card.append(portrait(item), body);
        list.append(card);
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

    $("code").oninput = locks;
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
