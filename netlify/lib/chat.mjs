import { fail, field, readMultipart } from './http.mjs';
import {
  FILE_EXTS, PHOTO_EXTS, extOf, formatAttachment, guessMime,
  inspectImage, parseUploadedFiles, saveBlobBuffer
} from './blobs.mjs';
import { notifyMentions } from './community.mjs';

export async function enrichMessages(ctx, items) {
  if (!items.length) return items;
  const attIds = items.map(m => m.attachment).filter(Boolean);
  const replyIds = items.map(m => m.reply_to).filter(Boolean);
  const [attRows, repRows] = await Promise.all([
    attIds.length
      ? ctx.rows(
          'SELECT a.*, u.name AS user_name FROM attachments a JOIN users u ON u.id = a.user_id WHERE a.id = ANY($1::int[])',
          [attIds]
        )
      : Promise.resolve([]),
    replyIds.length
      ? ctx.rows(
          'SELECT m.id, SUBSTR(m.body, 1, 80) AS body, u.name FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ANY($1::int[])',
          [replyIds]
        )
      : Promise.resolve([])
  ]);
  const attById = new Map(attRows.map(a => [a.id, formatAttachment(a)]));
  const repById = new Map(repRows.map(r => [r.id, r]));
  for (const m of items) {
    m.created = Number(m.created);
    m.attachment_item = attById.get(m.attachment) || null;
    m.quote = repById.get(m.reply_to) || null;
  }
  return items;
}

export async function createRoom(ctx) {
  const { handles } = ctx.body;
  if (!Array.isArray(handles) || handles.length < 1 || handles.length > 30 || handles.some(h => typeof h !== 'string' || h.length > 32)) {
    fail(400, '请选择 1–30 位聊天成员。');
  }
  const requested = [...new Set(handles.map(h => h.trim().toLowerCase()))];
  const members = await ctx.rows('SELECT id FROM users WHERE handle = ANY($1::text[]) AND password IS NOT NULL', [requested]);
  if (members.length !== requested.length) fail(404, '有账号不存在或属于示例成员。');
  const ids = [...new Set([ctx.uid, ...members.map(u => u.id)])].sort((a, b) => a - b);
  if (ids.length < 2) fail(400, '请选择其他成员。');
  const pair = ids.length === 2 ? ids.join(',') : null;
  const name = field(ctx.body, 'name', 60, pair !== null);
  const room = await ctx.one(
    `INSERT INTO rooms(name, pair) VALUES($1, $2)
     ON CONFLICT(pair) DO UPDATE SET pair = EXCLUDED.pair RETURNING id`,
    [name, pair]
  );
  await ctx.rows('INSERT INTO participants(room, user_id) SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING', [room.id, ids]);
  return room;
}

export async function chatList(ctx, id, before = 0) {
  const [rawItems, members] = await Promise.all([
    ctx.rows(
      `SELECT m.id, m.room, m.user_id AS "user", m.body, m.created, m.reply_to, m.attachment,
         u.name, u.avatar, u.presence
       FROM messages m JOIN users u ON u.id = m.user_id
       WHERE m.room = $1 AND ($2::int = 0 OR m.id < $2)
       ORDER BY m.id DESC LIMIT 51`,
      [id, before]
    ),
    ctx.rows(
      `SELECT u.id, u.name, u.handle, u.avatar, u.presence, u.bio
       FROM participants p JOIN users u ON u.id = p.user_id WHERE p.room = $1 ORDER BY u.id`,
      [id]
    )
  ]);
  const ordered = rawItems.slice(0, 50).reverse();
  await enrichMessages(ctx, ordered);
  return { items: ordered, more: rawItems.length > 50, members };
}

export async function messages(ctx, id) {
  if (!await ctx.one('SELECT 1 FROM participants WHERE room = $1 AND user_id = $2', [id, ctx.uid])) {
    fail(404, '找不到此聊天。');
  }
  if (ctx.write) {
    const text = field(ctx.body, 'body', 6000);
    const replyToRaw = Number(ctx.body.reply_to || 0);
    let replyTo = Number.isInteger(replyToRaw) && replyToRaw > 0 ? replyToRaw : null;
    let quoteObj = null;
    if (replyTo) {
      const q = await ctx.one(
        'SELECT m.id, SUBSTR(m.body, 1, 80) AS body, u.name FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = $1 AND m.room = $2',
        [replyTo, id]
      );
      if (q) quoteObj = q;
      else replyTo = null;
    }
    const row = await ctx.one(
      'INSERT INTO messages(room, user_id, body, created, reply_to) VALUES($1, $2, $3, $4, $5) RETURNING id',
      [id, ctx.uid, text, ctx.now, replyTo]
    );
    await notifyMentions(ctx, text, ctx.uid, ctx.user.name, null, null, null, id);
    return {
      id: row.id,
      item: {
        id: row.id, room: id, user: ctx.uid, body: text, created: ctx.now,
        name: ctx.user.name, avatar: ctx.user.avatar || '', presence: ctx.user.presence || 'online',
        reply_to: replyTo, quote: quoteObj, attachment: null, attachment_item: null
      }
    };
  }
  return chatList(ctx, id, ctx.before);
}

export async function pinRoom(ctx, id) {
  const pt = await ctx.one('SELECT pinned FROM participants WHERE room = $1 AND user_id = $2', [id, ctx.uid]);
  if (!pt) fail(404, '找不到此聊天。');
  const nxt = pt.pinned ? 0 : 1;
  await ctx.rows('UPDATE participants SET pinned = $1 WHERE room = $2 AND user_id = $3', [nxt, id, ctx.uid]);
  return { ok: true, pinned: Boolean(nxt) };
}

export async function uploadRoomFiles(ctx, id) {
  if (!await ctx.one('SELECT 1 FROM participants WHERE room = $1 AND user_id = $2', [id, ctx.uid])) {
    fail(404, '找不到此聊天。');
  }
  const form = await readMultipart(ctx.request);
  const files = await parseUploadedFiles(form);
  const items = [];
  for (const { name, buf } of files) {
    const ext = extOf(name);
    let mime, width = 0, height = 0, kind;
    if (PHOTO_EXTS.has(ext)) {
      const info = inspectImage(buf);
      if (!info) fail(400, '图片文件已损坏或格式无效。');
      ({ mime, width, height } = info);
      kind = 'photo';
    } else if (FILE_EXTS.has(ext)) {
      mime = guessMime(name);
      kind = 'file';
    } else {
      fail(400, '不支持此文件格式。');
    }
    const skey = await saveBlobBuffer(ctx.context, buf, ext, mime);
    const att = await ctx.one(
      `INSERT INTO attachments(room, user_id, kind, name, mime, size, storage_key, width, height, created)
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [id, ctx.uid, kind, name, mime, buf.length, skey, width, height, ctx.now]
    );
    const msg = await ctx.one(
      'INSERT INTO messages(room, user_id, body, created, attachment) VALUES($1, $2, $3, $4, $5) RETURNING id',
      [id, ctx.uid, name, ctx.now, att.id]
    );
    items.push({ id: msg.id, attachment_id: att.id, name, kind, url: `/api/files/${att.id}/raw` });
  }
  return { items };
}
