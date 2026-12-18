import 'dotenv/config';
import cors from 'cors';
import express from 'express';
import { z } from 'zod';
import { pool } from './db.js';

const app = express();
const port = Number(process.env.PORT || 3001);

if (process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1') {
  app.set('trust proxy', true);
}

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : true,
  })
);
app.use(express.json({ limit: '64kb' }));

function extractClientIp(req) {
  const cfIp = req.get('cf-connecting-ip');
  const raw = cfIp || req.ip || req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/i, '').trim();
}

const trackPayloadSchema = z.object({
  paintingId: z.string().trim().min(1).max(200),
  visitorId: z.string().trim().min(1).max(128).optional().nullable().or(z.literal('')),
  email: z.string().trim().email().max(320).optional().nullable().or(z.literal('')),
  actions: z
    .record(
      z.string().trim().min(1).max(100),
      z.number().finite().positive()
    )
    .refine((obj) => Object.keys(obj).length > 0, {
      message: 'At least one positive numeric action is required',
    }),
});

const purchasePayloadSchema = z.object({
  paintingId: z.string().trim().min(1).max(200),
  productType: z.enum(['original', 'print', 'commission', 'other']).default('print'),
  orderValue: z.number().finite().nonnegative().default(0),
  currency: z.string().trim().min(3).max(10).default('USD'),
  externalOrderId: z.string().trim().min(1).max(200).optional().nullable(),
  purchasedAt: z.string().datetime().optional().nullable(),
  visitorId: z.string().trim().min(1).max(128).optional().nullable().or(z.literal('')),
  email: z.string().trim().email().max(320).optional().nullable().or(z.literal('')),
});

const paintingMetadataSchema = z.object({
  paintingId: z.string().trim().min(1).max(200),
  title: z.string().trim().max(300).optional().nullable(),
  medium: z.string().trim().max(120).optional().nullable(),
  subjectTheme: z.string().trim().max(200).optional().nullable(),
  orientation: z.string().trim().max(60).optional().nullable(),
  priceTier: z.string().trim().max(60).optional().nullable(),
  isLimitedEdition: z.boolean().optional().default(false),
});

const scoreBatchSchema = z.object({
  modelVersion: z.string().trim().min(1).max(120),
  scores: z
    .array(
      z.object({
        userId: z.string().uuid(),
        paintingId: z.string().trim().min(1).max(200),
        propensityScore: z.number().finite().min(0).max(1),
      })
    )
    .max(5000),
});

async function mergeUserInto(client, targetUserId, sourceUserId) {
  if (targetUserId === sourceUserId) return;

  await client.query(
    `
    INSERT INTO painting_actions (user_id, painting_id, action_name, total_value, updated_at)
    SELECT $1, painting_id, action_name, total_value, NOW()
    FROM painting_actions
    WHERE user_id = $2
    ON CONFLICT (user_id, painting_id, action_name)
    DO UPDATE SET
      total_value = painting_actions.total_value + EXCLUDED.total_value,
      updated_at = NOW()
    `,
    [targetUserId, sourceUserId]
  );

  await client.query(
    `UPDATE action_events SET user_id = $1 WHERE user_id = $2`,
    [targetUserId, sourceUserId]
  );

  await client.query(
    `UPDATE purchases SET user_id = $1 WHERE user_id = $2`,
    [targetUserId, sourceUserId]
  );

  await client.query(
    `
    INSERT INTO purchase_propensity_scores (user_id, painting_id, propensity_score, model_version, scored_at)
    SELECT $1, painting_id, propensity_score, model_version, scored_at
    FROM purchase_propensity_scores
    WHERE user_id = $2
    ON CONFLICT (user_id, painting_id)
    DO UPDATE SET
      propensity_score = GREATEST(purchase_propensity_scores.propensity_score, EXCLUDED.propensity_score),
      model_version = EXCLUDED.model_version,
      scored_at = GREATEST(purchase_propensity_scores.scored_at, EXCLUDED.scored_at)
    `,
    [targetUserId, sourceUserId]
  );
  await client.query(`DELETE FROM purchase_propensity_scores WHERE user_id = $1`, [sourceUserId]);

  await client.query('DELETE FROM users WHERE id = $1', [sourceUserId]);
}

async function resolveUserId(client, ipAddress, rawEmail, rawVisitorId) {
  const email =
    rawEmail && rawEmail.trim().length > 0 ? rawEmail.trim().toLowerCase() : null;
  const visitorId =
    rawVisitorId && rawVisitorId.trim().length > 0 ? rawVisitorId.trim() : null;

  const matchedIds = [];

  if (email) {
    const { rows } = await client.query(
      `SELECT id FROM users WHERE LOWER(TRIM(email)) = $1`,
      [email]
    );
    for (const r of rows) matchedIds.push(r.id);
  }

  if (visitorId) {
    const { rows } = await client.query(
      `SELECT id FROM users WHERE TRIM(visitor_id) = $1`,
      [visitorId]
    );
    for (const r of rows) {
      if (!matchedIds.includes(r.id)) matchedIds.push(r.id);
    }
  }

  if (!email && !visitorId) {
    const { rows } = await client.query(
      `
      SELECT id FROM users
      WHERE ip_address = $1::inet
        AND email IS NULL
        AND (visitor_id IS NULL OR TRIM(visitor_id) = '')
      `,
      [ipAddress]
    );
    for (const r of rows) {
      if (!matchedIds.includes(r.id)) matchedIds.push(r.id);
    }
  }

  let primaryUserId;

  if (matchedIds.length === 0) {
    const { rows } = await client.query(
      `
      INSERT INTO users (ip_address, email, visitor_id)
      VALUES ($1::inet, $2, $3)
      RETURNING id
      `,
      [ipAddress, email, visitorId]
    );
    primaryUserId = rows[0].id;
  } else {
    primaryUserId = matchedIds[0];

    if (email) {
      const { rows: emailOwner } = await client.query(
        `SELECT id FROM users WHERE LOWER(TRIM(email)) = $1`,
        [email]
      );
      if (emailOwner[0]) {
        primaryUserId = emailOwner[0].id;
      }
    }

    for (const otherId of matchedIds) {
      if (otherId !== primaryUserId) {
        await mergeUserInto(client, primaryUserId, otherId);
      }
    }

    await client.query(
      `
      UPDATE users
      SET
        ip_address = $1::inet,
        email = COALESCE($2, email),
        visitor_id = COALESCE($3, visitor_id),
        updated_at = NOW()
      WHERE id = $4
      `,
      [ipAddress, email, visitorId, primaryUserId]
    );
  }

  return primaryUserId;
}

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch {
    res.status(500).json({ ok: false, error: 'Database unavailable' });
  }
});

app.post('/api/track', async (req, res) => {
  const parsed = trackPayloadSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid payload',
      details: parsed.error.flatten(),
    });
  }

  const ipAddress = extractClientIp(req);
  if (!ipAddress) {
    return res.status(400).json({ error: 'Unable to determine client IP address' });
  }

  const { paintingId, visitorId, email, actions } = parsed.data;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const userId = await resolveUserId(
      client,
      ipAddress,
      email || null,
      visitorId || null
    );

    const updatedActions = {};
    for (const [actionName, incrementBy] of Object.entries(actions)) {
      const normalizedAction = actionName.trim().toLowerCase();
      const { rows } = await client.query(
        `
        INSERT INTO painting_actions (user_id, painting_id, action_name, total_value, updated_at)
        VALUES ($1, $2, $3, $4, NOW())
        ON CONFLICT (user_id, painting_id, action_name)
        DO UPDATE SET
          total_value = painting_actions.total_value + EXCLUDED.total_value,
          updated_at = NOW()
        RETURNING action_name, total_value
        `,
        [userId, paintingId, normalizedAction, incrementBy]
      );
      updatedActions[rows[0].action_name] = rows[0].total_value;

      await client.query(
        `
        INSERT INTO action_events (user_id, painting_id, action_name, value)
        VALUES ($1, $2, $3, $4)
        `,
        [userId, paintingId, normalizedAction, incrementBy]
      );
    }

    await client.query('COMMIT');

    return res.status(200).json({
      userId,
      paintingId,
      visitorId: visitorId || null,
      actions: updatedActions,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error tracking action:', err);
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.post('/api/purchases', async (req, res) => {
  const parsed = purchasePayloadSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid payload',
      details: parsed.error.flatten(),
    });
  }

  const ipAddress = extractClientIp(req) || '0.0.0.0';
  const {
    paintingId,
    productType,
    orderValue,
    currency,
    externalOrderId,
    purchasedAt,
    visitorId,
    email,
  } = parsed.data;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const userId = await resolveUserId(
      client,
      ipAddress,
      email || null,
      visitorId || null
    );

    const { rows } = await client.query(
      `
      INSERT INTO purchases (
        user_id, painting_id, product_type, order_value, currency, external_order_id, purchased_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, NOW()))
      ON CONFLICT (external_order_id, painting_id, product_type)
        WHERE external_order_id IS NOT NULL AND TRIM(external_order_id) <> ''
      DO NOTHING
      RETURNING id, user_id, painting_id, product_type, order_value, currency, external_order_id, purchased_at
      `,
      [
        userId,
        paintingId,
        productType,
        orderValue,
        currency.toUpperCase(),
        externalOrderId || null,
        purchasedAt || null,
      ]
    );

    if (rows.length > 0) {
      const actionName = `purchase_${productType}`;
      await client.query(
        `
        INSERT INTO painting_actions (user_id, painting_id, action_name, total_value, updated_at)
        VALUES ($1, $2, $3, 1, NOW())
        ON CONFLICT (user_id, painting_id, action_name)
        DO UPDATE SET
          total_value = painting_actions.total_value + 1,
          updated_at = NOW()
        `,
        [userId, paintingId, actionName]
      );

      await client.query(
        `
        INSERT INTO action_events (user_id, painting_id, action_name, value)
        VALUES ($1, $2, $3, 1)
        `,
        [userId, paintingId, actionName]
      );
    }

    await client.query('COMMIT');

    return res.status(rows.length > 0 ? 201 : 200).json({
      deduplicated: rows.length === 0,
      purchase: rows[0] || null,
      userId,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error recording purchase:', err);
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.post('/api/paintings', async (req, res) => {
  const parsed = paintingMetadataSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid payload',
      details: parsed.error.flatten(),
    });
  }

  const {
    paintingId,
    title,
    medium,
    subjectTheme,
    orientation,
    priceTier,
    isLimitedEdition,
  } = parsed.data;

  try {
    const { rows } = await pool.query(
      `
      INSERT INTO paintings (
        painting_id, title, medium, subject_theme, orientation, price_tier, is_limited_edition, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      ON CONFLICT (painting_id)
      DO UPDATE SET
        title = COALESCE(EXCLUDED.title, paintings.title),
        medium = COALESCE(EXCLUDED.medium, paintings.medium),
        subject_theme = COALESCE(EXCLUDED.subject_theme, paintings.subject_theme),
        orientation = COALESCE(EXCLUDED.orientation, paintings.orientation),
        price_tier = COALESCE(EXCLUDED.price_tier, paintings.price_tier),
        is_limited_edition = EXCLUDED.is_limited_edition,
        updated_at = NOW()
      RETURNING *
      `,
      [
        paintingId,
        title || null,
        medium || null,
        subjectTheme || null,
        orientation || null,
        priceTier || null,
        isLimitedEdition,
      ]
    );

    return res.status(200).json({ painting: rows[0] });
  } catch (err) {
    console.error('Error saving painting metadata:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/ml/dataset', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `
      WITH action_pivot AS (
        SELECT
          user_id,
          painting_id,
          SUM(CASE WHEN action_name = 'clicks' THEN total_value ELSE 0 END) AS clicks,
          SUM(CASE WHEN action_name = 'visits' THEN total_value ELSE 0 END) AS visits,
          SUM(CASE WHEN action_name = 'inspections' THEN total_value ELSE 0 END) AS inspections,
          SUM(CASE WHEN action_name = 'viewed_minutes' THEN total_value ELSE 0 END) AS viewed_minutes,
          SUM(CASE WHEN action_name = 'scrolls' THEN total_value ELSE 0 END) AS scrolls,
          SUM(CASE WHEN action_name = 'add_to_cart' THEN total_value ELSE 0 END) AS add_to_cart,
          SUM(CASE WHEN action_name = 'checkout_started' THEN total_value ELSE 0 END) AS checkout_started,
          MAX(updated_at) AS last_action_at
        FROM painting_actions
        GROUP BY user_id, painting_id
      ),
      event_stats AS (
        SELECT
          user_id,
          painting_id,
          COUNT(*) AS total_events,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '48 hours') AS events_last_48h,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days') AS events_last_7d,
          MIN(created_at) AS first_event_at,
          MAX(created_at) AS last_event_at
        FROM action_events
        GROUP BY user_id, painting_id
      ),
      purchase_stats AS (
        SELECT
          user_id,
          painting_id,
          COUNT(*) AS purchase_count,
          SUM(order_value) AS total_spent,
          BOOL_OR(product_type = 'original') AS bought_original,
          BOOL_OR(product_type = 'print') AS bought_print,
          BOOL_OR(product_type = 'commission') AS bought_commission,
          MAX(purchased_at) AS last_purchased_at
        FROM purchases
        GROUP BY user_id, painting_id
      )
      SELECT
        u.id AS user_id,
        (u.email IS NOT NULL AND TRIM(u.email) <> '') AS has_email,
        (u.visitor_id IS NOT NULL AND TRIM(u.visitor_id) <> '') AS has_visitor_id,
        ap.painting_id,
        p.medium,
        p.subject_theme,
        p.orientation,
        p.price_tier,
        COALESCE(p.is_limited_edition, FALSE) AS is_limited_edition,
        ap.clicks,
        ap.visits,
        ap.inspections,
        ap.viewed_minutes,
        ap.scrolls,
        ap.add_to_cart,
        ap.checkout_started,
        CASE WHEN ap.visits > 0 THEN ROUND((ap.inspections / ap.visits)::numeric, 4) ELSE 0 END AS inspection_per_visit,
        COALESCE(es.total_events, 0) AS total_events,
        COALESCE(es.events_last_48h, 0) AS events_last_48h,
        COALESCE(es.events_last_7d, 0) AS events_last_7d,
        EXTRACT(EPOCH FROM (NOW() - COALESCE(es.last_event_at, ap.last_action_at))) / 86400.0 AS days_since_last_action,
        COALESCE(ps.purchase_count, 0) AS purchase_count,
        COALESCE(ps.total_spent, 0) AS total_spent,
        COALESCE(ps.bought_original, FALSE) AS bought_original,
        COALESCE(ps.bought_print, FALSE) AS bought_print,
        COALESCE(ps.bought_commission, FALSE) AS bought_commission,
        CASE WHEN COALESCE(ps.purchase_count, 0) > 0 THEN 1 ELSE 0 END AS purchased
      FROM action_pivot ap
      JOIN users u ON u.id = ap.user_id
      LEFT JOIN paintings p ON p.painting_id = ap.painting_id
      LEFT JOIN event_stats es ON es.user_id = ap.user_id AND es.painting_id = ap.painting_id
      LEFT JOIN purchase_stats ps ON ps.user_id = ap.user_id AND ps.painting_id = ap.painting_id
      ORDER BY ap.last_action_at DESC
      `
    );

    return res.json({
      count: rows.length,
      rows,
    });
  } catch (err) {
    console.error('Error building ML dataset:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/ml/scores', async (req, res) => {
  const parsed = scoreBatchSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid payload',
      details: parsed.error.flatten(),
    });
  }

  const { modelVersion, scores } = parsed.data;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    for (const item of scores) {
      await client.query(
        `
        INSERT INTO purchase_propensity_scores (user_id, painting_id, propensity_score, model_version, scored_at)
        VALUES ($1::uuid, $2, $3, $4, NOW())
        ON CONFLICT (user_id, painting_id)
        DO UPDATE SET
          propensity_score = EXCLUDED.propensity_score,
          model_version = EXCLUDED.model_version,
          scored_at = NOW()
        `,
        [item.userId, item.paintingId, item.propensityScore, modelVersion]
      );
    }
    await client.query('COMMIT');
    return res.json({ updated: scores.length, modelVersion });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error saving propensity scores:', err);
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.get('/api/ml/top-leads', async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit || 25), 1), 200);
  const minScore = Math.min(Math.max(Number(req.query.minScore || 0), 0), 1);

  try {
    const { rows } = await pool.query(
      `
      SELECT
        s.user_id,
        u.email,
        u.visitor_id,
        s.painting_id,
        p.title,
        p.medium,
        s.propensity_score,
        s.model_version,
        s.scored_at
      FROM purchase_propensity_scores s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN paintings p ON p.painting_id = s.painting_id
      WHERE s.propensity_score >= $1
      ORDER BY s.propensity_score DESC, s.scored_at DESC
      LIMIT $2
      `,
      [minScore, limit]
    );

    return res.json({ count: rows.length, leads: rows });
  } catch (err) {
    console.error('Error querying top leads:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/users/summary', async (req, res) => {
  const { userId, email, visitorId, ip } = req.query;

  try {
    let userRow;
    if (typeof userId === 'string' && userId.trim()) {
      const { rows } = await pool.query(
        `SELECT id, ip_address::text AS ip_address, email, visitor_id, created_at, updated_at
         FROM users WHERE id = $1::uuid`,
        [userId.trim()]
      );
      userRow = rows[0];
    } else if (typeof email === 'string' && email.trim()) {
      const { rows } = await pool.query(
        `SELECT id, ip_address::text AS ip_address, email, visitor_id, created_at, updated_at
         FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM($1))`,
        [email.trim()]
      );
      userRow = rows[0];
    } else if (typeof visitorId === 'string' && visitorId.trim()) {
      const { rows } = await pool.query(
        `SELECT id, ip_address::text AS ip_address, email, visitor_id, created_at, updated_at
         FROM users WHERE TRIM(visitor_id) = TRIM($1)`,
        [visitorId.trim()]
      );
      userRow = rows[0];
    } else if (typeof ip === 'string' && ip.trim()) {
      const { rows } = await pool.query(
        `SELECT id, ip_address::text AS ip_address, email, visitor_id, created_at, updated_at
         FROM users WHERE ip_address = $1::inet
         ORDER BY updated_at DESC LIMIT 1`,
        [ip.trim()]
      );
      userRow = rows[0];
    } else {
      return res.status(400).json({
        error: 'Provide userId, email, visitorId, or ip query parameter',
      });
    }

    if (!userRow) {
      return res.status(404).json({ error: 'User not found' });
    }

    const { rows: actionRows } = await pool.query(
      `
      SELECT painting_id, action_name, total_value, updated_at
      FROM painting_actions
      WHERE user_id = $1
      ORDER BY painting_id ASC, action_name ASC
      `,
      [userRow.id]
    );

    const { rows: purchaseRows } = await pool.query(
      `
      SELECT id, painting_id, product_type, order_value, currency, external_order_id, purchased_at
      FROM purchases
      WHERE user_id = $1
      ORDER BY purchased_at DESC
      `,
      [userRow.id]
    );

    const { rows: scoreRows } = await pool.query(
      `
      SELECT painting_id, propensity_score, model_version, scored_at
      FROM purchase_propensity_scores
      WHERE user_id = $1
      ORDER BY propensity_score DESC
      `,
      [userRow.id]
    );

    const paintings = {};
    for (const row of actionRows) {
      if (!paintings[row.painting_id]) {
        paintings[row.painting_id] = {};
      }
      paintings[row.painting_id][row.action_name] = row.total_value;
    }

    return res.json({
      user: userRow,
      paintings,
      purchases: purchaseRows,
      propensityScores: scoreRows,
    });
  } catch (err) {
    console.error('Error fetching user summary:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.listen(port, () => {
  console.log(`Painting analytics API listening on port ${port}`);
});
