"""
Phase 2 & Phase 3 ML Pipeline:
1. Fetches /api/ml/dataset from your API.
2. Trains a purchase propensity model (LightGBM if enough positive purchase rows exist,
   otherwise a regularized LogisticRegression / RandomForest baseline).
3. Saves the trained model artifact to ml/models/propensity_model.joblib.
4. Scores all (user_id, painting_id) rows and optionally pushes scores back to /api/ml/scores.

Usage:
  API_BASE_URL=http://127.0.0.1:3001 python ml/train_and_score.py --push-scores
"""

import argparse
import os
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import requests
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import train_test_split
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler

try:
    import lightgbm as lgb
    HAS_LGB = True
except ImportError:
    HAS_LGB = False

NUMERIC_FEATURES = [
    "clicks",
    "visits",
    "inspections",
    "viewed_minutes",
    "scrolls",
    "add_to_cart",
    "checkout_started",
    "inspection_per_visit",
    "total_events",
    "events_last_48h",
    "events_last_7d",
    "days_since_last_action",
    "purchase_count",
    "total_spent",
]

BOOL_FEATURES = [
    "has_email",
    "has_visitor_id",
    "is_limited_edition",
    "bought_original",
    "bought_print",
    "bought_commission",
]

CATEGORICAL_FEATURES = [
    "medium",
    "subject_theme",
    "orientation",
    "price_tier",
]


def build_features(df: pd.DataFrame) -> pd.DataFrame:
    out = pd.DataFrame(index=df.index)
    for col in NUMERIC_FEATURES:
        out[col] = pd.to_numeric(df.get(col, 0), errors="coerce").fillna(0.0)
    for col in BOOL_FEATURES:
        out[col] = df.get(col, False).fillna(False).astype(int)
    for col in CATEGORICAL_FEATURES:
        out[col] = df.get(col, "unknown").fillna("unknown").astype(str)
    return out


def train_model(X: pd.DataFrame, y: pd.Series):
    preprocessor = ColumnTransformer(
        transformers=[
            ("num", StandardScaler(), NUMERIC_FEATURES),
            ("bool", "passthrough", BOOL_FEATURES),
            ("cat", OneHotEncoder(handle_unknown="ignore"), CATEGORICAL_FEATURES),
        ]
    )

    positives = int(y.sum())
    if len(y) >= 25 and positives >= 5 and (len(y) - positives) >= 5:
        X_train, X_test, y_train, y_test = train_test_split(
            X, y, test_size=0.2, random_state=42, stratify=y
        )
        if HAS_LGB:
            clf = lgb.LGBMClassifier(
                n_estimators=120,
                learning_rate=0.05,
                num_leaves=15,
                random_state=42,
                verbose=-1,
            )
            model_name = "lightgbm_v1"
        else:
            clf = RandomForestClassifier(
                n_estimators=150,
                max_depth=6,
                random_state=42,
                class_weight="balanced",
            )
            model_name = "random_forest_v1"

        pipe = Pipeline([("prep", preprocessor), ("clf", clf)])
        pipe.fit(X_train, y_train)
        probs = pipe.predict_proba(X_test)[:, 1]
        auc = roc_auc_score(y_test, probs) if len(np.unique(y_test)) > 1 else None
        print(f"Trained {model_name} on {len(X_train)} rows (test ROC-AUC: {auc})")
        return pipe, model_name

    clf = LogisticRegression(max_iter=500, random_state=42)
    pipe = Pipeline([("prep", preprocessor), ("clf", clf)])
    if positives < 2:
        intent_score = (
            X["add_to_cart"] * 2.0
            + X["checkout_started"] * 3.0
            + X["inspections"] * 0.4
            + np.minimum(X["viewed_minutes"], 15.0) * 0.15
            + X["events_last_48h"] * 0.3
            + X["has_email"] * 0.4
        )
        seed_y = (
            intent_score >= np.percentile(intent_score, 75)
            if len(intent_score) > 0
            else pd.Series([], dtype=int)
        ).astype(int)
        if len(np.unique(seed_y)) > 1:
            pipe.fit(X, seed_y)
            print(f"Cold-start mode ({positives} orders so far): fitted engagement proxy model.")
            return pipe, "engagement_proxy_v1"

    print(f"Insufficient variance for supervised fit ({positives} positive orders); using engagement heuristic.")
    return None, "engagement_heuristic_v1"


def heuristic_scores(X: pd.DataFrame) -> np.ndarray:
    raw = (
        0.05 * X["clicks"]
        + 0.15 * X["visits"]
        + 0.45 * X["inspections"]
        + 0.12 * np.clip(X["viewed_minutes"], 0, 20)
        + 0.05 * np.clip(X["scrolls"], 0, 50)
        + 1.40 * X["add_to_cart"]
        + 2.20 * X["checkout_started"]
        + 0.35 * X["events_last_48h"]
        + 0.30 * X["has_email"]
        - 0.03 * np.clip(X["days_since_last_action"], 0, 90)
    )
    return 1.0 / (1.0 + np.exp(-np.clip(raw - 1.5, -15, 15)))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--push-scores", action="store_true", help="Send batch scores back to /api/ml/scores")
    args = parser.parse_args()

    api_base = os.environ.get("API_BASE_URL", "http://127.0.0.1:3001").rstrip("/")
    resp = requests.get(f"{api_base}/api/ml/dataset", timeout=30)
    resp.raise_for_status()
    payload = resp.json()
    rows = payload.get("rows", [])

    if not rows:
        print("No dataset rows returned yet. Nothing to train or score.")
        return

    df = pd.DataFrame(rows)
    X = build_features(df)
    y = pd.to_numeric(df.get("purchased", 0), errors="coerce").fillna(0).astype(int)

    model, model_name = train_model(X, y)
    if model is not None:
        probs = model.predict_proba(X)[:, 1]
        models_dir = Path(__file__).resolve().parent / "models"
        models_dir.mkdir(parents=True, exist_ok=True)
        joblib.dump(model, models_dir / "propensity_model.joblib")
    else:
        probs = heuristic_scores(X)

    df["propensity_score"] = np.clip(np.round(probs.astype(float), 6), 0.0, 1.0)
    version_tag = f"{model_name}_{datetime.now(timezone.utc).strftime('%Y%m%d')}"

    top_preview = df.sort_values("propensity_score", ascending=False)[
        ["user_id", "painting_id", "propensity_score", "viewed_minutes", "inspections", "add_to_cart"]
    ].head(10)
    print("
Top scored (user_id, painting_id) pairs:")
    print(top_preview.to_string(index=False))

    if args.push_scores:
        batch = [
            {
                "userId": r["user_id"],
                "paintingId": r["painting_id"],
                "propensityScore": float(r["propensity_score"]),
            }
            for _, r in df.iterrows()
        ]
        for i in range(0, len(batch), 1000):
            chunk = batch[i : i + 1000]
            push_resp = requests.post(
                f"{api_base}/api/ml/scores",
                json={"modelVersion": version_tag, "scores": chunk},
                timeout=30,
            )
            push_resp.raise_for_status()
        print(f"
Pushed {len(batch)} propensity scores to {api_base}/api/ml/scores under version '{version_tag}'.")


if __name__ == "__main__":
    main()
