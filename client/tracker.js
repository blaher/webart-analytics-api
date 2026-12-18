const VISITOR_ID_KEY = 'painting_visitor_id';
const VISITOR_EMAIL_KEY = 'visitor_email';

export function getOrCreateVisitorId() {
  let id = window.localStorage.getItem(VISITOR_ID_KEY);
  if (!id) {
    id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    window.localStorage.setItem(VISITOR_ID_KEY, id);
  }
  return id;
}

export async function trackPaintingEvent(apiBaseUrl, paintingId, actions) {
  const visitorId = getOrCreateVisitorId();
  const storedEmail = window.localStorage.getItem(VISITOR_EMAIL_KEY);

  await fetch(`${apiBaseUrl.replace(/\/$/, '')}/api/track`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      paintingId,
      visitorId,
      email: storedEmail || null,
      actions,
    }),
    keepalive: true,
  });
}

export async function trackPurchase(apiBaseUrl, {
  paintingId,
  productType = 'print',
  orderValue = 0,
  currency = 'USD',
  externalOrderId = null,
  purchasedAt = null,
  email = null,
}) {
  const visitorId = getOrCreateVisitorId();
  const storedEmail = email || window.localStorage.getItem(VISITOR_EMAIL_KEY);

  await fetch(`${apiBaseUrl.replace(/\/$/, '')}/api/purchases`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      paintingId,
      productType,
      orderValue,
      currency,
      externalOrderId,
      purchasedAt,
      visitorId,
      email: storedEmail || null,
    }),
    keepalive: true,
  });
}
