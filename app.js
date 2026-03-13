/* ════════════════════════════════════════════
   FoodScanner — app.js
   OpenFoodFacts API Integration + ZXing Barcode
   ════════════════════════════════════════════ */

'use strict';

// ─── Constants ───────────────────────────────
// India-specific server (primary) — best for GS1 India prefix 890
const API_IN_V2 = 'https://in.openfoodfacts.org/api/v2/product';
const API_IN_V0 = 'https://in.openfoodfacts.org/api/v0/product';
// World server (fallback) — catches imports or untagged products
const API_WORLD_V2 = 'https://world.openfoodfacts.org/api/v2/product';
const API_WORLD_V0 = 'https://world.openfoodfacts.org/api/v0/product';

// Edamam Food Database API (secondary fallback)
// Get these at https://developer.edamam.com/edamam-docs-recipe-api
const EDAMAM_APP_ID = ''; // <<< USER MUST FILL THIS IN
const EDAMAM_APP_KEY = ''; // <<< USER MUST FILL THIS IN

// GS1 India: barcodes starting with 890 are Indian-manufactured products
const GS1_INDIA_PREFIX = '890';
const FIELDS = [
  'product_name', 'brands', 'image_url', 'image_front_url',
  'nutriscore_grade', 'nova_group', 'ecoscore_grade',
  'nutriments', 'ingredients_text', 'allergens_tags',
  'labels_tags', 'categories_tags', 'quantity', 'packaging',
  'code'
].join(',');
const REQ_HEADERS = {
  'User-Agent': 'FoodScanner/1.0 (Web App; contact@foodscanner.app)',
  'Accept': 'application/json',
};
const FETCH_TIMEOUT_MS = 15000;   // 15 seconds
const HISTORY_KEY = 'foodscanner_history';
const MAX_HISTORY = 20;

// ─── State ───────────────────────────────────
let scanner = null;
let scanning = false;
let currentView = 'scanner';
let lastBarcode = null;

// ─── DOM refs ────────────────────────────────
const $ = id => document.getElementById(id);

const views = {
  scanner: $('view-scanner'),
  loading: $('view-loading'),
  product: $('view-product'),
  history: $('view-history'),
  error: $('view-error'),
};

const cameraFeed = $('cameraFeed');
const cameraWrap = $('cameraWrap');
const cameraStatus = $('cameraStatus');
const startScanBtn = $('startScanBtn');
const stopScanBtn = $('stopScanBtn');
const barcodeInput = $('barcodeInput');
const searchBtn = $('searchBtn');
const backBtn = $('backBtn');
const productCard = $('productCard');
const retryBtn = $('retryBtn');
const historyList = $('historyList');
const historyEmpty = $('historyEmpty');
const historyBadge = $('historyBadge');
const clearHistBtn = $('clearHistoryBtn');
const loadingBarcode = $('loadingBarcode');
const errorTitle = $('errorTitle');
const errorMsg = $('errorMsg');

// ─── View Router ─────────────────────────────
function showView(name) {
  Object.values(views).forEach(v => v.classList.remove('active'));
  if (views[name]) views[name].classList.add('active');
  currentView = name;

  // Update bottom nav
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === name);
  });
}

// ─── Bottom Nav ──────────────────────────────
document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.view;
    if (target === 'history') renderHistory();
    showView(target);
  });
});

// ─── Barcode Scanner ─────────────────────────
async function startScanner() {
  if (scanning) return;

  // Check ZXing availability
  if (typeof ZXing === 'undefined') {
    showError('Library Error', 'Barcode library failed to load. Please check your internet connection.');
    return;
  }

  try {
    const codeReader = new ZXing.BrowserMultiFormatReader();
    scanner = codeReader;

    // Show camera status placeholder removed
    cameraStatus.classList.add('hide');
    document.querySelector('.laser').classList.remove('hide');

    scanning = true;
    startScanBtn.classList.add('hidden');
    stopScanBtn.classList.remove('hidden');

    await codeReader.decodeFromVideoDevice(null, cameraFeed, (result, err) => {
      if (result) {
        const raw = result.getText();
        // Sanitize: keep only digits (EAN/UPC barcodes are all-numeric)
        const code = raw.replace(/\D/g, '');
        if (code.length >= 6) {
          stopScanner();
          handleBarcode(code);
        }
      }
      // err is just "not found yet", ignore it
    });
  } catch (err) {
    scanning = false;
    startScanBtn.classList.remove('hidden');
    stopScanBtn.classList.add('hidden');
    cameraStatus.classList.remove('hide');
    document.querySelector('.laser').classList.add('hide');

    let msg = 'Camera access denied or not available.';
    if (err.name === 'NotAllowedError') msg = 'Camera permission denied. Please allow camera access and try again.';
    else if (err.name === 'NotFoundError') msg = 'No camera found on this device.';
    showError('Camera Unavailable', msg);
  }
}

function stopScanner() {
  if (scanner) {
    scanner.reset();
    scanner = null;
  }
  scanning = false;
  startScanBtn.classList.remove('hidden');
  stopScanBtn.classList.add('hidden');
  document.querySelector('.laser').classList.add('hide');
  cameraStatus.classList.remove('hide');

  // Stop all video tracks
  if (cameraFeed.srcObject) {
    cameraFeed.srcObject.getTracks().forEach(t => t.stop());
    cameraFeed.srcObject = null;
  }
}

startScanBtn.addEventListener('click', startScanner);
stopScanBtn.addEventListener('click', stopScanner);

// ─── Manual Entry ────────────────────────────
searchBtn.addEventListener('click', () => {
  const val = barcodeInput.value.trim();
  if (!val) { barcodeInput.focus(); return; }
  handleBarcode(val);
});

barcodeInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') searchBtn.click();
});

// Example quick-picks
document.querySelectorAll('.barcode-example').forEach(el => {
  el.addEventListener('click', () => {
    barcodeInput.value = el.dataset.code;
    handleBarcode(el.dataset.code);
  });
});

// ─── Core Flow: Fetch & Show Product ─────────
async function handleBarcode(barcode) {
  // Strip any non-digit characters that camera decoder might add
  barcode = barcode.replace(/\D/g, '') || barcode.trim();
  lastBarcode = barcode;
  loadingBarcode.textContent = barcode;
  showView('loading');

  try {
    const product = await fetchProduct(barcode);
    if (!product) {
      showError('Product Not Found',
        `Barcode "${barcode}" was not found in the OpenFoodFacts database. ` +
        'This product may not be catalogued yet. Try a different product or check the barcode number.');
      return;
    }
    addToHistory(product, barcode);
    renderProduct(product, barcode);
    showView('product');
  } catch (err) {
    console.error('Fetch error:', err);
    let title = 'Network Error';
    let msg = 'Could not reach OpenFoodFacts. Please check your internet connection and try again.';
    if (err.name === 'AbortError') {
      title = 'Request Timed Out';
      msg = 'The server took too long to respond. Check your connection and tap "Try Again".';
    } else if (err.message && err.message.includes('Failed to fetch')) {
      msg = 'Could not connect to the OpenFoodFacts server. Make sure you are online.';
    } else if (err.message && err.message.startsWith('HTTP')) {
      msg = `Server returned an error (${err.message}). Please try again in a moment.`;
    }
    showError(title, msg);
  }
}

// Fetch with timeout + User-Agent header + v0 fallback
async function fetchWithTimeout(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: REQ_HEADERS,
      signal: controller.signal,
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchProduct(barcode) {
  // ── Step 1: Try India server (in.openfoodfacts.org) first ──────────────
  // This server is optimised for products sold in India, including GS1-890.
  let url = `${API_IN_V2}/${barcode}.json?fields=${FIELDS}`;
  let res;
  try {
    res = await fetchWithTimeout(url);
  } catch (err) {
    throw err;  // timeout / hard network error — surface immediately
  }

  // If India v2 fails, try India v0
  if (!res.ok) {
    console.warn(`IN v2 returned ${res.status}, trying IN v0`);
    url = `${API_IN_V0}/${barcode}.json`;
    try { res = await fetchWithTimeout(url); } catch (err) { throw err; }
  }

  if (res.ok) {
    const data = await res.json();
    if (data.status === 1 && data.product) {
      console.info('Product found on in.openfoodfacts.org');
      return data.product;
    }
  }

  // ── Step 2: Fallback to world.openfoodfacts.org ─────────────────────────
  // Catches imported products, or those not yet tagged to India.
  console.warn('Not found on IN server — falling back to world.openfoodfacts.org');
  url = `${API_WORLD_V2}/${barcode}.json?fields=${FIELDS}`;
  try {
    res = await fetchWithTimeout(url);
  } catch (err) { throw err; }

  if (!res.ok) {
    url = `${API_WORLD_V0}/${barcode}.json`;
    res = await fetchWithTimeout(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  const data = await res.json();
  if (data.status === 1 && data.product) {
    console.info('Product found on world.openfoodfacts.org');
    return data.product;
  }

  // ── Step 3: Fallback to Edamam Food Database API ────────────────────────
  // The user requested the Edamam Nutrition Analysis API, but it only accepts
  // ingredient text (e.g. "1 cup rice"). For UPC/barcode lookups, we use the
  // Edamam Food Database API.
  console.info('Not found on OFF servers — falling back to Edamam Food Database');
  return await fetchEdamam(barcode);
}

// Helper to fetch from Edamam and normalize to OFF format
async function fetchEdamam(barcode) {
  if (!EDAMAM_APP_ID || !EDAMAM_APP_KEY) {
    console.warn('Edamam API credentials missing. Skipping Edamam fallback.');
    return null;
  }

  const url = `https://api.edamam.com/api/food-database/v2/parser?upc=${barcode}&app_id=${EDAMAM_APP_ID}&app_key=${EDAMAM_APP_KEY}`;

  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return null;

    const data = await res.json();
    if (!data.hints || data.hints.length === 0) return null;

    const food = data.hints[0].food;
    const n = food.nutrients || {};

    // Map Edamam format to OpenFoodFacts format so our UI can render it seamlessly
    return {
      _source: 'edamam',
      product_name: food.label || 'Unknown Product',
      brands: food.brand || '',
      image_url: food.image || '',
      ingredients_text: food.foodContentsLabel || '',
      labels_tags: food.healthLabels || [], // Edamam provides diet/health labels like VEGAN
      nutriscore_grade: 'unknown',
      nova_group: 'unknown',
      ecoscore_grade: 'unknown',
      nutriments: {
        'energy-kcal_100g': n.ENERC_KCAL,
        'fat_100g': n.FAT,
        'carbohydrates_100g': n.CHOCDF,
        'fiber_100g': n.FIBTG,
        'proteins_100g': n.PROCNT,
      }
    };
  } catch (err) {
    console.warn('Edamam fetch failed:', err);
    return null;
  }
}

// ─── Product Renderer ────────────────────────
function renderProduct(p, barcode) {
  const name = p.product_name || 'Unknown Product';
  const brand = p.brands || '';
  const qty = p.quantity || '';
  const imgUrl = p.image_url || p.image_front_url || '';

  const nutri = (p.nutriscore_grade || '').toLowerCase();
  const nova = p.nova_group;
  const eco = (p.ecoscore_grade || '').toLowerCase();

  // Allergens: extract from tags like "en:gluten" → "gluten"
  const allergens = (p.allergens_tags || []).map(t => t.replace(/^[a-z]{2}:/, '').replace(/-/g, ' '));

  // Labels: organic, vegan, etc.
  const labels = (p.labels_tags || [])
    .map(t => t.replace(/^[a-z]{2}:/, '').replace(/-/g, ' '))
    .filter(t => t.length < 40)
    .slice(0, 8);

  const n = p.nutriments || {};
  const isIndian = barcode.startsWith(GS1_INDIA_PREFIX);

  productCard.innerHTML = `
    < !--Hero -->
    <div class="prod-hero pop-in">
      <div class="prod-image-wrap">
        ${imgUrl
      ? `<img src="${imgUrl}" alt="${name}" loading="lazy" />`
      : `<span class="prod-image-placeholder">🛒</span>`
    }
      </div>
      <div class="prod-meta">
        <div class="prod-name">${escHtml(name)}</div>
        ${brand ? `<div class="prod-brand">${escHtml(brand)}</div>` : ''}
        ${qty ? `<div class="prod-qty">${escHtml(qty)}</div>` : ''}
        <div style="display:flex;align-items:center;gap:8px;margin-top:4px;flex-wrap:wrap;">
          <div class="prod-barcode">${barcode}</div>
          ${isIndian ? `<span class="india-badge">🇮🇳 GS1 India</span>` : ''}
        </div>
      </div>
    </div>

    <!--Ratings Row-- >
    <div class="ratings-row pop-in">
      ${renderNutriBlock(nutri)}
      ${renderNovaBlock(nova)}
      ${renderEcoBlock(eco)}
    </div>

    <!--Nutrition Facts-- >
    ${renderNutritionCard(n)}

    < !--Ingredients -->
    ${p.ingredients_text ? `
    <div class="section-card pop-in">
      <div class="section-heading">🧪 Ingredients</div>
      <div class="ingredients-text">${escHtml(p.ingredients_text)}</div>
    </div>` : ''
    }

    < !--Allergens -->
    ${allergens.length ? `
    <div class="section-card pop-in">
      <div class="section-heading">⚠️ Allergens</div>
      <div class="allergens-wrap">
        ${allergens.map(a => `<span class="allergen-chip">${escHtml(a)}</span>`).join('')}
      </div>
    </div>` : ''
    }

    < !--Labels -->
    ${labels.length ? `
    <div class="section-card pop-in">
      <div class="section-heading">🏷️ Labels & Certifications</div>
      <div class="labels-wrap">
        ${labels.map(l => `<span class="label-pill">${escHtml(l)}</span>`).join('')}
      </div>
    </div>` : ''
    }

    < !--Attribution -->
    <p style="text-align:center;font-size:0.72rem;color:var(--text-muted);padding:0 16px 8px;">
      ${p._source === 'edamam'
      ? `Data from <a href="https://developer.edamam.com/food-database-api" target="_blank" rel="noopener" style="color:var(--accent-2);text-decoration:none;">Edamam Food Database API</a>`
      : `Data from <a href="https://world.openfoodfacts.org/product/${barcode}" target="_blank" rel="noopener" style="color:var(--accent-2);text-decoration:none;">OpenFoodFacts</a> · Open Database License`
    }
    </p>
  `;
}

function renderNutriBlock(grade) {
  const labels = { a: 'Excellent', b: 'Good', c: 'Fair', d: 'Poor', e: 'Bad' };
  const known = ['a', 'b', 'c', 'd', 'e'].includes(grade);
  return `
    < div class="rating-block" >
      <div class="rating-label">Nutri-Score</div>
      <div class="score-badge nutri-badge ${known ? `nutri-${grade}` : 'nutri-unknown'}">
        ${known ? grade.toUpperCase() : '?'}
      </div>
      <div class="nova-desc">${known ? labels[grade] : 'Not rated'}</div>
    </div > `;
}

function renderNovaBlock(group) {
  const novaDesc = {
    1: 'Unprocessed',
    2: 'Culinary',
    3: 'Processed',
    4: 'Ultra-processed'
  };
  const valid = [1, 2, 3, 4].includes(Number(group));
  const n = Number(group);
  return `
    < div class="rating-block" >
      <div class="rating-label">NOVA</div>
      <div class="score-badge nova-badge ${valid ? `nova-${n}` : 'nutri-unknown'}">
        ${valid ? n : '?'}
      </div>
      <div class="nova-desc">${valid ? novaDesc[n] : 'Not rated'}</div>
    </div > `;
}

function renderEcoBlock(grade) {
  const labels = { a: 'Very Low', b: 'Low', c: 'Moderate', d: 'High', e: 'Very High' };
  const known = ['a', 'b', 'c', 'd', 'e'].includes(grade);
  return `
    < div class="rating-block" >
      <div class="rating-label">Eco-Score</div>
      <div class="score-badge eco-badge ${known ? `eco-${grade}` : 'eco-unknown'}">
        ${known ? grade.toUpperCase() : '?'}
      </div>
      <div class="nova-desc">${known ? labels[grade] + ' impact' : 'Not rated'}</div>
    </div > `;
}

function renderNutritionCard(n) {
  const rows = [
    { label: '🔥 Energy', key: 'energy-kcal', unit: 'kcal', max: 800 },
    { label: '🧈 Fat', key: 'fat', unit: 'g', max: 30 },
    { label: '↳ Saturated Fat', key: 'saturated-fat', unit: 'g', max: 10 },
    { label: '🍞 Carbs', key: 'carbohydrates', unit: 'g', max: 75 },
    { label: '↳ Sugars', key: 'sugars', unit: 'g', max: 25 },
    { label: '🌾 Fiber', key: 'fiber', unit: 'g', max: 10 },
    { label: '💪 Protein', key: 'proteins', unit: 'g', max: 30 },
    { label: '🧂 Salt', key: 'salt', unit: 'g', max: 2 },
  ];

  const rowsHtml = rows.map(r => {
    const raw = n[`${r.key} _100g`];
    const val = (raw !== undefined && raw !== null) ? parseFloat(raw) : null;
    const display = val !== null ? `${formatNum(val)} ${r.unit} ` : '—';
    const pct = val !== null ? Math.min((val / r.max) * 100, 100) : 0;
    return `
    < div class="nutrition-row" >
        <span class="nutr-name">${r.label}</span>
        <div class="nutr-bar-wrap">
          <div class="nutr-bar">
            <div class="nutr-bar-fill" style="width:${pct}%"></div>
          </div>
          <span class="nutr-value">${display}</span>
        </div>
      </div > `;
  }).join('');

  return `
    < div class="section-card pop-in" >
      <div class="section-heading">📊 Nutrition per 100g</div>
      <div class="nutrition-table">${rowsHtml}</div>
    </div > `;
}

// ─── History ─────────────────────────────────
function loadHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); }
  catch { return []; }
}

function saveHistory(h) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(h));
}

function addToHistory(product, barcode) {
  let h = loadHistory();
  // Remove duplicate
  h = h.filter(item => item.barcode !== barcode);
  h.unshift({
    barcode,
    name: product.product_name || 'Unknown Product',
    brand: product.brands || '',
    image: product.image_url || product.image_front_url || '',
    nutri: (product.nutriscore_grade || '').toLowerCase(),
    nova: product.nova_group,
    eco: (product.ecoscore_grade || '').toLowerCase(),
    ts: Date.now(),
  });
  if (h.length > MAX_HISTORY) h = h.slice(0, MAX_HISTORY);
  saveHistory(h);
  updateHistoryBadge(h.length);
}

function updateHistoryBadge(count) {
  if (count > 0) {
    historyBadge.textContent = count;
    historyBadge.classList.remove('hidden');
  } else {
    historyBadge.classList.add('hidden');
  }
}

function renderHistory() {
  const h = loadHistory();
  updateHistoryBadge(h.length);
  historyList.innerHTML = '';

  if (h.length === 0) {
    historyEmpty.classList.remove('hidden');
    return;
  }
  historyEmpty.classList.add('hidden');

  h.forEach(item => {
    const div = document.createElement('div');
    div.className = 'history-item';
    div.innerHTML = `
    < div class="history-thumb" >
      ${item.image
        ? `<img src="${item.image}" alt="${escHtml(item.name)}" loading="lazy" />`
        : '🛒'
      }
      </div >
      <div class="history-info">
        <div class="history-name">${escHtml(item.name)}</div>
        <div class="history-brand">${escHtml(item.brand || item.barcode)}</div>
      </div>
      <div class="history-scores">
        ${item.nutri ? `<span class="mini-badge nutri-${item.nutri}">${item.nutri.toUpperCase()}</span>` : ''}
        ${item.nova ? `<span class="mini-badge nova-${item.nova}">${item.nova}</span>` : ''}
      </div>`;
    div.addEventListener('click', () => handleBarcode(item.barcode));
    historyList.appendChild(div);
  });
}

clearHistBtn.addEventListener('click', () => {
  localStorage.removeItem(HISTORY_KEY);
  updateHistoryBadge(0);
  renderHistory();
});

// ─── Back / Retry / Error ────────────────────
backBtn.addEventListener('click', () => {
  showView('scanner');
  barcodeInput.value = '';
});

retryBtn.addEventListener('click', () => {
  if (lastBarcode) {
    // Re-try the last barcode instead of going back empty-handed
    handleBarcode(lastBarcode);
  } else {
    showView('scanner');
    barcodeInput.value = '';
  }
});

function showError(title, msg) {
  errorTitle.textContent = title;
  errorMsg.textContent = msg;
  showView('error');
}

// ─── Helpers ─────────────────────────────────
function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNum(n) {
  if (Number.isInteger(n) || n === 0) return String(n);
  return parseFloat(n.toFixed(1)).toString();
}

// ─── Init ────────────────────────────────────
(function init() {
  updateHistoryBadge(loadHistory().length);
  showView('scanner');
})();
