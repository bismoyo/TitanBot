import { logger } from '../utils/logger.js';

function getPayPalBaseUrl() {
  const mode = String(process.env.PAYPAL_MODE || 'sandbox').toLowerCase();
  return mode === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';
}

export async function getPayPalAccessToken() {
  const clientId = process.env.PAYPAL_CLIENT_ID;
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error('PAYPAL_CLIENT_ID atau PAYPAL_CLIENT_SECRET belum diatur di environment variables.');
  }

  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const res = await fetch(`${getPayPalBaseUrl()}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    logger.error('PayPal OAuth token error:', data);
    throw new Error(data.error_description || 'Gagal mendapatkan token autentikasi PayPal.');
  }

  return data.access_token;
}

/**
 * Mengonversi nominal IDR ke USD jika user mengisi nominal Rupiah (misal 50000 -> ~3.13 USD)
 * Atau langsung pakai angka desimal jika user memang input USD (misal 10 -> 10.00 USD)
 */
export function resolvePayPalUsdAmount(rawNumericAmount) {
  const rate = Number(process.env.PAYPAL_IDR_TO_USD_RATE || 16000);
  if (rawNumericAmount >= 1000) {
    const usd = rawNumericAmount / rate;
    return Math.max(1, Number(usd.toFixed(2)));
  }
  return Math.max(1, Number(Number(rawNumericAmount).toFixed(2)));
}

export async function createPayPalOrder({ amount, referenceId, description = 'Server Donation' }) {
  const accessToken = await getPayPalAccessToken();
  const currency = (process.env.PAYPAL_CURRENCY || 'USD').toUpperCase();
  const value = currency === 'USD'
    ? resolvePayPalUsdAmount(amount).toFixed(2)
    : Number(amount).toFixed(2);

  const res = await fetch(`${getPayPalBaseUrl()}/v2/checkout/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [
        {
          reference_id: String(referenceId),
          description: String(description).slice(0, 120),
          amount: {
            currency_code: currency,
            value,
          },
        },
      ],
      application_context: {
        brand_name: 'RF Online : Absolute Zero',
        user_action: 'PAY_NOW',
        return_url: 'https://discord.com/channels/@me',
        cancel_url: 'https://discord.com/channels/@me',
      },
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    logger.error('PayPal create order error:', data);
    throw new Error(data.message || 'Gagal membuat transaksi PayPal.');
  }

  const approveLink = (data.links || []).find((l) => l.rel === 'approve')?.href || null;

  return {
    orderId: data.id,
    status: data.status,
    approveUrl: approveLink,
    currency,
    value,
  };
}

export async function checkOrCapturePayPalOrder(paypalOrderId) {
  const accessToken = await getPayPalAccessToken();
  const baseUrl = getPayPalBaseUrl();

  // 1. Cek status order terlebih dahulu
  const getRes = await fetch(`${baseUrl}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
  });

  const orderData = await getRes.json().catch(() => ({}));
  if (!getRes.ok) {
    logger.error('PayPal get order error:', orderData);
    throw new Error(orderData.message || 'Gagal mengecek status order PayPal.');
  }

  const status = String(orderData.status || '').toUpperCase();

  if (status === 'COMPLETED') {
    return { paid: true, status: 'COMPLETED', data: orderData };
  }

  // 2. Jika buyer sudah approve di halaman checkout PayPal, lakukan CAPTURE otomatis
  if (status === 'APPROVED') {
    const capRes = await fetch(`${baseUrl}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    });

    const capData = await capRes.json().catch(() => ({}));
    const capStatus = String(capData.status || '').toUpperCase();
    if (capRes.ok && capStatus === 'COMPLETED') {
      return { paid: true, status: 'COMPLETED', data: capData };
    }
    return { paid: false, status: capStatus || status, data: capData };
  }

  return { paid: false, status: status || 'CREATED', data: orderData };
}
