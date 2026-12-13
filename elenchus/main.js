// The API runs on Cloudflare (elenchus.mac-wall.com). The copy of this page on
// mac-wall.com, which GitHub Pages serves with no API, calls it there.
const API_URL = location.hostname === "elenchus.mac-wall.com"
    ? "/api/chat"
    : "https://elenchus.mac-wall.com/api/chat";

// ==========================================
// 1. DOM ELEMENTS & STATE
// ==========================================
const DOM = {
    chatBox: document.getElementById("chat-box"),
    userInput: document.getElementById("user-input"),
    sendBtn: document.getElementById("send-btn"),
    resetBtn: document.getElementById("reset-btn"),
    statusText: document.getElementById("loading-status"),
    loadingIndicator: document.getElementById("loading-indicator"),
    trackUpdated: document.getElementById("track-updated"),
    ledgerHeader: document.getElementById("ledger-header")
};

function freshState() {
    return {
        isFirstMessage: true,
        originalPremise: "",
        chatHistory: [], // Alternating [user, assistant, ...] sent to the server
        transcript: [],  // Every message shown, so a reload can redraw them
        ledger: null,    // The last valid ledger reply
    };
}

let state = freshState();

// Bumped by Start over, so a reply still on its way to the old conversation is dropped
let conversationId = 0;
let ledgerSeq = 0;
let chatAbort = null;
let ledgerAbort = null;

// Keep history within server caps (20 messages, 18k chars, 48 KB UTF-8 body)
const MAX_HISTORY = 20;
const MAX_USER_CHARS = 1500;
const MAX_ASSISTANT_CHARS = 3500;
const MAX_TOTAL_CHARS = 16500;
const MAX_BODY_BYTES = 42000;
const TEXT_ENCODER = new TextEncoder();

// Saved for this tab only, so reloading (say, to fix a layout) keeps the conversation
const SAVE_KEY = "elenchus-conversation";
function saveConversation() {
    try { sessionStorage.setItem(SAVE_KEY, JSON.stringify(state)); } catch (e) { /* storage unavailable */ }
}
function clearConversation() {
    try { sessionStorage.removeItem(SAVE_KEY); } catch (e) { /* storage unavailable */ }
}

// ==========================================
// 2. INITIALIZATION & THEME
// ==========================================
// Theme is handled site-wide by /theme.js (shared with mac-wall.com).

function initializeEngine() {
    restoreConversation();
    DOM.statusText.innerText = "Ready. State an idea and I'll question it.";
    DOM.userInput.disabled = false;
    DOM.sendBtn.disabled = false;
    DOM.userInput.focus();
}

// ==========================================
// 3. UI HELPERS
// ==========================================
function buildMessageEl(role, text) {
    const msgDiv = document.createElement("div");
    msgDiv.className = `message ${role === "user" ? "user-msg" : "ai-msg"}`;
    msgDiv.innerText = text;
    return msgDiv;
}

function appendMessage(role, text) {
    state.transcript.push({ role, text });
    const el = buildMessageEl(role, text);
    DOM.chatBox.insertBefore(el, DOM.loadingIndicator);
    DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
    return el;
}

function toggleLoading(isLoading) {
    DOM.loadingIndicator.style.display = isLoading ? "block" : "none";
    DOM.userInput.disabled = isLoading;
    DOM.sendBtn.disabled = isLoading;
    if (isLoading) DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
    else DOM.userInput.focus();
}

function historyMetrics(history) {
    let chars = 0;
    for (const m of history) chars += m.content.length;
    const bytes = TEXT_ENCODER.encode(JSON.stringify(history)).byteLength;
    return { chars, bytes };
}

// Trim oldest [user, assistant] pairs so history[0] is always "user" and stays within server caps.
function trimHistory(history) {
    while (history.length > 0 && history[0].role !== "user") history.shift();
    while (history.length > MAX_HISTORY) {
        history.splice(0, history.length >= 2 ? 2 : 1);
    }
    while (history.length > 2) {
        const { chars, bytes } = historyMetrics(history);
        if (chars <= MAX_TOTAL_CHARS && bytes <= MAX_BODY_BYTES) break;
        history.splice(0, 2);
    }
    while (history.length > 0 && history[0].role !== "user") history.shift();
    return history;
}

function pushHistory(history, role, content) {
    const cap = role === "user" ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS;
    const clipped = String(content).slice(0, cap);
    const next = history.map(m => ({ role: m.role, content: m.content }));
    next.push({ role, content: clipped });
    return trimHistory(next);
}

function fetchWithTimeout(url, options, timeoutMs, controller) {
    const timer = setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), timeoutMs);
    return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

// ==========================================
// 4. CORE ENGINE LOGIC (DECOUPLED)
// ==========================================

function setLedgerHeader(text) {
    if (DOM.ledgerHeader) DOM.ledgerHeader.textContent = text;
}

function setLedgerNote(text) {
    const note = document.createElement("em");
    note.style.color = "var(--text-muted)";
    note.textContent = text;
    DOM.trackUpdated.replaceChildren(note);
}

function renderLedger(ledgerData) {
    if (!ledgerData || typeof ledgerData !== "object") return;
    const fragment = document.createDocumentFragment();

    // Model output is rendered as text only, never as HTML
    const rawFallacy = ledgerData.fallacy_detected == null ? "" : String(ledgerData.fallacy_detected).trim();
    if (rawFallacy && !/^(null|none|n\/a)$/i.test(rawFallacy)) {
        const warning = document.createElement("strong");
        warning.style.cssText = "color: var(--accent-red); display: block; margin-bottom: 10px;";
        warning.textContent = `Possible fallacy: ${rawFallacy}`;
        fragment.appendChild(warning);
    }

    // Render the AI's current state (Questioning vs Informing)
    const posture = document.createElement("div");
    posture.style.cssText = "margin-bottom: 8px; font-size: 0.9em; color: var(--text-muted);";
    const label = document.createElement("strong");
    label.textContent = "Tutor's stance:";
    posture.append(label, ` [${String(ledgerData.ai_state || "Unknown").toUpperCase()}]`);
    fragment.appendChild(posture);

    // Render the user's logic state bullets
    const bullets = Array.isArray(ledgerData.state_bullets) ? ledgerData.state_bullets : [];
    bullets.forEach(point => {
        if (typeof point !== "string" || !point.trim()) return;
        const line = document.createElement("div");
        line.textContent = `- ${point}`;
        fragment.appendChild(line);
    });

    DOM.trackUpdated.replaceChildren(fragment);
}

async function updateLogicLedger() {
    const id = conversationId;
    const seq = ++ledgerSeq;
    if (ledgerAbort) ledgerAbort.abort();
    const controller = ledgerAbort = new AbortController();

    setLedgerHeader("UPDATING LOGIC STATE…");
    if (!state.ledger) setLedgerNote("Updating logic state...");

    try {
        const response = await fetchWithTimeout(API_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: "ledger", messages: state.chatHistory })
        }, 20000, controller);

        if (!response.ok) throw new Error(`Ledger request failed with status: ${response.status}`);

        const data = await response.json();
        if (typeof data?.response !== "string") throw new Error("Empty ledger response");
        const ledgerData = JSON.parse(data.response);
        if (id !== conversationId || seq !== ledgerSeq) return;
        renderLedger(ledgerData);
        setLedgerHeader("UPDATES AS YOU CONVERSE");
        state.ledger = ledgerData;
        saveConversation();
    } catch (error) {
        if (error && error.name === "AbortError") return;
        console.error("Ledger update failed:", error);
        if (id !== conversationId || seq !== ledgerSeq) return;
        setLedgerHeader("LEDGER TEMPORARILY OFFLINE");
        if (!state.ledger) setLedgerNote("[Ledger temporarily offline]");
    }
}

// TRACK 1: The Conversationalist
async function handleSend() {
    const text = DOM.userInput.value.trim();
    if (!text) return;
    const id = conversationId;

    // Snapshot state so a failed request rolls back cleanly without poisoning chatHistory
    const prevState = {
        isFirstMessage: state.isFirstMessage,
        originalPremise: state.originalPremise,
        chatHistory: state.chatHistory.slice(),
        transcriptLen: state.transcript.length,
    };

    const nextPremise = state.isFirstMessage ? text.slice(0, 1000) : state.originalPremise;
    const nextHistory = pushHistory(state.chatHistory, "user", text);

    const userBubble = appendMessage("user", text);
    DOM.userInput.value = "";
    toggleLoading(true);

    if (chatAbort) chatAbort.abort();
    const controller = chatAbort = new AbortController();

    try {
        const response = await fetchWithTimeout(API_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mode: "chat",
                premise: nextPremise,
                messages: nextHistory
            })
        }, 25000, controller);

        if (response.status === 429) throw new Error("Too many messages for now. Wait a few minutes and try again.");
        if (!response.ok) throw new Error(`API Route failed with status: ${response.status}`);

        const data = await response.json();
        if (typeof data?.response !== "string" || !data.response.trim()) {
            throw new Error("The tutor sent an empty reply. Please try again.");
        }
        const finalResponse = data.response.trim();
        if (id !== conversationId) return;

        state.originalPremise = nextPremise;
        state.isFirstMessage = false;
        state.chatHistory = pushHistory(nextHistory, "assistant", finalResponse);
        appendMessage("ai", finalResponse);
        saveConversation();

        if (!finalResponse.includes("?")) {
            DOM.userInput.placeholder = "Nice work. Ask a follow-up or start a new topic…";
        } else {
            DOM.userInput.placeholder = "Ask a follow-up…";
        }

        // Fire off the background ledger update asynchronously
        updateLogicLedger();

    } catch (error) {
        if (id !== conversationId) return;
        // Roll back user turn so history stays alternating and input isn't lost
        state.isFirstMessage = prevState.isFirstMessage;
        state.originalPremise = prevState.originalPremise;
        state.chatHistory = prevState.chatHistory;
        state.transcript.length = prevState.transcriptLen;
        if (userBubble && userBubble.isConnected) userBubble.remove();
        DOM.userInput.value = text;

        const msg = error && error.name === "TimeoutError"
            ? "The tutor took too long to respond. Your message is still in the box — try sending again."
            : (error && error.message) || "Something went wrong. Please try again.";
        const errDiv = buildMessageEl("ai", `SYSTEM ERROR: ${msg}`);
        DOM.chatBox.insertBefore(errDiv, DOM.loadingIndicator);
        DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;
        console.error(error);
    } finally {
        if (id === conversationId) toggleLoading(false);
    }
}

// ==========================================
// 5. EVENT LISTENERS
// ==========================================
DOM.resetBtn.addEventListener("click", () => {
    conversationId++;
    ledgerSeq++;
    if (chatAbort) { chatAbort.abort(); chatAbort = null; }
    if (ledgerAbort) { ledgerAbort.abort(); ledgerAbort = null; }
    toggleLoading(false);
    state = freshState();
    clearConversation();
    setLedgerHeader("UPDATES AS YOU CONVERSE");
    DOM.trackUpdated.textContent = "Your argument will appear here.";
    DOM.userInput.placeholder = "State an idea or ask a question…";

    Array.from(DOM.chatBox.children).forEach(child => {
        if (child.id !== "loading-indicator") child.remove();
    });
});

function normalizeRestoredHistory(raw) {
    if (!Array.isArray(raw)) return [];
    const clean = [];
    for (const m of raw) {
        if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") continue;
        const text = m.content.trim();
        if (!text) continue;
        const expected = clean.length % 2 === 0 ? "user" : "assistant";
        if (m.role !== expected) continue;
        const cap = expected === "user" ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS;
        clean.push({ role: expected, content: text.slice(0, cap) });
    }
    // Completed turns only: drop a dangling trailing user turn
    if (clean.length % 2 === 1) clean.pop();
    return trimHistory(clean);
}

function restoreConversation() {
    try {
        const raw = sessionStorage.getItem(SAVE_KEY);
        if (!raw) return;
        const saved = JSON.parse(raw);
        if (!saved || typeof saved !== "object" || !Array.isArray(saved.transcript) || !saved.transcript.length) return;

        const cleanTranscript = saved.transcript
            .filter(m => m && (m.role === "user" || m.role === "ai") && typeof m.text === "string" && m.text.length > 0)
            .slice(-100)
            .map(m => ({ role: m.role, text: m.text }));
        if (!cleanTranscript.length) return;

        const cleanHistory = normalizeRestoredHistory(saved.chatHistory);
        const cleanPremise = typeof saved.originalPremise === "string" ? saved.originalPremise.slice(0, 1000) : "";

        state = {
            isFirstMessage: cleanHistory.length === 0 ? true : Boolean(saved.isFirstMessage),
            originalPremise: cleanPremise || (cleanHistory[0] ? cleanHistory[0].content.slice(0, 1000) : ""),
            chatHistory: cleanHistory,
            transcript: cleanTranscript,
            ledger: saved.ledger && typeof saved.ledger === "object" && !Array.isArray(saved.ledger) ? saved.ledger : null,
        };

        // Batch restored bubbles in a DocumentFragment to avoid N forced reflows
        const frag = document.createDocumentFragment();
        state.transcript.forEach(m => frag.appendChild(buildMessageEl(m.role, m.text)));
        DOM.chatBox.insertBefore(frag, DOM.loadingIndicator);
        DOM.chatBox.scrollTop = DOM.chatBox.scrollHeight;

        if (state.ledger) {
            try { renderLedger(state.ledger); } catch (e) { console.error("Saved ledger unreadable:", e); }
        }
        DOM.userInput.placeholder = "Ask a follow-up…";
    } catch (e) {
        console.error("Saved conversation corrupt; clearing:", e);
        state = freshState();
        clearConversation();
    }
}

DOM.sendBtn.addEventListener("click", handleSend);
DOM.userInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && !e.shiftKey && !DOM.sendBtn.disabled) {
        e.preventDefault();
        handleSend();
    }
});

initializeEngine();
