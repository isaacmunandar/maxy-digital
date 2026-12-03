import { getDb, initLeadsDb } from '~~/server/utils/db';
import { getSessionFromEvent } from '~~/server/utils/auth';

const CSV_COLUMNS = [
  'id',
  'nama',
  'wa',
  'email',
  'perusahaan',
  'halaman',
  'url',
  'referrer',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'fbclid',
  'gclid',
  'email_sent',
  'email_error',
  'created_at',
] as const;

function escapeCsvField(val: unknown): string {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export default defineEventHandler(async (event) => {
  const session = getSessionFromEvent(event);
  if (!session) {
    throw createError({
      statusCode: 401,
      statusMessage: 'Unauthorized. Please login to access admin features.',
    });
  }

  try {
    await initLeadsDb();
    const db = getDb();

    const result = await db.execute(
      `SELECT id, nama, wa, email, perusahaan, halaman, url, referrer,
              utm_source, utm_medium, utm_campaign, utm_content, utm_term, fbclid, gclid,
              email_sent, email_error, created_at
       FROM ebook_leads
       ORDER BY created_at DESC`
    );

    const query = getQuery(event);
    if (query.format === 'csv') {
      const header = CSV_COLUMNS.join(',');
      const lines = result.rows.map((row) =>
        CSV_COLUMNS.map((col) => escapeCsvField((row as Record<string, unknown>)[col])).join(',')
      );
      setHeader(event, 'Content-Type', 'text/csv; charset=utf-8');
      setHeader(event, 'Content-Disposition', 'attachment; filename="ebook-leads.csv"');
      return `${[header, ...lines].join('\r\n')}\r\n`;
    }

    return {
      success: true,
      data: result.rows,
    };
  } catch (error: unknown) {
    console.error('Error fetching ebook leads:', error);
    const msg = error instanceof Error ? error.message : 'Failed to fetch ebook leads';
    throw createError({
      statusCode: 500,
      statusMessage: msg,
    });
  }
});
