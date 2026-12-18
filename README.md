# Painting Analytics API

Node.js (Express) + PostgreSQL API that tracks per-visitor, per-painting action totals by IP address, optional `localStorage` email, and optional `localStorage` unique visitor ID.

## Local / Docker Quick Start

1. Copy `.env.example` to `.env` and set a strong `POSTGRES_PASSWORD`.
2. Start PostgreSQL + the API (migrations run automatically on container startup):
   ```bash
   docker compose up -d --build
   ```

## Auto-Deploy to DigitalOcean via GitHub Actions

1. On your Droplet, install Docker & Docker Compose, then clone your repo into `/opt/painting-analytics-api` and create `.env`.
2. Add these GitHub repository secrets (**Settings → Secrets and variables → Actions**):
   - `DROPLET_HOST`: your Droplet IP or domain
   - `DROPLET_USER`: `root` (or your deploy user)
   - `DROPLET_SSH_KEY`: the private SSH key matching `~/.ssh/authorized_keys` on the Droplet
3. Every push to `main` runs `.github/workflows/deploy.yml`, pulls the latest code, rebuilds the container, applies new migrations, and restarts the API.
