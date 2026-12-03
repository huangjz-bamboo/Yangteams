/**
 * Decrypt an AES-256-GCM PostgreSQL archive produced by scripts/export_pg_backup.mjs.
 */
import { createDecipheriv, scryptSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const passphrase = process.env.BACKUP_PASSPHRASE;
const [inFile, outFile] = process.argv.slice(2);

if (!passphrase || !inFile || !outFile) {
  console.error('Usage: BACKUP_PASSPHRASE=... node scripts/decrypt_pg_backup.mjs <in.json.gz.enc> <out.json>');
  process.exit(1);
}

const raw = await readFile(inFile);
if (raw.subarray(0, 5).toString('ascii') !== 'YTBK1') {
  throw new Error('Invalid backup file header.');
}
const salt = raw.subarray(5, 21);
const iv = raw.subarray(21, 33);
const tag = raw.subarray(33, 49);
const ciphertext = raw.subarray(49);

const key = scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const decipher = createDecipheriv('aes-256-gcm', key, iv);
decipher.setAuthTag(tag);
const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
const jsonBytes = gunzipSync(compressed);

await writeFile(outFile, jsonBytes);
console.log(`Decrypted snapshot written to ${outFile} (${jsonBytes.byteLength} bytes)`);
