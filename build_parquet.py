import argparse
import hashlib
import io
import os
import sys
import time
import zipfile
from datetime import date, timedelta

import polars as pl
import requests

# 1. SECURE API KEY FROM GITHUB SECRETS
# Accepts either a v3 API key or a v4 read access token.
TMDB_API_KEY = os.getenv("TMDB_API_KEY")
TMDB_BASE = "https://api.themoviedb.org/3"

# ml-latest is the rolling MovieLens release the dashboard was built on.
# (ml-25m is a frozen 2019 snapshot and drops every movie released since.)
ML_URL = "https://files.grouplens.org/datasets/movielens/ml-latest.zip"
ML_DIR = "raw_data/ml-latest"
# The 2023-07-20 release (MD5 matches grouplens's published ml-latest.zip.md5).
# Since 2026-09 files.grouplens.org serves a chain to an emSign root that the
# standard trust stores lack, so the download falls back to an unverified
# connection and this hash is what proves the file is intact.
ML_SHA256 = "66a9e518c747d76b241d9a859b001a2619d3ed1672ceef599eb50daf73a7b4a3"
ML_NEEDED = ("ml-latest/ratings.csv", "ml-latest/movies.csv", "ml-latest/links.csv")

# Only the most-rated movies get TMDB metadata; keeps movies.parquet small.
TOP_N_MOVIES = 2500
CAST_SIZE = 3
MISSING = "N/A"
META_COLS = ["director", "cast", "studio", "runtime", "description"]
MOVIE_COLS = ["movieId", "title_clean", "release_year", "genres", *META_COLS]
MOVIES_ALL_COLS = [*MOVIE_COLS, "source", "tmdb_score", "tmdb_votes"]

# MovieLens stops at its snapshot date, so newer films come from TMDB with
# TMDB's community score instead of individual ratings. They're stored in
# movies.parquet with source = "TMDB" and movieId = -tmdbId.
ML_SNAPSHOT_DATE = "2023-07-20"
SUPPLEMENT_SIZE = 500
SUPPLEMENT_MIN_VOTES = 50
# TMDB genre names that differ from MovieLens's, so the genre filter lines up.
GENRE_TO_MOVIELENS = {"Science Fiction": "Sci-Fi", "Family": "Children", "Music": "Musical"}
RETRYABLE_STATUS = {429, 500, 502, 503, 504}

session = requests.Session()
if TMDB_API_KEY and TMDB_API_KEY.startswith("eyJ"):
    session.headers["Authorization"] = f"Bearer {TMDB_API_KEY}"
elif TMDB_API_KEY:
    session.params = {"api_key": TMDB_API_KEY}


def parse_retry_after(header_val, fallback):
    if not header_val:
        return min(30, fallback)
    try:
        return min(60, max(1, int(float(header_val))))
    except ValueError:
        return min(30, fallback)


def tmdb_get(path, **params):
    """GET a TMDB endpoint with retries on 429/5xx/timeouts. Returns None on 404.

    Never lets requests.HTTPError propagate with its URL, so a v3 ?api_key= query
    parameter can never appear in public GitHub Actions logs.
    """
    last_status = "network error"
    for attempt in range(5):
        try:
            res = session.get(f"{TMDB_BASE}{path}", params=params, timeout=20)
        except requests.RequestException as exc:
            last_status = type(exc).__name__
            if attempt < 4:
                time.sleep(min(30, 2 ** attempt))
                continue
            raise RuntimeError(f"TMDB request failed for {path}: {last_status}") from None

        if res.status_code == 404:
            return None
        if res.status_code in RETRYABLE_STATUS:
            last_status = f"HTTP {res.status_code}"
            if attempt < 4:
                wait_s = parse_retry_after(res.headers.get("Retry-After"), 2 ** attempt)
                time.sleep(wait_s)
                continue
            raise RuntimeError(f"TMDB request failed for {path}: {last_status}") from None
        if not res.ok:
            raise RuntimeError(f"TMDB request failed for {path}: HTTP {res.status_code}") from None
        try:
            return res.json()
        except ValueError:
            raise RuntimeError(f"TMDB returned invalid JSON for {path}") from None
    raise RuntimeError(f"TMDB request failed for {path}: {last_status}") from None


def parse_details(d, kind):
    """Flatten a TMDB movie/tv response (with credits) into dashboard columns."""
    credits = d.get("credits", {})
    if kind == "movie":
        directors = [c["name"] for c in credits.get("crew", []) if c.get("job") == "Director"]
        runtime = d.get("runtime")
        date_str = d.get("release_date")
    else:
        directors = [c["name"] for c in d.get("created_by", [])]
        runtime = (d.get("episode_run_time") or [None])[0]
        date_str = d.get("first_air_date")
    cast = [c["name"] for c in credits.get("cast", [])[:CAST_SIZE]]
    studios = d.get("production_companies") or d.get("networks") or []
    return {
        "director": ", ".join(directors[:2]) or MISSING,
        "cast": ", ".join(cast) or MISSING,
        "studio": studios[0]["name"] if studios else MISSING,
        "runtime": f"{runtime} min" if runtime else MISSING,
        "description": d.get("overview") or MISSING,
        "tmdb_year": date_str[:4] if date_str else None,
    }


def enrich_with_tmdb(tmdb_id, imdb_id):
    """Look up a movie by its TMDB id, falling back to its IMDb id.

    links.csv has a handful of stale TMDB ids (and some entries are TV
    series), so when the direct lookup fails we ask TMDB's /find endpoint.
    """
    if tmdb_id is not None:
        d = tmdb_get(f"/movie/{tmdb_id}", append_to_response="credits")
        if d:
            return parse_details(d, "movie")
    if imdb_id is not None:
        found = tmdb_get(f"/find/tt{imdb_id:07d}", external_source="imdb_id")
        for kind in ("movie", "tv"):
            hits = (found or {}).get(f"{kind}_results") or []
            if hits:
                d = tmdb_get(f"/{kind}/{hits[0]['id']}", append_to_response="credits")
                if d:
                    return parse_details(d, kind)
    return None


def clean_titles(df):
    """MovieLens titles end in "(1995)"; split that into title_clean/release_year."""
    return df.with_columns(
        pl.col("title").str.replace(r"\s*\(\d{4}\)\s*$", "").str.strip_chars().alias("title_clean"),
        pl.col("title").str.extract(r"\((\d{4})\)\s*$").alias("release_year"),
    )


def safe_extract_movielens(zip_bytes, dest_dir="raw_data"):
    """Extract only the three CSVs we need, validating every path stays inside dest_dir."""
    os.makedirs(dest_dir, exist_ok=True)
    base_real = os.path.realpath(dest_dir)
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as z:
        names = set(z.namelist())
        for member in ML_NEEDED:
            if member not in names:
                raise RuntimeError(f"Expected {member} in MovieLens archive")
            if os.path.isabs(member) or ".." in member.split("/"):
                raise RuntimeError(f"Unsafe zip member path: {member}")
            target = os.path.realpath(os.path.join(base_real, member))
            if not target.startswith(base_real + os.sep):
                raise RuntimeError(f"Zip member escapes {dest_dir}: {member}")
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with z.open(member) as src, open(target, "wb") as dst:
                while chunk := src.read(1024 * 1024):
                    dst.write(chunk)


def write_parquet_atomic(df, path, **kwargs):
    tmp = f"{path}.tmp"
    try:
        df.write_parquet(tmp, **kwargs)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass
        raise


def build_ratings(ratings_csv, movies_csv, links_csv):
    """Build the three ratings-side files the dashboard loads, plus top_ids.

    - ratings_summary: one row per (movieId, review_year) with (rating_sum, n);
      movies outside TOP_N_MOVIES are rolled into movieId = 0 per year (~200 KB).
    - ratings_full: every individual rating (user, movie, rating, date), ~80 MB.
    - titles: every MovieLens title plus nullable tmdbId (so weekly TMDB runs
      can skip downloading MovieLens altogether).
    """
    ratings = pl.read_csv(ratings_csv, schema_overrides={
        "userId": pl.Int32, "movieId": pl.Int32, "rating": pl.Float32, "timestamp": pl.Int64,
    }).with_columns(pl.from_epoch("timestamp", time_unit="s").alias("ts"))

    # Compute TOP_N_MOVIES before rolling non-top movies into movieId = 0.
    top_ids = (
        ratings.group_by("movieId").agg(pl.len().alias("len"))
        .sort(["len", "movieId"], descending=[True, False])
        .head(TOP_N_MOVIES)
        .select("movieId")
    )
    top_id_list = top_ids["movieId"].to_list()

    full = (
        ratings.select("userId", "movieId", "rating", pl.col("ts").dt.date().alias("date"))
        .sort(["userId", "date", "movieId"])
    )
    summary = (
        ratings.with_columns(
            pl.when(pl.col("movieId").is_in(top_id_list))
            .then(pl.col("movieId"))
            .otherwise(pl.lit(0, dtype=pl.Int32))
            .alias("summary_movieId")
        )
        .group_by(pl.col("summary_movieId").alias("movieId"), pl.col("ts").dt.year().alias("review_year"))
        .agg(
            pl.col("rating").cast(pl.Float64).sum().alias("rating_sum"),
            pl.len().cast(pl.Int32).alias("n"),
        )
        .sort(["movieId", "review_year"])
    )
    links = pl.read_csv(links_csv, schema_overrides={"movieId": pl.Int32, "tmdbId": pl.Int32}).select("movieId", "tmdbId")
    titles = (
        clean_titles(pl.read_csv(movies_csv, schema_overrides={"movieId": pl.Int32}))
        .join(links, on="movieId", how="left")
        .select("movieId", "title_clean", "release_year", "tmdbId")
        .sort("movieId")
    )
    return full, summary, titles, top_ids


def is_complete(row):
    return row["release_year"] is not None and all(row[c] not in (MISSING, "Unknown", "", None) for c in META_COLS)


def fetch_supplement(known_tmdb_ids, cache):
    """Most-voted TMDB movies released after the MovieLens snapshot.

    Details (director, cast, ...) are cached from the previous build; the
    score and vote count come fresh from the discover listing every run.
    """
    genres_res = tmdb_get("/genre/movie/list")
    if not genres_res or "genres" not in genres_res:
        raise RuntimeError("TMDB /genre/movie/list returned no genres")
    genre_names = {g["id"]: GENRE_TO_MOVIELENS.get(g["name"], g["name"])
                   for g in genres_res["genres"]}
    after = (date.fromisoformat(ML_SNAPSHOT_DATE) + timedelta(days=1)).isoformat()
    today = date.today().isoformat()

    picks, page = [], 1
    while len(picks) < SUPPLEMENT_SIZE:
        listing = tmdb_get("/discover/movie", **{
            "primary_release_date.gte": after, "primary_release_date.lte": today,
            "sort_by": "vote_count.desc", "vote_count.gte": SUPPLEMENT_MIN_VOTES,
            "include_adult": "false", "page": page,
        })
        if not listing or "results" not in listing:
            raise RuntimeError(f"TMDB /discover/movie page {page} returned no results")
        picks += [m for m in listing["results"] if m["id"] not in known_tmdb_ids]
        if page >= min(listing.get("total_pages", page), 500):
            break
        page += 1

    rows, fetched = [], 0
    for m in picks[:SUPPLEMENT_SIZE]:
        movie_id = -m["id"]
        row = {
            "movieId": movie_id,
            "title_clean": m["title"],
            "release_year": (m.get("release_date") or "")[:4] or None,
            "genres": "|".join(genre_names.get(g, str(g)) for g in m.get("genre_ids", [])) or "(no genres listed)",
            "source": "TMDB",
            "tmdb_score": m.get("vote_average"),
            "tmdb_votes": m.get("vote_count"),
        }
        if movie_id in cache:
            row.update({c: cache[movie_id][c] for c in META_COLS})
        else:
            meta = enrich_with_tmdb(m["id"], None) or {c: MISSING for c in META_COLS}
            meta.pop("tmdb_year", None)
            row.update(meta)
            fetched += 1
        rows.append(row)
    print(f"Supplement: {len(rows)} post-{ML_SNAPSHOT_DATE} movies from TMDB ({fetched} new detail lookups).")
    return rows


def write_outputs(ratings_full, ratings_summary, titles):
    # Row groups of 1M let DuckDB-Wasm decode the full file in parallel chunks.
    write_parquet_atomic(ratings_full, "ratings_full.parquet", compression="zstd", compression_level=19, row_group_size=1_000_000)
    write_parquet_atomic(ratings_summary, "ratings_summary.parquet", compression="zstd")
    write_parquet_atomic(titles, "titles.parquet", compression="zstd")


def can_skip_movielens(rebuild_flag):
    """Fast path is taken only when all 4 files, schemas, and MovieLens row counts are intact."""
    if rebuild_flag:
        return False
    required = ("ratings_full.parquet", "ratings_summary.parquet", "titles.parquet", "movies.parquet")
    if not all(os.path.exists(p) for p in required):
        return False
    try:
        titles_schema = pl.read_parquet_schema("titles.parquet")
        summary_schema = pl.read_parquet_schema("ratings_summary.parquet")
        if "tmdbId" not in titles_schema or "rating_sum" not in summary_schema:
            return False
        prev_movies = pl.read_parquet("movies.parquet")
        if not set(MOVIES_ALL_COLS) <= set(prev_movies.columns):
            return False
        ml_count = prev_movies.filter(pl.col("source") == "MovieLens").height
        return ml_count >= TOP_N_MOVIES
    except Exception:
        return False


def main():
    parser = argparse.ArgumentParser(description="Build Parquet datasets for mac-wall.com Movie Ratings Dashboard.")
    parser.add_argument("--rebuild-movielens", action="store_true", help="Force re-downloading and rebuilding MovieLens Parquet files.")
    args = parser.parse_args()

    if not TMDB_API_KEY:
        # Without enrichment we'd overwrite movies.parquet with bare MovieLens
        # rows and break the dashboard, so fail before touching any files.
        sys.exit("❌ TMDB_API_KEY is not set; refusing to rebuild the Parquet files.")

    print("🚀 Starting Data Pipeline...")

    # Reuse metadata from the previous build so reruns only call TMDB for
    # new movies or ones that came back incomplete last time.
    cache = {}
    prev_movies = None
    if os.path.exists("movies.parquet"):
        prev_movies = pl.read_parquet("movies.parquet")
        if set(MOVIE_COLS) <= set(prev_movies.columns):
            cache = {r["movieId"]: r for r in prev_movies.iter_rows(named=True) if is_complete(r)}

    if can_skip_movielens(args.rebuild_movielens):
        print("⚡ MovieLens Parquet files & schemas up to date; refreshing TMDB supplement only.")
        rows = [
            {c: r[c] for c in MOVIES_ALL_COLS}
            for r in prev_movies.filter(pl.col("source") == "MovieLens").iter_rows(named=True)
        ]
        known_tmdb_ids = set(pl.read_parquet("titles.parquet", columns=["tmdbId"])["tmdbId"].drop_nulls())
        missing_director = sum(r["director"] == MISSING for r in rows)
        if missing_director > len(rows) * 0.02:
            sys.exit(f"❌ {missing_director} of {len(rows)} MovieLens movies have no director; not writing output.")
        rows += fetch_supplement(known_tmdb_ids, cache)
        enriched = pl.DataFrame(rows, schema={
            "movieId": pl.Int64, "title_clean": pl.String, "release_year": pl.String, "genres": pl.String,
            **{c: pl.String for c in META_COLS},
            "source": pl.String, "tmdb_score": pl.Float64, "tmdb_votes": pl.Int64,
        })
        write_parquet_atomic(enriched, "movies.parquet", compression="zstd")
        print("✅ Weekly TMDB supplement refresh complete.")
        return

    # DOWNLOAD AND EXTRACT RAW DATA
    print(f"Downloading {ML_URL}...")
    try:
        response = requests.get(ML_URL, timeout=600)
    except requests.exceptions.SSLError:
        print("⚠️ Certificate check failed; retrying unverified and checking the SHA-256 instead.")
        requests.packages.urllib3.disable_warnings()
        response = requests.get(ML_URL, timeout=600, verify=False)
    response.raise_for_status()
    digest = hashlib.sha256(response.content).hexdigest()
    if digest != ML_SHA256:
        sys.exit(f"❌ {ML_URL} has SHA-256 {digest}, expected {ML_SHA256}; refusing to use it.")

    print("Extracting required CSV files...")
    safe_extract_movielens(response.content, "raw_data")

    # 2. PROCESS RATINGS
    print("Processing Ratings Data...")
    ratings_full, ratings_summary, titles, top_ids = build_ratings(
        f"{ML_DIR}/ratings.csv", f"{ML_DIR}/movies.csv", f"{ML_DIR}/links.csv"
    )

    # 3. PROCESS & ENRICH MOVIES
    print("Processing Movie Metadata...")
    movies_df = (
        clean_titles(pl.read_csv(f"{ML_DIR}/movies.csv"))
        .join(top_ids, on="movieId")
        .join(pl.read_csv(f"{ML_DIR}/links.csv", schema_overrides={"imdbId": pl.Int64, "tmdbId": pl.Int64}), on="movieId", how="left")
        .sort("movieId")
    )

    rows, fetched, failed = [], 0, []
    for m in movies_df.iter_rows(named=True):
        row = {c: m.get(c) for c in MOVIE_COLS}
        if m["movieId"] in cache:
            cached = cache[m["movieId"]]
            row.update({c: cached[c] for c in META_COLS})
            row["release_year"] = row["release_year"] or cached["release_year"]
        else:
            meta = enrich_with_tmdb(m["tmdbId"], m["imdbId"])
            fetched += 1
            if meta is None:
                failed.append(m["title"])
                meta = {c: MISSING for c in META_COLS} | {"tmdb_year": None}
            row["release_year"] = row["release_year"] or meta.pop("tmdb_year")
            meta.pop("tmdb_year", None)
            row.update(meta)
        row.update({"source": "MovieLens", "tmdb_score": None, "tmdb_votes": None})
        rows.append(row)

    print(f"Fetched {fetched} movies from TMDB ({len(rows) - fetched} reused from the previous build).")
    if failed:
        print(f"⚠️ No TMDB match for {len(failed)}: {', '.join(failed)}")

    # Sanity check before overwriting the files the live site reads.
    missing_director = sum(r["director"] == MISSING for r in rows)
    if missing_director > len(rows) * 0.02:
        sys.exit(f"❌ {missing_director} of {len(rows)} movies have no director; not writing output.")

    # 4. SUPPLEMENT WITH NEWER RELEASES
    print("Fetching post-snapshot releases from TMDB...")
    known_tmdb_ids = set(titles["tmdbId"].drop_nulls())
    rows += fetch_supplement(known_tmdb_ids, cache)

    enriched = pl.DataFrame(rows, schema={
        "movieId": pl.Int64, "title_clean": pl.String, "release_year": pl.String, "genres": pl.String,
        **{c: pl.String for c in META_COLS},
        "source": pl.String, "tmdb_score": pl.Float64, "tmdb_votes": pl.Int64,
    })

    write_outputs(ratings_full, ratings_summary, titles)
    write_parquet_atomic(enriched, "movies.parquet", compression="zstd")

    print("✅ Parquet generation complete. Files ready for DuckDB.")


if __name__ == "__main__":
    main()
