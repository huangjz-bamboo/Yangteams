import { createHash } from 'node:crypto';
import { getDeployStore, getStore } from '@netlify/blobs';
import { fail } from './http.mjs';

export const PHOTO_EXTS = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif']
]);

export const FILE_EXTS = new Set([
  '.pdf', '.txt', '.md', '.csv', '.json', '.doc', '.docx', '.xls', '.xlsx',
  '.ppt', '.pptx', '.zip', '.7z', '.rar', '.py', '.r', '.ipynb', '.tex', '.bib', '.mp3', '.mp4', '.wav'
]);

const MIME_BY_EXT = new Map([
  ...PHOTO_EXTS,
  ['.pdf', 'application/pdf'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.json', 'application/json'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.zip', 'application/zip']
]);

export function guessMime(filename) {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot).toLowerCase() : '';
  return MIME_BY_EXT.get(ext) || 'application/octet-stream';
}

export function extOf(filename) {
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.slice(dot).toLowerCase() : '';
}

export function cleanFileName(rawName = '') {
  const base = String(rawName).split(/[\\/]/).pop() || '';
  let clean = base.replace(/[\x00-\x1f/\\]+/g, '_').trim() || 'unnamed';
  if (clean.length > 120) {
    const ext = extOf(clean);
    const stem = ext ? clean.slice(0, -ext.length) : clean;
    clean = stem.slice(0, 120 - ext.length) + ext;
  }
  return clean;
}

export function inspectImage(buf) {
  if (buf.length >= 24 &&
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a &&
      buf.subarray(12, 16).toString('ascii') === 'IHDR') {
    return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return { mime: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
  }
  if (buf.length >= 30 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    if (buf.subarray(12, 16).toString('ascii') === 'VP8X') {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { mime: 'image/webp', width: w, height: h };
    }
    return { mime: 'image/webp', width: 0, height: 0 };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let i = 2;
    const sof = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (sof.has(marker)) {
        return { mime: 'image/jpeg', height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      if (marker === 0xd8 || marker === 0xd9) {
        i += 2;
      } else {
        const segLen = buf.readUInt16BE(i + 2);
        if (segLen < 2) break;
        i += 2 + segLen;
      }
    }
    return { mime: 'image/jpeg', width: 0, height: 0 };
  }
  return null;
}

export function uploadStore(context) {
  const deployCtx = context?.deploy?.context;
  const isProd = !deployCtx || deployCtx === 'production';
  return isProd ? getStore('yangteams-uploads') : getDeployStore('yangteams-uploads');
}

export async function saveBlobBuffer(context, buf, ext, mime) {
  const normalizedExt = ext === '.jpeg' ? '.jpg' : ext;
  const storageKey = createHash('sha256').update(buf).digest('hex').slice(0, 32) + normalizedExt;
  const store = uploadStore(context);
  const existing = await store.getMetadata(storageKey).catch(() => null);
  if (!existing) {
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    await store.set(storageKey, ab, { metadata: { mime } });
  }
  return storageKey;
}

export function formatAttachment(a) {
  const extUrl = a.external_url || '';
  return {
    id: Number(a.id),
    space: a.space ? Number(a.space) : null,
    channel: a.channel ? Number(a.channel) : null,
    channel_name: a.channel_name || '',
    post: a.post ? Number(a.post) : null,
    post_title: a.post_title || '',
    user: Number(a.user_id ?? a.user ?? 0),
    user_name: a.user_name || '',
    kind: a.kind,
    name: a.name,
    mime: a.mime,
    size: Number(a.size || 0),
    width: Number(a.width || 0),
    height: Number(a.height || 0),
    created: Number(a.created || 0),
    external: Boolean(extUrl),
    url: extUrl || `/api/files/${a.id}/raw`
  };
}

export async function parseUploadedFiles(form, maxSingleBytes = 4.5 * 1024 * 1024) {
  const incoming = [];
  for (const [, val] of form.entries()) {
    if (val && typeof val === 'object' && typeof val.arrayBuffer === 'function' && val.name) {
      incoming.push(val);
    }
  }
  if (!incoming.length || incoming.length > 10) {
    fail(400, '单次请选择 1–10 个文件。');
  }
  const out = [];
  for (const file of incoming) {
    if (!file.size || file.size > maxSingleBytes) {
      fail(413, '公网单次直传文件需在 4.5 MB 以内。');
    }
    const buf = Buffer.from(await file.arrayBuffer());
    out.push({ name: cleanFileName(file.name), buf });
  }
  return out;
}
