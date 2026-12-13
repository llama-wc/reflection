import * as duckdb from './vendor/duckdb/duckdb-browser.mjs';

// Hybrid Option B (SEC-4): JS client & Web Workers are vendored locally (<1 MB each,
// under Cloudflare Pages' 25 MiB limit). Large .wasm modules load from pinned jsDelivr
// URLs verified with native Fetch Subresource Integrity (SRI).
const DUCKDB_VERSION = '1.32.0';
const DUCKDB_CDN = `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${DUCKDB_VERSION}/dist`;
const DUCKDB_BUNDLES = {
    mvp: {
        mainModule: `${DUCKDB_CDN}/duckdb-mvp.wasm`,
        mainModuleIntegrity: 'sha384-aPxDmtovNQyMTy8S7zolNUiHoQNvtkLGOWJdPtQpW1T52DQuqeGutmEdb0ycBoNs',
        mainWorker: '/vendor/duckdb/duckdb-browser-mvp.worker.js',
    },
    eh: {
        mainModule: `${DUCKDB_CDN}/duckdb-eh.wasm`,
        mainModuleIntegrity: 'sha384-hw3GjeJZY5QapQ8mwqMHXBPVmTLO+jKm5dlDwkGsEfjyu/HcXx1d0Rwlr/ZAShjq',
        mainWorker: '/vendor/duckdb/duckdb-browser-eh.worker.js',
    },
};

// Global State
let db, conn;          // dashboard engine: movies + summary + people tables
let duckBundle;        // reused to start a second engine for the records table
let hasRatingSum = false;  // OPT-2 dual-schema support: rating_sum (new ~200 KB) vs rating * n (legacy)

// Every dashboard update gets a generation number; results from an older
// generation are dropped, so rapid changes always end on the latest state.
let updateGen = 0;
let dropdownGen = 0;
class StaleUpdate extends Error {}
function queryFor(gen) {
    return async (sql) => {
        const res = await conn.query(sql);
        if (gen !== updateGen) throw new StaleUpdate();
        return res;
    };
}
let currentTrendData = [];

// Exact Stats State
let currentExactAvg = 0;
let currentExactCount = 0;

// Interactive States
let selectedYears = new Set();
let pickedMovie = null;   // {movieId, title} chosen from autocomplete; titles aren't unique

const ML_SNAPSHOT_LABEL = 'Jul 2023';
const STATIC_DATA_VER = '2023-07-20';
const ALLOWED_SORT_COLS = new Set(['date', 'rating']);
const MAX_PREALLOC_BYTES = 150 * 1024 * 1024;

// Value each filter box last applied, so typing and blur don't both re-run it.
const appliedFilter = {};
// Cached plain JS arrays per datalist ID so commitFilter never walks DOM .options.
const datalistOptions = new Map();

// Escape SQL single quotes AND ILIKE wildcards (%, _, \).
function sqlEscape(value) {
    return String(value).replace(/'/g, "''");
}
function sqlLike(value) {
    return String(value)
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_')
        .replace(/'/g, "''");
}

// Case-insensitive "contains" match, so "nolan" finds Christopher Nolan.
function metaClause(column, value) {
    return `m.${column} ILIKE '%${sqlLike(value)}%' ESCAPE '\\'`;
}

// Validate integer IDs (TMDB movies use negative IDs = -tmdbId, so negatives are valid).
function safeInt(raw, { positive = false } = {}) {
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) return null;
    if (positive && n <= 0) return null;
    return n;
}

function selectedYearsSql() {
    const valid = [];
    for (const y of selectedYears) {
        const n = safeInt(y, { positive: true });
        if (n !== null) valid.push(n);
    }
    return valid.join(',');
}

// Exact-match lookup for the search box, preferring the autocomplete pick.
function exactMovieQuery(searchVal) {
    if (pickedMovie && pickedMovie.title === searchVal) {
        const id = safeInt(pickedMovie.movieId);
        if (id !== null) return `SELECT * FROM movies WHERE movieId = ${id} LIMIT 1`;
    }
    return `SELECT * FROM movies WHERE title_clean = '${sqlEscape(searchVal)}' ORDER BY source = 'MovieLens' DESC LIMIT 1`;
}

// Live-refreshed files (movies.parquet, ratings_summary.parquet) revalidate via 'no-cache';
// frozen 2023 MovieLens snapshots use versioned URLs with standard HTTP caching.
function fetchData(url, { staticSnapshot = false, signal } = {}) {
    const target = staticSnapshot ? `${url}?v=${STATIC_DATA_VER}` : url;
    return fetch(target, { cache: staticSnapshot ? 'default' : 'no-cache', signal });
}

async function fetchBytes(url, opts = {}) {
    const res = await fetchData(url, opts);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
}

// Instantiate a DuckDB engine using a local vendored Worker and an SRI-verified CDN WASM module.
async function bootDuckDb(bundle, signal) {
    const res = await fetch(bundle.mainModule, {
        integrity: bundle.mainModuleIntegrity,
        mode: 'cors',
        signal,
    });
    if (!res.ok) throw new Error(`DuckDB WASM HTTP ${res.status}`);
    const wasmBlob = new Blob([await res.blob()], { type: 'application/wasm' });
    const wasmUrl = URL.createObjectURL(wasmBlob);
    const worker = new Worker(bundle.mainWorker);
    const engine = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
    try {
        await engine.instantiate(wasmUrl, bundle.pthreadWorker);
        return engine;
    } catch (err) {
        try { await engine.terminate(); } catch { worker.terminate(); }
        throw err;
    } finally {
        URL.revokeObjectURL(wasmUrl);
    }
}

// RATING BANDS
// Four fixed colours (coral / amber / soft jade / vivid jade).
const BANDS = [
    { key: 'poor',  label: 'Poor',  below: 2.45 },
    { key: 'fair',  label: 'Fair',  below: 3.45 },
    { key: 'good',  label: 'Good',  below: 3.95 },
    { key: 'great', label: 'Great', below: Infinity },
];
const bandOf = v => (Number.isFinite(v) ? BANDS.find(b => v < b.below) : null) || BANDS[0];
const bandColor = v => `var(--band-${bandOf(v).key})`;
const bandInk = v => `var(--band-${bandOf(v).key}-ink)`;

// SQL condition for the score filter, using the same band edges.
function scoreCondition(val) {
    const i = BANDS.findIndex(b => b.key === val);
    if (i < 0) return null;
    const lo = i > 0 ? `ma.avg_rating >= ${BANDS[i - 1].below}` : null;
    const hi = BANDS[i].below !== Infinity ? `ma.avg_rating < ${BANDS[i].below}` : null;
    return [lo, hi].filter(Boolean).join(' AND ');
}

const sumExpr = (alias = '') => {
    const p = alias ? `${alias}.` : '';
    return hasRatingSum ? `SUM(${p}rating_sum)` : `SUM(${p}rating * ${p}n)`;
};

let overallMean = null;   // MovieLens average across every rating, for "vs average"
let runUpdateRef = null;  // bound inside initializeDashboard so applyCrossFilters can invoke it

async function initializeDashboard() {
    const loadingText = document.getElementById('loading-overlay');
    const mainStage = document.getElementById('main-stage');

    try {
        const searchBar = document.getElementById('searchBar');
        const autocompleteOverlay = document.getElementById('autocompleteOverlay');

        // DYNAMICALLY INJECT SCORE FILTER (styled via CSS variables in movie-reviews.html)
        const filterGroup = document.querySelector('.filter-group');
        const resetBtn = document.getElementById('resetBtn');
        if (filterGroup && resetBtn && !document.getElementById('scoreFilter')) {
            const scoreSelect = document.createElement('select');
            scoreSelect.id = 'scoreFilter';
            scoreSelect.disabled = true;
            scoreSelect.innerHTML = `
                <option value="All">All Scores</option>
                <option value="great">Great (4.0+)</option>
                <option value="good">Good (3.5–3.9)</option>
                <option value="fair">Fair (2.5–3.4)</option>
                <option value="poor">Poor (under 2.5)</option>
            `;
            filterGroup.insertBefore(scoreSelect, resetBtn);
        }

        // Download the data while the engine boots rather than after it
        const dataFiles = Promise.all([
            fetchBytes('movies.parquet'),
            fetchBytes('ratings_summary.parquet')
        ]);
        dataFiles.catch(() => {}); // reported by the await below

        // BOOT DUCKDB (vendored JS/workers + SRI-verified CDN WASM)
        const bundle = await duckdb.selectBundle(DUCKDB_BUNDLES);
        duckBundle = bundle;
        db = await bootDuckDb(bundle);

        loadingText.innerText = "Loading ratings…";

        const [moviesFile, summaryFile] = await dataFiles;
        await db.registerFileBuffer('movies.parquet', moviesFile);
        await db.registerFileBuffer('ratings_summary.parquet', summaryFile);
        conn = await db.connect();

        loadingText.innerText = "Crunching...";
        await conn.query(`CREATE TABLE movies AS SELECT * FROM 'movies.parquet'`);
        await conn.query(`CREATE TABLE summary AS SELECT * FROM 'ratings_summary.parquet'`);
        // Free the VFS Parquet buffers immediately after materializing tables (RES-5)
        await db.dropFile('movies.parquet');
        await db.dropFile('ratings_summary.parquet');

        // Detect summary schema (OPT-2: new rating_sum column vs legacy rating * n)
        const descRes = await conn.query(`DESCRIBE summary`);
        const cols = new Set(descRes.toArray().map(r => r.toJSON().column_name));
        hasRatingSum = cols.has('rating_sum');

        await conn.query(`
            CREATE TABLE movie_averages AS
            SELECT movieId, ${sumExpr()} / NULLIF(SUM(n), 0) AS avg_rating
            FROM summary
            WHERE movieId != 0
            GROUP BY movieId
        `);
        // Materialize people lookup once so searchPeople doesn't unnest on every keystroke (OPT-7)
        await conn.query(`
            CREATE TABLE people AS
            WITH raw_people AS (
                SELECT 'Director' AS kind, trim(unnest(string_split(director, ','))) AS name FROM movies
                UNION ALL SELECT 'Actor', trim(unnest(string_split("cast", ','))) FROM movies
                UNION ALL SELECT 'Studio', studio FROM movies
            )
            SELECT kind, name, COUNT(*) AS films
            FROM raw_people
            WHERE name NOT IN ('N/A', 'Unknown', '')
            GROUP BY kind, name
        `);

        const meanRes = await conn.query(`SELECT ${sumExpr()} / NULLIF(SUM(n), 0) AS m FROM summary`);
        overallMean = Number(meanRes.toArray()[0].toJSON().m);

        loadingText.innerText = "Preparing filters…";
        await refreshFilters(++updateGen);

        loadingText.style.display = 'none';
        mainStage.style.opacity = '1';

        searchBar.disabled = false;
        document.querySelectorAll('.filter-group input').forEach(input => { input.disabled = false; });
        const scoreFilterEl = document.getElementById('scoreFilter');
        if (scoreFilterEl) scoreFilterEl.disabled = false;

        // Dim the dashboard only if an update takes long enough to notice.
        let dimTimer = null;
        async function runUpdate() {
            const gen = ++updateGen;
            clearTimeout(dimTimer);
            dimTimer = setTimeout(() => { if (gen === updateGen) mainStage.style.opacity = '0.5'; }, 150);

            // Resolve exactMovieQuery once per update and share between refreshFilters & applyUnifiedFilters (OPT-7)
            const searchVal = searchBar.value.trim();
            let resolved = { searchVal, exactMovieData: null, searchWhereStr: null };
            if (searchVal !== '') {
                try {
                    const q = queryFor(gen);
                    const exactRes = await q(exactMovieQuery(searchVal));
                    const rows = exactRes.toArray();
                    if (rows.length > 0) {
                        resolved.exactMovieData = rows[0].toJSON();
                    } else {
                        const tokens = searchVal.split(' ').filter(t => t.trim() !== '');
                        resolved.searchWhereStr = tokens.map(t => `m.title_clean ILIKE '%${sqlLike(t)}%' ESCAPE '\\'`).join(' AND ');
                    }
                } catch (err) {
                    if (err instanceof StaleUpdate) return;
                    console.error("Search resolve failed:", err);
                }
            }
            if (gen !== updateGen) return;

            await Promise.all([
                refreshFilters(gen, resolved),
                applyUnifiedFilters(gen, resolved),
            ]);
            clearTimeout(dimTimer);
            if (gen === updateGen) mainStage.style.opacity = '1';
        }
        runUpdateRef = runUpdate;

        async function handleUIChange() {
            selectedYears.clear();
            document.getElementById('clear-trend-btn').style.display = 'none';
            await runUpdate();
        }

        // CONTEXT-AWARE AUTOCOMPLETE ENGINE
        async function populateSearchDropdown(fuzzyText = "") {
            const gen = ++dropdownGen;
            const genre = getFilterValue('genreFilter');
            const director = getFilterValue('directorFilter');
            const studio = getFilterValue('studioFilter');
            const actor = getFilterValue('actorFilter');
            const scoreFilterVal = getFilterValue('scoreFilter');

            let clauses = [];
            if (genre !== "All") clauses.push(metaClause('genres', genre));
            if (director !== "All") clauses.push(metaClause('director', director));
            if (studio !== "All") clauses.push(metaClause('studio', studio));
            if (actor !== "All") clauses.push(metaClause('"cast"', actor));

            let scoreJoin = "";
            if (scoreFilterVal !== "All") {
                const sc = scoreCondition(scoreFilterVal);
                if (sc) {
                    scoreJoin = " JOIN movie_averages ma ON m.movieId = ma.movieId ";
                    clauses.push(sc);
                }
            }

            if (fuzzyText !== "") {
                const tokens = fuzzyText.split(' ').filter(t => t.trim() !== '');
                const likeClauses = tokens.map(t => `m.title_clean ILIKE '%${sqlLike(t)}%' ESCAPE '\\'`).join(' AND ');
                if (likeClauses) clauses.push(`(${likeClauses})`);
            }

            let joinClause = scoreJoin;
            const yrs = selectedYearsSql();
            if (yrs) joinClause += ` JOIN (SELECT DISTINCT movieId FROM summary WHERE review_year IN (${yrs})) y_filt ON m.movieId = y_filt.movieId `;

            const whereStr = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : "";
            const query = `SELECT DISTINCT m.movieId, m.title_clean, m.release_year, m.source FROM movies m ${joinClause} ${whereStr} ORDER BY m.title_clean, m.release_year LIMIT 100`;

            try {
                const [res, people] = await Promise.all([
                    conn.query(query),
                    fuzzyText !== "" ? searchPeople(fuzzyText) : Promise.resolve([]),
                ]);
                if (gen !== dropdownGen || document.activeElement !== searchBar) return;
                const suggestions = res.toArray().map(r => r.toJSON());

                if (suggestions.length > 0 || people.length > 0) {
                    const frag = document.createDocumentFragment();
                    for (const person of people) {
                        const div = document.createElement('div');
                        div.className = 'autocomplete-item';
                        div.append(person.name);
                        const kind = div.appendChild(document.createElement('span'));
                        kind.className = 'autocomplete-kind';
                        kind.innerText = `${person.kind} · ${Number(person.films)} film${Number(person.films) === 1 ? '' : 's'}`;
                        div.addEventListener('click', async () => {
                            const input = document.getElementById(PERSON_FILTER[person.kind]);
                            input.value = person.name;
                            input.classList.remove('no-match');
                            appliedFilter[input.id] = person.name;
                            searchBar.value = "";
                            pickedMovie = null;
                            autocompleteOverlay.style.display = 'none';
                            await handleUIChange();
                        });
                        frag.appendChild(div);
                    }
                    for (const s of suggestions) {
                        const div = document.createElement('div');
                        div.className = 'autocomplete-item';
                        div.append(s.release_year ? `${s.title_clean} (${s.release_year})` : s.title_clean);
                        if (s.source === 'TMDB') {
                            const badge = div.appendChild(document.createElement('span'));
                            badge.className = 'source-badge';
                            badge.innerText = 'TMDB';
                        }
                        div.addEventListener('click', async () => {
                            pickedMovie = { movieId: Number(s.movieId), title: s.title_clean };
                            searchBar.value = s.title_clean;
                            autocompleteOverlay.style.display = 'none';
                            await handleUIChange();
                        });
                        frag.appendChild(div);
                    }
                    autocompleteOverlay.replaceChildren(frag);
                    autocompleteOverlay.style.display = 'flex';
                } else {
                    const empty = document.createElement('div');
                    empty.className = 'autocomplete-item';
                    empty.style.color = 'var(--text-muted)';
                    empty.style.fontStyle = 'italic';
                    empty.textContent = 'No movies found matching these filters...';
                    autocompleteOverlay.replaceChildren(empty);
                    autocompleteOverlay.style.display = 'flex';
                }
            } catch (err) { console.error(err); }
        }

        searchBar.addEventListener('focus', () => {
            const val = searchBar.value.trim();
            populateSearchDropdown(val);
        });

        let searchDebounce;
        searchBar.addEventListener('input', async (e) => {
            const val = e.target.value.trim();
            clearTimeout(searchDebounce);

            if (val.length === 0) {
                dropdownGen++;
                autocompleteOverlay.style.display = 'none';
                await handleUIChange();
                if (document.activeElement === searchBar && searchBar.value.trim() === '') {
                    populateSearchDropdown("");
                }
                return;
            }

            if (val.length < 2) {
                dropdownGen++;
                autocompleteOverlay.style.display = 'none';
                return;
            }

            searchDebounce = setTimeout(() => {
                populateSearchDropdown(val);
            }, 120);
        });

        document.addEventListener('click', (e) => {
            if (e.target !== searchBar && !autocompleteOverlay.contains(e.target)) {
                clearTimeout(searchDebounce);
                dropdownGen++;
                autocompleteOverlay.style.display = 'none';
            }
        });

        searchBar.addEventListener('keydown', async (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                clearTimeout(searchDebounce);
                dropdownGen++;
                autocompleteOverlay.style.display = 'none';
                searchBar.blur();
                const val = searchBar.value.trim();
                try {
                    if (val !== '' && !(await titleMatches(val))) {
                        const [person] = await searchPeople(val);
                        if (person) {
                            const input = document.getElementById(PERSON_FILTER[person.kind]);
                            input.value = person.name;
                            input.classList.remove('no-match');
                            appliedFilter[input.id] = person.name;
                            searchBar.value = "";
                            pickedMovie = null;
                        }
                    }
                } catch (err) { console.error("Enter lookup failed:", err); }
                await handleUIChange();
            }
        });

        // Filters apply while typing, reading from cached JS arrays (not DOM .options).
        async function commitFilter(input, done) {
            const typed = input.value.trim();
            input.classList.remove('no-match');
            if (typed !== '') {
                const lower = typed.toLowerCase();
                const listId = input.getAttribute('list');
                const options = datalistOptions.get(listId) || [];
                const exact = options.find(o => o.toLowerCase() === lower);
                const containing = options.filter(o => o.toLowerCase().includes(lower));
                if (containing.length === 0) {
                    input.classList.add('no-match');
                    return;
                }
                const canonical = exact || (done && containing.length === 1 ? containing[0] : null);
                if (canonical) input.value = canonical;
            }
            if (appliedFilter[input.id] === input.value.trim()) return;
            appliedFilter[input.id] = input.value.trim();
            await handleUIChange();
        }

        document.querySelectorAll('.filter-group input[list]:not(#searchBar)').forEach(input => {
            let debounce;
            input.addEventListener('input', () => {
                clearTimeout(debounce);
                debounce = setTimeout(() => commitFilter(input, false), 120);
            });
            input.addEventListener('change', () => {
                clearTimeout(debounce);
                commitFilter(input, true);
            });
        });

        if (scoreFilterEl) {
            scoreFilterEl.addEventListener('change', handleUIChange);
        }

        document.getElementById('resetBtn').addEventListener('click', async () => {
            document.querySelectorAll('.filter-group input').forEach(input => {
                input.value = "";
                input.classList.remove('no-match');
            });
            for (const id in appliedFilter) delete appliedFilter[id];
            if (scoreFilterEl) scoreFilterEl.value = "All";
            pickedMovie = null;
            await handleUIChange();
        });

        document.getElementById('clear-trend-btn').addEventListener('click', () => {
            selectedYears.clear();
            applyCrossFilters();
        });

        await applyUnifiedFilters(updateGen);
        if (document.getElementById('records-body')) initRecords();

        let resizeTimer = null;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                if (currentTrendData.length > 0) updateTrendChart(currentTrendData, currentExactAvg);
            }, 120);
        });

    } catch (error) {
        console.error("Dashboard Engine Failed:", error);
        loadingText.innerText = "Something went wrong loading the data. Please reload the page.";
    }
}

const PERSON_FILTER = { Director: 'directorFilter', Actor: 'actorFilter', Studio: 'studioFilter' };

async function titleMatches(text) {
    const tokens = text.split(' ').filter(t => t.trim() !== '');
    if (tokens.length === 0) return false;
    const match = tokens.map(t => `title_clean ILIKE '%${sqlLike(t)}%' ESCAPE '\\'`).join(' AND ');
    const res = await conn.query(`SELECT COUNT(*) AS c FROM movies WHERE ${match}`);
    return Number(res.toArray()[0].toJSON().c) > 0;
}

// Directors, actors and studios whose names contain every typed word (materialized table).
async function searchPeople(text) {
    const tokens = text.split(' ').filter(t => t.trim() !== '');
    if (tokens.length === 0) return [];
    const match = tokens.map(t => `name ILIKE '%${sqlLike(t)}%' ESCAPE '\\'`).join(' AND ');
    const res = await conn.query(`
        SELECT kind, name, films FROM people
        WHERE ${match}
        ORDER BY films DESC, name
        LIMIT 5
    `);
    return res.toArray().map(r => r.toJSON());
}

function getFilterValue(id) {
    const el = document.getElementById(id);
    if (!el) return "All";
    const val = el.value.trim();
    return (val === "") ? "All" : val;
}

async function refreshFilters(gen = updateGen, resolved = null) {
    const query = queryFor(gen);
    try {
        let exactMovieData = resolved ? resolved.exactMovieData : null;
        let searchWhereStr = resolved ? resolved.searchWhereStr : null;

        if (!resolved) {
            const searchEl = document.getElementById('searchBar');
            const searchVal = searchEl && searchEl.value.trim() !== "" ? searchEl.value.trim() : null;
            if (searchVal) {
                const exactRes = await query(exactMovieQuery(searchVal));
                if (exactRes.toArray().length > 0) {
                    exactMovieData = exactRes.toArray()[0].toJSON();
                } else {
                    const tokens = searchVal.split(' ').filter(t => t.trim() !== '');
                    searchWhereStr = tokens.map(t => `m.title_clean ILIKE '%${sqlLike(t)}%' ESCAPE '\\'`).join(' AND ');
                }
            }
        }

        const genre = getFilterValue('genreFilter');
        const director = getFilterValue('directorFilter');
        const studio = getFilterValue('studioFilter');
        const actor = getFilterValue('actorFilter');
        const scoreFilterVal = getFilterValue('scoreFilter');

        let scoreJoin = "";
        let scoreWhere = null;
        if (scoreFilterVal !== "All") {
            const sc = scoreCondition(scoreFilterVal);
            if (sc) {
                scoreJoin = " JOIN movie_averages ma ON m.movieId = ma.movieId ";
                scoreWhere = sc;
            }
        }

        let srcClause = null;
        if (exactMovieData) {
            const mid = safeInt(exactMovieData.movieId);
            if (mid !== null) srcClause = `m.movieId = ${mid}`;
        } else if (searchWhereStr) {
            srcClause = `(${searchWhereStr})`;
        }

        const gClause = genre !== "All" ? metaClause('genres', genre) : null;
        const dClause = director !== "All" ? metaClause('director', director) : null;
        const sClause = studio !== "All" ? metaClause('studio', studio) : null;
        const aClause = actor !== "All" ? metaClause('"cast"', actor) : null;

        const buildWhere = (clauses) => {
            const valid = clauses.filter(c => c !== null);
            return valid.length > 0 ? `WHERE ${valid.join(' AND ')}` : "";
        };

        const whereForGenre = buildWhere([srcClause, dClause, sClause, aClause, scoreWhere]);
        const whereForDir = buildWhere([srcClause, gClause, sClause, aClause, scoreWhere]);
        const whereForStudio = buildWhere([srcClause, gClause, dClause, aClause, scoreWhere]);
        const whereForActor = buildWhere([srcClause, gClause, dClause, sClause, scoreWhere]);

        let joinClause = scoreJoin;
        const yrs = selectedYearsSql();
        if (yrs) joinClause += ` JOIN (SELECT DISTINCT movieId FROM summary WHERE review_year IN (${yrs})) y_filt ON m.movieId = y_filt.movieId `;

        const baseFrom = `FROM movies m ${joinClause}`;
        const dirWhereStr = whereForDir ? `${whereForDir} AND m.director != 'N/A'` : `WHERE m.director != 'N/A'`;
        const stdWhereStr = whereForStudio ? `${whereForStudio} AND m.studio != 'N/A'` : `WHERE m.studio != 'N/A'`;
        const actWhereStr = whereForActor ? `${whereForActor} AND m."cast" != 'N/A'` : `WHERE m."cast" != 'N/A'`;

        const [gRes, dRes, sRes, aRes] = await Promise.all([
            query(`SELECT DISTINCT trim(unnest(string_split(m.genres, '|'))) as g ${baseFrom} ${whereForGenre} ORDER BY g`),
            query(`SELECT DISTINCT m.director ${baseFrom} ${dirWhereStr} ORDER BY m.director`),
            query(`SELECT DISTINCT m.studio ${baseFrom} ${stdWhereStr} ORDER BY m.studio`),
            query(`SELECT DISTINCT trim(unnest(string_split(m."cast", ','))) as a ${baseFrom} ${actWhereStr} ORDER BY a`)
        ]);

        updateDatalist('genreList', gRes.toArray().map(r => r.toJSON().g));
        updateDatalist('directorList', dRes.toArray().map(r => r.toJSON().director));
        updateDatalist('studioList', sRes.toArray().map(r => r.toJSON().studio));
        updateDatalist('actorList', aRes.toArray().map(r => r.toJSON().a));
    } catch (error) {
        if (!(error instanceof StaleUpdate)) console.error("Filter Sync Failed:", error);
    }
}

function updateDatalist(id, list) {
    const el = document.getElementById(id);
    if (!el) return;
    const clean = list.filter(item => item && item !== "Unknown" && item !== "N/A");
    const prev = datalistOptions.get(id);
    if (prev && prev.length === clean.length && prev.every((v, i) => v === clean[i])) return;
    datalistOptions.set(id, clean);
    const frag = document.createDocumentFragment();
    for (const item of clean) {
        const opt = document.createElement('option');
        opt.value = item;
        frag.appendChild(opt);
    }
    el.replaceChildren(frag);
}

async function applyUnifiedFilters(gen = updateGen, resolved = null) {
    const query = queryFor(gen);
    try {
        const searchEl = document.getElementById('searchBar');
        const searchVal = resolved ? resolved.searchVal : (searchEl && searchEl.value.trim() !== "" ? searchEl.value.trim() : "");
        let exactMovieData = resolved ? resolved.exactMovieData : null;
        let searchWhereStr = resolved ? resolved.searchWhereStr : null;

        if (!resolved && searchVal !== "") {
            const exactRes = await query(exactMovieQuery(searchVal));
            if (exactRes.toArray().length > 0) {
                exactMovieData = exactRes.toArray()[0].toJSON();
            } else {
                const tokens = searchVal.split(' ').filter(t => t.trim() !== '');
                searchWhereStr = tokens.map(t => `m.title_clean ILIKE '%${sqlLike(t)}%' ESCAPE '\\'`).join(' AND ');
            }
        }

        const genre = getFilterValue('genreFilter');
        const director = getFilterValue('directorFilter');
        const studio = getFilterValue('studioFilter');
        const actor = getFilterValue('actorFilter');
        const scoreFilterVal = getFilterValue('scoreFilter');

        let clauses = [];
        let scoreJoin = "";

        if (scoreFilterVal !== "All") {
            const sc = scoreCondition(scoreFilterVal);
            if (sc) {
                scoreJoin = " JOIN movie_averages ma ON m.movieId = ma.movieId ";
                clauses.push(sc);
            }
        }

        if (searchWhereStr) clauses.push(`(${searchWhereStr})`);
        if (exactMovieData) {
            const mid = safeInt(exactMovieData.movieId);
            if (mid !== null) clauses.push(`m.movieId = ${mid}`);
        }
        if (genre !== "All") clauses.push(metaClause('genres', genre));
        if (director !== "All") clauses.push(metaClause('director', director));
        if (studio !== "All") clauses.push(metaClause('studio', studio));
        if (actor !== "All") clauses.push(metaClause('"cast"', actor));

        let finalWhereStr = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : "";

        const filtered = finalWhereStr !== "" || scoreJoin !== "";
        const filteredMovies = `SELECT m.movieId FROM movies m ${scoreJoin} ${finalWhereStr}`;

        let yearlyQuery = `
            SELECT
                r.review_year AS year,
                ${sumExpr('r')} / NULLIF(SUM(r.n), 0) AS avg,
                SUM(r.n)::BIGINT AS count
            FROM summary r
            GROUP BY r.review_year
            ORDER BY r.review_year
        `;
        if (filtered) {
            yearlyQuery = `
                WITH filtered_movies AS (${filteredMovies})
                SELECT
                    r.review_year AS year,
                    ${sumExpr('r')} / NULLIF(SUM(r.n), 0) AS avg,
                    SUM(r.n)::BIGINT AS count
                FROM summary r
                JOIN filtered_movies fm ON r.movieId = fm.movieId
                GROUP BY r.review_year
                ORDER BY r.review_year
            `;
        }

        const newerQuery = `
            SELECT COUNT(*) AS c FROM movies m ${scoreJoin}
            ${finalWhereStr ? `${finalWhereStr} AND` : 'WHERE'} m.source = 'TMDB'
        `;

        // Run independent queries concurrently (OPT-7)
        const [movieCheckRes, yearlyRes, newerRes] = await Promise.all([
            query(`SELECT m.* FROM movies m ${scoreJoin} ${finalWhereStr} LIMIT 2`),
            query(yearlyQuery),
            query(newerQuery),
        ]);

        const matchedMovies = movieCheckRes.toArray().map(row => row.toJSON());
        const tmdbMovie = matchedMovies.length === 1 && matchedMovies[0].source === 'TMDB' ? matchedMovies[0] : null;

        if (matchedMovies.length === 1) {
            const movieData = matchedMovies[0];
            document.getElementById('ui-title').innerText = movieData.title_clean || 'Untitled';
            const primaryGenre = typeof movieData.genres === 'string' ? movieData.genres.split('|')[0] : null;
            document.getElementById('ui-tags').innerText = [movieData.release_year, primaryGenre, movieData.runtime].filter(Boolean).join(' • ') || '--';
            document.getElementById('ui-director').innerText = movieData.director || '-';
            document.getElementById('ui-studio').innerText = movieData.studio || '-';
            document.getElementById('ui-cast').innerText = movieData.cast || '-';
            document.getElementById('ui-desc').innerText = movieData.description || '';
        } else if (clauses.length > 0) {
            document.getElementById('ui-title').innerText = searchVal && !exactMovieData ? `"${searchVal}"` : "Filtered Results";
            document.getElementById('ui-tags').innerText = "FILTERED VIEW";
            document.getElementById('ui-desc').innerText = matchedMovies.length === 0 ? "No movies match these filters." : "Averages for the movies that match your filters.";
            document.getElementById('ui-director').innerText = director !== "All" ? director : "-";
            document.getElementById('ui-studio').innerText = studio !== "All" ? studio : "-";
            document.getElementById('ui-cast').innerText = actor !== "All" ? actor : "-";
        } else {
            document.getElementById('ui-title').innerText = "All Movies";
            document.getElementById('ui-tags').innerText = "33.8 MILLION RATINGS";
            document.getElementById('ui-desc').innerText = "Averages across every rating in the MovieLens dataset.";
            document.getElementById('ui-director').innerText = "-";
            document.getElementById('ui-studio').innerText = "-";
            document.getElementById('ui-cast').innerText = "-";
        }

        currentTrendData = yearlyRes.toArray().map(row => {
            const r = row.toJSON();
            return {
                year: Number(r.year),
                avg: Number(r.avg),
                count: Number(r.count)
            };
        });
        currentExactCount = d3.sum(currentTrendData, d => d.count);
        currentExactAvg = currentExactCount > 0
            ? d3.sum(currentTrendData, d => d.avg * d.count) / currentExactCount
            : 0;

        const newerCount = Number(newerRes.toArray()[0].toJSON().c);

        if (tmdbMovie) {
            currentTrendData = [];
            updateTmdbHero(Number(tmdbMovie.tmdb_score), Number(tmdbMovie.tmdb_votes));
            showTrendMessage(`No MovieLens ratings for this film: the MovieLens data ends in July 2023, before its release.`);
            setSource(`TMDB community score · ${Number(tmdbMovie.tmdb_votes || 0).toLocaleString()} votes`);
        } else {
            updateHeroMetric(currentExactAvg, currentExactCount);
            updateTrendChart(currentTrendData, currentExactAvg);
            const newer = newerCount > 0
                ? ` · plus ${newerCount.toLocaleString()} newer film${newerCount === 1 ? '' : 's'} from TMDB, not in this average`
                : '';
            setSource(`MovieLens · ratings 1995 – ${ML_SNAPSHOT_LABEL}${newer}`);
        }
        records.emptyNote = tmdbMovie
            ? `No individual ratings: MovieLens data ends ${ML_SNAPSHOT_LABEL}, before this film's release.`
            : null;

        // Defer movieIds query until records table is actually loaded, while keeping pre-load filters accurate (OPT-7)
        records.filterSql = filtered ? filteredMovies : null;
        records.movieIdsDirty = true;
        if (!filtered) records.movieIds = null;
        records.knownTotal = tmdbMovie ? 0 : currentExactCount;
        records.userId = null;
        refreshRecords(true);

    } catch (error) {
        if (error instanceof StaleUpdate) return;
        console.error("Master Filter Failed:", error);
        showTrendMessage("Couldn't update the charts. Please reload the page.");
        document.getElementById('reviewCount').innerText = "COULDN'T UPDATE";
    }
}

function setSource(text) {
    const el = document.getElementById('ui-source');
    if (el) el.innerText = text;
}

function setHeroLabel(text) {
    const el = document.getElementById('hero-label');
    if (el) el.innerText = text;
}

// TMDB scores are out of 10; colour them on the same scale as the 5-star ratings.
function updateTmdbHero(score, votes) {
    const displayElement = document.getElementById('scoreDisplay');
    d3.select(displayElement).interrupt();
    setHeroLabel('TMDB Community Score');
    const safeScore = Number.isFinite(score) ? score : 0;
    const safeVotes = Number.isFinite(votes) ? votes : 0;
    const currentVal = parseFloat(displayElement.innerText) || 0;
    d3.select(displayElement)
        .transition()
        .duration(400)
        .tween("text", function() {
            const i = d3.interpolate(currentVal, safeScore);
            return function(t) { this.textContent = i(t).toFixed(1); };
        });
    document.getElementById('reviewCount').innerText = `OUT OF 10 · ${safeVotes.toLocaleString()} VOTES`;
    paintHero(safeScore / 2, `${bandOf(safeScore / 2).label} on TMDB`);
}

function paintHero(value, deltaText) {
    const heroSquare = document.getElementById('heroSquare');
    heroSquare.style.backgroundColor = bandColor(value);
    heroSquare.style.color = bandInk(value);
    const delta = document.getElementById('heroDelta');
    if (delta) delta.innerText = deltaText;
}

function vsAverageText(avg) {
    const label = bandOf(avg).label;
    if (overallMean === null) return label;
    const d = avg - overallMean;
    if (Math.abs(d) < 0.05) return `${label} · ≈ average`;
    return `${label} · ${d > 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(2)} ${d > 0 ? 'above' : 'below'} avg`;
}

function showTrendMessage(text) {
    const container = document.getElementById("trend-container");
    container.replaceChildren();
    const msg = container.appendChild(document.createElement('div'));
    msg.className = 'trend-message';
    msg.innerText = text;
}

function updateHeroMetric(avg, count) {
    setHeroLabel('MovieLens Average Rating');
    const displayElement = document.getElementById('scoreDisplay');
    const countElement = document.getElementById('reviewCount');
    const heroSquare = document.getElementById('heroSquare');
    d3.select(displayElement).interrupt();

    if (count === 0) {
        displayElement.innerText = "N/A";
        countElement.innerText = "0 REVIEWS";
        heroSquare.style.backgroundColor = "var(--bg-color)";
        heroSquare.style.color = "var(--text-main)";
        const delta = document.getElementById('heroDelta');
        if (delta) delta.innerText = "";
        return;
    }

    const currentVal = parseFloat(displayElement.innerText) || 0;
    const targetVal = parseFloat(avg);

    d3.select(displayElement)
        .transition()
        .duration(400)
        .tween("text", function() {
            const i = d3.interpolate(currentVal, targetVal);
            return function(t) { this.textContent = i(t).toFixed(1); };
        });

    countElement.innerText = `${count.toLocaleString()} REVIEWS`;
    paintHero(avg, vsAverageText(avg));
}

// --- BLENDED VIOLIN PLOT RENDERER ---
function updateTrendChart(data, globalMean) {
    const container = document.getElementById("trend-container");
    if (!container) return;

    d3.select("#trend-container").selectAll("*").remove();
    if (!data || data.length === 0) return;

    const clean = data.filter(d => d.year != null && !isNaN(d.year));
    if (clean.length === 0) return;

    const trendDesc = document.querySelector('.trend-panel p');
    if (trendDesc) trendDesc.innerText = 'Average rating by year. The shaded area is wider in years with more reviews.';

    const width = container.clientWidth || 800;
    const height = container.clientHeight || 350;
    const margin = { top: 20, right: 20, bottom: 30, left: 40 };
    const innerW = Math.max(1, width - margin.left - margin.right);
    const innerH = Math.max(1, height - margin.top - margin.bottom);

    const svg = d3.select("#trend-container").append("svg")
        .attr("viewBox", `0 0 ${width} ${height}`)
        .style("width", "100%")
        .style("height", "100%")
        .append("g")
        .attr("transform", `translate(${margin.left},${margin.top})`);

    const [y0, y1] = d3.extent(clean, d => d.year);
    const x = d3.scaleLinear()
        .domain(y0 === y1 ? [y0 - 1, y1 + 1] : [y0, y1])
        .range([0, innerW]);

    const y = d3.scaleLinear()
        .domain([0.5, 5.0])
        .range([innerH, 0]);

    const defs = svg.append("defs");
    const gradientId = "score-gradient-" + Math.random().toString(36).substring(2, 9);

    const gradient = defs.append("linearGradient")
        .attr("id", gradientId)
        .attr("gradientUnits", "userSpaceOnUse")
        .attr("x1", 0).attr("y1", y(5.0))
        .attr("x2", 0).attr("y2", y(0.5));

    const offset = v => `${((5.0 - v) / 4.5 * 100).toFixed(2)}%`;
    const edges = [5.0, ...BANDS.slice(0, -1).map(b => b.below).reverse(), 0.5];
    [...BANDS].reverse().forEach((band, i) => {
        gradient.append("stop").attr("offset", offset(edges[i])).style("stop-color", `var(--band-${band.key})`);
        gradient.append("stop").attr("offset", offset(edges[i + 1])).style("stop-color", `var(--band-${band.key})`);
    });

    let xTicksCount = 10;
    if (width < 450) xTicksCount = 3;
    else if (width < 700) xTicksCount = 5;

    svg.append("g")
        .attr("transform", `translate(0,${innerH})`)
        .call(d3.axisBottom(x).tickFormat(d3.format("d")).tickSize(-innerH).ticks(xTicksCount))
        .call(g => g.select(".domain").remove());

    svg.append("g")
        .call(d3.axisLeft(y).tickSize(-innerW).ticks(5))
        .call(g => g.select(".domain").remove());

    const maxCount = d3.max(clean, d => d.count) || 1;

    const area = d3.area()
        .curve(d3.curveMonotoneX)
        .x(d => x(d.year))
        .y0(d => {
            const density = d.count / maxCount;
            const spread = 0.15 + (density * 1.20);
            return y(Math.max(0.5, d.avg - spread));
        })
        .y1(d => {
            const density = d.count / maxCount;
            const spread = 0.15 + (density * 1.20);
            return y(Math.min(5.0, d.avg + spread));
        });

    svg.append("path")
        .datum(clean)
        .attr("fill", `url(#${gradientId})`)
        .attr("opacity", 0.15)
        .attr("d", area);

    svg.append("line")
        .attr("x1", 0)
        .attr("x2", innerW)
        .attr("y1", y(globalMean))
        .attr("y2", y(globalMean))
        .attr("stroke", "#666")
        .attr("stroke-width", 2)
        .attr("stroke-dasharray", "5,5");

    const line = d3.line()
        .curve(d3.curveMonotoneX)
        .x(d => x(d.year))
        .y(d => y(d.avg));

    svg.append("path")
        .datum(clean)
        .attr("fill", "none")
        .attr("stroke", `url(#${gradientId})`)
        .attr("stroke-width", 3)
        .attr("d", line);

    const dotRadius = width < 500 ? 3 : 5;

    svg.selectAll(".dot")
        .data(clean)
        .join("circle")
        .attr("class", "dot")
        .attr("cx", d => x(d.year))
        .attr("cy", d => y(d.avg))
        .attr("r", dotRadius)
        .style("fill", d => selectedYears.has(d.year) ? "var(--text-main)" : "var(--panel-bg)")
        .style("stroke", d => bandColor(d.avg))
        .attr("stroke-width", 2.5)
        .style("cursor", "pointer")
        .on("click", (e, d) => {
            if (selectedYears.has(d.year)) selectedYears.delete(d.year);
            else selectedYears.add(d.year);
            applyCrossFilters();
        });
}

function paintSelectedDots() {
    d3.select("#trend-container").selectAll(".dot")
        .style("fill", d => selectedYears.has(d.year) ? "var(--text-main)" : "var(--panel-bg)");
}

function applyCrossFilters() {
    const isFiltered = selectedYears.size > 0;
    document.getElementById('clear-trend-btn').style.display = isFiltered ? 'inline' : 'none';

    if (!isFiltered) {
        // Restore full metadata, hero, chart & records in one pass (RES-5, no double-render)
        if (runUpdateRef) runUpdateRef();
        return;
    }

    const subset = currentTrendData.filter(d => selectedYears.has(d.year));
    const displayCount = d3.sum(subset, d => d.count);
    const displayAvg = displayCount > 0
        ? d3.sum(subset, d => d.avg * d.count) / displayCount
        : 0;

    updateHeroMetric(displayAvg, displayCount);
    paintSelectedDots();

    records.knownTotal = displayCount;
    records.userId = null;
    refreshRecords(true);

    document.getElementById('ui-title').innerText = "Selected years";
    document.getElementById('ui-tags').innerText = "YEAR FILTER";
    document.getElementById('ui-desc').innerText = `Showing ratings from the years you picked on the chart.`;
    document.getElementById('ui-director').innerText = "-";
    document.getElementById('ui-studio').innerText = "-";
    document.getElementById('ui-cast').innerText = "-";
    setSource(`MovieLens · ratings from the selected years`);
}

// --- RAW RECORDS TABLE ---
const RECORDS_PAGE_SIZE = 25;
const FULL_FILE = 'ratings_full.parquet';
const FULL_FILE_MB = 81;

const records = {
    ready: false,
    loading: false,
    conn: null,             // separate DuckDB engine, so slow scans never block the charts
    movieIds: null,         // movie ids matching the dashboard filters (null = all)
    filterSql: null,        // SQL to lazily compute movieIds when records table is ready
    movieIdsDirty: false,
    emptyNote: null,        // why a filter has no individual ratings, if known
    userId: null,
    sort: { col: 'date', dir: 'DESC' },
    page: 0,
    total: 0,
    countKey: null,         // filter state the cached total belongs to
    knownTotal: null,       // match count the dashboard already computed from the summary
    running: false,
    dirty: false,           // state changed while a query was running
    abortController: null,
};

function setRecordsStatus(text) {
    document.getElementById('records-status-text').innerText = text;
}

function initRecords() {
    const prevBtn = document.getElementById('records-prev');
    const nextBtn = document.getElementById('records-next');
    prevBtn.addEventListener('click', () => {
        if (records.running || records.page <= 0) return;
        records.page = Math.max(0, records.page - 1);
        refreshRecords();
    });
    nextBtn.addEventListener('click', () => {
        const maxPage = Math.max(0, Math.ceil(records.total / RECORDS_PAGE_SIZE) - 1);
        if (records.running || records.page >= maxPage) return;
        records.page = Math.min(maxPage, records.page + 1);
        refreshRecords();
    });
    document.querySelectorAll('.records-table th[data-sort]').forEach(th => {
        th.addEventListener('click', () => {
            const col = th.dataset.sort;
            if (!ALLOWED_SORT_COLS.has(col)) return;
            records.sort = { col, dir: records.sort.col === col && records.sort.dir === 'DESC' ? 'ASC' : 'DESC' };
            refreshRecords(true);
        });
    });
    document.getElementById('records-user-chip').addEventListener('click', () => {
        records.userId = null;
        refreshRecords(true);
    });

    setRecordsStatus('The full set is 33.8 million ratings.');
    const btn = document.getElementById('records-load-btn');
    const cancelBtn = document.getElementById('records-cancel-btn');
    btn.hidden = false;
    btn.addEventListener('click', () => {
        if (records.loading || records.ready) return;
        loadFullDataset();
    });
    if (cancelBtn) {
        cancelBtn.addEventListener('click', () => {
            if (records.abortController) records.abortController.abort();
        });
    }
}

async function fetchWithProgress(url, onProgress, { staticSnapshot = false, signal } = {}) {
    const res = await fetchData(url, { staticSnapshot, signal });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const contentLength = Number(res.headers.get('content-length'));
    const total = (Number.isSafeInteger(contentLength) && contentLength > 0) ? contentLength : FULL_FILE_MB * 1e6;
    if (!res.body) return new Uint8Array(await res.arrayBuffer());

    const canPrealloc = !res.headers.get('content-encoding')
        && Number.isSafeInteger(contentLength)
        && contentLength > 0
        && contentLength <= MAX_PREALLOC_BYTES;

    const reader = res.body.getReader();
    let prealloc = canPrealloc ? new Uint8Array(contentLength) : null;
    let chunks = canPrealloc ? null : [];
    let offset = 0;

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (prealloc) {
                if (offset + value.length <= prealloc.length) {
                    prealloc.set(value, offset);
                    offset += value.length;
                } else {
                    // Seamless fallback if actual length exceeds Content-Length
                    chunks = [prealloc.subarray(0, offset), value];
                    prealloc = null;
                    offset += value.length;
                }
            } else {
                chunks.push(value);
                offset += value.length;
            }
            onProgress(offset, total);
        }
    } finally {
        reader.releaseLock();
    }

    if (prealloc) return offset === prealloc.length ? prealloc : prealloc.subarray(0, offset);
    const bytes = new Uint8Array(offset);
    let pos = 0;
    for (const c of chunks) { bytes.set(c, pos); pos += c.length; }
    return bytes;
}

async function loadFullDataset() {
    const loadBtn = document.getElementById('records-load-btn');
    const cancelBtn = document.getElementById('records-cancel-btn');
    const progress = document.getElementById('records-progress');
    const bar = progress.querySelector('div');

    records.loading = true;
    const controller = records.abortController = new AbortController();
    loadBtn.hidden = true;
    if (cancelBtn) cancelBtn.hidden = false;
    progress.hidden = false;
    bar.style.width = '0%';
    const started = performance.now();
    let engine = null;

    try {
        const [eng, full, titles] = await Promise.all([
            bootDuckDb(duckBundle, controller.signal).then(e => { engine = e; return e; }),
            fetchWithProgress(FULL_FILE, (got, total) => {
                bar.style.width = `${Math.min(100, got / total * 100)}%`;
                setRecordsStatus(`Downloading all ratings… ${(got / 1e6).toFixed(0)} of ${(total / 1e6).toFixed(0)} MB`);
            }, { staticSnapshot: true, signal: controller.signal }),
            fetchBytes('titles.parquet', { staticSnapshot: true, signal: controller.signal }),
        ]);

        const loadedMB = (full.length / 1e6).toFixed(0);
        await eng.registerFileBuffer(FULL_FILE, full);
        await eng.registerFileBuffer('titles.parquet', titles);
        records.conn = await eng.connect();
        // Materialize titles table once and drop Parquet VFS buffer (OPT-7)
        await records.conn.query(`CREATE TABLE titles AS SELECT movieId, title_clean, release_year FROM 'titles.parquet'`);
        await eng.dropFile('titles.parquet');

        progress.hidden = true;
        if (cancelBtn) cancelBtn.hidden = true;
        document.querySelector('.records-footer').hidden = false;
        records.ready = true;
        records.loading = false;
        records.abortController = null;
        setRecordsStatus(`Loaded ${loadedMB} MB in ${((performance.now() - started) / 1000).toFixed(1)}s`);
        refreshRecords(true);
    } catch (error) {
        if (engine) {
            try { await engine.terminate(); } catch {}
        }
        records.loading = false;
        records.abortController = null;
        progress.hidden = true;
        if (cancelBtn) cancelBtn.hidden = true;
        loadBtn.hidden = false;
        if (error && error.name === 'AbortError') {
            loadBtn.innerText = 'Load all 33.8 million ratings (81 MB)';
            setRecordsStatus('Download cancelled.');
        } else {
            console.error("Full dataset load failed:", error);
            loadBtn.innerText = 'Retry loading all ratings (81 MB)';
            setRecordsStatus("Couldn't load the individual ratings. Try again or check your connection.");
        }
    }
}

function recordsWhere() {
    if (records.userId !== null) {
        const uid = safeInt(records.userId, { positive: true });
        return uid !== null ? `WHERE r.userId = ${uid}` : 'WHERE false';
    }
    const clauses = [];
    if (records.movieIds) {
        const validIds = records.movieIds.map(id => safeInt(id)).filter(id => id !== null);
        clauses.push(validIds.length > 0 ? `r.movieId IN (${validIds.join(',')})` : 'false');
    }
    const yrs = selectedYearsSql();
    if (yrs) clauses.push(`year(r.date) IN (${yrs})`);
    return clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : "";
}

async function refreshRecords(resetPage = false) {
    if (resetPage) records.page = 0;
    if (!records.ready) return;
    records.dirty = true;
    if (records.running) return;
    records.running = true;
    document.getElementById('records-prev').disabled = true;
    document.getElementById('records-next').disabled = true;
    try {
        while (records.dirty) {
            records.dirty = false;
            await runRecordsQuery();
        }
    } finally {
        records.running = false;
        const pages = Math.max(1, Math.ceil(records.total / RECORDS_PAGE_SIZE));
        document.getElementById('records-prev').disabled = records.page <= 0;
        document.getElementById('records-next').disabled = records.page + 1 >= pages;
    }
}

async function runRecordsQuery() {
    const chip = document.getElementById('records-user-chip');
    chip.style.display = records.userId !== null ? 'inline-block' : 'none';
    chip.innerText = `All ratings by user #${records.userId} ✕`;
    document.querySelectorAll('.records-table th[data-sort]').forEach(th => {
        const arrow = th.dataset.sort === records.sort.col ? (records.sort.dir === 'DESC' ? ' ↓' : ' ↑') : '';
        th.innerText = th.dataset.sort.toUpperCase() + arrow;
    });
    document.getElementById('records-timing').innerText = 'Searching…';

    const started = performance.now();
    try {
        // Lazily compute matching movieIds when filters changed (OPT-7)
        if (records.movieIdsDirty) {
            if (records.filterSql) {
                const res = await conn.query(records.filterSql);
                records.movieIds = res.toArray().map(r => Number(r.toJSON().movieId));
            } else {
                records.movieIds = null;
            }
            records.movieIdsDirty = false;
            if (records.dirty) return;
        }

        const where = recordsWhere();

        if (records.userId === null && records.knownTotal !== null) {
            records.total = records.knownTotal;
            records.countKey = null;
        } else if (records.countKey !== where) {
            const countRes = await records.conn.query(`SELECT COUNT(*) AS c FROM '${FULL_FILE}' r ${where}`);
            if (records.dirty) return;
            records.total = Number(countRes.toArray()[0].toJSON().c);
            records.countKey = where;
        }

        const maxPage = Math.max(0, Math.ceil(records.total / RECORDS_PAGE_SIZE) - 1);
        records.page = Math.max(0, Math.min(maxPage, records.page));

        const col = ALLOWED_SORT_COLS.has(records.sort.col) ? records.sort.col : 'date';
        const dir = records.sort.dir === 'ASC' ? 'ASC' : 'DESC';
        const order = `${col} ${dir}, userId, movieId`;

        const pageRes = await records.conn.query(`
            WITH page AS (
                SELECT r.date, r.userId, r.movieId, r.rating
                FROM '${FULL_FILE}' r
                ${where}
                ORDER BY ${order}
                LIMIT ${RECORDS_PAGE_SIZE} OFFSET ${records.page * RECORDS_PAGE_SIZE}
            )
            SELECT strftime(p.date, '%Y-%m-%d') AS d, p.userId, p.rating, t.title_clean, t.release_year
            FROM page p
            LEFT JOIN titles t ON p.movieId = t.movieId
            ORDER BY ${order.replace(/(^|, )/g, '$1p.')}
        `);
        if (records.dirty) return;

        renderRecords(pageRes.toArray().map(r => r.toJSON()));
        const secs = ((performance.now() - started) / 1000).toFixed(1);
        document.getElementById('records-timing').innerText =
            `${records.total.toLocaleString()} matching ratings · searched all 33.8 million in ${secs} s`;
    } catch (error) {
        console.error("Records query failed:", error);
        document.getElementById('records-timing').innerText = "Couldn't load these ratings. Please reload the page.";
    }
}

function renderRecords(rows) {
    const body = document.getElementById('records-body');
    const frag = document.createDocumentFragment();

    if (rows.length === 0) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 4; td.className = 'empty'; td.innerText = records.emptyNote || 'No ratings match these filters.';
        tr.appendChild(td);
        frag.appendChild(tr);
    }

    for (const row of rows) {
        const tr = document.createElement('tr');

        const date = tr.appendChild(document.createElement('td'));
        date.innerText = row.d;

        const user = tr.appendChild(document.createElement('td'));
        user.className = 'num';
        const userBtn = user.appendChild(document.createElement('button'));
        userBtn.className = 'user-link';
        userBtn.innerText = `#${row.userId}`;
        userBtn.title = 'Show every rating by this user';
        userBtn.addEventListener('click', () => { records.userId = Number(row.userId); refreshRecords(true); });

        const movie = tr.appendChild(document.createElement('td'));
        movie.className = 'movie';
        movie.innerText = row.title_clean
            ? (row.release_year ? `${row.title_clean} (${row.release_year})` : row.title_clean)
            : 'Unknown title';

        const rating = tr.appendChild(document.createElement('td'));
        rating.className = 'num';
        const dot = rating.appendChild(document.createElement('span'));
        dot.className = 'band-dot';
        dot.style.background = bandColor(Number(row.rating));
        rating.append(`${Number(row.rating).toFixed(1)} ★`);
        rating.style.fontWeight = '700';
        rating.title = bandOf(Number(row.rating)).label;

        frag.appendChild(tr);
    }
    body.replaceChildren(frag);

    const pages = Math.max(1, Math.ceil(records.total / RECORDS_PAGE_SIZE));
    document.getElementById('records-page').innerText = `Page ${(records.page + 1).toLocaleString()} of ${pages.toLocaleString()}`;
    document.getElementById('records-prev').disabled = records.page <= 0;
    document.getElementById('records-next').disabled = records.page + 1 >= pages;
}

initializeDashboard();
