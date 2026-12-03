import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { getDb, initLeadsDb } from '~~/server/utils/db';

const DEFAULT_PORTRAIT_URL =
  'https://www.maxy.asia/maxy-ai/media/ebook-klaim-pending-cashflow-sekarat.pdf';
const DEFAULT_LANDSCAPE_URL =
  'https://www.maxy.asia/maxy-ai/media/ebook-klaim-pending-cashflow-sekarat-landscape.pdf';
const PORTRAIT_FILENAME = 'Klaim-Pending-Cashflow-Sekarat-Vertikal-MAXY-AI.pdf';
const LANDSCAPE_FILENAME = 'Klaim-Pending-Cashflow-Sekarat-Horizontal-MAXY-AI.pdf';
const PORTRAIT_ASSET_KEY = 'ebook-klaim-pending-cashflow-sekarat.pdf';
const LANDSCAPE_ASSET_KEY = 'ebook-klaim-pending-cashflow-sekarat-landscape.pdf';
const WHATSAPP_URL =
  'https://wa.me/628113555855?text=Halo%20MAXY%2C%20saya%20sudah%20menerima%20panduan%20%22Klaim%20Pending%20%3D%20Cashflow%20Sekarat%22%20dan%20ingin%20berdiskusi%20lebih%20lanjut.';

const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_REQUESTS = 5;
const rateBuckets = new Map<string, number[]>();

interface NormalizedLead {
  nama: string;
  wa: string;
  email: string;
  perusahaan: string;
  halaman: string;
  url: string;
  referrer: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_content: string;
  utm_term: string;
  fbclid: string;
  gclid: string;
}

function checkRateLimit(clientIp: string): boolean {
  if (clientIp === 'unknown-ip') return true;
  const now = Date.now();
  const recent = (rateBuckets.get(clientIp) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_REQUESTS) {
    rateBuckets.set(clientIp, recent);
    return false;
  }
  recent.push(now);
  rateBuckets.set(clientIp, recent);
  return true;
}

function cleanStr(val: unknown, maxLen: number): string {
  return String(val ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeWa(raw: string): string {
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('62')) {
    digits = `0${digits.slice(2)}`;
  } else if (digits.startsWith('8')) {
    digits = `0${digits}`;
  }
  return digits;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function validateAndNormalizeLead(body: Record<string, unknown>): NormalizedLead {
  const nama = cleanStr(body.nama, 120);
  const waRaw = cleanStr(body.wa, 20);
  const wa = normalizeWa(waRaw);
  const email = cleanStr(body.email, 160);
  const perusahaan = cleanStr(body.perusahaan, 160);

  if (nama.length < 2) {
    throw createError({ statusCode: 400, statusMessage: 'Isi nama lengkap Anda (minimal 2 karakter).' });
  }
  if (!/^08\d{7,12}$/.test(wa)) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Isi nomor WhatsApp yang aktif, contoh 0812-3456-7890.',
    });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Isi alamat email yang valid, contoh nama@rumahsakit.co.id.',
    });
  }
  if (perusahaan.length < 1) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Isi nama rumah sakit atau klinik Anda.',
    });
  }

  return {
    nama,
    wa,
    email,
    perusahaan,
    halaman: cleanStr(body.halaman || 'healthcare-ebook-klaim', 80),
    url: cleanStr(body.url, 500),
    referrer: cleanStr(body.referrer, 500),
    utm_source: cleanStr(body.utm_source, 120),
    utm_medium: cleanStr(body.utm_medium, 120),
    utm_campaign: cleanStr(body.utm_campaign, 120),
    utm_content: cleanStr(body.utm_content, 120),
    utm_term: cleanStr(body.utm_term, 120),
    fbclid: cleanStr(body.fbclid, 200),
    gclid: cleanStr(body.gclid, 200),
  };
}

/**
 * Load a PDF attachment using Nitro server storage first, then local public/,
 * then remote fallback so attachment delivery still succeeds across environments.
 */
async function loadPdfBuffer(assetKey: string, downloadUrl: string): Promise<Buffer | null> {
  try {
    const raw = await useStorage('assets:server').getItemRaw(assetKey);
    if (raw) {
      if (Buffer.isBuffer(raw)) return raw;
      if (raw instanceof ArrayBuffer) return Buffer.from(raw);
      if (ArrayBuffer.isView(raw)) {
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      }
      if (typeof raw === 'string') return Buffer.from(raw, 'binary');
    }
  } catch (err) {
    console.warn(`[ebook-lead] Failed reading PDF (${assetKey}) from assets:server:`, err);
  }

  try {
    const publicPath = path.resolve(process.cwd(), 'public/maxy-ai/media', assetKey);
    return await fs.promises.readFile(publicPath);
  } catch (err) {
    console.warn(`[ebook-lead] Failed reading PDF (${assetKey}) from public/maxy-ai/media:`, err);
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(downloadUrl, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      return Buffer.from(await res.arrayBuffer());
    }
  } catch (err) {
    console.warn(`[ebook-lead] Failed fetching fallback PDF URL (${downloadUrl}):`, err);
  }

  return null;
}

function buildCustomerHtml(
  lead: NormalizedLead,
  portraitUrl: string,
  landscapeUrl: string,
  attachedCount: number
): string {
  const safeName = escapeHtml(lead.nama);
  const safeOrg = escapeHtml(lead.perusahaan);
  const safePortraitUrl = escapeHtml(portraitUrl);
  const safeLandscapeUrl = escapeHtml(landscapeUrl);
  const attachmentNote =
    attachedCount === 2
      ? 'Kedua versi PDF lengkap (37 halaman — <strong>Vertikal untuk HP</strong> &amp; <strong>Horizontal untuk Laptop/Desktop</strong>) sudah <strong>terlampir langsung pada email ini</strong>, atau dapat Anda unduh melalui tombol di bawah:'
      : attachedCount === 1
        ? 'File PDF panduan lengkap (37 halaman) sudah terlampir pada email ini, dan kedua versi (Vertikal &amp; Horizontal) dapat Anda unduh melalui tombol di bawah:'
        : 'Anda dapat langsung mengunduh kedua versi file PDF lengkap (37 halaman — Vertikal &amp; Horizontal) melalui tombol di bawah ini:';

  return `<!DOCTYPE html>
<html lang="id">
<body style="margin:0;padding:0;background-color:#f5f7f9;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;color:#1a1a1a;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color:#f5f7f9;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="600" border="0" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background-color:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 6px 24px rgba(15,20,56,0.08);">
          <tr>
            <td style="background:linear-gradient(135deg,#232e64 0%,#0f1438 100%);padding:32px 36px;text-align:left;">
              <div style="color:#fbb041;font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;margin-bottom:8px;">MAXY AI · Panduan Pimpinan RS</div>
              <h1 style="color:#ffffff;margin:0;font-size:24px;line-height:1.3;font-weight:700;">Klaim Pending = Cashflow Sekarat</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 36px;font-size:15px;line-height:1.65;color:#1a1a1a;">
              <p style="margin:0 0 16px;">Halo <strong>${safeName}</strong> (${safeOrg}),</p>
              <p style="margin:0 0 16px;">Terima kasih telah mengunduh panduan <strong>&ldquo;Klaim Pending = Cashflow Sekarat&rdquo;</strong> dari tim MAXY AI.</p>
              <p style="margin:0 0 24px;">${attachmentNote}</p>
              <table border="0" cellspacing="0" cellpadding="0" style="margin:0 0 20px;">
                <tr>
                  <td style="padding:0 10px 10px 0;">
                    <a href="${safePortraitUrl}" target="_blank" style="display:inline-block;padding:13px 22px;background-color:#fbb041;color:#232e64;font-size:14px;font-weight:700;text-decoration:none;border-radius:999px;">Download Versi Vertikal / HP (PDF) &rarr;</a>
                  </td>
                  <td style="padding:0 0 10px 0;">
                    <a href="${safeLandscapeUrl}" target="_blank" style="display:inline-block;padding:13px 22px;background-color:#232e64;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;border-radius:999px;">Download Versi Horizontal / Laptop (PDF) &rarr;</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 6px;font-size:13px;color:#4b5563;">Jika tombol di atas tidak dapat diklik, gunakan link berikut:</p>
              <p style="margin:0 0 6px;font-size:12px;word-break:break-all;color:#232e64;"><strong>Vertikal (HP):</strong> <a href="${safePortraitUrl}" style="color:#232e64;">${safePortraitUrl}</a></p>
              <p style="margin:0 0 24px;font-size:12px;word-break:break-all;color:#232e64;"><strong>Horizontal (Laptop):</strong> <a href="${safeLandscapeUrl}" style="color:#232e64;">${safeLandscapeUrl}</a></p>
              <div style="background-color:#f5f7f9;border-left:4px solid #232e64;padding:16px 20px;border-radius:0 10px 10px 0;">
                <p style="margin:0 0 8px;font-size:14px;color:#1a1a1a;"><strong>Ingin berdiskusi mengenai alur klaim di ${safeOrg}?</strong></p>
                <p style="margin:0;font-size:14px;color:#4b5563;">Balas email ini langsung ke <a href="mailto:info@maxy.academy" style="color:#232e64;font-weight:700;">info@maxy.academy</a> atau <a href="${WHATSAPP_URL}" style="color:#232e64;font-weight:700;">chat tim MAXY di WhatsApp</a>.</p>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:20px 36px;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;text-align:center;">
              &copy; 2026 MAXY AI &middot; PT. Linkdataku Solusi Indonesia &middot; info@maxy.academy
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildInternalHtml(lead: NormalizedLead, leadId: string, createdAtIso: string): string {
  const waIntl = lead.wa.startsWith('0') ? `62${lead.wa.slice(1)}` : lead.wa;
  const rows: Array<[string, string]> = [
    ['Lead ID', escapeHtml(leadId)],
    ['Waktu (WIB)', escapeHtml(createdAtIso)],
    ['Nama', escapeHtml(lead.nama)],
    ['RS / Klinik', escapeHtml(lead.perusahaan)],
    ['WhatsApp', `<a href="https://wa.me/${escapeHtml(waIntl)}">${escapeHtml(lead.wa)}</a>`],
    ['Email', `<a href="mailto:${escapeHtml(lead.email)}">${escapeHtml(lead.email)}</a>`],
    ['Halaman', escapeHtml(lead.halaman)],
    ['URL', escapeHtml(lead.url || '-')],
    ['Referrer', escapeHtml(lead.referrer || '-')],
    [
      'UTM / Click ID',
      escapeHtml(
        [
          lead.utm_source && `source=${lead.utm_source}`,
          lead.utm_medium && `medium=${lead.utm_medium}`,
          lead.utm_campaign && `campaign=${lead.utm_campaign}`,
          lead.utm_content && `content=${lead.utm_content}`,
          lead.utm_term && `term=${lead.utm_term}`,
          lead.fbclid && `fbclid=${lead.fbclid}`,
          lead.gclid && `gclid=${lead.gclid}`,
        ]
          .filter(Boolean)
          .join(' | ') || '-'
      ),
    ],
  ];

  const trs = rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-weight:700;color:#4b5563;width:150px;">${k}</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#1a1a1a;">${v}</td></tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="id">
<body style="font-family:Arial,sans-serif;color:#1a1a1a;padding:16px;">
  <h2 style="margin:0 0 12px;color:#232e64;">Lead Baru Ebook Healthcare Klaim</h2>
  <table border="0" cellspacing="0" cellpadding="0" style="width:100%;max-width:640px;border-collapse:collapse;border:1px solid #e5e7eb;">
    ${trs}
  </table>
</body>
</html>`;
}

async function saveLeadRecord(
  leadId: string,
  lead: NormalizedLead,
  emailSent: boolean,
  emailError: string | null
) {
  try {
    await initLeadsDb();
    const db = getDb();
    await db.execute({
      sql: `INSERT INTO ebook_leads (
        id, nama, wa, email, perusahaan, halaman, url, referrer,
        utm_source, utm_medium, utm_campaign, utm_content, utm_term, fbclid, gclid,
        email_sent, email_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        leadId,
        lead.nama,
        lead.wa,
        lead.email,
        lead.perusahaan,
        lead.halaman,
        lead.url,
        lead.referrer,
        lead.utm_source,
        lead.utm_medium,
        lead.utm_campaign,
        lead.utm_content,
        lead.utm_term,
        lead.fbclid,
        lead.gclid,
        emailSent ? 1 : 0,
        emailError,
      ],
    });
  } catch (err) {
    console.warn('[ebook-lead] Failed to persist lead in DB:', err);
  }
}

export default defineEventHandler(async (event) => {
  const clientIp = getRequestIP(event, { xForwardedFor: true }) || 'unknown-ip';
  if (!checkRateLimit(clientIp)) {
    throw createError({
      statusCode: 429,
      statusMessage: 'Terlalu banyak permintaan. Silakan coba lagi dalam beberapa menit.',
    });
  }

  const rawBody = (await readBody(event)) as Record<string, unknown> | null;
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {};

  // Silent honeypot exit
  if (cleanStr(body.website, 200)) {
    return { success: true, message: 'OK' };
  }

  const lead = validateAndNormalizeLead(body);

  const smtpHost = process.env.SMTP_HOST || 'mail.maxy.academy';
  const smtpPort = Number(process.env.SMTP_PORT || 465);
  const smtpSecure =
    process.env.SMTP_SECURE !== undefined
      ? process.env.SMTP_SECURE === 'true'
      : smtpPort === 465;
  const smtpUser = process.env.SMTP_USER || 'info@maxy.academy';
  const smtpPass = process.env.SMTP_PASS || '';
  const noAuth =
    process.env.SMTP_NO_AUTH === 'true' && (smtpHost === '127.0.0.1' || smtpHost === 'localhost');

  if (!smtpPass && !noAuth) {
    throw createError({
      statusCode: 500,
      statusMessage: 'Email service is not configured (SMTP_PASS missing).',
    });
  }

  const smtpFrom = process.env.SMTP_FROM || `MAXY AI <${smtpUser}>`;
  const notifyTo = process.env.LEAD_NOTIFY_EMAIL || smtpUser;
  const portraitUrl = process.env.EBOOK_DOWNLOAD_URL || DEFAULT_PORTRAIT_URL;
  const landscapeUrl = process.env.EBOOK_LANDSCAPE_DOWNLOAD_URL || DEFAULT_LANDSCAPE_URL;
  const leadId = crypto.randomUUID();
  const createdAtWib = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpSecure,
    ...(noAuth ? {} : { auth: { user: smtpUser, pass: smtpPass } }),
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
  });

  const [portraitBuf, landscapeBuf] = await Promise.all([
    loadPdfBuffer(PORTRAIT_ASSET_KEY, portraitUrl),
    loadPdfBuffer(LANDSCAPE_ASSET_KEY, landscapeUrl),
  ]);

  const attachments: Array<{ filename: string; content: Buffer; contentType: string }> = [];
  if (portraitBuf) {
    attachments.push({
      filename: PORTRAIT_FILENAME,
      content: portraitBuf,
      contentType: 'application/pdf',
    });
  }
  if (landscapeBuf) {
    attachments.push({
      filename: LANDSCAPE_FILENAME,
      content: landscapeBuf,
      contentType: 'application/pdf',
    });
  }
  if (attachments.length < 2) {
    console.warn(`[ebook-lead] Only ${attachments.length}/2 PDF attachment(s) loaded; sending download links.`);
  }

  let emailSent = false;
  let emailError: string | null = null;

  try {
    await transporter.sendMail({
      from: smtpFrom,
      to: lead.email,
      replyTo: smtpUser,
      subject: 'Panduan Gratis: Klaim Pending = Cashflow Sekarat — MAXY AI',
      text: [
        `Halo ${lead.nama} (${lead.perusahaan}),`,
        '',
        'Terima kasih telah mengunduh panduan "Klaim Pending = Cashflow Sekarat" dari MAXY AI.',
        attachments.length === 2
          ? 'Kedua versi PDF lengkap (37 halaman — Vertikal/HP & Horizontal/Laptop) sudah terlampir pada email ini, atau dapat Anda unduh di:'
          : 'Silakan unduh kedua versi PDF lengkap (37 halaman) melalui link berikut:',
        `- Versi Vertikal (HP): ${portraitUrl}`,
        `- Versi Horizontal (Laptop): ${landscapeUrl}`,
        '',
        `Ingin membahas proses klaim di ${lead.perusahaan}? Balas email ini atau hubungi WhatsApp kami: ${WHATSAPP_URL}`,
        '',
        'Salam,',
        'Tim MAXY AI',
      ].join('\n'),
      html: buildCustomerHtml(lead, portraitUrl, landscapeUrl, attachments.length),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    emailSent = true;
  } catch (err: unknown) {
    emailError = err instanceof Error ? err.message : String(err);
    console.error('[ebook-lead] Customer SMTP delivery failed:', err);
  }

  // Persist lead row regardless so leads are captured even on SMTP outage
  await saveLeadRecord(leadId, lead, emailSent, emailError);

  if (!emailSent) {
    throw createError({
      statusCode: 502,
      statusMessage: 'Gagal mengirim email panduan. Silakan coba lagi atau hubungi kami via WhatsApp.',
    });
  }

  // Internal team notification (best effort)
  try {
    await transporter.sendMail({
      from: smtpFrom,
      to: notifyTo,
      replyTo: lead.email,
      subject: `[Ebook Lead] ${lead.perusahaan} — ${lead.nama}`,
      text: [
        `Lead ID: ${leadId}`,
        `Waktu: ${createdAtWib}`,
        `Nama: ${lead.nama}`,
        `RS/Klinik: ${lead.perusahaan}`,
        `WhatsApp: ${lead.wa}`,
        `Email: ${lead.email}`,
        `Halaman: ${lead.halaman}`,
        `URL: ${lead.url}`,
      ].join('\n'),
      html: buildInternalHtml(lead, leadId, createdAtWib),
    });
  } catch (err) {
    console.warn('[ebook-lead] Internal notification email failed:', err);
  }

  // Optional clean Google Apps Script webhook (no legacy dummy email script)
  const webhookUrl = process.env.EBOOK_SHEET_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    try {
      const params = new URLSearchParams();
      params.append('nama', lead.nama);
      params.append('wa', lead.wa);
      params.append('email', lead.email);
      params.append('perusahaan', lead.perusahaan);
      params.append('halaman', lead.halaman);
      if (lead.url) params.append('url', lead.url);
      if (lead.referrer) params.append('referrer', lead.referrer);
      if (lead.utm_source) params.append('utm_source', lead.utm_source);
      if (lead.utm_medium) params.append('utm_medium', lead.utm_medium);
      if (lead.utm_campaign) params.append('utm_campaign', lead.utm_campaign);
      if (lead.utm_content) params.append('utm_content', lead.utm_content);
      if (lead.utm_term) params.append('utm_term', lead.utm_term);
      if (lead.fbclid) params.append('fbclid', lead.fbclid);
      if (lead.gclid) params.append('gclid', lead.gclid);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      await fetch(webhookUrl, { method: 'POST', body: params, signal: controller.signal });
      clearTimeout(timer);
    } catch (err) {
      console.warn('[ebook-lead] Optional sheet webhook failed:', err);
    }
  }

  return {
    success: true,
    message: 'Panduan berhasil dikirim ke email Anda.',
  };
});
