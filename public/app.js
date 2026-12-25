/**
 * 🕌 Namaz Vakitleri — Frontend Application
 * Handles geolocation, API calls, countdown timer, and UI rendering
 */

// ── Constants ──
const DEFAULT_COORDS = { lat: 41.0082, lng: 28.9784 }; // Istanbul
const STORAGE_KEY = 'namaz_vakitleri_coords';
const API_ENDPOINT = '/api/prayer-times';
const RESUME_REFRESH_COOLDOWN_MS = 5000; // Deduplicate simultaneous focus/visibility events
const COORD_CHANGE_THRESHOLD = 0.002; // ~200m threshold for silent GPS update

// Prayer icons
const PRAYER_ICONS = {
  Imsak: '🌙',
  Sunrise: '🌅',
  Dhuhr: '☀️',
  Asr: '🌤️',
  Maghrib: '🌇',
  Isha: '🌃'
};

// ── State ──
let countdownInterval = null;
let countdownTargetTime = 0;
let remainingSeconds = 0;
let currentData = null;
let lastFetchTime = 0;
let isRefreshing = false;
let swRegistration = null;
let lastCheckedMinute = -1;

// ── DOM Elements ──
const $ = (id) => document.getElementById(id);

const els = {
  loadingScreen: $('loading-screen'),
  app: $('app'),
  errorScreen: $('error-screen'),
  errorMessage: $('error-message'),
  locationName: $('location-name'),
  gregorianDate: $('gregorian-date'),
  hijriDate: $('hijri-date'),
  nextPrayerLabel: $('next-prayer-label'),
  nextPrayerName: $('next-prayer-name'),
  nextPrayerTime: $('next-prayer-time'),
  countdownHours: $('countdown-hours'),
  countdownMinutes: $('countdown-minutes'),
  countdownSeconds: $('countdown-seconds'),
  prayersList: $('prayers-list'),
  kerahatList: $('kerahat-list'),
  makruhAlert: $('makruh-alert'),
  makruhAlertTitle: $('makruh-alert-title'),
  makruhAlertDesc: $('makruh-alert-desc'),
  refreshBtn: $('refresh-location-btn'),
  updateLocationBtn: $('update-location-btn'),
  prayableStatus: $('prayable-status'),
  prayableIcon: $('prayable-icon'),
  prayableText: $('prayable-text')
};

// ── Initialization ──
document.addEventListener('DOMContentLoaded', init);

async function init() {
  // Register Service Worker for PWA / Add to Home Screen
  if ('serviceWorker' in navigator) {
    try {
      swRegistration = await navigator.serviceWorker.register('sw.js', {
        updateViaCache: 'none'
      });
      swRegistration.update().catch(() => {});
    } catch (e) {
      console.warn('SW registration failed:', e);
    }
  }

  // Bind manual refresh buttons
  els.refreshBtn.addEventListener('click', handleRefreshLocation);
  els.updateLocationBtn.addEventListener('click', handleRefreshLocation);

  // Auto-refresh whenever the user re-opens or returns to the app/tab/PWA
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      handleAppResume();
    }
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      handleAppResume(true);
    } else {
      handleAppResume();
    }
  });

  window.addEventListener('focus', () => {
    handleAppResume();
  });

  window.addEventListener('online', () => {
    handleAppResume(true);
  });

  await initialLoad();
}

async function initialLoad() {
  isRefreshing = true;
  setRefreshSpinner(true);

  try {
    const saved = getSavedCoords();

    if (saved) {
      // Give fresh GPS a quick 1.5s head start so if permission is already granted
      // we render once with the latest location; otherwise render immediately with
      // saved coords and let fresh GPS update silently in the background.
      updateLoadingText('Konum ve vakitler güncelleniyor...');
      const freshPromise = requestFreshPosition(8000);
      const quickCoords = await Promise.race([
        freshPromise,
        new Promise((resolve) => setTimeout(() => resolve(null), 1500))
      ]);

      if (quickCoords) {
        await loadPrayerTimes(quickCoords.lat, quickCoords.lng);
      } else {
        await loadPrayerTimes(saved.lat, saved.lng);
        // Let GPS finish in background and update if location changed
        freshPromise.then((freshCoords) => {
          if (freshCoords && hasCoordsChanged(saved, freshCoords)) {
            loadPrayerTimes(freshCoords.lat, freshCoords.lng, { silent: true });
          }
        });
      }
    } else {
      // First visit — wait for geolocation
      updateLoadingText('Konum tespit ediliyor...');
      const freshCoords = await requestFreshPosition(12000);
      if (freshCoords) {
        updateLoadingText('Vakitler yükleniyor...');
        await loadPrayerTimes(freshCoords.lat, freshCoords.lng);
      } else {
        showLocationFallbackInfo();
        await loadPrayerTimes(DEFAULT_COORDS.lat, DEFAULT_COORDS.lng);
      }
    }
  } catch (error) {
    console.error('Init error:', error);
    showError('Uygulama başlatılırken bir hata oluştu: ' + error.message);
  } finally {
    isRefreshing = false;
    setRefreshSpinner(false);
  }
}

/**
 * Automatically refreshes location & prayer times whenever the app is reopened
 * from background, tab switch, mobile home screen (PWA), or bfcache.
 */
async function handleAppResume(force = false) {
  // Immediately resync countdown to real wall-clock time
  if (countdownTargetTime > 0) {
    syncCountdownWithClock();
  }

  const now = Date.now();
  const countdownExpired = countdownTargetTime > 0 && now >= countdownTargetTime;

  if (isRefreshing) return;
  if (!force && !countdownExpired && lastFetchTime > 0 && (now - lastFetchTime) < RESUME_REFRESH_COOLDOWN_MS) {
    return;
  }

  isRefreshing = true;
  setRefreshSpinner(true);

  if (swRegistration) {
    swRegistration.update().catch(() => {});
  }

  try {
    const saved = getSavedCoords();
    const freshPromise = requestFreshPosition(6000);

    // Wait briefly for fresh GPS, fallback to saved/default so refresh stays snappy
    const quickCoords = await Promise.race([
      freshPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 1500))
    ]);

    const coordsToUse = quickCoords || saved || DEFAULT_COORDS;
    await loadPrayerTimes(coordsToUse.lat, coordsToUse.lng, { silent: Boolean(currentData) });

    if (!quickCoords) {
      freshPromise.then((freshCoords) => {
        if (freshCoords && hasCoordsChanged(coordsToUse, freshCoords)) {
          loadPrayerTimes(freshCoords.lat, freshCoords.lng, { silent: true });
        }
      });
    }
  } catch (error) {
    console.warn('Auto-refresh on resume failed:', error);
  } finally {
    isRefreshing = false;
    setRefreshSpinner(false);
  }
}

// ── Geolocation ──
function getSavedCoords() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed.lat && parsed.lng) return parsed;
    }
  } catch (e) {
    // Ignore parse errors
  }
  return null;
}

function saveCoords(lat, lng) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ lat, lng, timestamp: Date.now() }));
  } catch (e) {
    // localStorage might be full or blocked
  }
}

function clearSavedCoords() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (e) {
    // Ignore
  }
}

function hasCoordsChanged(a, b) {
  if (!a || !b) return true;
  return (
    Math.abs(a.lat - b.lat) > COORD_CHANGE_THRESHOLD ||
    Math.abs(a.lng - b.lng) > COORD_CHANGE_THRESHOLD
  );
}

/**
 * Requests fresh GPS coordinates (maximumAge: 0).
 * Resolves to { lat, lng } on success or null on failure/timeout.
 */
function requestFreshPosition(timeout = 10000) {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve(null);
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const coords = {
          lat: position.coords.latitude,
          lng: position.coords.longitude
        };
        saveCoords(coords.lat, coords.lng);
        resolve(coords);
      },
      (error) => {
        console.warn('Geolocation error:', error.message);
        resolve(null);
      },
      {
        enableHighAccuracy: true,
        timeout,
        maximumAge: 0
      }
    );
  });
}

function setRefreshSpinner(active) {
  if (!els.refreshBtn) return;
  els.refreshBtn.classList.toggle('is-refreshing', active);
}

function updateLoadingText(text) {
  const subtitle = document.querySelector('.loading-subtitle');
  if (subtitle) subtitle.textContent = text;
}

function showLocationFallbackInfo() {
  updateLoadingText('Varsayılan konum kullanılıyor (İstanbul)...');
}

// ── API Call ──
async function loadPrayerTimes(lat, lng, options = {}) {
  const { silent = false } = options;

  try {
    if (!silent) {
      updateLoadingText('Namaz vakitleri hesaplanıyor...');
    }

    const url = `${API_ENDPOINT}?lat=${lat}&lng=${lng}&_t=${Date.now()}`;
    const response = await fetch(url, { cache: 'no-store' });

    if (!response.ok) {
      throw new Error(`API hatası: ${response.status}`);
    }

    const data = await response.json();

    if (data.error) {
      throw new Error(data.error);
    }

    lastFetchTime = Date.now();
    currentData = data;
    renderUI(data);
    startCountdown(data.nextPrayer.remainingSeconds);

    if (!silent || els.app.classList.contains('hidden')) {
      showApp();
    }
  } catch (error) {
    console.error('API Error:', error);
    if (!silent || !currentData) {
      showError(error.message);
    }
  }
}

// ── UI Rendering ──
function renderUI(data) {
  renderHeader(data);
  renderHero(data.nextPrayer);
  renderPrayable(data.currentPrayable);
  renderPrayers(data.prayers);
  renderKerahat(data.makruh, data.currentMakruh);
  renderMakruhAlert(data.currentMakruh);
}

function renderHeader(data) {
  // Location
  const { district, city } = data.location;
  const locationText = district ? `${district}, ${city}` : city;
  els.locationName.textContent = locationText;

  // Dates
  els.gregorianDate.textContent = data.date.gregorian.formatted;
  els.hijriDate.textContent = data.date.hijri.formatted;
}

function renderHero(nextPrayer) {
  els.nextPrayerLabel.textContent = 'Bir sonraki';
  els.nextPrayerName.textContent = `${nextPrayer.name} Namazı`;
  els.nextPrayerTime.textContent = `Vakit: ${nextPrayer.time}`;
}

function renderPrayable(currentPrayable) {
  if (!currentPrayable || !els.prayableStatus) return;

  const statusEl = els.prayableStatus;
  const iconEl = els.prayableIcon;
  const textEl = els.prayableText;

  // Remove previous state classes
  statusEl.classList.remove('prayable-yes', 'prayable-no', 'prayable-kerahat');

  if (currentPrayable.prayable) {
    statusEl.classList.add('prayable-yes');
    iconEl.textContent = '✅';
    textEl.textContent = currentPrayable.message;
  } else if (currentPrayable.isKerahat) {
    statusEl.classList.add('prayable-kerahat');
    iconEl.textContent = '⚠️';
    textEl.textContent = currentPrayable.message;
  } else {
    statusEl.classList.add('prayable-no');
    iconEl.textContent = '⏳';
    textEl.textContent = currentPrayable.message;
  }
}

function renderPrayers(prayers) {
  els.prayersList.innerHTML = '';

  prayers.forEach((prayer, index) => {
    const card = document.createElement('div');
    card.className = `prayer-card ${prayer.status}`;
    card.style.animationDelay = `${index * 0.06}s`;

    const icon = PRAYER_ICONS[prayer.key] || '🕐';
    const badge = getBadgeHTML(prayer.status);

    card.innerHTML = `
      <div class="prayer-left">
        <div class="prayer-icon-wrap">${icon}</div>
        <span class="prayer-name">${prayer.name}</span>
      </div>
      <div class="prayer-right">
        <span class="prayer-time-value">${prayer.time}</span>
        ${badge}
      </div>
    `;

    els.prayersList.appendChild(card);
  });
}

function getBadgeHTML(status) {
  const badges = {
    passed: '<span class="prayer-badge badge-passed">Geçti</span>',
    active: '<span class="prayer-badge badge-active">Aktif</span>',
    waiting: '<span class="prayer-badge badge-waiting">Bekliyor</span>',
    kerahat: '<span class="prayer-badge badge-kerahat">Kerahat</span>'
  };
  return badges[status] || '';
}

function renderKerahat(makruh, currentMakruh) {
  els.kerahatList.innerHTML = '';

  makruh.forEach((period, index) => {
    const isActive = currentMakruh.active && currentMakruh.name === period.name;
    const card = document.createElement('div');
    card.className = `kerahat-card${isActive ? ' active-kerahat' : ''}`;
    card.style.animationDelay = `${index * 0.06}s`;

    // Calculate progress for the time period
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const totalDuration = period.endMin - period.startMin;
    let progress = 0;

    if (nowMinutes >= period.endMin) {
      progress = 100;
    } else if (nowMinutes >= period.startMin) {
      progress = Math.round(((nowMinutes - period.startMin) / totalDuration) * 100);
    }

    card.innerHTML = `
      <div class="kerahat-header">
        <span class="kerahat-name">${period.name}</span>
        <span class="kerahat-times">${period.start} — ${period.end}</span>
      </div>
      <p class="kerahat-desc">${period.description}</p>
      <div class="kerahat-progress">
        <div class="kerahat-progress-bar" style="width: ${progress}%"></div>
      </div>
    `;

    els.kerahatList.appendChild(card);
  });
}

function renderMakruhAlert(currentMakruh) {
  if (currentMakruh && currentMakruh.active) {
    els.makruhAlert.classList.remove('hidden');
    els.makruhAlertTitle.textContent = `⚠️ ${currentMakruh.name}`;
    els.makruhAlertDesc.textContent = `${currentMakruh.description}. Bitiş: ${currentMakruh.end} (${currentMakruh.remainingMinutes} dk kaldı)`;
  } else {
    els.makruhAlert.classList.add('hidden');
  }
}

// ── Countdown Timer (Wall-Clock Synced) ──
function startCountdown(seconds) {
  if (countdownInterval) {
    clearInterval(countdownInterval);
  }

  countdownTargetTime = Date.now() + Math.max(0, seconds) * 1000;
  remainingSeconds = Math.max(0, seconds);
  const now = new Date();
  lastCheckedMinute = now.getHours() * 60 + now.getMinutes();
  updateCountdownDisplay();

  countdownInterval = setInterval(() => {
    syncCountdownWithClock();
  }, 1000);
}

function syncCountdownWithClock() {
  const diffSeconds = Math.max(0, Math.round((countdownTargetTime - Date.now()) / 1000));
  remainingSeconds = diffSeconds;

  if (remainingSeconds <= 0) {
    clearInterval(countdownInterval);
    countdownInterval = null;
    countdownTargetTime = 0;
    updateCountdownDisplay();
    const coords = getSavedCoords() || DEFAULT_COORDS;
    loadPrayerTimes(coords.lat, coords.lng, { silent: Boolean(currentData) });
    return;
  }

  updateCountdownDisplay();

  // Check once per minute if a Kerahat boundary started/ended while the app remained open
  const now = new Date();
  const currentMinute = now.getHours() * 60 + now.getMinutes();
  if (currentMinute !== lastCheckedMinute) {
    lastCheckedMinute = currentMinute;
    if (currentData && Array.isArray(currentData.makruh)) {
      const hitBoundary = currentData.makruh.some(
        (m) => currentMinute === m.startMin || currentMinute === m.endMin + 1
      );
      if (hitBoundary && !isRefreshing) {
        const coords = getSavedCoords() || DEFAULT_COORDS;
        loadPrayerTimes(coords.lat, coords.lng, { silent: true });
      } else {
        renderKerahat(currentData.makruh, currentData.currentMakruh);
      }
    }
  }
}

function updateCountdownDisplay() {
  const hours = Math.floor(remainingSeconds / 3600);
  const minutes = Math.floor((remainingSeconds % 3600) / 60);
  const seconds = remainingSeconds % 60;

  const newHours = String(hours).padStart(2, '0');
  const newMinutes = String(minutes).padStart(2, '0');
  const newSeconds = String(seconds).padStart(2, '0');

  // Pulse animation on change
  if (els.countdownSeconds.textContent !== newSeconds) {
    els.countdownSeconds.classList.remove('pulse');
    void els.countdownSeconds.offsetWidth;
    els.countdownSeconds.classList.add('pulse');
  }

  if (els.countdownMinutes.textContent !== newMinutes) {
    els.countdownMinutes.classList.remove('pulse');
    void els.countdownMinutes.offsetWidth;
    els.countdownMinutes.classList.add('pulse');
  }

  if (els.countdownHours.textContent !== newHours) {
    els.countdownHours.classList.remove('pulse');
    void els.countdownHours.offsetWidth;
    els.countdownHours.classList.add('pulse');
  }

  els.countdownHours.textContent = newHours;
  els.countdownMinutes.textContent = newMinutes;
  els.countdownSeconds.textContent = newSeconds;
}

// ── Screen Management ──
function showApp() {
  els.loadingScreen.classList.add('fade-out');
  setTimeout(() => {
    els.loadingScreen.style.display = 'none';
    els.app.classList.remove('hidden');
    els.errorScreen.classList.add('hidden');
  }, 600);
}

function showError(message) {
  els.loadingScreen.style.display = 'none';
  els.app.classList.add('hidden');
  els.errorScreen.classList.remove('hidden');
  els.errorMessage.textContent = message || 'Namaz vakitleri yüklenemedi.';
}

// ── Manual Location Refresh ──
async function handleRefreshLocation() {
  if (isRefreshing) return;
  isRefreshing = true;
  setRefreshSpinner(true);
  clearSavedCoords();

  // Show loading
  els.app.classList.add('hidden');
  els.loadingScreen.style.display = 'flex';
  els.loadingScreen.classList.remove('fade-out');
  updateLoadingText('Konum güncelleniyor...');

  if (countdownInterval) {
    clearInterval(countdownInterval);
    countdownInterval = null;
  }

  try {
    const freshCoords = await requestFreshPosition(10000);
    const coords = freshCoords || DEFAULT_COORDS;
    await loadPrayerTimes(coords.lat, coords.lng);
  } catch (error) {
    showError(error.message);
  } finally {
    isRefreshing = false;
    setRefreshSpinner(false);
  }
}
