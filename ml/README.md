# Phase 2 & Phase 3 ML Pipeline

Tools to train a purchase propensity model on `/api/ml/dataset` (Phase 2) and write batch scores back to PostgreSQL via `/api/ml/scores` (Phase 3).

## Setup

```bash
python3 -m venv ml/.venv
source ml/.venv/bin/activate
pip install -r ml/requirements.txt
```

## Run Training & Batch Scoring

```bash
API_BASE_URL=https://analytics-api.benjaminjyoung.com python ml/train_and_score.py --push-scores
```

## Schedule Daily Batch Scoring (Cron Example on Droplet)

```cron
0 6 * * * cd /opt/painting-analytics-api && /opt/painting-analytics-api/ml/.venv/bin/python ml/train_and_score.py --push-scores >> /var/log/painting-ml.log 2>&1
```

Query top leads anytime via:

```bash
GET /api/ml/top-leads?minScore=0.6&limit=25
```
