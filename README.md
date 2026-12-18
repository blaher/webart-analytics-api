# Painting Analytics API

Node.js (Express) + PostgreSQL API that tracks per-visitor, per-painting action totals by IP address, optional `localStorage` email, and optional `localStorage` unique visitor ID—with ML-ready event history, purchase outcomes, painting metadata, and a Phase 2/3 training & batch-scoring pipeline.

## Local / Docker Quick Start

1. Copy `.env.example` to `.env` and set a strong `POSTGRES_PASSWORD`.
2. Start PostgreSQL + the API (migrations run automatically on container startup):
   ```bash
   docker compose up -d --build
   ```

## Key Endpoints

- `POST /api/track` — Increments `painting_actions` totals and logs timestamped rows in `action_events`.
- `POST /api/purchases` — Records explicit purchase outcomes (`original`, `print`, `commission`, `other`) with deduplication by `externalOrderId`.
- `POST /api/paintings` — Upserts painting metadata (`medium`, `subjectTheme`, `orientation`, `priceTier`, `isLimitedEdition`).
- `GET /api/users/summary?userId=|email=|visitorId=|ip=` — Returns a user's profile, per-painting action totals, purchase history, and propensity scores.
- `GET /api/ml/dataset` — Exports a flat feature table (one row per `user_id` + `painting_id`) with engagement totals, recency/velocity metrics, metadata, and `purchased` target labels for ML training.
- `POST /api/ml/scores` — Batch-upserts predicted purchase propensity scores into `purchase_propensity_scores`.
- `GET /api/ml/top-leads?minScore=&limit=` — Lists highest-propensity `(user, painting)` leads for outreach or review.

## Auto-Deploy to DigitalOcean via GitHub Actions

1. On your Droplet, install Docker & Docker Compose, then clone your repo into `/opt/painting-analytics-api` and create `.env`.
2. Add these GitHub repository secrets (**Settings → Secrets and variables → Actions**):
   - `DROPLET_HOST`: your Droplet IP or domain
   - `DROPLET_USER`: `root` (or your deploy user)
   - `DROPLET_SSH_KEY`: the private SSH key matching `~/.ssh/authorized_keys` on the Droplet
3. Every push to `main` runs `.github/workflows/deploy.yml`, pulls the latest code, rebuilds the container, applies new migrations, and restarts the API.
