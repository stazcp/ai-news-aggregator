# AI News Aggregator

An intelligent news aggregation platform that uses AI to cluster, summarize, and present news articles from multiple RSS feeds. The app automatically groups related articles about the same events and provides AI-generated summaries for each story cluster.

## 🚀 Features

- **AI-Powered Clustering**: Groups related articles about the same events using advanced TF-IDF and LLM techniques
- **Smart Summaries**: Generates concise AI summaries for each story cluster
- **On‑Demand Summaries (Compact UI)**: When enabled, a small "Summarize with AI" button is shown and the summary card fits tightly to its contents until a summary is generated
- **Multi-Source Aggregation**: Fetches news from 50+ RSS feeds across various categories
- **Real-time Updates**: Caches data for performance while keeping content fresh
- **Topic Filtering**: Filter news by trending topics and categories
- **Responsive Design**: Modern, mobile-friendly interface built with Next.js and Tailwind CSS

## 🏗️ How It Works

### 1. **News Collection**

The app fetches articles from multiple RSS feeds organized by category:

- **Politics**: CNN Politics, BBC Politics, Reuters Politics, etc.
- **Technology**: TechCrunch, Ars Technica, The Verge, etc.
- **Business**: Bloomberg, Financial Times, Wall Street Journal, etc.
- **World News**: BBC World, Reuters World, AP News, etc.
- **Sports**: ESPN, BBC Sport, Sky Sports, etc.

### 2. **AI Clustering Pipeline**

The core intelligence lies in a sophisticated multi-stage clustering system:

#### **Stage 1: Pre-clustering (TF-IDF + Cosine Similarity)**

- Converts article text (title, description, content) into numerical vectors using TF-IDF
- Groups articles with high semantic similarity using cosine similarity
- Uses configurable thresholds (default: 0.42 similarity, min 2 articles per cluster)
- Provides fast, deterministic initial clustering

#### **Stage 2: LLM Refinement**

- Sends pre-clustered groups to Groq's LLM for intelligent refinement
- LLM names clusters and adjusts article membership
- Handles nuanced language understanding and semantic relationships
- Processes large clusters in overlapping chunks to manage token limits

#### **Stage 3: Post-processing Optimization**

- **Overlap Merging**: Combines clusters with shared articles using Jaccard similarity
- **Title Merging**: Merges clusters with similar titles
- **Coherence Splitting**: Breaks up overly broad clusters into tighter groups
- **LLM Merging**: Handles paraphrases and cross-language duplicates
- **Expansion**: Finds additional related articles for existing clusters

### 3. **Content Enhancement**

- **AI Summaries**: Generates concise summaries for each story cluster
- **Image Collages**: Creates visual collages from article images
- **Severity Scoring**: Ranks stories by importance and impact
- **Trending Topics**: Identifies and highlights trending topics

### 4. **Performance Optimization**

- **Intelligent Caching**: Multi-layer caching system for fast loading
- **Rate Limit Handling**: Graceful degradation when AI services hit limits
- **Error Recovery**: Robust error handling with fallback mechanisms
- **Background Processing**: Non-blocking data fetching and processing

## 🛠️ Technical Architecture

### **Frontend**

- **Next.js 15** with App Router
- **React 19** with TypeScript
- **Tailwind CSS** for styling
- **TanStack Query** for data fetching
- **Radix UI** components

### **Backend Services**

- **RSS Parser** for news collection
- **Groq AI** for LLM-powered clustering and summarization
- **Custom TF-IDF** implementation for text similarity
- **Neon Postgres** for the evidence archive, request limits, the summary cache and settings

### **Key Algorithms**

- **TF-IDF Vectorization**: Converts text to numerical representations
- **Cosine Similarity**: Measures semantic similarity between articles
- **Jaccard Similarity**: Handles set-based comparisons for merging
- **Centroid-based Clustering**: Groups articles around cluster centers

## 🚀 Getting Started

### Prerequisites

- Node.js 18+
- pnpm (recommended) or npm

### Installation

1. **Clone the repository**

```bash
git clone <repository-url>
cd ai-news-aggregator
```

2. **Install dependencies**

```bash
pnpm install
# or
npm install
```

3. **Set up environment variables**
   Create a `.env.local` file:

```bash
# Required: Groq API key for AI clustering and summarization
GROQ_API_KEY=your_groq_api_key_here

# Postgres (Neon). Holds the evidence archive and, from migration 006, the
# /api/summarize request limits and locks, the shared summary cache and the
# YouTube channel list. Apply migrations with `pnpm db:migrate`.
# On Vercel, summaries and the channel list fail closed (503/500) without it.
# Off Vercel without it, those fall back to per-process memory.
DATABASE_URL=your_neon_connection_string

# Optional: key namespace for rows in the store (auto-detected: prod:, staging-<branch>:, dev:, local:)
CACHE_PREFIX=dev:

# Required to use /api/clear-cache at all: every request must carry this token
CACHE_CLEAR_TOKEN=your_cache_clear_token

# Optional: YouTube channel picker (/channels). A Google Cloud OAuth client with
# the youtube.readonly, openid and email scopes; the redirect URI is this site's
# origin + /api/youtube/callback (e.g. http://localhost:3000/api/youtube/callback).
GOOGLE_CLIENT_ID=your_google_client_id
GOOGLE_CLIENT_SECRET=your_google_client_secret
GOOGLE_REDIRECT_URI=http://localhost:3000/api/youtube/callback
# Only the configured owner can change the channel list (and list subscriptions):
# comma-separated Google account emails (trimmed, case-insensitive, plain ASCII
# only; the email must be verified by Google). Unset or empty = refused (403).
# YouTube Brand Accounts sign in with their own address, which looks like
# ...@pages.plusgoogle.com rather than your Gmail address. If you are refused,
# the /channels page shows "Signed in as <address>": add that address here.
YOUTUBE_OWNER_EMAILS=you@example.com

# Optional: Summaries UX
# When true (default), summaries are requested manually via a compact button
# and the summary card shrinks to fit its content until the summary is loaded.
NEXT_PUBLIC_SUMMARY_ON_DEMAND=true

# Optional: Clustering configuration
PRECLUSTER_THRESHOLD=0.38          # Similarity threshold for pre-clustering
PRECLUSTER_MIN_SIZE=2              # Minimum articles per cluster
PRECLUSTER_MAX_GROUP=60            # Maximum articles per cluster
CLUSTER_JACCARD_MERGE=0.40         # Jaccard threshold for merging
CLUSTER_TITLE_MERGE=0.70           # Title similarity threshold
CLUSTER_COHERENCE_THRESHOLD=0.54   # Coherence splitting threshold
CLUSTER_LLM_MERGE=true             # Enable LLM-based merging

# Optional: Severity scoring
SEVERITY_USE_LLM=true              # Use LLM for severity assessment
SEVERITY_BOOST_WAR=10              # Boost for war/conflict stories
SEVERITY_BOOST_DEATHS=7            # Boost for casualty stories
SEVERITY_BOOST_POLITICS=3          # Boost for political stories
SEVERITY_BOOST_ECONOMY=2           # Boost for economic stories
SEVERITY_BOOST_TECH=1              # Boost for tech stories

# Optional: Performance tuning
CLUSTER_DIAGNOSTICS=true           # Enable clustering diagnostics
```

4. **Run the development server**

```bash
pnpm dev
# or
npm run dev
```

5. **Open your browser**
   Navigate to [http://localhost:3000](http://localhost:3000)

## 📊 Configuration

The app is highly configurable through environment variables:

### **Clustering Parameters**

- `PRECLUSTER_THRESHOLD`: Similarity threshold for initial clustering (0.0-1.0)
- `PRECLUSTER_MIN_SIZE`: Minimum articles required to form a cluster
- `PRECLUSTER_MAX_GROUP`: Maximum articles per initial cluster
- `CLUSTER_JACCARD_MERGE`: Threshold for merging overlapping clusters
- `CLUSTER_TITLE_MERGE`: Threshold for merging clusters with similar titles

### **Performance Tuning**

- `CLUSTER_SEED_CHUNK`: Maximum articles per LLM processing chunk
- `CLUSTER_SEED_OVERLAP`: Overlap between chunks for large clusters
- `CLUSTER_UNCOVERED_CHUNK`: Chunk size for processing uncovered articles

### **Content Filtering**

- `CLUSTER_EXPAND_SIM`: Similarity threshold for cluster expansion
- `CLUSTER_EXPAND_MAX_ADD`: Maximum articles to add per cluster
- `CLUSTER_EXPAND_TIME_HOURS`: Time window for cluster expansion

### **Summaries UX**

- `NEXT_PUBLIC_SUMMARY_ON_DEMAND` (boolean): When `true` (default), summaries are triggered manually via a button. The summary card uses content-based width until the summary is available; when `false`, summaries load automatically on intersection.

## 🗄️ Storage

The evidence archive in Neon Postgres only grows, so each row is kept small:

- **Articles are never deleted.** `articles.body` holds **clean plain text**: HTML tags, scripts, styles and comments removed, entities decoded, whitespace collapsed (one newline per paragraph), and the feed's snippet dropped when it is only the start of the full text (`htmlToText` / `articleBody` in `src/lib/evidence/`). An article with no text (only an image) stores the image's alt text, or its title when there is none. **Stored bodies are plain text and must never be rendered as HTML**: they can contain literal tag text (an article about `<br>` keeps the characters `<br>`), so always render them as text.
- **`articles.raw_json`** keeps only what no column holds: `urlToImage`, `imageWidth`/`imageHeight`, the original `source` `{name, url}`, and `sourceType`/`videoId` for videos. Title, URL, date and category live in their columns.
- **Chunk vectors (`article_chunks`) are kept for 7 days of data** (articles published within 7 days of the newest one). The ingest step deletes older chunks after persisting; they are derived data, rebuildable from `articles.body`. Override with the repo variable `CHUNK_RETENTION_DAYS` (a whole number, clamped to 3–365 days: 3 keeps the 48 h clustering window covered). Chunk backfill never re-embeds outside this window.
- **TOAST compression**: migration `008_storage_settings.sql` switches `body`, `raw_json` and chunk `text` to lz4 for new values.

The ingest summary line prints rows inserted, clean body bytes stored and chunks pruned.

**Migration 008**: run `pnpm db:migrate` immediately after this change is merged. 008 is additive (lz4 for new values and a nullable `articles.body_format` column, no rewrite), and until it runs, new rows are stored clean but not stamped.

**One-time backfill of rows stored before clean text** (by hand). Deploy the clean-text ingest first, then run, in this order:

```bash
pnpm db:migrate              # 008: lz4 + the articles.body_format stamp column (--apply refuses without it)
pnpm db:compact              # dry run: scans 2,000 rows, reports what would change; read-only
pnpm db:compact --apply      # rewrites bodies + raw_json in batches; resumable
```

Ingest stamps every new row `body_format = 1` once the column exists (until then it leaves the column out), and the backfill stamps each row it rewrites; stamped rows are never cleaned again. Article ids sort as text, so rows the old ingest code writes during a run can land behind the cursor — another reason to deploy first.

`--apply` first writes each batch's original `id`, `body` and `raw_json` to a new gzip NDJSON file under `backups/` (git-ignored; one file per run, never overwritten; the path is printed at the start; only the file name is kept in the cursor) and syncs it to disk before that batch's UPDATE. It refuses to start if the folder is not writable or has under 1 GB free. Keep the files: Neon's own restore window is short. To put originals back:

```bash
pnpm db:compact --restore backups/<file>.ndjson.gz [--restore backups/<older>.ndjson.gz]   # dry run
pnpm db:compact --restore backups/<file>.ndjson.gz --apply
```

All files are checked to exist and be readable before anything starts. Several files are read newest first, and per id each field (`body`, `raw_json`) comes from the first record that holds it, so an older file's `raw_json` still applies when a newer record has only a body; repeats are skipped. A body is only put back on a row that still holds exactly what compaction wrote; a backup record without that check (`newBodyMd5`) is refused unless `--force-unguarded` is passed. A file cut short by a crash is read up to the cut, with a warning. Restored rows get `body_format` NULL again.

It runs a plain `VACUUM` (over a WebSocket session; needs Node 22+; it must finish within 60 s on that connection, otherwise the run stops and tells you to VACUUM from psql and re-run) before it starts and every 3,000 rewritten rows so freed space is reused, and prints the cluster size (sum of `pg_database_size`) along the way. Before every batch it stops, resumably, if the cluster is at or above 900 MB (`--ceiling-mb`) or more than 40 MB (`--max-growth-mb`) over the size when the pass started, even after a VACUUM. The cursor lives in `app_settings`; re-running continues where it stopped, and after a completed pass the next run starts a new pass that skips stamped rows. Flags: `--from <id>`, `--limit <rows>`, `--batch <n>`, `--pause-ms <ms>`, `--vacuum-every <rows>`, `--max-growth-mb <MB>`, `--ceiling-mb <MB>`, `--backup-dir <dir>`, `--reset-cursor`, `--force-unguarded` (restore only). It never runs `VACUUM FULL`: freed space is reused by later ingest rather than returned to Neon.

## 🔧 API Endpoints

- `GET /api/news` - Fetch all news articles
- `GET /api/summarize` - Generate AI summary for articles
- `POST /api/clear-cache` - Clear the in-memory cache and shared summary cache, and revalidate the shared homepage snapshot (tag `homepage`) (requires `CACHE_CLEAR_TOKEN`). After a clear, other instances and the CDN can serve the previous snapshot for up to about 6 minutes
- `GET /api/resolve-image` - Resolve and normalize image URLs
- `GET /api/youtube/auth`, `GET /api/youtube/callback` - Google sign-in for the channel picker (short-lived access token in an httpOnly cookie)
- `GET /api/youtube/subscriptions` - List the signed-in owner's subscriptions (only the configured owner; stores nothing)
- `GET /api/youtube/channels` - Read the saved channel list
- `PUT /api/youtube/channels` - Replace the saved channel list (only the configured owner: the signed-in account's verified email must be in `YOUTUBE_OWNER_EMAILS`)

## 📈 Performance

- **Caching**: Multi-layer caching reduces API calls and improves load times
- **Rate Limiting**: Intelligent handling of AI service rate limits
- **Background Processing**: Non-blocking data fetching and clustering
- **Error Recovery**: Graceful degradation when services are unavailable

## 🚀 Deployment

### Vercel (Recommended)

1. Connect your GitHub repository to Vercel
2. Add your `GROQ_API_KEY` environment variable
3. Deploy automatically on every push

### Other Platforms

The app can be deployed to any platform that supports Next.js:

- Netlify
- Railway
- DigitalOcean App Platform
- AWS Amplify

## 🤝 Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests if applicable
5. Submit a pull request

## 📄 License

This project is licensed under the MIT License.

## 🙏 Acknowledgments

- **Groq** for AI-powered clustering and summarization
- **Next.js** team for the excellent framework
- **RSS feed providers** for making their content available
- **Open source community** for the various libraries used

## 🧭 Roadmap

- **Premium follow‑up Q&A on AI summaries**: Allow authenticated premium users to ask follow‑up questions about a cluster or article summary.
  - UI: Inline Q&A input beneath each summary with streaming responses; preserves compact state until expanded.
  - Context: Pass the generated summary and cluster/article context to the LLM for grounded Q&A.
  - Controls: Rate limiting, token usage caps, and moderation.
  - Auth/Z: Gate via plan check; store short conversation history for continuity.
  - Observability: Log Q&A usage and feedback for iterative improvements.
