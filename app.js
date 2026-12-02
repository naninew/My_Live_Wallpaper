(() => {
  "use strict";

  // =========================================================
  // CẤU HÌNH CỐT LÕI
  // =========================================================
  const CONFIG = {
    SPECIES_DURATION_MS: 60_000, // 60 giây đổi 1 sinh vật mới
    PHOTO_DURATION_MS: 12_000,   // 12 giây đổi góc ảnh khác của cùng sinh vật
    MIN_WIDTH: 1920,             // Chuẩn tối thiểu Full HD
    MIN_HEIGHT: 1080,
    MAX_PHOTOS_PER_SPECIES: 6,
    MAX_RANDOM_PAGE: 160,        // Top ~8,000 quan sát được vote cao nhất toàn cầu
    SEEN_STORAGE_KEY: "natura_archive_seen_taxa_v1",
    ISSUE_STORAGE_KEY: "natura_archive_issue_count_v1",
    LANG_STORAGE_KEY: "natura_archive_preferred_lang_v1",
  };

  // =========================================================
  // TRẠNG THÁI ỨNG DỤNG
  // =========================================================
  const savedLang = localStorage.getItem(CONFIG.LANG_STORAGE_KEY);
  const state = {
    seenTaxa: new Set(JSON.parse(localStorage.getItem(CONFIG.SEEN_STORAGE_KEY) || "[]")),
    issueCount: Number(localStorage.getItem(CONFIG.ISSUE_STORAGE_KEY) || "0"),
    preferredLang: savedLang === "vi" ? "vi" : "en", // Mặc định ưu tiên tiếng Anh
    candidatePool: [],
    currentSpecies: null,
    nextSpeciesPromise: null,
    currentPhotoIndex: 0,
    activeBg: "a",
    isTransitioningPhoto: false,
    isPaused: false,
    isPureView: false,
    speciesElapsedMs: 0,
    photoElapsedMs: 0,
    lastTick: performance.now(),
    wakeLock: null,
  };

  // =========================================================
  // DOM ELEMENTS
  // =========================================================
  const dom = {
    bootScreen: document.getElementById("boot-screen"),
    bootTitle: document.getElementById("boot-title"),
    stage: document.getElementById("stage"),
    bgA: document.getElementById("bg-a"),
    bgB: document.getElementById("bg-b"),
    issueNumber: document.getElementById("issue-number"),
    speciesCard: document.getElementById("species-card"),
    taxonGroup: document.getElementById("taxon-group"),
    statusSep: document.getElementById("status-sep"),
    conservationBadge: document.getElementById("conservation-badge"),
    speciesCommon: document.getElementById("species-common"),
    speciesScientific: document.getElementById("species-scientific"),
    speciesSummary: document.getElementById("species-summary"),
    wikiLink: document.getElementById("wiki-link"),
    obsLocation: document.getElementById("obs-location"),
    countdownClock: document.getElementById("countdown-clock"),
    photoCounter: document.getElementById("photo-counter"),
    galleryDots: document.getElementById("gallery-dots"),
    photoCredit: document.getElementById("photo-credit"),
    speciesProgress: document.getElementById("species-progress"),
    langEn: document.getElementById("lang-en"),
    langVi: document.getElementById("lang-vi"),
    btnPause: document.getElementById("btn-pause"),
    pauseLabel: document.getElementById("pause-label"),
    btnNext: document.getElementById("btn-next"),
    btnHide: document.getElementById("btn-hide"),
    btnRestoreUi: document.getElementById("btn-restore-ui"),
    btnFullscreen: document.getElementById("btn-fullscreen"),
  };

  // =========================================================
  // TIỆN ÍCH XỬ LÝ ẢNH & DỮ LIỆU
  // =========================================================
  function toOriginalUrl(url) {
    if (!url) return "";
    return url.replace(/\/(square|small|medium|large)\./i, "/original.");
  }

  function isFullHdLandscape(photo) {
    const dim = photo?.original_dimensions;
    if (!dim || !dim.width || !dim.height) return false;
    return (
      dim.width >= CONFIG.MIN_WIDTH &&
      dim.height >= CONFIG.MIN_HEIGHT &&
      dim.width > dim.height * 1.15
    );
  }

  function shuffleArray(arr) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  // Tải trước và giải mã ảnh trên GPU trước khi hiển thị để chuyển cảnh không giật
  function preloadAndDecodeImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = async () => {
        if (img.naturalWidth < 1600 || img.naturalWidth <= img.naturalHeight) {
          reject(new Error("Image below wallpaper quality threshold"));
          return;
        }
        try {
          if (typeof img.decode === "function") {
            await img.decode();
          }
        } catch {
          // Bỏ qua nếu trình duyệt không hỗ trợ decode cho định dạng đặc biệt
        }
        resolve({ url, width: img.naturalWidth, height: img.naturalHeight });
      };
      img.onerror = () => reject(new Error("Failed to load image"));
      img.src = url;
    });
  }

  function markTaxonSeen(taxonId) {
    state.seenTaxa.add(taxonId);
    if (state.seenTaxa.size > 4000) {
      const arr = Array.from(state.seenTaxa).slice(-1000);
      state.seenTaxa = new Set(arr);
    }
    localStorage.setItem(CONFIG.SEEN_STORAGE_KEY, JSON.stringify(Array.from(state.seenTaxa)));
  }

  // =========================================================
  // GIAO TIẾP API: iNATURALIST & WIKIPEDIA
  // =========================================================
  async function refillCandidatePool() {
    const randomPage = Math.floor(Math.random() * CONFIG.MAX_RANDOM_PAGE) + 1;
    const url =
      `https://api.inaturalist.org/v1/observations` +
      `?quality_grade=research&photos=true&rank=species` +
      `&order_by=votes&per_page=50&page=${randomPage}&locale=${state.preferredLang}`;

    const res = await fetch(url);
    if (!res.ok) throw new Error(`iNaturalist pool error: ${res.status}`);
    const data = await res.json();

    const validCandidates = [];
    const batchTaxonIds = new Set();

    for (const obs of data.results || []) {
      const taxon = obs.taxon;
      if (!taxon || !taxon.id || taxon.rank !== "species") continue;
      if (state.seenTaxa.has(taxon.id) || batchTaxonIds.has(taxon.id)) continue;

      const hdPhotos = (obs.photos || []).filter(isFullHdLandscape);
      if (hdPhotos.length === 0) continue;

      batchTaxonIds.add(taxon.id);
      validCandidates.push({ taxon, seedObs: obs });
    }

    state.candidatePool.push(...shuffleArray(validCandidates));
  }

  async function fetchSpeciesHdGallery(taxonId, seedObs) {
    const photosMap = new Map();

    const addFromObs = (obs) => {
      for (const p of obs.photos || []) {
        if (!isFullHdLandscape(p)) continue;
        const origUrl = toOriginalUrl(p.url);
        if (!photosMap.has(origUrl)) {
          photosMap.set(origUrl, {
            url: origUrl,
            width: p.original_dimensions.width,
            height: p.original_dimensions.height,
            attribution: p.attribution || obs.user?.name || obs.user?.login || "iNaturalist Contributor",
            location: obs.place_guess || "",
          });
        }
      }
    };

    addFromObs(seedObs);

    try {
      const url =
        `https://api.inaturalist.org/v1/observations` +
        `?taxon_id=${taxonId}&quality_grade=research&photos=true` +
        `&order_by=votes&per_page=25`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        for (const obs of data.results || []) {
          addFromObs(obs);
          if (photosMap.size >= CONFIG.MAX_PHOTOS_PER_SPECIES) break;
        }
      }
    } catch (err) {
      console.warn("Gallery fetch fallback:", err);
    }

    return Array.from(photosMap.values()).slice(0, CONFIG.MAX_PHOTOS_PER_SPECIES);
  }

  async function fetchWikipediaSummary(scientificName, wikipediaUrl, langPref) {
    const tryWiki = async (lang, title) => {
      if (!title) return null;
      const endpoint = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`;
      const res = await fetch(endpoint);
      if (!res.ok) return null;
      const data = await res.json();
      if (data.type === "disambiguation" || !data.extract) return null;
      return {
        extract: data.extract,
        title: data.title,
        url: data.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title)}`,
        lang,
      };
    };

    const primaryLang = langPref === "vi" ? "vi" : "en";
    const secondaryLang = primaryLang === "en" ? "vi" : "en";

    let wikiSlugFromUrl = null;
    if (wikipediaUrl && wikipediaUrl.includes("/wiki/")) {
      wikiSlugFromUrl = decodeURIComponent(wikipediaUrl.split("/wiki/").pop());
    }

    // 1. Thử ngôn ngữ ưu tiên
    const primaryHit =
      (await tryWiki(primaryLang, scientificName)) ||
      (primaryLang === "en" && wikiSlugFromUrl ? await tryWiki("en", wikiSlugFromUrl) : null);
    if (primaryHit) return primaryHit;

    // 2. Fallback sang ngôn ngữ phụ
    const secondaryHit =
      (await tryWiki(secondaryLang, scientificName)) ||
      (secondaryLang === "en" && wikiSlugFromUrl ? await tryWiki("en", wikiSlugFromUrl) : null);
    if (secondaryHit) return secondaryHit;

    return {
      extract:
        primaryLang === "en"
          ? `${scientificName} is a research-grade species recorded within global biodiversity observations on iNaturalist.`
          : `${scientificName} là một loài sinh vật được ghi nhận đạt chuẩn nghiên cứu (Research Grade) trong hệ sinh thái đa dạng sinh học toàn cầu trên iNaturalist.`,
      title: scientificName,
      url: `https://www.inaturalist.org/taxa/${encodeURIComponent(scientificName)}`,
      lang: primaryLang,
    };
  }

  async function buildNextSpecies() {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        if (state.candidatePool.length < 3) {
          await refillCandidatePool();
        }
        const candidate = state.candidatePool.shift();
        if (!candidate) continue;

        const { taxon, seedObs } = candidate;
        const [gallery, wiki] = await Promise.all([
          fetchSpeciesHdGallery(taxon.id, seedObs),
          fetchWikipediaSummary(taxon.name, taxon.wikipedia_url, state.preferredLang),
        ]);

        if (gallery.length === 0) continue;

        const verifiedFirst = await preloadAndDecodeImage(gallery[0].url);
        gallery[0].width = verifiedFirst.width;
        gallery[0].height = verifiedFirst.height;

        markTaxonSeen(taxon.id);

        const commonName =
          (wiki.lang === state.preferredLang &&
          wiki.title &&
          wiki.title.toLowerCase() !== taxon.name.toLowerCase()
            ? wiki.title
            : taxon.preferred_common_name) || taxon.name;

        return {
          id: taxon.id,
          wikipediaUrl: taxon.wikipedia_url,
          fallbackCommonName: taxon.preferred_common_name,
          commonName,
          scientificName: taxon.name,
          group: formatTaxonGroup(taxon.iconic_taxon_name, state.preferredLang),
          conservationStatus: taxon.conservation_status?.status_name || null,
          summary: wiki.extract,
          wikiUrl: wiki.url,
          gallery,
        };
      } catch (err) {
        console.warn("Retrying species build:", err.message);
      }
    }
    throw new Error("Unable to fetch species data.");
  }

  function formatTaxonGroup(iconic, lang) {
    const mapEn = {
      Aves: "AVES · BIRDS",
      Mammalia: "MAMMALIA · MAMMALS",
      Reptilia: "REPTILIA · REPTILES",
      Amphibia: "AMPHIBIA · AMPHIBIANS",
      Actinopterygii: "PISCES · MARINE LIFE",
      Insecta: "INSECTA · INSECTS",
      Arachnida: "ARACHNIDA · ARACHNIDS",
      Mollusca: "MOLLUSCA · MOLLUSCS",
      Plantae: "PLANTAE · FLORA",
      Fungi: "FUNGI · FUNGI",
    };
    const mapVi = {
      Aves: "AVES · CHIM",
      Mammalia: "MAMMALIA · THÚ",
      Reptilia: "REPTILIA · BÒ SÁT",
      Amphibia: "AMPHIBIA · LƯỠNG CƯ",
      Actinopterygii: "PISCES · SINH VẬT BIỂN",
      Insecta: "INSECTA · CÔN TRÙNG",
      Arachnida: "ARACHNIDA · NHỆN",
      Mollusca: "MOLLUSCA · THÂN MỀM",
      Plantae: "PLANTAE · THỰC VẬT",
      Fungi: "FUNGI · NẤM",
    };
    const dict = lang === "vi" ? mapVi : mapEn;
    return dict[iconic] || (iconic ? iconic.toUpperCase() : "BIODIVERSITY");
  }

  // =========================================================
  // RENDER GIAO DIỆN & CHUYỂN CẢNH MƯỢT
  // =========================================================
  function crossfadeBackground(photo) {
    const incoming = state.activeBg === "a" ? dom.bgB : dom.bgA;
    const outgoing = state.activeBg === "a" ? dom.bgA : dom.bgB;

    // Gán src mới trước rồi chờ 1 frame để ảnh cũ mờ dần và ảnh mới hiện rõ dần
    incoming.classList.remove("active");
    incoming.style.opacity = "0";
    incoming.src = photo.url;

    requestAnimationFrame(() => {
      void incoming.offsetWidth;
      incoming.classList.add("active");
      incoming.style.opacity = "1";
      outgoing.classList.remove("active");
      outgoing.style.opacity = "0";
    });

    state.activeBg = state.activeBg === "a" ? "b" : "a";

    dom.photoCredit.textContent = `© ${photo.attribution}`;
    if (photo.location) {
      dom.obsLocation.textContent = photo.location;
    }
  }

  function applyStaticUiLanguage() {
    document.documentElement.lang = state.preferredLang;
    dom.langEn.classList.toggle("active", state.preferredLang === "en");
    dom.langVi.classList.toggle("active", state.preferredLang === "vi");

    if (state.preferredLang === "en") {
      dom.wikiLink.textContent = "Read species dossier ↗";
    } else {
      dom.wikiLink.textContent = "Đọc hồ sơ loài ↗";
    }
  }

  async function setPreferredLanguage(lang) {
    if (lang !== "en" && lang !== "vi") return;
    if (state.preferredLang === lang) return;

    state.preferredLang = lang;
    localStorage.setItem(CONFIG.LANG_STORAGE_KEY, lang);
    applyStaticUiLanguage();

    // Làm mới dữ liệu hàng chờ theo ngôn ngữ ưu tiên mới
    state.candidatePool = [];
    state.nextSpeciesPromise = buildNextSpecies();

    // Cập nhật ngay thông tin của sinh vật đang hiển thị
    if (state.currentSpecies) {
      const cur = state.currentSpecies;
      const wiki = await fetchWikipediaSummary(cur.scientificName, cur.wikipediaUrl, lang);
      cur.commonName =
        (wiki.lang === lang &&
        wiki.title &&
        wiki.title.toLowerCase() !== cur.scientificName.toLowerCase()
          ? wiki.title
          : cur.fallbackCommonName) || cur.scientificName;
      cur.summary = wiki.extract;
      cur.wikiUrl = wiki.url;

      dom.speciesCommon.textContent = cur.commonName;
      dom.speciesSummary.textContent = cur.summary;
      dom.wikiLink.href = cur.wikiUrl;
    }
  }

  function renderGalleryDots(species) {
    dom.galleryDots.innerHTML = "";
    species.gallery.forEach((photo, idx) => {
      const btn = document.createElement("button");
      btn.className = `gallery-dot ${idx === state.currentPhotoIndex ? "active" : ""}`;
      btn.setAttribute("aria-label", `Plate ${idx + 1}`);
      btn.addEventListener("click", () => switchPhoto(idx));
      dom.galleryDots.appendChild(btn);
    });
    updatePhotoCounter(species);
  }

  function updatePhotoCounter(species) {
    const cur = String(state.currentPhotoIndex + 1).padStart(2, "0");
    const total = String(species.gallery.length).padStart(2, "0");
    dom.photoCounter.textContent = `${cur} / ${total}`;

    const dots = dom.galleryDots.querySelectorAll(".gallery-dot");
    dots.forEach((dot, i) => dot.classList.toggle("active", i === state.currentPhotoIndex));
  }

  async function switchPhoto(index) {
    const species = state.currentSpecies;
    if (!species || species.gallery.length <= 1 || state.isTransitioningPhoto) return;

    const targetIndex = (index + species.gallery.length) % species.gallery.length;
    const photo = species.gallery[targetIndex];
    state.isTransitioningPhoto = true;

    try {
      const verified = await preloadAndDecodeImage(photo.url);
      photo.width = verified.width;
      photo.height = verified.height;
      state.currentPhotoIndex = targetIndex;
      state.photoElapsedMs = 0;
      crossfadeBackground(photo);
      updatePhotoCounter(species);
    } catch {
      species.gallery.splice(targetIndex, 1);
      if (species.gallery.length > 0) {
        renderGalleryDots(species);
      }
    } finally {
      state.isTransitioningPhoto = false;
    }
  }

  function renderSpecies(species) {
    state.currentSpecies = species;
    state.currentPhotoIndex = 0;
    state.speciesElapsedMs = 0;
    state.photoElapsedMs = 0;
    state.issueCount += 1;
    localStorage.setItem(CONFIG.ISSUE_STORAGE_KEY, String(state.issueCount));

    dom.speciesCard.classList.add("transitioning");

    setTimeout(() => {
      dom.issueNumber.textContent = `ISSUE NO. ${String(state.issueCount).padStart(3, "0")}`;
      dom.taxonGroup.textContent = species.group;
      dom.speciesCommon.textContent = species.commonName;
      dom.speciesScientific.textContent = species.scientificName;
      dom.speciesSummary.textContent = species.summary;
      dom.wikiLink.href = species.wikiUrl;
      dom.obsLocation.textContent =
        species.gallery[0].location || (state.preferredLang === "vi" ? "Hệ sinh thái tự nhiên" : "Natural Habitat");

      if (species.conservationStatus) {
        dom.conservationBadge.textContent = species.conservationStatus;
        dom.conservationBadge.hidden = false;
        dom.statusSep.hidden = false;
      } else {
        dom.conservationBadge.hidden = true;
        dom.statusSep.hidden = true;
      }

      renderGalleryDots(species);
      dom.speciesCard.classList.remove("transitioning");
    }, 260);

    crossfadeBackground(species.gallery[0]);

    // Preload & decode sẵn các ảnh phụ để chuyển ảnh mượt tuyệt đối
    species.gallery.slice(1).forEach((p) => preloadAndDecodeImage(p.url).catch(() => {}));

    // Bắt đầu tải ngầm sinh vật tiếp theo ngay lập tức
    state.nextSpeciesPromise = buildNextSpecies();
  }

  async function advanceToNextSpecies() {
    dom.btnNext.disabled = true;
    try {
      const nextSpecies = state.nextSpeciesPromise
        ? await state.nextSpeciesPromise
        : await buildNextSpecies();
      renderSpecies(nextSpecies);
    } catch (err) {
      console.error(err);
      state.nextSpeciesPromise = buildNextSpecies();
    } finally {
      dom.btnNext.disabled = false;
    }
  }

  // =========================================================
  // VÒNG LẶP THỜI GIAN CHÍNH (60s LOÀI / 12s ẢNH)
  // =========================================================
  function startClockLoop() {
    const tick = (now) => {
      const delta = Math.min(now - state.lastTick, 1000);
      state.lastTick = now;

      if (!state.isPaused && state.currentSpecies) {
        state.speciesElapsedMs += delta;
        state.photoElapsedMs += delta;

        const remainingMs = Math.max(0, CONFIG.SPECIES_DURATION_MS - state.speciesElapsedMs);
        const secs = Math.ceil(remainingMs / 1000);
        const mm = String(Math.floor(secs / 60)).padStart(2, "0");
        const ss = String(secs % 60).padStart(2, "0");
        dom.countdownClock.textContent = `${mm}:${ss}`;
        dom.speciesProgress.style.width = `${(state.speciesElapsedMs / CONFIG.SPECIES_DURATION_MS) * 100}%`;

        if (state.speciesElapsedMs >= CONFIG.SPECIES_DURATION_MS) {
          state.speciesElapsedMs = 0;
          advanceToNextSpecies();
        } else if (
          state.currentSpecies.gallery.length > 1 &&
          state.photoElapsedMs >= CONFIG.PHOTO_DURATION_MS
        ) {
          state.photoElapsedMs = 0;
          switchPhoto(state.currentPhotoIndex + 1);
        }
      }

      requestAnimationFrame(tick);
    };

    requestAnimationFrame(tick);
  }

  // =========================================================
  // ĐIỀU KHIỂN, FULLSCREEN & WAKE LOCK
  // =========================================================
  function togglePause() {
    state.isPaused = !state.isPaused;
    dom.stage.classList.toggle("paused", state.isPaused);
    dom.pauseLabel.textContent = state.isPaused ? "PAUSED" : "LIVE";
  }

  function togglePureView() {
    state.isPureView = !state.isPureView;
    dom.stage.classList.toggle("pure-view", state.isPureView);
  }

  async function toggleFullscreen() {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
        if ("wakeLock" in navigator) {
          state.wakeLock = await navigator.wakeLock.request("screen");
        }
      } else {
        await document.exitFullscreen();
        if (state.wakeLock) {
          await state.wakeLock.release();
          state.wakeLock = null;
        }
      }
    } catch (err) {
      console.warn("Fullscreen/WakeLock notice:", err.message);
    }
  }

  function bindEvents() {
    dom.langEn.addEventListener("click", () => setPreferredLanguage("en"));
    dom.langVi.addEventListener("click", () => setPreferredLanguage("vi"));
    dom.btnPause.addEventListener("click", togglePause);
    dom.btnNext.addEventListener("click", advanceToNextSpecies);
    dom.btnHide.addEventListener("click", togglePureView);
    dom.btnRestoreUi.addEventListener("click", togglePureView);
    dom.btnFullscreen.addEventListener("click", toggleFullscreen);

    document.addEventListener("keydown", (e) => {
      if (e.code === "Space") {
        e.preventDefault();
        togglePause();
      } else if (e.code === "ArrowRight") {
        advanceToNextSpecies();
      } else if (e.code === "ArrowUp") {
        switchPhoto(state.currentPhotoIndex - 1);
      } else if (e.code === "ArrowDown") {
        switchPhoto(state.currentPhotoIndex + 1);
      } else if (e.key.toLowerCase() === "h") {
        togglePureView();
      } else if (e.key.toLowerCase() === "f") {
        toggleFullscreen();
      }
    });
  }

  // =========================================================
  // KHỞI CHẠY
  // =========================================================
  async function init() {
    applyStaticUiLanguage();
    bindEvents();
    try {
      const firstSpecies = await buildNextSpecies();
      renderSpecies(firstSpecies);
      dom.bootScreen.classList.add("hidden");
      startClockLoop();
    } catch (err) {
      dom.bootTitle.textContent =
        state.preferredLang === "en"
          ? "Unable to reach nature photography archive. Please reload."
          : "Không kết nối được tới máy chủ ảnh thiên nhiên. Hãy tải lại trang.";
      console.error(err);
    }
  }

  init();
})();