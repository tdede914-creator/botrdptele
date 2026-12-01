const axios = require('axios');
const crypto = require('crypto');
const db = require('../config/database');

const PAKASIR_BASE_URL = (process.env.PAKASIR_BASE_URL || 'https://app.pakasir.com').replace(/\/$/, '');

function getActiveGateway() {
  const raw = String(process.env.PAYMENT_GATEWAY || 'dompetx').toLowerCase();
  if (raw === 'pakasir') return 'pakasir';
  if (raw === 'orderkuota') return 'orderkuota';
  if (raw === 'valqenix') return 'valqenix';
  if (raw === 'tokopay') return 'tokopay';
  if (raw === 'paydisini') return 'paydisini';
  if (raw === 'afpediapay' || raw === 'afpedia') return 'afpediapay';
  return 'dompetx';
}

function getPakasirConfig() {
  return {
    slug: (process.env.PAKASIR_SLUG || process.env.PAKASIR_PROJECT || '').trim(),
    apiKey: (process.env.PAKASIR_API_KEY || '').trim(),
    method: (process.env.PAKASIR_METHOD || 'qris').trim() || 'qris'
  };
}

async function findAmountForTransaction(transactionId) {
  if (!transactionId) return null;

  const lookups = [
    ['pending_payments', 'transaction_id'],
    ['pending_payments', 'unique_code'],
    ['shop_pending_payments', 'transaction_id'],
    ['shop_pending_payments', 'unique_code'],
    ['renter_pending_payments', 'transaction_id'],
    ['renter_pending_payments', 'unique_code']
  ];

  for (const [table, column] of lookups) {
    try {
      const row = await db.get(`SELECT amount FROM ${table} WHERE ${column} = ? ORDER BY created_at DESC LIMIT 1`, [transactionId]);
      if (row && Number(row.amount) > 0) return Number(row.amount);
    } catch (_) {}
  }

  return null;
}

function extractError(error) {
  const data = error?.response?.data;
  if (typeof data === 'string') return data;
  return data?.message || data?.error || data?.errors?.[0]?.message || error?.message || 'Terjadi kesalahan payment gateway';
}

async function createPakasirPayment(reffId, amount) {
  const { slug, apiKey, method } = getPakasirConfig();

  if (!slug) return { success: false, error: 'PAKASIR_SLUG belum diisi di .env' };
  if (!apiKey) return { success: false, error: 'PAKASIR_API_KEY belum diisi di .env' };

  try {
    // Pakasir API v2: POST /api/v2/create-transaction/{slug}/{order_id}
    // Header X-Api-Key, body { method, amount }. (v1 /api/transactioncreate sudah 404.)
    const url = `${PAKASIR_BASE_URL}/api/v2/create-transaction/${encodeURIComponent(slug)}/${encodeURIComponent(reffId)}`;
    const res = await axios.post(url, { method, amount: Number(amount) }, {
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey },
      timeout: 30000
    });

    const d = res.data || {};
    const txnId = d.txn_id || d.txnId || reffId;   // dipakai untuk cek status & cancel
    const orderId = d.order_id || reffId;
    const total = Number(d.total_payment || d.amount || amount);
    // method=payment_link -> balas { txn_id, payment_link }. Selain itu pakai qr_string
    // + bangun URL pembayaran v2 (pay-v2/{txn_id}).
    const paymentUrl = d.payment_link
      || `${PAKASIR_BASE_URL}/pay-v2/${encodeURIComponent(txnId)}${method === 'qris' ? '?qris_only=1' : ''}`;

    return {
      success: true,
      data: {
        id: txnId,
        reff_id: orderId,
        nominal: total,
        fee: Number(d.fee || 0),
        tambahan: 0,
        get_balance: Number(d.amount || amount),
        qr_string: d.qr_string || null,
        qr_image: null,
        payment_url: paymentUrl,
        va_number: d.va_number || null,
        status: 'pending',
        created_at: new Date().toISOString(),
        expired_at: d.expired_at || null,
        payment_gateway: 'pakasir',
        raw: d
      }
    };
  } catch (error) {
    console.error('Pakasir create payment error (v2):', error?.response?.data || error.message);
    return { success: false, error: extractError(error) };
  }
}

async function checkPakasirStatus(transactionId, amount = null) {
  const { slug, apiKey } = getPakasirConfig();

  if (!slug) return { success: false, error: 'PAKASIR_SLUG belum diisi di .env' };
  if (!apiKey) return { success: false, error: 'PAKASIR_API_KEY belum diisi di .env' };
  if (!transactionId) return { success: false, error: 'transactionId kosong' };

  try {
    // Pakasir API v2: GET /api/v2/transaction-status/{slug}/{txn_id}, header X-Api-Key.
    // (v2 tidak butuh amount lagi — cukup txn_id. Status: pending|completed|canceled.)
    const url = `${PAKASIR_BASE_URL}/api/v2/transaction-status/${encodeURIComponent(slug)}/${encodeURIComponent(transactionId)}`;
    const res = await axios.get(url, {
      headers: { 'X-Api-Key': apiKey },
      timeout: 15000
    });

    const trx = res.data || {};
    const amt = Number(trx.amount || amount || 0);
    return {
      success: true,
      data: {
        id: trx.txn_id || transactionId,
        reference: trx.order_id || transactionId,
        status: trx.status || 'unknown',   // completed = sukses
        amount: amt,
        fee: 0,
        get_balance: amt,
        qr_image: null,
        qr_string: null,
        paid_at: trx.completed_at || null,
        expired_at: null,
        payment_gateway: 'pakasir',
        raw: trx
      }
    };
  } catch (error) {
    console.error('Pakasir status error (v2):', error?.response?.data || error.message);
    return { success: false, error: extractError(error) };
  }
}

// ============================================================
// VALQENIX — QRIS payment gateway (https://app.valqenix.com)
// Endpoint & field-name dibuat dapat diatur via .env karena spesifik doc
// masing-masing akun. Default mengikuti pola umum gateway QRIS; sesuaikan
// VALQENIX_* di .env sesuai dokumentasi Anda bila berbeda.
// ============================================================
function getValqenixConfig() {
  return {
    apiKey: (process.env.VALQENIX_API_KEY || '').trim(),
    // Sesuai doc: base https://app.valqenix.com/api/v1, auth header X-API-Key (tanpa prefix).
    baseUrl: (process.env.VALQENIX_BASE_URL || 'https://app.valqenix.com/api/v1').replace(/\/$/, ''),
    createPath: (process.env.VALQENIX_CREATE_PATH || '/payments').trim(),
    statusPath: (process.env.VALQENIX_STATUS_PATH || '/payments/{id}').trim(),
    cancelPath: (process.env.VALQENIX_CANCEL_PATH || '/payments/{id}/cancel').trim(),
    authHeader: (process.env.VALQENIX_AUTH_HEADER || 'X-API-Key').trim(),
    authPrefix: process.env.VALQENIX_AUTH_PREFIX !== undefined ? process.env.VALQENIX_AUTH_PREFIX : ''
  };
}

function valqenixHeaders(cfg) {
  return { 'Content-Type': 'application/json', Accept: 'application/json', [cfg.authHeader]: `${cfg.authPrefix}${cfg.apiKey}` };
}

// Ambil nilai pertama yang ada dari beberapa kemungkinan nama field.
function vpick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (k.includes('.')) {
      const v = k.split('.').reduce((a, p) => (a && a[p] !== undefined ? a[p] : undefined), obj);
      if (v !== undefined && v !== null && v !== '') return v;
    } else if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
      return obj[k];
    }
  }
  return undefined;
}

// Create Payment: POST /api/v1/payments { amount, note } -> data { reference,
// requested_amount, admin_fee, total_pay, payment_link, status }.
// Catatan: Valqenix mengembalikan payment_link (halaman QRIS hosted), bukan qr_string.
// Kita simpan payment_url = payment_link; qr_string/qr_image dipakai bila ada.
async function createValqenixPayment(reffId, amount) {
  const cfg = getValqenixConfig();
  if (!cfg.apiKey) return { success: false, error: 'VALQENIX_API_KEY belum diisi di .env' };
  const payload = { amount: Number(amount), note: `Order ${reffId}` };
  try {
    const res = await axios.post(`${cfg.baseUrl}${cfg.createPath}`, payload, { headers: valqenixHeaders(cfg), timeout: 30000 });
    const root = res.data || {};
    const d = root.data || root;
    const reference = vpick(d, ['reference', 'id', 'reference_id', 'invoice_id']) || reffId;
    const paymentLink = vpick(d, ['payment_link', 'payment_url', 'checkout_url', 'url']);
    const qrString = vpick(d, ['qr_string', 'qris_string', 'qris', 'qr_content', 'qr_payload', 'qrData.qrString']);
    const qrImage = vpick(d, ['qr_image', 'qris_image', 'qr_url', 'qrData.qrImage', 'qr_image_url']);
    if (!paymentLink && !qrString && !qrImage) {
      return { success: false, error: 'Respon Valqenix tidak berisi payment_link/QR. Cek VALQENIX_CREATE_PATH/API key.', raw: root };
    }
    return {
      success: true,
      data: {
        id: reference,
        reff_id: reffId,
        nominal: Number(amount),
        fee: Number(vpick(d, ['admin_fee', 'fee']) || 0),
        total_pay: Number(vpick(d, ['total_pay', 'total_amount']) || amount),
        tambahan: 0,
        // Deposit: user menerima saldo sebesar `amount` yang diminta (fee ditanggung pembayar).
        get_balance: Number(amount),
        qr_string: qrString || null,
        qr_image: qrImage || null,
        payment_url: paymentLink || null,
        status: vpick(d, ['status']) || 'pending',
        created_at: vpick(d, ['created_at']) || new Date().toISOString(),
        expired_at: vpick(d, ['expired_at', 'expires_at', 'expiry_time']) || null,
        payment_gateway: 'valqenix',
        raw: root
      }
    };
  } catch (error) {
    console.error('Valqenix create payment error:', error?.response?.data || error.message);
    return { success: false, error: extractError(error) };
  }
}

// Check Status: GET /api/v1/payments/:reference -> data.status (pending|paid|expired|cancelled)
async function checkValqenixStatus(transactionId, amount = null) {
  const cfg = getValqenixConfig();
  if (!cfg.apiKey) return { success: false, error: 'VALQENIX_API_KEY belum diisi di .env' };
  if (!transactionId) return { success: false, error: 'transactionId kosong' };
  try {
    const path = cfg.statusPath.includes('{id}') ? cfg.statusPath.replace('{id}', encodeURIComponent(transactionId)) : `${cfg.statusPath}/${encodeURIComponent(transactionId)}`;
    const res = await axios.get(`${cfg.baseUrl}${path}`, { headers: valqenixHeaders(cfg), timeout: 15000 });
    const root = res.data || {};
    const d = root.data || root;
    return {
      success: true,
      data: {
        id: vpick(d, ['reference', 'id']) || transactionId,
        reference: transactionId,
        status: vpick(d, ['status', 'transaction_status', 'payment_status']) || 'unknown',
        amount: Number(vpick(d, ['requested_amount', 'amount', 'total_pay']) || amount || 0),
        get_balance: Number(amount || vpick(d, ['requested_amount', 'amount']) || 0),
        paid_at: vpick(d, ['paid_at', 'settled_at', 'updated_at']) || null,
        expired_at: vpick(d, ['expired_at', 'expires_at']) || null,
        payment_gateway: 'valqenix',
        raw: root
      }
    };
  } catch (error) {
    console.error('Valqenix status error:', error?.response?.data || error.message);
    return { success: false, error: extractError(error) };
  }
}

// Cancel: POST /api/v1/payments/:reference/cancel (hanya jika masih pending)
async function cancelValqenixPayment(transactionId) {
  const cfg = getValqenixConfig();
  if (!cfg.apiKey || !transactionId) return { success: false, skipped: true };
  try {
    const path = cfg.cancelPath.includes('{id}') ? cfg.cancelPath.replace('{id}', encodeURIComponent(transactionId)) : `/payments/${encodeURIComponent(transactionId)}/cancel`;
    const res = await axios.post(`${cfg.baseUrl}${path}`, {}, { headers: valqenixHeaders(cfg), timeout: 15000 });
    return { success: !!(res.data && (res.data.success !== false)), raw: res.data };
  } catch (error) {
    return { success: false, error: extractError(error) };
  }
}

// Verifikasi tanda tangan webhook Valqenix.
// Header: X-Valqenix-Signature: v1=HMAC_SHA256(`${timestamp}.${rawBody}`), X-Valqenix-Timestamp.
function verifyValqenixWebhook(rawBody, signatureHeader, timestamp, secret) {
  secret = secret || process.env.VALQENIX_WEBHOOK_SECRET || '';
  if (!secret || !signatureHeader || !timestamp) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const provided = String(signatureHeader).replace(/^v1=/, '').trim();
  try {
    const a = Buffer.from(provided); const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (_) { return false; }
}

// ============================================================
// TOKOPAY — QRIS (Simple Order API v1, https://api.tokopay.id/v1)
// Order & cek-status pakai merchant_id + secret langsung di query (tanpa signature).
// Signature (MD5) hanya untuk balance & tarik-saldo (tidak dipakai untuk bayar).
// ============================================================
const TOKOPAY_BASE_URL = (process.env.TOKOPAY_BASE_URL || 'https://api.tokopay.id/v1').replace(/\/$/, '');

function getTokopayConfig() {
  return {
    merchantId: (process.env.TOKOPAY_MERCHANT_ID || process.env.TOKOPAY_MERCHANT || '').trim(),
    secret: (process.env.TOKOPAY_SECRET || '').trim(),
    method: (process.env.TOKOPAY_METHOD || 'QRIS').trim() || 'QRIS',
    baseUrl: TOKOPAY_BASE_URL
  };
}

// Create order: GET /v1/order?merchant=&secret=&ref_id=&nominal=&metode=
// Response (QRIS): { data: { pay_url, qr_link, qr_string, total_bayar, total_diterima, trx_id }, status: 'Success' }
async function createTokopayPayment(reffId, amount) {
  const cfg = getTokopayConfig();
  if (!cfg.merchantId) return { success: false, error: 'TOKOPAY_MERCHANT_ID belum diisi di .env' };
  if (!cfg.secret) return { success: false, error: 'TOKOPAY_SECRET belum diisi di .env' };
  try {
    const res = await axios.get(`${cfg.baseUrl}/order`, {
      params: { merchant: cfg.merchantId, secret: cfg.secret, ref_id: reffId, nominal: Number(amount), metode: cfg.method },
      timeout: 30000
    });
    const root = res.data || {};
    const d = root.data || {};
    // Sukses TokoPay: status === 1 (angka) ATAU ada trx_id. Kalau gagal, tampilkan
    // pesan asli TokoPay (error_msg/message/status) biar ketahuan alasannya.
    if (!d.trx_id) {
      const msg = root.error_msg || root.message || (d && d.message)
        || (root.status !== undefined && String(root.status) !== '1' ? ('status=' + root.status) : null)
        || JSON.stringify(root).slice(0, 300);
      return { success: false, error: 'TokoPay: ' + msg };
    }
    const total = Number(d.total_bayar || amount);
    const net = Number(d.total_diterima || total);
    return {
      success: true,
      data: {
        id: d.trx_id,            // dipakai untuk cek status (check-order)
        reff_id: reffId,
        nominal: total,
        fee: Math.max(0, total - net),
        tambahan: 0,
        get_balance: net,
        qr_string: d.qr_string || null,
        qr_image: d.qr_link || null,
        payment_url: d.pay_url || null,
        status: 'pending',
        created_at: new Date().toISOString(),
        expired_at: d.expired_at || null,
        payment_gateway: 'tokopay',
        raw: root
      }
    };
  } catch (error) {
    console.error('TokoPay create payment error:', error?.response?.data || error.message);
    return { success: false, error: extractError(error) };
  }
}

// Cek status: GET /v1/check-order?merchant=&secret=&trx_id=
// Response: { rc:200, message:'Data Found', data:{ status:'Success'|'Unpaid', nominal, ... } }
async function checkTokopayStatus(transactionId) {
  const cfg = getTokopayConfig();
  if (!cfg.merchantId) return { success: false, error: 'TOKOPAY_MERCHANT_ID belum diisi di .env' };
  if (!cfg.secret) return { success: false, error: 'TOKOPAY_SECRET belum diisi di .env' };
  if (!transactionId) return { success: false, error: 'transactionId kosong' };
  try {
    const res = await axios.get(`${cfg.baseUrl}/check-order`, {
      params: { merchant: cfg.merchantId, secret: cfg.secret, trx_id: transactionId },
      timeout: 15000
    });
    const root = res.data || {};
    const d = root.data || {};
    const amt = Number(d.nominal || 0);
    return {
      success: true,
      data: {
        id: d.trx_id || transactionId,
        reference: d.reff_id || transactionId,
        status: String(d.status || 'unknown').toLowerCase(), // 'Success' -> 'success' (= lunas)
        amount: amt,
        fee: Math.max(0, Number(d.jumlah_bayar || amt) - amt),
        get_balance: amt,
        qr_string: null,
        qr_image: null,
        paid_at: d.updated_at || null,
        expired_at: d.expired_at || null,
        payment_gateway: 'tokopay',
        raw: root
      }
    };
  } catch (error) {
    console.error('TokoPay status error:', error?.response?.data || error.message);
    return { success: false, error: extractError(error) };
  }
}

// ============================================================
// PAYDISINI — QRIS (https://api.paydisini.co.id/v1/)
// Semua request: POST form-urlencoded ke URL yang sama, dibedakan field `request`
// (new | status | cancel). Signature = md5(key + ... + nama_aksi).
// Status & cancel memakai unique_code milik kita (bukan pay_id).
// ============================================================
function getPaydisiniConfig() {
  return {
    apiKey: (process.env.PAYDISINI_API_KEY || process.env.PAYDISINI_KEY || '').trim(),
    merchantId: (process.env.PAYDISINI_MERCHANT_ID || '').trim(),
    service: (process.env.PAYDISINI_SERVICE || '11').trim() || '11',       // 11 = QRIS
    validTime: String(Number(process.env.PAYDISINI_VALID_TIME || 1800) || 1800), // detik
    typeFee: (process.env.PAYDISINI_TYPE_FEE || '1').trim() || '1',         // 1 = fee ditanggung pembeli, 2 = merchant
    returnUrl: (process.env.PAYDISINI_RETURN_URL || '').trim(),
    baseUrl: (process.env.PAYDISINI_BASE_URL || 'https://api.paydisini.co.id/v1/').trim()
  };
}

function md5(s) { return crypto.createHash('md5').update(String(s)).digest('hex'); }

const PAYDISINI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

async function paydisiniPost(cfg, fields) {
  const body = new URLSearchParams();
  Object.entries(fields).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') body.append(k, String(v)); });
  // User-Agent "browser" + Accept supaya tidak langsung diblok Cloudflare Bot Fight Mode.
  const res = await axios.post(cfg.baseUrl, body.toString(), {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
      'User-Agent': PAYDISINI_UA
    },
    timeout: 30000
  });
  return res.data || {};
}

// Deteksi halaman blokir Cloudflare (bukan respons API). Kembalikan pesan jelas, bukan HTML mentah.
function paydisiniBlockMsg(payload) {
  const s = typeof payload === 'string' ? payload : JSON.stringify(payload || '');
  if (/cloudflare|have been blocked|attention required|enable javascript|cf-error|unable to access/i.test(s)) {
    return 'Request diblokir Cloudflare Paydisini (IP server kemungkinan belum di-whitelist / diblok firewall Paydisini). Minta pihak Paydisini meng-allow IP server kamu, atau tanyakan apakah ada IP-whitelist di dashboard.';
  }
  return null;
}

function paydisiniFail(root) {
  const blocked = paydisiniBlockMsg(root);
  if (blocked) return { success: false, error: 'Paydisini: ' + blocked };
  const msg = (root && (root.msg || root.message)) || (typeof root === 'string' ? root.slice(0, 200) : JSON.stringify(root).slice(0, 300));
  return { success: false, error: 'Paydisini: ' + msg };
}

// Paydisini tidak menerima unique_code yang terlalu panjang/ber-simbol di beberapa akun;
// pakai alfanumerik saja, maksimal 32 karakter.
function paydisiniCode(reffId) {
  return String(reffId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
}

async function createPaydisiniPayment(reffId, amount) {
  const cfg = getPaydisiniConfig();
  if (!cfg.apiKey) return { success: false, error: 'PAYDISINI_API_KEY belum diisi di .env' };
  const uniqueCode = paydisiniCode(reffId);
  const amt = String(Math.floor(Number(amount)));
  const signature = md5(cfg.apiKey + uniqueCode + cfg.service + amt + cfg.validTime + 'NewTransaction');
  try {
    const root = await paydisiniPost(cfg, {
      key: cfg.apiKey,
      request: 'new',
      merchant_id: cfg.merchantId || undefined,
      unique_code: uniqueCode,
      service: cfg.service,
      amount: amt,
      note: `Order ${uniqueCode}`,
      valid_time: cfg.validTime,
      type_fee: cfg.typeFee,
      payment_guide: 'TRUE',
      return_url: cfg.returnUrl || undefined,
      signature
    });
    const d = root.data || {};
    if (!root.success || !d.unique_code) return paydisiniFail(root);
    const fee = Number(d.fee || 0);
    const respAmount = Number(d.amount || amt);
    // Kalau balance >= amount, merchant terima penuh -> pembeli bayar amount + fee.
    const total = Number(d.balance || 0) >= respAmount ? respAmount + fee : respAmount;
    return {
      success: true,
      data: {
        id: d.unique_code,       // status & cancel memakai unique_code
        reff_id: d.unique_code,
        pay_id: d.pay_id || null,
        nominal: total,
        fee,
        tambahan: 0,
        get_balance: Number(amt), // saldo user dikredit sebesar nominal yang ia minta
        qr_string: d.qr_content || null,
        qr_image: d.qrcode_url || null,
        payment_url: d.checkout_url_v2 || d.checkout_url || d.checkout_url_v3 || d.checkout_url_beta || null,
        status: 'pending',
        created_at: d.created_at || new Date().toISOString(),
        expired_at: d.expired || null,
        payment_gateway: 'paydisini',
        raw: root
      }
    };
  } catch (error) {
    console.error('Paydisini create payment error:', error?.response?.data || error.message);
    const data = error?.response?.data;
    if (data && typeof data === 'object') return paydisiniFail(data);
    return { success: false, error: extractError(error) };
  }
}

async function checkPaydisiniStatus(transactionId) {
  const cfg = getPaydisiniConfig();
  if (!cfg.apiKey) return { success: false, error: 'PAYDISINI_API_KEY belum diisi di .env' };
  if (!transactionId) return { success: false, error: 'transactionId kosong' };
  const uniqueCode = paydisiniCode(transactionId);
  try {
    const root = await paydisiniPost(cfg, {
      key: cfg.apiKey,
      request: 'status',
      unique_code: uniqueCode,
      signature: md5(cfg.apiKey + uniqueCode + 'StatusTransaction')
    });
    const d = root.data || {};
    if (!root.success) return paydisiniFail(root);
    const amt = Number(d.amount || 0);
    return {
      success: true,
      data: {
        id: d.unique_code || uniqueCode,
        reference: d.unique_code || uniqueCode,
        status: String(d.status || 'unknown').toLowerCase(), // pending | success | canceled | expired
        amount: amt,
        fee: Number(d.fee || 0),
        // null -> pemanggil memakai nominal yang tersimpan saat deposit dibuat,
        // supaya fee tidak ikut terkredit ke saldo user.
        get_balance: null,
        qr_string: null,
        qr_image: null,
        paid_at: null,
        expired_at: d.expired || null,
        payment_gateway: 'paydisini',
        raw: root
      }
    };
  } catch (error) {
    console.error('Paydisini status error:', error?.response?.data || error.message);
    return { success: false, error: extractError(error) };
  }
}

async function cancelPaydisiniPayment(transactionId) {
  const cfg = getPaydisiniConfig();
  if (!cfg.apiKey || !transactionId) return { success: true, skipped: true };
  const uniqueCode = paydisiniCode(transactionId);
  try {
    const root = await paydisiniPost(cfg, {
      key: cfg.apiKey,
      request: 'cancel',
      unique_code: uniqueCode,
      signature: md5(cfg.apiKey + uniqueCode + 'CancelTransaction')
    });
    return root.success ? { success: true } : paydisiniFail(root);
  } catch (error) {
    return { success: false, error: extractError(error) };
  }
}

// ============================================================
// AFPEDIAPAY — QRIS (https://api.afpedia.id/api/v1)
// Auth: header Authorization: Bearer sk_live_... (scope payments:write / payments:read).
// POST wajib header Idempotency-Key (key sama + body sama => response sama, tanpa dobel payment).
// Status: CREATED | PROVIDER_PENDING | PAID | EXPIRED | FAILED | CANCELLED. QR berlaku 15 menit.
// ============================================================
function getAfpediapayConfig() {
  return {
    apiKey: (process.env.AFPEDIAPAY_API_KEY || '').trim(),
    webhookSecret: (process.env.AFPEDIAPAY_WEBHOOK_SECRET || '').trim(),
    baseUrl: (process.env.AFPEDIAPAY_BASE_URL || 'https://api.afpedia.id/api/v1').replace(/\/$/, '')
  };
}

function afpediapayHeaders(cfg, extra = {}) {
  return { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${cfg.apiKey}`, ...extra };
}

// merchantReference hanya boleh [A-Za-z0-9._-], 1-100 karakter.
function afpediapayRef(reffId) {
  const s = String(reffId || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 100);
  return s || `INV${Date.now()}`;
}

function afpediapayError(error) {
  const d = error?.response?.data;
  // Format error doc: { code: 'VALIDATION_ERROR', message: '...' } (atau nested error)
  const code = d?.code || d?.error?.code;
  const msg = d?.message || d?.error?.message || d?.error || (typeof d === 'string' ? d.slice(0, 200) : null);
  if (code || msg) return `AfpediaPay: ${[code, msg].filter(Boolean).join(' - ')}`;
  return `AfpediaPay: ${error?.message || 'request gagal'}`;
}

async function createAfpediapayPayment(reffId, amount) {
  const cfg = getAfpediapayConfig();
  if (!cfg.apiKey) return { success: false, error: 'AFPEDIAPAY_API_KEY belum diisi di .env' };
  const baseAmount = Math.floor(Number(amount));
  if (!Number.isFinite(baseAmount) || baseAmount < 152) return { success: false, error: 'AfpediaPay: nominal minimal Rp 152.' };
  if (baseAmount > 2000000000) return { success: false, error: 'AfpediaPay: nominal melebihi batas maksimum.' };

  const ref = afpediapayRef(reffId);
  try {
    const res = await axios.post(`${cfg.baseUrl}/payments`, { merchantReference: ref, baseAmount }, {
      // Idempotency-Key stabil per referensi: retry jaringan tidak membuat invoice dobel.
      headers: afpediapayHeaders(cfg, { 'Idempotency-Key': `order-${ref}` }),
      timeout: 30000
    });
    const p = (res.data && res.data.payment) || res.data || {};
    if (!p.id) return { success: false, error: 'AfpediaPay: response tidak berisi payment id.' };
    const gross = Number(p.grossAmount || baseAmount);          // yang harus dibayar pelanggan
    const fee = Number(p.platformFeeAmount || 0) + Number(p.providerFeeAmount || 0);
    return {
      success: true,
      data: {
        id: p.id,                       // pay_... -> dipakai saat cek status
        reff_id: p.merchantReference || ref,
        nominal: gross,
        fee,
        tambahan: 0,
        // Saldo user dikredit sebesar nominal yang ia minta (fee tidak ikut terkredit).
        get_balance: Number(p.baseAmount || baseAmount),
        qr_string: p.qrString || null,
        qr_image: p.qrUrl || null,
        payment_url: p.qrUrl || null,
        status: p.status || 'PROVIDER_PENDING',
        created_at: p.createdAt || new Date().toISOString(),
        expired_at: p.expiresAt || null,
        payment_gateway: 'afpediapay',
        raw: res.data
      }
    };
  } catch (error) {
    console.error('AfpediaPay create payment error:', error?.response?.status, error?.response?.data || error.message);
    return { success: false, error: afpediapayError(error) };
  }
}

async function checkAfpediapayStatus(transactionId) {
  const cfg = getAfpediapayConfig();
  if (!cfg.apiKey) return { success: false, error: 'AFPEDIAPAY_API_KEY belum diisi di .env' };
  if (!transactionId) return { success: false, error: 'transactionId kosong' };
  const id = String(transactionId);
  try {
    // id berformat pay_... -> ambil langsung. Kalau bukan, cari via merchantReference.
    let p = null;
    if (id.startsWith('pay_')) {
      const res = await axios.get(`${cfg.baseUrl}/payments/${encodeURIComponent(id)}`, { headers: afpediapayHeaders(cfg), timeout: 15000 });
      p = (res.data && res.data.payment) || null;
    } else {
      const res = await axios.get(`${cfg.baseUrl}/payments`, {
        params: { merchantReference: afpediapayRef(id) },
        headers: afpediapayHeaders(cfg), timeout: 15000
      });
      const list = (res.data && res.data.data) || [];
      p = list[0] || null;
    }
    if (!p) return { success: false, error: 'AfpediaPay: payment tidak ditemukan.' };
    const amt = Number(p.baseAmount || p.grossAmount || 0);
    return {
      success: true,
      data: {
        id: p.id || id,
        reference: p.merchantReference || id,
        // PAID -> 'paid' (dikenali sebagai lunas oleh seluruh sistem)
        status: String(p.status || 'unknown').toLowerCase(),
        amount: Number(p.grossAmount || amt),
        fee: Math.max(0, Number(p.grossAmount || amt) - Number(p.merchantNetAmount || amt)),
        // null -> pemanggil memakai nominal tersimpan saat deposit dibuat.
        get_balance: null,
        qr_string: p.qrString || null,
        qr_image: p.qrUrl || null,
        paid_at: p.paidAt || null,
        expired_at: p.expiresAt || null,
        payment_gateway: 'afpediapay',
        raw: p
      }
    };
  } catch (error) {
    console.error('AfpediaPay status error:', error?.response?.status, error?.response?.data || error.message);
    return { success: false, error: afpediapayError(error) };
  }
}

/**
 * Verifikasi webhook AfpediaPay.
 * Header x-afpediapay-signature: "t=<epoch-ms>,v1=<hmac-sha256-hex>"
 * v1 = HMAC-SHA256(signingSecret, `${t}.${rawBody}`) — rawBody HARUS string mentah
 * (sebelum JSON.parse), dan t tidak boleh selisih > 5 menit dari sekarang.
 */
function verifyAfpediapayWebhook(rawBody, signatureHeader, secret) {
  try {
    if (!secret || !signatureHeader) return false;
    const m = /^t=(\d+),\s*v1=([0-9a-f]{64})$/i.exec(String(signatureHeader).trim());
    if (!m) return false;
    const t = m[1];
    const got = m[2].toLowerCase();
    if (Math.abs(Date.now() - Number(t)) > 5 * 60 * 1000) return false; // anti-replay
    const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(got, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (_) { return false; }
}

module.exports = {
  getActiveGateway,
  getAfpediapayConfig,
  createAfpediapayPayment,
  checkAfpediapayStatus,
  verifyAfpediapayWebhook,
  getPaydisiniConfig,
  createPaydisiniPayment,
  checkPaydisiniStatus,
  cancelPaydisiniPayment,
  getPakasirConfig,
  createPakasirPayment,
  checkPakasirStatus,
  getValqenixConfig,
  createValqenixPayment,
  checkValqenixStatus,
  cancelValqenixPayment,
  verifyValqenixWebhook,
  getTokopayConfig,
  createTokopayPayment,
  checkTokopayStatus
};
