// content.js

// ---- EXT API ALIAS (Firefox + Chrome) ----
const ext = typeof browser !== "undefined" ? browser : chrome;

// ---- CONFIG ----
const BUCKET_COUNT = 200; // more buckets = higher resolution
const SAVE_THROTTLE_MS = 5000; // how often we write to storage at most
const STORAGE_PREFIX = "ytSegmentProgress_";

// ---- STATE ----
let currentVideoId = null;
let currentVideoEl = null;
let watchedBuckets = new Array(BUCKET_COUNT).fill(false);
let lastSavedAt = 0;
let timeUpdateHandler = null;
let visibilityHandler = null;
let urlPollInterval = null;

// ---- UTILITIES ----

function getVideoIdFromUrl(urlString) {
  try {
    const url = new URL(urlString);
    if (url.hostname.includes("youtube.com")) {
      return url.searchParams.get("v");
    }
    return null;
  } catch (e) {
    return null;
  }
}

function storageKeyForVideo(videoId) {
  return STORAGE_PREFIX + videoId;
}

function encodeBuckets(buckets) {
  // Boolean[] -> "010101..."
  return buckets.map((b) => (b ? "1" : "0")).join("");
}

function decodeBuckets(str) {
  if (!str || typeof str !== "string") {
    return new Array(BUCKET_COUNT).fill(false);
  }
  const arr = new Array(BUCKET_COUNT).fill(false);
  for (let i = 0; i < Math.min(str.length, BUCKET_COUNT); i++) {
    arr[i] = str[i] === "1";
  }
  return arr;
}

function now() {
  return Date.now();
}

// ---- STORAGE ----

function loadProgress(videoId) {
  return new Promise((resolve) => {
    const key = storageKeyForVideo(videoId);
    ext.storage.local
      .get(key)
      .then((result) => {
        const record = result[key];
        if (!record || !record.buckets) {
          resolve(new Array(BUCKET_COUNT).fill(false));
        } else {
          resolve(decodeBuckets(record.buckets));
        }
      })
      .catch(() => {
        resolve(new Array(BUCKET_COUNT).fill(false));
      });
  });
}

function saveProgress(videoId, buckets, duration) {
  const key = storageKeyForVideo(videoId);
  const data = {
    buckets: encodeBuckets(buckets),
    bucketCount: BUCKET_COUNT,
    lastUpdated: Date.now(),
    duration: duration || null,
  };
  ext.storage.local.set({ [key]: data }).catch(() => {});
}

// ---- DOM HELPERS ----

function injectStyles() {
  if (document.getElementById("yt-segment-progress-style")) return;

  const style = document.createElement("style");
  style.id = "yt-segment-progress-style";
  style.textContent = `
    .yt-segment-progress-overlay {
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      display: flex;
      z-index: 10;
      mix-blend-mode: screen;
    }
    .yt-segment-progress-overlay-segment {
      flex: 1 1 auto;
      height: 100%;
      opacity: 0.5;
    }
    .yt-segment-progress-overlay-segment.watched {
      background-color: #00ff00; /* watched = green tint */
    }
    .yt-segment-progress-overlay-segment.unwatched {
      background-color: transparent;
    }
  `;
  document.head.appendChild(style);
}

function getProgressBarElement() {
  // Try common YouTube progress bar selectors
  const bar =
    document.querySelector(".ytp-progress-bar") ||
    document.querySelector(".ytp-progress-bar-container");

  return bar || null;
}

function ensureOverlay(progressBar) {
  if (!progressBar) return null;

  let overlay = progressBar.querySelector(".yt-segment-progress-overlay");

  const computedPos = window.getComputedStyle(progressBar).position;
  if (computedPos === "static") {
    progressBar.style.position = "relative";
  }

  if (!overlay) {
    overlay = document.createElement("div");
    overlay.className = "yt-segment-progress-overlay";
    progressBar.appendChild(overlay);
  }

  return overlay;
}

function renderBuckets(videoEl) {
  const progressBar = getProgressBarElement();
  if (!progressBar) return;

  const overlay = ensureOverlay(progressBar);
  if (!overlay) return;

  overlay.innerHTML = "";

  for (let i = 0; i < BUCKET_COUNT; i++) {
    const seg = document.createElement("div");
    seg.className =
      "yt-segment-progress-overlay-segment " +
      (watchedBuckets[i] ? "watched" : "unwatched");
    overlay.appendChild(seg);
  }
}

// ---- MAIN TRACKING LOGIC ----

function handleTimeUpdate() {
  if (!currentVideoEl || !currentVideoId) return;
  const duration = currentVideoEl.duration;
  const t = currentVideoEl.currentTime;

  if (!duration || !isFinite(duration) || duration <= 0) return;
  if (t < 0 || t > duration) return;

  let bucketIndex = Math.floor((t / duration) * BUCKET_COUNT);
  if (bucketIndex < 0) bucketIndex = 0;
  if (bucketIndex >= BUCKET_COUNT) bucketIndex = BUCKET_COUNT - 1;

  if (!watchedBuckets[bucketIndex]) {
    watchedBuckets[bucketIndex] = true;
    renderBuckets(currentVideoEl);

    const nowTs = now();
    if (nowTs - lastSavedAt > SAVE_THROTTLE_MS) {
      lastSavedAt = nowTs;
      saveProgress(currentVideoId, watchedBuckets, duration);
    }
  }

  if (Math.abs(duration - t) < 0.5 || currentVideoEl.ended) {
    let changed = false;
    for (let i = 0; i < BUCKET_COUNT; i++) {
      if (!watchedBuckets[i]) {
        watchedBuckets[i] = true;
        changed = true;
      }
    }
    if (changed) {
      renderBuckets(currentVideoEl);
      saveProgress(currentVideoId, watchedBuckets, duration);
    }
  }
}

function attachToVideo(videoId) {
  injectStyles();

  if (currentVideoEl && timeUpdateHandler) {
    currentVideoEl.removeEventListener("timeupdate", timeUpdateHandler);
  }
  if (visibilityHandler) {
    document.removeEventListener("visibilitychange", visibilityHandler);
  }

  currentVideoId = videoId;
  currentVideoEl = null;
  watchedBuckets = new Array(BUCKET_COUNT).fill(false);
  lastSavedAt = 0;
  timeUpdateHandler = null;
  visibilityHandler = null;

  if (!videoId) return;

  const tryAttach = () => {
    const video = document.querySelector("video");
    if (!video || !video.duration) {
      setTimeout(tryAttach, 500);
      return;
    }

    currentVideoEl = video;

    loadProgress(videoId).then((savedBuckets) => {
      watchedBuckets = savedBuckets;
      renderBuckets(currentVideoEl);

      timeUpdateHandler = handleTimeUpdate;
      currentVideoEl.addEventListener("timeupdate", timeUpdateHandler);

      visibilityHandler = () => {
        if (document.visibilityState === "hidden" && currentVideoEl) {
          saveProgress(currentVideoId, watchedBuckets, currentVideoEl.duration);
        }
      };
      document.addEventListener("visibilitychange", visibilityHandler);
    });
  };

  tryAttach();
}

function startUrlPolling() {
  let lastVideoId = getVideoIdFromUrl(location.href);
  if (lastVideoId) {
    attachToVideo(lastVideoId);
  }

  if (urlPollInterval) clearInterval(urlPollInterval);

  urlPollInterval = setInterval(() => {
    const vid = getVideoIdFromUrl(location.href);
    if (vid !== lastVideoId) {
      lastVideoId = vid;
      attachToVideo(vid);
    }
  }, 1000);
}

// ---- INIT ----
(function init() {
  if (!location.hostname.includes("youtube.com")) return;
  startUrlPolling();
})();
