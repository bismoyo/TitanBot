import { logger } from '../utils/logger.js';

const PAYORA_BASE_URL = 'https://api.payora.click';

function getPayoraApiKey() {
  const apiKey = process.env.PAYORA_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('PAYORA_API_KEY is not configured in environment variables');
  }
  return apiKey;
}

export async function generatePayoraQris(amount) {
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error('Invalid QRIS amount');
  }

  const res = await fetch(`${PAYORA_BASE_URL}/qris/generate`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getPayoraApiKey()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ amount: numericAmount }),
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok || payload?.success === false) {
    logger.warn('PayOra generate QRIS failed:', { status: res.status, payload });
    throw new Error(payload?.message || `PayOra HTTP ${res.status}`);
  }

  return payload?.data || payload;
}

export async function getPayoraQrisStatus(transactionId) {
  if (!transactionId) {
    throw new Error('Missing PayOra transactionId');
  }

  const res = await fetch(`${PAYORA_BASE_URL}/qris/status`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getPayoraApiKey()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ transaction_id: String(transactionId) }),
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok || payload?.success === false) {
    logger.warn('PayOra status check failed:', { status: res.status, transactionId, payload });
    throw new Error(payload?.message || `PayOra HTTP ${res.status}`);
  }

  return payload?.data || payload;
}

export function isPayoraPaidStatus(statusData) {
  const rawStatus = String(
    statusData?.status ??
    statusData?.transaction_status ??
    statusData?.payment_status ??
    ''
  ).toLowerCase().trim();

  return ['settlement', 'settled', 'paid', 'success', 'completed'].includes(rawStatus);
}
