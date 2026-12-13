// --- CLOUDFLARE CONFIGURATION ---
let RAW_URL = "https://virtue-api.mac-j-wall.workers.dev";
if (!RAW_URL.startsWith('http')) RAW_URL = 'https://' + RAW_URL;
if (RAW_URL.endsWith('/')) RAW_URL = RAW_URL.slice(0, -1);
const WORKER_URL = RAW_URL;

// --- STATE & INITIALIZATION ---
const defaultVirtues = ["Temperance", "Silence", "Order", "Resolution", "Frugality", "Industry", "Sincerity", "Justice", "Moderation", "Cleanliness", "Tranquility", "Chastity", "Humility"];
const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const ID_PATTERN = /^[A-Za-z0-9_-]{12,64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SHAPE_PATTERN = /^\d{1,3}%( \d{1,3}%){3} \/ \d{1,3}%( \d{1,3}%){3}$/;
const DEFAULT_SHAPE = "50% 50% 50% 50% / 50% 50% 50% 50%";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_UNDO = 50;
const LAST_ID_KEY = 'ledger:last_id';

let virtues = [];
let gridData = Object.create(null);
let forcedDates = new Set();
let undoStack = [];
let currentTool = 1;
let currentMonday = getMonday(new Date());
let viewMode = 'weekly';
let currentUserId = null;

const container = document.getElementById('grid-container');
const statusText = document.getElementById('save-status');
const undoBtn = document.getElementById('undo-btn');

let statusTimer = null;
function setStatus(msg, duration = 3000) {
    statusText.textContent = msg;
    clearTimeout(statusTimer);
    if (duration > 0) statusTimer = setTimeout(() => { statusText.textContent = ""; }, duration);
}

function generateSecureId() {
    const array = new Uint8Array(16); crypto.getRandomValues(array);
    return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('').substring(0, 16);
}

function getMonday(d) {
    d = new Date(d);
    let day = d.getDay(), diff = d.getDate() - day + (day == 0 ? -6 : 1);
    return new Date(d.setDate(diff));
}

function formatDate(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function getDayOfWeek(dateString) {
    const [y, m, d] = dateString.split('-').map(Number);
    return (new Date(y, m - 1, d).getDay() + 6) % 7;
}

// Split "<virtue>_YYYY-MM-DD" on the last underscore so virtue names containing "_" work cleanly.
function parseCellKey(key) {
    if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) return null;
    const sep = key.lastIndexOf('_');
    if (sep <= 0) return null;
    const virtue = key.slice(0, sep);
    const date = key.slice(sep + 1);
    if (!virtue || FORBIDDEN_KEYS.has(virtue) || !DATE_PATTERN.test(date)) return null;
    return { virtue, date };
}

function clampNum(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function sanitizeDrop(d) {
    if (!d || typeof d !== 'object') return null;
    const shape = typeof d.shape === 'string' && SHAPE_PATTERN.test(d.shape.trim()) ? d.shape.trim() : DEFAULT_SHAPE;
    const rawSplatters = Array.isArray(d.splatters) ? d.splatters.slice(0, 20) : [];
    const splatters = [];
    for (const s of rawSplatters) {
        if (!s || typeof s !== 'object') continue;
        splatters.push({
            size: clampNum(s.size, 0.5, 20, 1.5),
            x: clampNum(s.x, -100, 100, 0),
            y: clampNum(s.y, -100, 100, 0),
        });
    }
    return {
        type: d.type === 2 ? 2 : 1,
        scale: clampNum(d.scale, 0.1, 5, 1),
        rotate: clampNum(d.rotate, -360, 720, 0),
        x: clampNum(d.x, -50, 1000, 50),
        y: clampNum(d.y, -50, 500, 25),
        shape,
        splatters,
    };
}

function sanitizeLedgerData(rawVirtues, rawGrid) {
    if (!Array.isArray(rawVirtues)) return null;
    const seen = new Set();
    const cleanVirtues = [];
    for (const v of rawVirtues) {
        if (typeof v !== 'string') continue;
        const trimmed = v.trim();
        if (!trimmed || trimmed.length > 80 || FORBIDDEN_KEYS.has(trimmed) || seen.has(trimmed)) continue;
        seen.add(trimmed);
        cleanVirtues.push(trimmed);
        if (cleanVirtues.length >= 50) break;
    }
    if (cleanVirtues.length === 0) return null;

    const cleanGrid = Object.create(null);
    if (rawGrid && typeof rawGrid === 'object' && !Array.isArray(rawGrid)) {
        for (const [key, drops] of Object.entries(rawGrid)) {
            const parsed = parseCellKey(key);
            if (!parsed || !seen.has(parsed.virtue) || !Array.isArray(drops)) continue;
            const list = [];
            for (const item of drops.slice(0, 50)) {
                const sd = sanitizeDrop(item);
                if (sd) list.push(sd);
            }
            if (list.length > 0) cleanGrid[`${parsed.virtue}_${parsed.date}`] = list;
        }
    }
    return { virtues: cleanVirtues, gridData: cleanGrid };
}

function saveLastId(id) {
    try { localStorage.setItem(LAST_ID_KEY, id); } catch (e) {}
}

function readLastId() {
    try {
        const stored = localStorage.getItem(LAST_ID_KEY);
        return stored && ID_PATTERN.test(stored) ? stored : null;
    } catch (e) { return null; }
}

function ledgerUrlFor(id) {
    return `${window.location.origin}${window.location.pathname}?id=${encodeURIComponent(id)}`;
}

// --- CLOUD SYNC LOGIC ---
function initializeSession() {
    const urlParams = new URLSearchParams(window.location.search);
    const rawId = urlParams.get('id');

    if (rawId && ID_PATTERN.test(rawId)) {
        currentUserId = rawId;
        saveLastId(currentUserId);
        document.getElementById('sync-url-display').value = ledgerUrlFor(currentUserId);
        fetchDataFromCloud();
        return;
    }

    if (rawId) {
        setStatus("That sync link looked invalid — started a fresh ledger.", 5000);
    }

    const remembered = !rawId ? readLastId() : null;
    if (remembered) {
        currentUserId = remembered;
        const resumedUrl = ledgerUrlFor(currentUserId);
        try { window.history.replaceState({}, document.title, resumedUrl); } catch (e) {}
        document.getElementById('sync-url-display').value = resumedUrl;
        fetchDataFromCloud();
    } else {
        currentUserId = generateSecureId();
        saveLastId(currentUserId);
        const newUrl = ledgerUrlFor(currentUserId);
        try { window.history.replaceState({}, document.title, newUrl); } catch (e) {}
        document.getElementById('sync-url-display').value = newUrl;
        virtues = [...defaultVirtues];
        gridData = Object.create(null);
        renderVirtuesList();
        renderGrid();
    }
}

async function fetchDataFromCloud() {
    setStatus("Syncing from cloud...");
    try {
        const res = await fetch(`${WORKER_URL}?id=${encodeURIComponent(currentUserId)}`, {
            signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
        });
        if (res.ok) {
            const payload = await res.json();
            const rawVirtues = Array.isArray(payload && payload.v) ? payload.v : [...defaultVirtues];
            const decodedGrid = Object.create(null);
            if (payload && Array.isArray(payload.d)) {
                for (const record of payload.d) {
                    if (!Array.isArray(record) || record.length < 3 || !Array.isArray(record[2])) continue;
                    const vName = rawVirtues[record[0]];
                    const date = record[1];
                    if (typeof vName !== 'string' || typeof date !== 'string' || !DATE_PATTERN.test(date)) continue;
                    decodedGrid[`${vName}_${date}`] = record[2].filter(Array.isArray).map(c => ({
                        type: c[0],
                        scale: Number(c[1]) / 100,
                        rotate: c[2],
                        x: c[3],
                        y: c[4],
                        shape: `${c[5]}% ${c[6]}% ${c[7]}% ${c[8]}% / ${c[9]}% ${c[10]}% ${c[11]}% ${c[12]}%`,
                        splatters: Array.isArray(c[13]) ? c[13].filter(Array.isArray).map(s => ({ size: s[0], x: s[1], y: s[2] })) : []
                    }));
                }
            }
            const clean = sanitizeLedgerData(rawVirtues, decodedGrid);
            if (clean) {
                virtues = clean.virtues;
                gridData = clean.gridData;
            } else {
                virtues = [...defaultVirtues];
                gridData = Object.create(null);
            }
            setStatus("Ledger synced successfully.");
        } else {
            setStatus("No cloud data found. Starting fresh.");
            virtues = [...defaultVirtues];
            gridData = Object.create(null);
        }
    } catch (err) {
        console.error("Cloud Fetch Error:", err);
        setStatus("Cloud disconnected. Using local memory.");
        loadLocalFallback();
    }
    renderVirtuesList();
    renderGrid();
}

function buildCloudPayload() {
    const compressedData = [];
    for (const [key, drops] of Object.entries(gridData)) {
        if (!Array.isArray(drops) || drops.length === 0) continue;
        const parsed = parseCellKey(key);
        if (!parsed) continue;
        const vIdx = virtues.indexOf(parsed.virtue);
        if (vIdx === -1) continue;

        const flatDrops = drops.map(d => {
            const shapeStr = typeof d.shape === 'string' ? d.shape : DEFAULT_SHAPE;
            const nums = (shapeStr.match(/\d+/g) || []).map(Number);
            const shapes = nums.length === 8 ? nums : [50, 50, 50, 50, 50, 50, 50, 50];
            const sp = (Array.isArray(d.splatters) ? d.splatters : []).map(s => [Math.round(s.size), Math.round(s.x), Math.round(s.y)]);
            return [d.type || 1, Math.round((d.scale || 1) * 100), d.rotate || 0, Math.round(d.x || 50), Math.round(d.y || 25), ...shapes, sp];
        });
        compressedData.push([vIdx, parsed.date, flatDrops]);
    }
    return JSON.stringify({ v: virtues, d: compressedData });
}

let saveTimer = null;
let saveInFlight = false;
let savePending = false;
let saveWaiters = [];

function scheduleSave(immediate = false) {
    saveLocalFallback();
    clearTimeout(saveTimer);
    saveTimer = null;
    if (immediate) return flushCloudSave();
    setStatus("Saving...", 2000);
    return new Promise(resolve => {
        saveWaiters.push(resolve);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            flushCloudSave();
        }, 500);
    });
}

async function flushCloudSave() {
    if (saveInFlight) {
        savePending = true;
        return new Promise(resolve => saveWaiters.push(resolve));
    }
    saveInFlight = true;
    savePending = false;
    setStatus("Saving to cloud...");
    try {
        const payload = buildCloudPayload();
        const res = await fetch(`${WORKER_URL}?id=${encodeURIComponent(currentUserId)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: payload,
            signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
        });
        if (!res.ok) throw new Error(`Cloudflare rejected save. Status: ${res.status}`);
        setStatus("Safely synced to Cloud!");
    } catch (err) {
        console.error("Cloud Save Error:", err);
        setStatus("Error: Cloud connection failed. Saved locally.");
    } finally {
        saveInFlight = false;
        if (savePending) {
            savePending = false;
            flushCloudSave();
        } else {
            const waiters = saveWaiters;
            saveWaiters = [];
            waiters.forEach(r => r());
        }
    }
}

async function saveDataToCloud() {
    return scheduleSave(true);
}

function flushOnUnload() {
    if (saveTimer === null && !savePending) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    savePending = false;
    try {
        const payload = buildCloudPayload();
        const byteLen = new TextEncoder().encode(payload).byteLength;
        const opts = {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: payload
        };
        if (byteLen <= 60000) opts.keepalive = true;
        fetch(`${WORKER_URL}?id=${encodeURIComponent(currentUserId)}`, opts).catch(() => {});
    } catch (e) {}
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushOnUnload();
});
window.addEventListener('pagehide', flushOnUnload);

// Local Fallbacks (scoped per ledger ID; never throw in private/quota-full mode)
function localKeys(id) {
    return { v: `ledger:${id}:virtues`, d: `ledger:${id}:grid` };
}

function loadLocalFallback() {
    virtues = [...defaultVirtues];
    gridData = Object.create(null);
    if (!currentUserId) return;
    try {
        const keys = localKeys(currentUserId);
        let rawV = localStorage.getItem(keys.v);
        let rawD = localStorage.getItem(keys.d);
        // One-time legacy migration only for the device's last active ledger
        if (!rawV && !rawD && readLastId() === currentUserId) {
            rawV = localStorage.getItem('custom_virtues');
            rawD = localStorage.getItem('reflection_ledger');
        }
        if (rawV || rawD) {
            const parsedV = rawV ? JSON.parse(rawV) : [...defaultVirtues];
            const parsedD = rawD ? JSON.parse(rawD) : {};
            const clean = sanitizeLedgerData(parsedV, parsedD);
            if (clean) {
                virtues = clean.virtues;
                gridData = clean.gridData;
            }
        }
    } catch (e) {
        console.error("Local fallback error:", e);
    }
}

function saveLocalFallback() {
    if (!currentUserId) return;
    try {
        const keys = localKeys(currentUserId);
        localStorage.setItem(keys.v, JSON.stringify(virtues));
        localStorage.setItem(keys.d, JSON.stringify(gridData));
        localStorage.setItem(LAST_ID_KEY, currentUserId);
    } catch (e) {
        // Storage blocked or quota exceeded: cloud sync still proceeds.
    }
}

// --- HARD BACKUPS ---
document.getElementById('download-btn').addEventListener('click', () => {
    const backup = { v: virtues, d: gridData };
    const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const dl = document.createElement('a');
    dl.href = url;
    dl.download = "virtue_ledger_backup.json";
    document.body.appendChild(dl);
    dl.click();
    dl.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    setStatus("Backup downloaded safely.");
});

document.getElementById('import-btn').addEventListener('click', () => document.getElementById('import-file').click());

document.getElementById('import-file').addEventListener('change', (e) => {
    const input = e.target;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
        setStatus("Backup file is too large (2 MB max).", 5000);
        return;
    }
    const reader = new FileReader();
    reader.onload = function(event) {
        try {
            const backup = JSON.parse(event.target.result);
            if (!backup || typeof backup !== 'object') throw new Error("Invalid backup");
            const clean = sanitizeLedgerData(backup.v, backup.d);
            if (!clean) throw new Error("No valid virtues in backup");
            saveState();
            virtues = clean.virtues;
            gridData = clean.gridData;
            scheduleSave(true);
            renderVirtuesList();
            renderGrid();
            setStatus("Backup imported safely.");
        } catch (err) {
            setStatus("Error reading backup file.", 5000);
        }
    };
    reader.onerror = () => setStatus("Error reading backup file.", 5000);
    reader.readAsText(file);
});

function getAggregateData() {
    const agg = Object.create(null);
    Object.keys(gridData).sort().forEach(key => {
        const parsed = parseCellKey(key);
        if (parsed) {
            const aggKey = `${parsed.virtue}_${getDayOfWeek(parsed.date)}`;
            if (!agg[aggKey]) agg[aggKey] = [];
            agg[aggKey].push(...gridData[key]);
        }
    });
    return agg;
}

// --- PHYSICS ENGINE ---
function randomBlobShape() { const r = () => 40 + Math.floor(Math.random() * 20); return `${r()}% ${r()}% ${r()}% ${r()}% / ${r()}% ${r()}% ${r()}% ${r()}%`; }
function generateRandomDrop(type, clickX = null, clickY = null) {
    const drop = { type: type, scale: 0.7 + (Math.random() * 0.4), rotate: Math.floor(Math.random() * 360), x: clickX !== null ? clickX : 30 + (Math.random() * 40), y: clickY !== null ? clickY : 15 + (Math.random() * 20), shape: randomBlobShape(), splatters: [] };
    for (let i = 0; i < Math.floor(Math.random() * 3) + 1; i++) drop.splatters.push({ size: 1 + Math.random() * 2, x: (Math.random() * 26) - 13, y: (Math.random() * 26) - 13 });
    return drop;
}

// --- TOOL PALETTE ---
function setActiveTool(btn, toolId) { currentTool = toolId; document.querySelectorAll('.tool-btn').forEach(b => b.classList.remove('active')); btn.classList.add('active'); }
document.getElementById('tool-success').addEventListener('click', (e) => setActiveTool(e.target, 1));
document.getElementById('tool-failure').addEventListener('click', (e) => setActiveTool(e.target, 2));
document.getElementById('tool-eraser').addEventListener('click', (e) => setActiveTool(e.target, 0));

// --- HISTORY ---
function saveState() {
    undoStack.push(JSON.stringify(gridData));
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    undoBtn.disabled = false;
}
undoBtn.addEventListener('click', () => {
    if (undoStack.length > 0) {
        const parsed = JSON.parse(undoStack.pop());
        gridData = Object.assign(Object.create(null), parsed);
        resetBleedState();
        syncVisualsToData();
        scheduleSave(false);
        if (undoStack.length === 0) undoBtn.disabled = true;
    }
});

// --- RENDER MAIN GRID ---
function renderGrid() {
    container.innerHTML = '';
    container.appendChild(createCell('', 'grid-header top-corner'));

    if (viewMode === 'weekly') {
        container.classList.remove('stack-view');
        container.style.gridTemplateColumns = `140px repeat(7, minmax(60px, 1fr))`;
        document.getElementById('calendar-nav').style.display = 'flex';
        document.getElementById('tool-palette').style.display = 'flex';

        for (let i = 0; i < 7; i++) {
            let d = new Date(currentMonday); d.setDate(d.getDate() + i);
            container.appendChild(createCell(d.toLocaleDateString(undefined, { weekday: 'short', month: 'numeric', day: 'numeric' }), 'grid-header sticky-top'));
        }
        document.getElementById('week-display').textContent = `Week of ${currentMonday.toLocaleDateString()}`;
    } else {
        container.classList.add('stack-view');
        container.style.gridTemplateColumns = `minmax(75px, 120px) repeat(7, minmax(25px, 1fr))`;
        document.getElementById('calendar-nav').style.display = 'none';
        document.getElementById('tool-palette').style.display = 'none';

        for (let i = 0; i < 7; i++) container.appendChild(createCell(days[i], 'grid-header sticky-top'));
    }

    virtues.forEach(virtue => {
        container.appendChild(createCell(virtue, 'grid-header virtue-label'));
        for (let i = 0; i < 7; i++) {
            let cellId = viewMode === 'weekly' ? `${virtue}_${formatDate(new Date(new Date(currentMonday).setDate(currentMonday.getDate() + i)))}` : `${virtue}_${i}`;
            const cell = createCell('', 'grid-cell'); cell.dataset.id = cellId;
            if (viewMode === 'weekly') {
                if (!Array.isArray(gridData[cellId])) gridData[cellId] = [];
                cell.addEventListener('click', (e) => {
                    saveState();
                    if (currentTool === 0) gridData[cellId] = [];
                    else {
                        const rect = cell.getBoundingClientRect();
                        if (gridData[cellId].length < 50) {
                            gridData[cellId].push(generateRandomDrop(currentTool, e.clientX - rect.left, e.clientY - rect.top));
                        }
                    }
                    syncCell(cell, gridData[cellId]);
                    scheduleSave(false);
                });
            } else cell.style.cursor = 'default';
            container.appendChild(cell);
        }
    });
    syncVisualsToData();
}

function createCell(text, className) { const div = document.createElement('div'); div.className = className; div.textContent = text; return div; }

function syncCell(cell, drops) {
    cell.replaceChildren();
    if (!drops || drops.length === 0) return;
    const canvas = document.createElement('div');
    canvas.className = 'cell-ink-canvas';
    drops.forEach(drop => {
        const dropEl = document.createElement('div');
        dropEl.className = `ink-drop ${drop.type === 1 ? 'ink-success' : 'ink-failure'}`;

        let posX = drop.x !== undefined ? drop.x : 50;
        let posY = drop.y !== undefined ? drop.y : 25;

        if (viewMode === 'aggregate') {
            posX = 15 + (Math.abs(posX) % 15);
            posY = 10 + (Math.abs(posY) % 8);
        }

        dropEl.style.left = `${posX}px`;
        dropEl.style.top = `${posY}px`;
        dropEl.style.transform = `translate(-50%, -50%) rotate(${drop.rotate}deg) scale(${drop.scale})`;

        const core = document.createElement('div');
        core.className = 'ink-core';
        core.style.borderRadius = drop.shape || DEFAULT_SHAPE;
        dropEl.appendChild(core);

        const splatters = Array.isArray(drop.splatters) ? drop.splatters : [];
        splatters.forEach(s => {
            const sp = document.createElement('div');
            sp.className = 'ink-splatter';
            sp.style.width = `${s.size}px`;
            sp.style.height = `${s.size}px`;
            sp.style.left = `calc(50% + ${s.x}px)`;
            sp.style.top = `calc(50% + ${s.y}px)`;
            dropEl.appendChild(sp);
        });
        canvas.appendChild(dropEl);
    });
    cell.appendChild(canvas);
}

function syncVisualsToData() {
    const dataSource = viewMode === 'aggregate' ? getAggregateData() : gridData;
    document.querySelectorAll('.grid-cell').forEach(cell => {
        syncCell(cell, dataSource[cell.dataset.id] || []);
    });
}

document.getElementById('prev-week').addEventListener('click', () => { currentMonday.setDate(currentMonday.getDate() - 7); renderGrid(); });
document.getElementById('next-week').addEventListener('click', () => { currentMonday.setDate(currentMonday.getDate() + 7); renderGrid(); });
document.getElementById('view-toggle').addEventListener('click', (e) => { viewMode = viewMode === 'weekly' ? 'aggregate' : 'weekly'; e.target.textContent = viewMode === 'weekly' ? 'VIEW: ALL TIME' : 'VIEW: RETURN TO WEEKLY'; renderGrid(); });

const modal = document.getElementById('data-modal');
const openLogBtn = document.getElementById('open-log-btn');
const closeModalBtn = document.getElementById('close-modal-btn');

function openModal() {
    renderVirtuesList();
    renderDataTable();
    modal.classList.remove('hidden');
    modal.inert = false;
    closeModalBtn.focus();
}

function closeModal() {
    if (modal.classList.contains('hidden')) return;
    modal.classList.add('hidden');
    modal.inert = true;
    openLogBtn.focus();
}

function switchTab(activeId, panelId) {
    document.querySelectorAll('.tab-btn').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.modal-panel').forEach(p => { p.classList.remove('active'); p.classList.add('hidden'); });
    document.getElementById(activeId).classList.add('active');
    document.getElementById(panelId).classList.add('active');
    document.getElementById(panelId).classList.remove('hidden');
}
document.getElementById('tab-about').addEventListener('click', () => switchTab('tab-about', 'panel-about'));
document.getElementById('tab-virtues').addEventListener('click', () => switchTab('tab-virtues', 'panel-virtues'));
document.getElementById('tab-data').addEventListener('click', () => { switchTab('tab-data', 'panel-data'); renderDataTable(); });
openLogBtn.addEventListener('click', openModal);
closeModalBtn.addEventListener('click', closeModal);
modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeModal(); });

function renderVirtuesList() {
    const list = document.getElementById('virtues-list'); list.replaceChildren();
    virtues.forEach((v, index) => {
        const pill = document.createElement('div'); pill.className = 'virtue-pill';
        const nameInput = document.createElement('input'); nameInput.type = 'text'; nameInput.value = v; nameInput.className = 'virtue-edit-input'; nameInput.maxLength = 80;
        nameInput.onblur = (e) => renameVirtue(index, e.target.value);
        nameInput.onkeydown = (e) => { if (e.key === 'Enter') nameInput.blur(); };
        const controls = document.createElement('div'); controls.className = 'virtue-controls';
        if (index > 0) { const upBtn = document.createElement('button'); upBtn.className = 'move-virtue'; upBtn.textContent = '↑'; upBtn.setAttribute('aria-label', `Move ${v} up`); upBtn.onclick = () => moveVirtue(index, -1); controls.appendChild(upBtn); }
        if (index < virtues.length - 1) { const downBtn = document.createElement('button'); downBtn.className = 'move-virtue'; downBtn.textContent = '↓'; downBtn.setAttribute('aria-label', `Move ${v} down`); downBtn.onclick = () => moveVirtue(index, 1); controls.appendChild(downBtn); }
        const rmBtn = document.createElement('button'); rmBtn.className = 'remove-virtue'; rmBtn.textContent = '×'; rmBtn.setAttribute('aria-label', `Remove ${v}`); rmBtn.onclick = () => removeVirtue(index); controls.appendChild(rmBtn);
        pill.appendChild(nameInput); pill.appendChild(controls); list.appendChild(pill);
    });
}

function renameVirtue(index, newName) {
    const trimmed = newName.trim();
    if (virtues[index] === trimmed || trimmed === '' || trimmed.length > 80 || FORBIDDEN_KEYS.has(trimmed)) return renderVirtuesList();
    if (virtues.some((v, i) => i !== index && v === trimmed)) {
        setStatus(`"${trimmed}" already exists.`, 3000);
        return renderVirtuesList();
    }
    const oldName = virtues[index];
    virtues[index] = trimmed;
    const newGrid = Object.create(null);
    for (const [key, val] of Object.entries(gridData)) {
        const parsed = parseCellKey(key);
        if (parsed && parsed.virtue === oldName) newGrid[`${trimmed}_${parsed.date}`] = val;
        else if (!FORBIDDEN_KEYS.has(key)) newGrid[key] = val;
    }
    gridData = newGrid;
    scheduleSave(false);
    renderGrid();
    renderDataTable();
}

function moveVirtue(index, dir) { const temp = virtues[index + dir]; virtues[index + dir] = virtues[index]; virtues[index] = temp; scheduleSave(false); renderVirtuesList(); renderGrid(); renderDataTable(); }
function removeVirtue(index) { virtues.splice(index, 1); scheduleSave(false); renderVirtuesList(); renderGrid(); renderDataTable(); }
document.getElementById('add-virtue-btn').addEventListener('click', () => {
    const input = document.getElementById('new-virtue-input');
    const val = input.value.trim();
    if (val && val.length <= 80 && !FORBIDDEN_KEYS.has(val) && !virtues.includes(val) && virtues.length < 50) {
        virtues.push(val);
        input.value = '';
        scheduleSave(false);
        renderVirtuesList();
        renderGrid();
    }
});

document.getElementById('add-date-btn').addEventListener('click', () => { const newDate = document.getElementById('new-date-input').value; if (newDate) { forcedDates.add(newDate); renderDataTable(); } });

function renderDataTable() {
    const table = document.getElementById('data-table'); table.replaceChildren();
    const allDates = new Set(forcedDates);
    for (const [cellId, drops] of Object.entries(gridData)) {
        const parsed = parseCellKey(cellId);
        if (parsed && Array.isArray(drops) && drops.length > 0) allDates.add(parsed.date);
    }
    allDates.add(formatDate(new Date()));
    const sortedDates = Array.from(allDates).sort((a, b) => b.localeCompare(a));
    // Built with DOM APIs, not HTML strings: virtue names come from the synced (untrusted) payload
    const thead = table.createTHead(); const headRow = thead.insertRow();
    ['Date', ...virtues].forEach(label => { const th = document.createElement('th'); th.textContent = label; headRow.appendChild(th); });
    const tbody = table.createTBody();
    sortedDates.forEach(date => {
        const row = tbody.insertRow(); const dateCell = document.createElement('strong'); dateCell.textContent = date; row.insertCell().appendChild(dateCell);
        virtues.forEach(v => {
            const drops = gridData[`${v}_${date}`] || [];
            const input = document.createElement('input'); input.type = 'text'; input.className = 'cell-input'; input.placeholder = '-';
            input.setAttribute('data-cell', `${v}_${date}`); input.value = drops.map(d => d.type === 1 ? 'P' : 'S').join(', ');
            row.insertCell().appendChild(input);
        });
    });
}

function reconcileTableEdits() {
    saveState();
    document.querySelectorAll('.cell-input').forEach(input => {
        const cellId = input.getAttribute('data-cell');
        if (!parseCellKey(cellId)) return;
        const parsedTypes = [];
        input.value.split(/[, ]+/).forEach(w => {
            const clean = w.trim().toLowerCase();
            if (clean === 'p' || clean === 'practiced') parsedTypes.push(1);
            if (clean === 's' || clean === 'slipped') parsedTypes.push(2);
        });
        const existingDrops = Array.isArray(gridData[cellId]) ? [...gridData[cellId]] : [];
        const reconciledDrops = [];
        parsedTypes.slice(0, 50).forEach(targetType => {
            let matchIndex = existingDrops.findIndex(drop => drop.type === targetType);
            if (matchIndex !== -1) reconciledDrops.push(existingDrops.splice(matchIndex, 1)[0]);
            else if (existingDrops.length > 0) { let repurposedDrop = existingDrops.splice(0, 1)[0]; repurposedDrop.type = targetType; reconciledDrops.push(repurposedDrop); }
            else reconciledDrops.push(generateRandomDrop(targetType, null, null));
        });
        gridData[cellId] = reconciledDrops;
    });
    syncVisualsToData();
}

document.getElementById('modal-sync-btn').addEventListener('click', async () => {
    const linkInput = document.getElementById('sync-url-display');
    const urlText = linkInput.value;
    // Copy synchronously inside user activation (before await) so Safari & Garden iframes allow it.
    let copied = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
        try { await navigator.clipboard.writeText(urlText); copied = true; } catch (e) {}
    }
    if (!copied) {
        try { linkInput.select(); copied = document.execCommand('copy'); } catch (e) {}
    }
    reconcileTableEdits();
    await saveDataToCloud();
    closeModal();
    setStatus(copied ? "Cloud Saved & Link Copied!" : "Cloud Saved! Copy your link from Data & Settings.");
});

initializeSession();

// ========================================================
// --- HYPER-REALISTIC FLUID DYNAMICS ENGINE (MK. XI) ---
// ========================================================

function ensureCanvas() {
    container.style.position = 'relative';
    let canvas = document.getElementById('ink-canvas');

    if (!canvas || !container.contains(canvas)) {
        if (!canvas) {
            canvas = document.createElement('canvas');
            canvas.id = 'ink-canvas';
            canvas.style.position = 'absolute';
            canvas.style.top = '0';
            canvas.style.left = '0';
            canvas.style.pointerEvents = 'none';
            canvas.style.zIndex = '2';
        }
        container.appendChild(canvas);
    }
    return canvas;
}

let bleedBtnContainer = document.getElementById('bleed-btn-container');
if (!bleedBtnContainer) {
    bleedBtnContainer = document.createElement('div');
    bleedBtnContainer.id = 'bleed-btn-container';
    bleedBtnContainer.style.display = 'flex';
    bleedBtnContainer.style.justifyContent = 'center';
    bleedBtnContainer.style.marginTop = '20px';
    bleedBtnContainer.style.marginBottom = '40px';

    const newBleedBtn = document.createElement('button');
    newBleedBtn.id = 'bleed-btn';
    newBleedBtn.textContent = 'LET IT BLEED';
    newBleedBtn.style.padding = '12px 24px';
    newBleedBtn.style.backgroundColor = '#e6e2d8';
    newBleedBtn.style.color = '#333';
    newBleedBtn.style.border = 'none';
    newBleedBtn.style.borderRadius = '5px';
    newBleedBtn.style.fontWeight = 'bold';
    newBleedBtn.style.cursor = 'pointer';
    newBleedBtn.style.letterSpacing = '1px';
    newBleedBtn.style.textTransform = 'uppercase';
    newBleedBtn.style.boxShadow = '0 2px 5px rgba(0,0,0,0.1)';
    newBleedBtn.style.width = '240px';

    newBleedBtn.onmouseover = () => { newBleedBtn.style.backgroundColor = '#d1ccbe'; };
    newBleedBtn.onmouseout = () => { newBleedBtn.style.backgroundColor = '#e6e2d8'; };

    bleedBtnContainer.appendChild(newBleedBtn);
    container.parentNode.insertBefore(bleedBtnContainer, container.nextSibling);
}

const bleedBtn = document.getElementById('bleed-btn');
const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

let activeParticles = [];
let bleedAnimationId = null;
let bleedCtx = null;
let bleedLastTime = 0;
let bleedState = 'idle'; // 'idle' | 'running' | 'paused' | 'dried'

const MAX_PARTICLES = 5000;
const PIGMENT_SUCCESS = 'rgba(25, 45, 120, 0.035)';
const PIGMENT_FAILURE = 'rgba(150, 20, 30, 0.035)';

class CapillaryPore {
    constructor(x, y, isSuccess) {
        this.originX = x;
        this.originY = y;
        this.x = x;
        this.y = y;
        this.isSuccess = isSuccess;

        const angle = Math.random() * Math.PI * 2;
        const initialThrust = Math.random() * 0.8;
        this.vx = Math.cos(angle) * initialThrust;
        this.vy = Math.sin(angle) * initialThrust;

        this.life = Math.floor(Math.random() * 150) + 80;
        this.size = Math.random() * 1.5 + 0.5;
    }

    update(step) {
        this.vx += (Math.random() - 0.5) * 0.3 * step;
        this.vy += (Math.random() - 0.5) * 0.3 * step;

        const dx = this.x - this.originX;
        const dy = this.y - this.originY;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist > 0) {
            this.vx += (dx / dist) * 0.02 * step;
            this.vy += (dy / dist) * 0.02 * step;
        }

        const drag = Math.pow(0.94, step);
        this.vx *= drag;
        this.vy *= drag;
        this.x += this.vx * step;
        this.y += this.vy * step;
        this.size *= Math.pow(0.995, step);
        this.life -= step;
    }
}

function initBleed() {
    const bleedCanvas = ensureCanvas();
    bleedCtx = bleedCanvas.getContext('2d');

    bleedCanvas.width = container.scrollWidth;
    bleedCanvas.height = container.scrollHeight;
    bleedCtx.clearRect(0, 0, bleedCanvas.width, bleedCanvas.height);
    bleedCtx.globalCompositeOperation = 'source-over';
    activeParticles = [];

    // Batch layout reads before style writes to avoid thrashing.
    const headers = [...document.querySelectorAll('.grid-header')];
    const staticHeaders = headers.filter(h => window.getComputedStyle(h).position === 'static');
    staticHeaders.forEach(h => { h.style.position = 'relative'; });
    headers.forEach(h => { h.style.zIndex = '20'; });

    const dataSource = viewMode === 'aggregate' ? getAggregateData() : gridData;
    const origins = [];

    document.querySelectorAll('.grid-cell').forEach(cell => {
        const drops = dataSource[cell.dataset.id] || [];
        if (drops.length === 0) return;
        const cellLeft = cell.offsetLeft;
        const cellTop = cell.offsetTop;

        drops.forEach(d => {
            let posX = d.x !== undefined ? d.x : 50;
            let posY = d.y !== undefined ? d.y : 25;
            if (viewMode === 'aggregate') {
                posX = 15 + (Math.abs(posX) % 15);
                posY = 10 + (Math.abs(posY) % 8);
            }
            origins.push({ x: cellLeft + posX, y: cellTop + posY, isSuccess: d.type === 1 });
        });
    });

    if (origins.length === 0) return;
    const perDrop = Math.max(8, Math.min(450, Math.floor(MAX_PARTICLES / origins.length)));
    for (const o of origins) {
        for (let i = 0; i < perDrop; i++) {
            activeParticles.push(new CapillaryPore(o.x, o.y, o.isSuccess));
        }
    }
}

function stepAndDrawParticles(step) {
    if (!bleedCtx) return;
    const successPts = [];
    const failurePts = [];

    // Swap-pop dead particles for O(1) compaction.
    let i = 0;
    while (i < activeParticles.length) {
        const p = activeParticles[i];
        p.update(step);
        if (p.life <= 0) {
            activeParticles[i] = activeParticles[activeParticles.length - 1];
            activeParticles.pop();
            continue;
        }
        (p.isSuccess ? successPts : failurePts).push(p);
        i++;
    }

    // Batch draws into at most 2 canvas paths per frame.
    if (successPts.length > 0) {
        bleedCtx.fillStyle = PIGMENT_SUCCESS;
        bleedCtx.beginPath();
        for (const p of successPts) {
            bleedCtx.moveTo(p.x + p.size, p.y);
            bleedCtx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        }
        bleedCtx.fill();
    }
    if (failurePts.length > 0) {
        bleedCtx.fillStyle = PIGMENT_FAILURE;
        bleedCtx.beginPath();
        for (const p of failurePts) {
            bleedCtx.moveTo(p.x + p.size, p.y);
            bleedCtx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        }
        bleedCtx.fill();
    }
}

function animateBleed(now) {
    if (bleedState !== 'running') return;
    const dt = bleedLastTime ? Math.min(50, Math.max(1, now - bleedLastTime)) : 16.67;
    bleedLastTime = now;
    stepAndDrawParticles(dt / 16.67);

    if (activeParticles.length > 0) {
        bleedAnimationId = requestAnimationFrame(animateBleed);
    } else {
        bleedState = 'dried';
        bleedBtn.textContent = 'INK DRIED (RESET)';
    }
}

function toggleBleed() {
    if (bleedState === 'idle' || bleedState === 'dried') {
        if (bleedState === 'dried') resetBleedState();
        initBleed();
        if (reduceMotion) {
            // Static diffused frame without continuous motion.
            for (let s = 0; s < 40 && activeParticles.length > 0; s++) stepAndDrawParticles(4);
            activeParticles = [];
            bleedState = 'dried';
            bleedBtn.textContent = 'INK DRIED (RESET)';
            return;
        }
        bleedState = 'running';
        bleedLastTime = 0;
        bleedBtn.textContent = 'PAUSE BLEED';
        bleedAnimationId = requestAnimationFrame(animateBleed);
    } else if (bleedState === 'running') {
        bleedState = 'paused';
        cancelAnimationFrame(bleedAnimationId);
        bleedBtn.textContent = 'RESUME DIFFUSION';
    } else {
        bleedState = 'running';
        bleedLastTime = 0;
        bleedBtn.textContent = 'PAUSE BLEED';
        bleedAnimationId = requestAnimationFrame(animateBleed);
    }
}

function resetBleedState() {
    bleedState = 'idle';
    cancelAnimationFrame(bleedAnimationId);
    activeParticles = [];
    const canvas = document.getElementById('ink-canvas');
    if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    bleedBtn.textContent = 'LET IT BLEED';
}

document.getElementById('prev-week').addEventListener('click', resetBleedState);
document.getElementById('next-week').addEventListener('click', resetBleedState);
document.getElementById('view-toggle').addEventListener('click', resetBleedState);
container.addEventListener('click', resetBleedState);

let bleedResizeTimer = null;
window.addEventListener('resize', () => {
    if (bleedState === 'idle') return;
    clearTimeout(bleedResizeTimer);
    bleedResizeTimer = setTimeout(resetBleedState, 150);
});

bleedBtn.removeEventListener('click', toggleBleed);
bleedBtn.addEventListener('click', toggleBleed);
