/**
 * Export a consistent, read-only PostgreSQL snapshot and encrypt it with AES-256-GCM
 * for safe cold-storage archival in a private GitHub repository.
 */
import { createCipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { getDatabase } from '@netlify/database';

const dbUrl = process.env.NETLIFY_DB_URL;
const passphrase = process.env.BACKUP_PASSPHRASE;
const outFile = process.argv[2];

if (!dbUrl || !passphrase || passphrase.length < 12 || !outFile) {
  console.error('Usage: NETLIFY_DB_URL=... BACKUP_PASSPHRASE=(>=12 chars) node scripts/export_pg_backup.mjs <out.json.gz.enc>');
  process.exit(1);
}

const TABLES = [
  'users', 'spaces', 'members', 'hidden_spaces', 'channels', 'posts', 'replies', 'likes',
  'reactions', 'attachments', 'wiki_pages', 'polls', 'poll_options', 'poll_votes',
  'tasks', 'events', 'event_rsvps', 'notifications', 'rooms', 'participants', 'messages', 'import_records'
];
const { pool } = getDatabase({ connectionString: dbUrl });
const client = await pool.connect();

try {
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const snapshot = {
    exportedAt: new Date().toISOString(),
    version: 1,
    counts: {},
    tables: {}
  };
  for (const table of TABLES) {
    const res = await client.query(`SELECT * FROM ${table}`);
    snapshot.tables[table] = res.rows;
    snapshot.counts[table] = res.rowCount;
  }
  await client.query('COMMIT');

  const compressed = gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'), { level: 9 });
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();

  // Binary envelope: magic "YTBK1" (5B) + salt (16B) + iv (12B) + tag (16B) + ciphertext
  const payload = Buffer.concat([Buffer.from('YTBK1', 'ascii'), salt, iv, tag, encrypted]);
  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, payload);

  const sha256 = createHash('sha256').update(payload).digest('hex');
  await writeFile(outFile + '.meta.json', JSON.stringify({
    exportedAt: snapshot.exportedAt,
    bytes: payload.byteLength,
    sha256,
    counts: snapshot.counts
  }, null, 2) + '\n', 'utf8');

  console.log(`Encrypted backup written: ${outFile} (${payload.byteLength} bytes, sha256=${sha256.slice(0, 12)}...)`);
} finally {
  client.release();
  await pool.end();
}
