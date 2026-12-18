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
    });
  } catch (err) {
    console.error('Error fetching user summary:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.listen(port, () => {
  console.log(`Painting analytics API listening on port ${port}`);
});
