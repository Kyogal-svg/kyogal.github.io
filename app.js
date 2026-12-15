'use strict';

const DB_NAME = 'lm-ean-pwa-db';
const DB_VERSION = 1;
let db = null;
let camStream = null;
let scanTimer = null;
let detector = null;
let catalogVersion = localStorage.getItem('lm_ean_cat_ver') || 'sem-carga';

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeCsvCell(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ');
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

// ── Validação GTIN / EAN (preserva texto e zeros à esquerda)
function calcGtinCheckDigit(digitsWithoutCheck) {
  let sum = 0;
  for (let i = digitsWithoutCheck.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) {
    sum += Number(digitsWithoutCheck[i]) * w;
  }
  return String((10 - (sum % 10)) % 10);
}

function normalizeGtin(raw) {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (!digits) return { ok: false, reason: 'Vazio' };
  if ([8, 12, 13, 14].includes(digits.length)) {
    const expected = calcGtinCheckDigit(digits.slice(0, -1));
    if (expected !== digits.slice(-1)) {
      return { ok: false, raw: digits, reason: 'Dígito verificador inválido' };
    }
    const ean13 = digits.length === 12 ? '0' + digits : digits.length === 14 && digits[0] === '0' ? digits.slice(1) : digits;
    return { ok: true, raw: digits, normalized: ean13, length: digits.length };
  }
  // Pode ser código LM (6 a 10 dígitos sem dígito GTIN)
  if (digits.length >= 6 && digits.length <= 10) {
    return { ok: true, raw: digits, normalized: digits, isLmCandidate: true };
  }
  return { ok: false, raw: digits, reason: `Tamanho não reconhecido (${digits.length} dígitos)` };
}

// ── IndexedDB
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('catalog')) {
        const st = d.createObjectStore('catalog', { keyPath: 'id' });
        st.createIndex('by_lm', 'lm', { unique: false });
        st.createIndex('by_ean', 'ean', { unique: false });
      }
      if (!d.objectStoreNames.contains('audits')) {
        d.createObjectStore('audits', { keyPath: 'uuid' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txGetAll(storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function txPut(storeName, item) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function txClear(storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ── Busca & Registro de Auditoria
async function lookupCode(rawInput, symbology = 'manual') {
  const norm = normalizeGtin(rawInput);
  const all = await txGetAll('catalog');
  const needle = norm.ok ? norm.normalized : String(rawInput || '').trim();
  const rawDigits = String(rawInput || '').replace(/\D+/g, '');

  const match = all.find(
    (item) =>
      (item.ean && (item.ean === needle || item.ean === rawDigits)) ||
      (item.lm && (item.lm === needle || item.lm === rawDigits))
  );

  const event = {
    uuid: crypto.randomUUID ? crypto.randomUUID() : `ev-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    timestamp: new Date().toISOString(),
    loja: ($('loja-select').value || 'Não informada').trim(),
    rawCode: String(rawInput || '').trim(),
    normalizedCode: norm.ok ? norm.normalized : '',
    symbology,
    validGtin: norm.ok && !norm.isLmCandidate,
    matched: Boolean(match),
    lm: match ? match.lm : (norm.isLmCandidate ? norm.normalized : ''),
    ean: match ? match.ean : (norm.ok && !norm.isLmCandidate ? norm.normalized : ''),
    descricao: match ? match.descricao : '',
    catalogVersion,
    obs: ''
  };

  await txPut('audits', event);
  renderScanResult(event, norm);
  await refreshQueueView();
}

function renderScanResult(ev, norm) {
  const box = $('scan-result');
  const cls = ev.matched ? '' : norm.ok ? 'warn' : 'err';
  const title = ev.matched
    ? `✔ Encontrado: ${esc(ev.descricao || 'Sem descrição')}`
    : norm.ok
      ? '⚠ Código válido, mas ausente no catálogo local'
      : `✖ Código inválido (${esc(norm.reason || 'formato')})`;

  box.innerHTML = `
    <div class="result-box ${cls}">
      <strong>${title}</strong>
      <div class="hint">LM: <code>${esc(ev.lm || '–')}</code> · EAN: <code>${esc(ev.ean || '–')}</code> · Formato: ${esc(ev.symbology)}</div>
      <div class="hint">Registrado na fila offline (${esc(ev.loja)})</div>
      <label style="margin-top:8px">Observação da gôndola (opcional)</label>
      <div class="row">
        <input id="obs-last" type="text" placeholder="Ex.: etiqueta divergente, sem preço, ruptura visual" />
        <button id="btn-save-obs" style="flex:0 0 auto">Salvar obs.</button>
      </div>
    </div>
  `;
  $('btn-save-obs').onclick = async () => {
    ev.obs = $('obs-last').value.trim();
    await txPut('audits', ev);
    await refreshQueueView();
    $('btn-save-obs').textContent = '✔ Salvo';
  };
}

// ── Câmera (BarcodeDetector com checagem de formatos)
async function startCamera() {
  const msg = $('cam-msg');
  if (!window.isSecureContext) {
    msg.textContent = 'Câmera bloqueada: a página precisa estar em HTTPS ou localhost.';
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    msg.textContent = 'Navegador sem suporte a getUserMedia.';
    return;
  }

  let supported = [];
  if ('BarcodeDetector' in window && typeof window.BarcodeDetector.getSupportedFormats === 'function') {
    supported = await window.BarcodeDetector.getSupportedFormats();
  }
  const wanted = ['ean_13', 'ean_8', 'upc_a', 'qr_code'].filter((f) => supported.includes(f));
  if (!wanted.length) {
    msg.textContent = 'BarcodeDetector nativo para EAN não suportado neste navegador. Use o campo manual ou leitor USB/Bluetooth.';
    return;
  }

  try {
    detector = new window.BarcodeDetector({ formats: wanted });
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false
    });
    const video = $('cam-video');
    video.srcObject = camStream;
    await video.play();
    video.classList.add('active');
    $('btn-cam-start').classList.add('hidden');
    $('btn-cam-stop').classList.remove('hidden');
    msg.textContent = `Câmera ativa (${wanted.join(', ')}). Aponte para o código de barras.`;

    let lastRead = '';
    let lastAt = 0;
    const tick = async () => {
      if (!camStream) return;
      try {
        const codes = await detector.detect(video);
        if (codes && codes.length) {
          const c = codes[0];
          const now = Date.now();
          if (c.rawValue && (c.rawValue !== lastRead || now - lastAt > 2500)) {
            lastRead = c.rawValue;
            lastAt = now;
            await lookupCode(c.rawValue, c.format || 'camera');
          }
        }
      } catch (_) {}
      scanTimer = setTimeout(tick, 300);
    };
    tick();
  } catch (err) {
    msg.textContent = `Não foi possível abrir a câmera: ${err.message || err}`;
  }
}

function stopCamera() {
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  if (camStream) {
    camStream.getTracks().forEach((t) => t.stop());
    camStream = null;
  }
  const video = $('cam-video');
  video.srcObject = null;
  video.classList.remove('active');
  $('btn-cam-stop').classList.add('hidden');
  $('btn-cam-start').classList.remove('hidden');
  $('cam-msg').textContent = 'Câmera parada.';
}

// ── Importação / Exportação de Catálogo
function parseCsvLines(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const sep = lines[0].includes(';') ? ';' : ',';
  const headers = lines[0].split(sep).map((h) => h.trim().toLowerCase().replace(/^"|"$/g, ''));
  const idxLm = headers.findIndex((h) => h === 'lm' || h.includes('codigo'));
  const idxEan = headers.findIndex((h) => h.includes('ean') || h.includes('gtin'));
  const idxDesc = headers.findIndex((h) => h.includes('desc') || h.includes('nome') || h.includes('produto'));

  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(sep).map((c) => c.trim().replace(/^"|"$/g, ''));
    const lm = idxLm >= 0 ? cols[idxLm] || '' : cols[0] || '';
    const ean = idxEan >= 0 ? cols[idxEan] || '' : cols[1] || '';
    const descricao = idxDesc >= 0 ? cols[idxDesc] || '' : cols[2] || '';
    if (lm || ean) out.push({ id: `${lm}|${ean}|${i}`, lm, ean, descricao });
  }
  return out;
}

async function importCatalogFile(file) {
  const text = await file.text();
  let items = [];
  if (file.name.toLowerCase().endsWith('.json')) {
    const parsed = JSON.parse(text);
    const arr = Array.isArray(parsed) ? parsed : parsed.items || [];
    items = arr.map((x, i) => ({
      id: `${x.lm || ''}|${x.ean || ''}|${i}`,
      lm: String(x.lm || '').trim(),
      ean: String(x.ean || '').trim(),
      descricao: String(x.descricao || x.nome || '').trim()
    }));
  } else {
    items = parseCsvLines(text);
  }
  await txClear('catalog');
  for (const it of items) await txPut('catalog', it);
  catalogVersion = `${file.name} (${new Date().toLocaleDateString('pt-BR')})`;
  localStorage.setItem('lm_ean_cat_ver', catalogVersion);
  $('cat-msg').textContent = `✔ ${items.length} itens importados.`;
  await refreshCatalogView();
}

async function refreshCatalogView() {
  const all = await txGetAll('catalog');
  $('cat-stats').textContent = `${all.length} itens · Base: ${catalogVersion}`;
  const q = ($('cat-query').value || '').trim().toLowerCase();
  const filtered = q
    ? all.filter((x) => x.lm.toLowerCase().includes(q) || x.ean.toLowerCase().includes(q) || x.descricao.toLowerCase().includes(q))
    : all;
  $('cat-list').innerHTML = filtered.slice(0, 50).map((x) => `
    <div class="list-item">
      <strong>${esc(x.descricao || 'Sem descrição')}</strong>
      <div class="hint">LM: <code>${esc(x.lm || '–')}</code> · EAN: <code>${esc(x.ean || '–')}</code></div>
    </div>
  `).join('') || '<p class="hint">Nenhum item encontrado.</p>';
}

async function refreshQueueView() {
  const all = (await txGetAll('audits')).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  $('queue-stats').textContent = `${all.length} registro(s) na fila offline`;
  $('queue-list').innerHTML = all.slice(0, 50).map((x) => `
    <div class="list-item">
      <strong>${x.matched ? '✔' : '⚠'} ${esc(x.descricao || x.rawCode)}</strong>
      <div class="hint">${esc(x.loja)} · LM ${esc(x.lm || '–')} · EAN ${esc(x.ean || '–')} · ${new Date(x.timestamp).toLocaleString('pt-BR')}</div>
      ${x.obs ? `<div class="hint">Obs: ${esc(x.obs)}</div>` : ''}
    </div>
  `).join('') || '<p class="hint">Nenhuma leitura registrada.</p>';
}

function downloadBlob(name, content, type) {
  const blob = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ── Inicialização
async function init() {
  db = await openDb();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  const updateNet = () => {
    $('net-status').textContent = navigator.onLine ? 'Online (cache ativo)' : 'Offline';
  };
  window.addEventListener('online', updateNet);
  window.addEventListener('offline', updateNet);
  updateNet();

  document.querySelectorAll('nav.tabs button').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('nav.tabs button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.tab;
      document.querySelectorAll('.tab-view').forEach((v) => v.classList.add('hidden'));
      $(`view-${tab}`).classList.remove('hidden');
      if (tab !== 'scan') stopCamera();
    };
  });

  $('btn-cam-start').onclick = startCamera;
  $('btn-cam-stop').onclick = stopCamera;
  $('btn-search').onclick = () => lookupCode($('manual-code').value, 'manual');
  $('manual-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') lookupCode($('manual-code').value, 'manual');
  });

  $('cat-file').onchange = (e) => {
    if (e.target.files[0]) importCatalogFile(e.target.files[0]);
  };
  $('cat-query').oninput = refreshCatalogView;
  $('btn-cat-export').onclick = async () => {
    const items = await txGetAll('catalog');
    downloadBlob('catalogo-ean-offline.json', JSON.stringify({ version: catalogVersion, items }, null, 2), 'application/json');
  };
  $('btn-cat-clear').onclick = async () => {
    await txClear('catalog');
    catalogVersion = 'sem-carga';
    localStorage.setItem('lm_ean_cat_ver', catalogVersion);
    await refreshCatalogView();
  };

  $('btn-exp-json').onclick = async () => {
    const audits = await txGetAll('audits');
    downloadBlob('auditoria-ean.json', JSON.stringify(audits, null, 2), 'application/json');
  };
  $('btn-exp-csv').onclick = async () => {
    const audits = await txGetAll('audits');
    const header = ['uuid', 'timestamp', 'loja', 'rawCode', 'normalizedCode', 'symbology', 'matched', 'lm', 'ean', 'descricao', 'obs'];
    const rows = [header.join(';')].concat(
      audits.map((a) => header.map((k) => safeCsvCell(a[k])).join(';'))
    );
    downloadBlob('auditoria-ean.csv', rows.join('\n'), 'text/csv;charset=utf-8');
  };
  $('btn-queue-clear').onclick = async () => {
    await txClear('audits');
    await refreshQueueView();
  };

  await refreshCatalogView();
  await refreshQueueView();
}

init();
