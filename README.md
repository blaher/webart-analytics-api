# Painting Analytics API

Node.js (Express) + PostgreSQL API that tracks per-visitor, per-painting action totals by IP address, optional `localStorage` email, and optional `localStorage` unique visitor ID.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables:
   ```bash
   cp .env.example .env
   ```
3. Run migrations:
   ```bash
   npm run migrate
   ```
4. Start the server:
   ```bash
   npm start
   ```
