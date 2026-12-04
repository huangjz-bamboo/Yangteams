import { randomBytes } from 'node:crypto';
import { fail, field, readMultipart } from './http.mjs';
import { hashPassword, verifyPassword } from './auth.mjs';
import {
  FILE_EXTS, PHOTO_EXTS, extOf, formatAttachment, guessMime,
  inspectImage, parseUploadedFiles, saveBlobBuffer, uploadStore
} from './blobs.mjs';
import {
  buildLinkCard, pollsForPosts, pushNotification,
  requireChannelRole, requireSpaceRole
} from './community.mjs';

const PRESET_COVER_URLS = new Set(
  ['blossom', 'scholar', 'aurora', 'campus', 'sunset', 'minimal'].map(s => `/static/covers/${s}.svg`)
);

const EXT_BY_MIME = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif']
]);

function intParam(url, key) {
  const v = Number(url.searchParams.get(key));
  return Number.isSafeInteger(v) && v > 0 ? Math.min(v, 2147483647) : 0;
}

export async function discoverSpaces(ctx) {
  const items = await ctx.rows(
    `SELECT s.id, s.name, s.description, s.icon, s.public, s.owner,
       EXISTS(SELECT 1 FROM members WHERE space = s.id AND user_id = $1) AS joined,
       EXISTS(SELECT 1 FROM hidden_spaces WHERE space = s.id AND user_id = $1) AS hidden,
       (SELECT count(*)::int FROM members WHERE space = s.id) AS member_count
     FROM spaces s WHERE s.public = 1 ORDER BY s.id ASC`,
    [ctx.uid]
  );
  return { items };
}

export async function updateSpaceSettings(ctx, sid) {
  const { sp, role } = await requireSpaceRole(ctx, sid, 'admin');
  if (ctx.body.reset_invite) {
    await requireSpaceRole(ctx, sid, 'owner');
    const code = randomBytes(12).toString('base64url');
    await ctx.rows('UPDATE spaces SET invite = $1 WHERE id = $2', [code, sid]);
    return { ok: true, invite: code };
  }
  const name = field(ctx.body, 'name', 45);
  const desc = field(ctx.body, 'description', 240, true);
  const iconVal = Object.prototype.hasOwnProperty.call(ctx.body, 'icon') ? field(ctx.body, 'icon', 120, true) : (sp.icon || '');
  const pubVal = (Object.prototype.hasOwnProperty.call(ctx.body, 'public') && role === 'owner') ? (ctx.body.public ? 1 : 0) : sp.public;
  const inv = sp.invite || randomBytes(12).toString('base64url');
  await ctx.rows(
    'UPDATE spaces SET name = $1, description = $2, icon = $3, public = $4, invite = $5 WHERE id = $6',
    [name, desc, iconVal, pubVal, inv, sid]
  );
  return { ok: true, name, description: desc, icon: iconVal, public: pubVal };
}

export async function uploadSpaceIcon(ctx, sid) {
  await requireSpaceRole(ctx, sid, 'admin');
  const form = await readMultipart(ctx.request);
  const files = await parseUploadedFiles(form);
  const { buf } = files[0];
  const info = inspectImage(buf);
  if (!info) fail(400, '仅支持 PNG、JPG、WebP 或 GIF 图片。');
  const ext = EXT_BY_MIME.get(info.mime) || '.png';
  const skey = await saveBlobBuffer(ctx.context, buf, ext, info.mime);
  let att = await ctx.one("SELECT id FROM attachments WHERE space = $1 AND kind = 'icon' AND storage_key = $2", [sid, skey]);
  if (!att) {
    att = await ctx.one(
      `INSERT INTO attachments(space, user_id, kind, name, mime, size, storage_key, width, height, created)
       VALUES($1, $2, 'icon', $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [sid, ctx.uid, 'space-icon' + ext, info.mime, buf.length, skey, info.width, info.height, ctx.now]
    );
  }
  const url = `/api/files/${att.id}/raw`;
  await ctx.rows('UPDATE spaces SET icon = $1 WHERE id = $2', [url, sid]);
  return { ok: true, icon: url };
}

async function nextVisibleSpaceId(ctx) {
  const r = await ctx.one(
    `SELECT s.id FROM spaces s
     WHERE (s.public = 1 AND NOT EXISTS(SELECT 1 FROM hidden_spaces hs WHERE hs.user_id = $1 AND hs.space = s.id))
        OR EXISTS(SELECT 1 FROM members m WHERE m.space = s.id AND m.user_id = $1)
     ORDER BY s.id LIMIT 1`,
    [ctx.uid]
  );
  return r?.id || 0;
}

export async function leaveSpace(ctx, sid) {
  const sp = await ctx.one('SELECT * FROM spaces WHERE id = $1', [sid]);
  if (!sp) fail(404, '找不到这个社区。');
  if (sp.owner === ctx.uid) fail(400, '你是该社区的创建者，如需移除请使用「删除社区」。');
  const joined = await ctx.one('SELECT 1 FROM members WHERE space = $1 AND user_id = $2', [sid, ctx.uid]);
  if (!sp.public && !joined) fail(404, '找不到这个社区。');
  await ctx.rows('DELETE FROM members WHERE space = $1 AND user_id = $2', [sid, ctx.uid]);
  if (sp.public) {
    await ctx.rows('INSERT INTO hidden_spaces(user_id, space) VALUES($1, $2) ON CONFLICT DO NOTHING', [ctx.uid, sid]);
  }
  return { ok: true, left_sid: sid, next_sid: await nextVisibleSpaceId(ctx) };
}

export async function deleteSpace(ctx, sid) {
  await requireSpaceRole(ctx, sid, 'owner');
  const chRows = await ctx.rows('SELECT id FROM channels WHERE space = $1', [sid]);
  const cids = chRows.map(r => r.id);
  const pRows = cids.length ? await ctx.rows('SELECT id FROM posts WHERE channel = ANY($1::int[])', [cids]) : [];
  const pids = pRows.map(r => r.id);
  if (pids.length) {
    const rRows = await ctx.rows('SELECT id FROM replies WHERE post = ANY($1::int[])', [pids]);
    const rids = rRows.map(r => r.id);
    if (rids.length) {
      await ctx.rows("DELETE FROM import_records WHERE target_type = 'reply' AND target_id = ANY($1::int[])", [rids]);
    }
    await ctx.rows("DELETE FROM import_records WHERE target_type IN ('post', 'post_media') AND target_id = ANY($1::int[])", [pids]);
    for (const pid of pids) {
      await deletePostCascade(ctx, pid);
    }
  }
  if (cids.length) {
    await ctx.rows('DELETE FROM wiki_pages WHERE channel = ANY($1::int[])', [cids]);
  }
  const evRows = await ctx.rows('SELECT id FROM events WHERE space = $1', [sid]);
  if (evRows.length) {
    await ctx.rows('DELETE FROM event_rsvps WHERE event = ANY($1::int[])', [evRows.map(r => r.id)]);
  }
  const mtRows = await ctx.rows('SELECT id FROM meetings WHERE space = $1', [sid]);
  if (mtRows.length) {
    const mids = mtRows.map(r => r.id);
    await ctx.rows('DELETE FROM meeting_peers WHERE meeting = ANY($1::int[])', [mids]);
    await ctx.rows('DELETE FROM meeting_signals WHERE meeting = ANY($1::int[])', [mids]);
    await ctx.rows('DELETE FROM meeting_messages WHERE meeting = ANY($1::int[])', [mids]);
  }
  await ctx.rows('DELETE FROM meetings WHERE space = $1', [sid]);
  await ctx.rows('DELETE FROM events WHERE space = $1', [sid]);
  await ctx.rows('DELETE FROM tasks WHERE space = $1', [sid]);
  await ctx.rows('DELETE FROM notifications WHERE space = $1', [sid]);
  await ctx.rows('DELETE FROM attachments WHERE space = $1', [sid]);
  await ctx.rows('DELETE FROM channels WHERE space = $1', [sid]);
  await ctx.rows('DELETE FROM hidden_spaces WHERE space = $1', [sid]);
  await ctx.rows('DELETE FROM members WHERE space = $1', [sid]);
  await ctx.rows('DELETE FROM spaces WHERE id = $1', [sid]);
  return { ok: true, deleted_sid: sid, next_sid: await nextVisibleSpaceId(ctx) };
}

export async function manageSpaceMember(ctx, sid, targetUid) {
  const { sp, role: myRole } = await requireSpaceRole(ctx, sid, 'admin');
  if (targetUid === sp.owner) fail(400, '不能修改社区创建者。');
  if (ctx.body.remove) {
    if (myRole !== 'owner') {
      const tr = await ctx.one('SELECT role FROM members WHERE space = $1 AND user_id = $2', [sid, targetUid]);
      if (tr?.role === 'admin') fail(403, '只有创建者可以移除管理员。');
    }
    await ctx.rows('DELETE FROM members WHERE space = $1 AND user_id = $2', [sid, targetUid]);
    return { ok: true };
  }
  await requireSpaceRole(ctx, sid, 'owner');
  const nextRole = ctx.body.role;
  if (!['admin', 'member'].includes(nextRole)) fail(400, '角色无效。');
  await ctx.rows('UPDATE members SET role = $1 WHERE space = $2 AND user_id = $3', [nextRole, sid, targetUid]);
  return { ok: true, role: nextRole };
}

async function deletePostCascade(ctx, pid) {
  const poll = await ctx.one('SELECT id FROM polls WHERE post = $1', [pid]);
  if (poll) {
    await ctx.rows('DELETE FROM poll_votes WHERE poll = $1', [poll.id]);
    await ctx.rows('DELETE FROM poll_options WHERE poll = $1', [poll.id]);
    await ctx.rows('DELETE FROM polls WHERE id = $1', [poll.id]);
  }
  await ctx.rows('UPDATE attachments SET post = NULL, reply = NULL WHERE post = $1', [pid]);
  await ctx.rows('DELETE FROM likes WHERE post = $1', [pid]);
  await ctx.rows('DELETE FROM reactions WHERE post = $1', [pid]);
  await ctx.rows('DELETE FROM replies WHERE post = $1', [pid]);
  await ctx.rows('DELETE FROM notifications WHERE post = $1', [pid]);
  await ctx.rows('DELETE FROM posts WHERE id = $1', [pid]);
}

export async function manageChannel(ctx, cid) {
  const { ch } = await requireChannelRole(ctx, cid, 'admin');
  const action = ctx.body.action;
  if (action === 'rename') {
    const name = field(ctx.body, 'name', 40);
    const icon = field(ctx.body, 'icon', 120, true);
    try {
      await ctx.rows('UPDATE channels SET name = $1, icon = $2 WHERE id = $3', [name, icon, cid]);
    } catch {
      fail(409, '频道名称已存在。');
    }
    return { ok: true, name, icon };
  }
  if (action === 'delete') {
    const total = await ctx.one('SELECT count(*)::int AS c FROM channels WHERE space = $1', [ch.space]);
    if (total.c <= 1) fail(400, '社区至少需保留一个频道。');
    await ctx.rows('UPDATE attachments SET post = NULL, reply = NULL, channel = NULL WHERE channel = $1', [cid]);
    const pRows = await ctx.rows('SELECT id FROM posts WHERE channel = $1', [cid]);
    for (const p of pRows) await deletePostCascade(ctx, p.id);
    await ctx.rows('DELETE FROM wiki_pages WHERE channel = $1', [cid]);
    await ctx.rows('DELETE FROM tasks WHERE channel = $1', [cid]);
    await ctx.rows('DELETE FROM events WHERE channel = $1', [cid]);
    await ctx.rows('DELETE FROM channels WHERE id = $1', [cid]);
    const first = await ctx.one('SELECT id FROM channels WHERE space = $1 ORDER BY id LIMIT 1', [ch.space]);
    return { ok: true, fallback_cid: first.id };
  }
  fail(400, '操作无效。');
}

export async function setChannelCover(ctx, cid) {
  const { ch } = await requireChannelRole(ctx, cid, 'admin');
  const cover = field(ctx.body, 'cover', 180, true);
  const applySpace = Boolean(ctx.body.apply_space);
  if (cover && !PRESET_COVER_URLS.has(cover)) {
    const m = /^\/api\/files\/(\d+)\/raw$/.exec(cover);
    if (!m || !await ctx.one("SELECT 1 FROM attachments WHERE id = $1 AND space = $2 AND kind IN ('cover','photo')", [Number(m[1]), ch.space])) {
      fail(400, '所选封面图片无效。');
    }
  }
  await ctx.rows('UPDATE channels SET cover = $1 WHERE id = $2', [cover, cid]);
  let spaceCover = (await ctx.one('SELECT cover FROM spaces WHERE id = $1', [ch.space]))?.cover || '';
  if (applySpace && cover) {
    await ctx.rows('UPDATE spaces SET cover = $1 WHERE id = $2', [cover, ch.space]);
    spaceCover = cover;
  }
  return { ok: true, cover, space_cover: spaceCover };
}

export async function uploadChannelCover(ctx, cid) {
  const { ch } = await requireChannelRole(ctx, cid, 'admin');
  const form = await readMultipart(ctx.request);
  const files = await parseUploadedFiles(form);
  const { name, buf } = files[0];
  const info = inspectImage(buf);
  if (!info) fail(400, '仅支持 PNG、JPG、WebP 或 GIF 图片。');
  const ext = EXT_BY_MIME.get(info.mime) || '.png';
  const skey = await saveBlobBuffer(ctx.context, buf, ext, info.mime);
  let att = await ctx.one("SELECT id FROM attachments WHERE space = $1 AND kind = 'cover' AND storage_key = $2", [ch.space, skey]);
  if (!att) {
    att = await ctx.one(
      `INSERT INTO attachments(space, channel, user_id, kind, name, mime, size, storage_key, width, height, created)
       VALUES($1, $2, $3, 'cover', $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [ch.space, cid, ctx.uid, name, info.mime, buf.length, skey, info.width, info.height, ctx.now]
    );
  }
  const url = `/api/files/${att.id}/raw`;
  const applySpace = form.get('apply_space') === '1';
  await ctx.rows('UPDATE channels SET cover = $1 WHERE id = $2', [url, cid]);
  let spaceCover = (await ctx.one('SELECT cover FROM spaces WHERE id = $1', [ch.space]))?.cover || '';
  if (applySpace) {
    await ctx.rows('UPDATE spaces SET cover = $1 WHERE id = $2', [url, ch.space]);
    spaceCover = url;
  }
  return { ok: true, cover: url, space_cover: spaceCover };
}

export async function uploadChannelFiles(ctx, cid) {
  const { ch } = await requireChannelRole(ctx, cid, 'member');
  const form = await readMultipart(ctx.request);
  const files = await parseUploadedFiles(form);
  const created = [];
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
    const row = await ctx.one(
      `INSERT INTO attachments(space, channel, user_id, kind, name, mime, size, storage_key, width, height, created)
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [ch.space, cid, ctx.uid, kind, name, mime, buf.length, skey, width, height, ctx.now]
    );
    created.push(formatAttachment({
      id: row.id, space: ch.space, channel: cid, channel_name: ch.name,
      post: null, post_title: '', user_id: ctx.uid, user_name: ctx.user.name,
      kind, name, mime, size: buf.length, width, height, created: ctx.now
    }));
  }
  return { items: created };
}

export async function spaceMedia(ctx, sid) {
  await requireSpaceRole(ctx, sid);
  let kind = ctx.url.searchParams.get('kind') || 'all';
  if (!['file', 'photo', 'all'].includes(kind)) kind = 'all';
  const cid = intParam(ctx.url, 'channel');
  const asc = ctx.url.searchParams.get('order') === 'asc';
  const orderSql = asc ? 'a.created ASC, a.id ASC' : 'a.created DESC, a.id DESC';
  const params = [sid];
  const clauses = ["a.space = $1", "a.kind IN ('file', 'photo')"];
  if (kind !== 'all') {
    params.push(kind);
    clauses.push(`a.kind = $${params.length}`);
  }
  if (cid) {
    params.push(cid);
    clauses.push(`a.channel = $${params.length}`);
  }
  const items = await ctx.rows(
    `SELECT a.*, u.name AS user_name, c.name AS channel_name, COALESCE(p.title, '') AS post_title
     FROM attachments a
     JOIN users u ON u.id = a.user_id
     LEFT JOIN channels c ON c.id = a.channel
     LEFT JOIN posts p ON p.id = a.post
     WHERE ${clauses.join(' AND ')}
     ORDER BY ${orderSql} LIMIT 400`,
    params
  );
  return { items: items.map(formatAttachment) };
}

export async function serveRawFile(ctx, fid) {
  const att = await ctx.one('SELECT * FROM attachments WHERE id = $1', [fid]);
  if (!att) fail(404, '文件不存在。');
  if (att.kind === 'avatar' || att.kind === 'icon') {
    // Publicly renderable community/avatar icons
  } else if (att.space) {
    await requireSpaceRole(ctx, att.space);
  } else if (att.room) {
    if (!ctx.uid || !await ctx.one('SELECT 1 FROM participants WHERE room = $1 AND user_id = $2', [att.room, ctx.uid])) {
      fail(404, '文件不存在。');
    }
  } else {
    fail(404, '文件不存在。');
  }
  if (att.external_url) {
    return Response.redirect(att.external_url, 302);
  }
  const store = uploadStore(ctx.context);
  const stream = await store.get(att.storage_key, { type: 'stream' });
  if (!stream) fail(404, '文件不存在。');
  const forceDownload = ctx.url.searchParams.get('download') === '1' || !['photo', 'avatar', 'icon', 'cover'].includes(att.kind);
  const headers = {
    'Content-Type': forceDownload ? 'application/octet-stream' : (att.mime || 'application/octet-stream'),
    'Cache-Control': 'private, max-age=86400, immutable',
    'X-Content-Type-Options': 'nosniff'
  };
  if (forceDownload) {
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(att.name || 'download')}`;
  }
  return new Response(stream, { status: 200, headers });
}

export async function serveAvatar(ctx, aid) {
  const att = await ctx.one("SELECT * FROM attachments WHERE id = $1 AND kind = 'avatar'", [aid]);
  if (!att) fail(404, '头像不存在。');
  const store = uploadStore(ctx.context);
  const stream = await store.get(att.storage_key, { type: 'stream' });
  if (!stream) fail(404, '头像不存在。');
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': att.mime || 'image/png',
      'Cache-Control': 'public, max-age=604800, immutable',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

export async function managePost(ctx, pid) {
  const p = await ctx.one('SELECT * FROM posts WHERE id = $1', [pid]);
  if (!p) fail(404, '帖子不存在。');
  const { role } = await requireChannelRole(ctx, p.channel, 'member');
  const action = ctx.body.action;
  if (action === 'pin' || action === 'unpin') {
    if (role !== 'owner' && role !== 'admin') fail(403, '需要社区管理员权限。');
    const pinned = action === 'pin' ? 1 : 0;
    await ctx.rows('UPDATE posts SET pinned = $1 WHERE id = $2', [pinned, pid]);
    return { ok: true, pinned: Boolean(pinned) };
  }
  if (p.user_id !== ctx.uid && role !== 'owner' && role !== 'admin') {
    fail(403, '无权操作此帖子。');
  }
  if (action === 'delete') {
    await deletePostCascade(ctx, pid);
    return { ok: true, deleted: true };
  }
  if (action === 'edit') {
    const title = field(ctx.body, 'title', 120, p.kind === 'post');
    const body = field(ctx.body, 'body', 6000);
    const card = buildLinkCard(body);
    await ctx.rows(
      'UPDATE posts SET title = $1, body = $2, edited = $3, link_card = $4 WHERE id = $5',
      [title, body, ctx.now, card ? JSON.stringify(card) : '', pid]
    );
    return { ok: true, title, body, edited: ctx.now, link_card: card };
  }
  fail(400, '操作无效。');
}

export async function createPollPost(ctx, cid) {
  await requireChannelRole(ctx, cid, 'member');
  const question = field(ctx.body, 'question', 140);
  const body = field(ctx.body, 'body', 2000, true);
  const rawOpts = Array.isArray(ctx.body.options) ? ctx.body.options : [];
  const cleaned = rawOpts.filter(o => typeof o === 'string' && o.trim()).map(o => o.trim().slice(0, 80));
  if (cleaned.length < 2 || cleaned.length > 10) fail(400, '投票选项需为 2 至 10 项。');
  const multi = ctx.body.multi ? 1 : 0;
  const pRow = await ctx.one(
    "INSERT INTO posts(channel, user_id, kind, title, body, created) VALUES($1, $2, 'post', $3, $4, $5) RETURNING id",
    [cid, ctx.uid, '📊 ' + question, body, ctx.now]
  );
  const pollRow = await ctx.one(
    'INSERT INTO polls(post, question, multi, closed) VALUES($1, $2, $3, 0) RETURNING id',
    [pRow.id, question, multi]
  );
  for (let i = 0; i < cleaned.length; i++) {
    await ctx.rows('INSERT INTO poll_options(poll, label, sort_order) VALUES($1, $2, $3)', [pollRow.id, cleaned[i], i]);
  }
  const pollMap = await pollsForPosts(ctx, [pRow.id]);
  return {
    id: pRow.id,
    item: {
      id: pRow.id, channel: cid, user: ctx.uid, kind: 'post',
      title: '📊 ' + question, body, created: ctx.now,
      name: ctx.user.name, avatar: ctx.user.avatar || '', presence: ctx.user.presence || 'online',
      pinned: 0, edited: 0, link_card: null,
      replies: 0, likes: 0, liked: false, attachments: [], reactions: [], recent_replies: [],
      poll: pollMap.get(pRow.id)
    }
  };
}

export async function votePoll(ctx, pollId) {
  const poll = await ctx.one('SELECT pl.*, p.channel FROM polls pl JOIN posts p ON p.id = pl.post WHERE pl.id = $1', [pollId]);
  if (!poll) fail(404, '投票不存在。');
  await requireChannelRole(ctx, poll.channel, 'member');
  if (poll.closed) fail(400, '该投票已截止。');
  const optId = Number(ctx.body.option_id || 0);
  const opt = await ctx.one('SELECT id FROM poll_options WHERE id = $1 AND poll = $2', [optId, pollId]);
  if (!opt) fail(400, '选项不存在。');
  const existing = await ctx.one('SELECT 1 FROM poll_votes WHERE poll = $1 AND option_id = $2 AND user_id = $3', [pollId, optId, ctx.uid]);
  if (existing) {
    await ctx.rows('DELETE FROM poll_votes WHERE poll = $1 AND option_id = $2 AND user_id = $3', [pollId, optId, ctx.uid]);
  } else {
    if (!poll.multi) {
      await ctx.rows('DELETE FROM poll_votes WHERE poll = $1 AND user_id = $2', [pollId, ctx.uid]);
    }
    await ctx.rows('INSERT INTO poll_votes(poll, option_id, user_id) VALUES($1, $2, $3)', [pollId, optId, ctx.uid]);
  }
  const pollMap = await pollsForPosts(ctx, [poll.post]);
  return { ok: true, poll: pollMap.get(poll.post) };
}

export async function channelWiki(ctx, cid) {
  const { ch } = await requireChannelRole(ctx, cid, ctx.write ? 'member' : null);
  if (ctx.write) {
    const title = field(ctx.body, 'title', 120);
    const body = field(ctx.body, 'body', 24000, true);
    await ctx.rows(
      `INSERT INTO wiki_pages(channel, title, body, updated_by, updated) VALUES($1, $2, $3, $4, $5)
       ON CONFLICT(channel) DO UPDATE SET title = EXCLUDED.title, body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated = EXCLUDED.updated`,
      [cid, title, body, ctx.uid, ctx.now]
    );
    return {
      ok: true,
      page: { channel: cid, title, body, updated: ctx.now, editor_name: ctx.user.name }
    };
  }
  const page = await ctx.one(
    `SELECT w.channel, w.title, w.body, w.updated::bigint AS updated, COALESCE(u.name, '') AS editor_name
     FROM wiki_pages w LEFT JOIN users u ON u.id = w.updated_by WHERE w.channel = $1`,
    [cid]
  );
  if (!page) {
    return {
      page: {
        channel: cid,
        title: `${ch.name} · 频道共享笔记`,
        body: `# ${ch.name}\n\n欢迎在这里沉淀频道的共读书目、会议纪要、实验规范或常用资料链接。社区成员均可共同编辑。`,
        updated: 0,
        editor_name: ''
      }
    };
  }
  page.updated = Number(page.updated || 0);
  return { page };
}

export async function channelTasks(ctx, cid) {
  const { ch } = await requireChannelRole(ctx, cid, ctx.write ? 'member' : null);
  if (ctx.write) {
    const title = field(ctx.body, 'title', 140);
    let assignee = Number(ctx.body.assignee || 0);
    if (!Number.isInteger(assignee) || assignee <= 0) assignee = null;
    const dueTs = Math.max(0, Number(ctx.body.due_ts || 0));
    const row = await ctx.one(
      `INSERT INTO tasks(space, channel, creator, assignee, title, status, due_ts, created)
       VALUES($1, $2, $3, $4, $5, 'todo', $6, $7) RETURNING id`,
      [ch.space, cid, ctx.uid, assignee, title, dueTs, ctx.now]
    );
    if (assignee && assignee !== ctx.uid) {
      await pushNotification(ctx, assignee, ctx.uid, 'task', `${ctx.user.name} 指派给你一项任务`, title, ch.space, cid);
    }
    const item = await ctx.one(
      `SELECT t.id, t.space, t.channel, t.creator, t.assignee, t.title, t.status,
         t.due_ts::bigint AS due_ts, t.created::bigint AS created, COALESCE(u.name, '') AS assignee_name
       FROM tasks t LEFT JOIN users u ON u.id = t.assignee WHERE t.id = $1`,
      [row.id]
    );
    item.due_ts = Number(item.due_ts || 0);
    item.created = Number(item.created || 0);
    return { ok: true, item };
  }
  const items = await ctx.rows(
    `SELECT t.id, t.space, t.channel, t.creator, t.assignee, t.title, t.status,
       t.due_ts::bigint AS due_ts, t.created::bigint AS created, COALESCE(u.name, '') AS assignee_name
     FROM tasks t LEFT JOIN users u ON u.id = t.assignee
     WHERE t.channel = $1 ORDER BY t.id DESC LIMIT 200`,
    [cid]
  );
  for (const it of items) {
    it.due_ts = Number(it.due_ts || 0);
    it.created = Number(it.created || 0);
  }
  return { items };
}

export async function updateTask(ctx, tid) {
  const task = await ctx.one('SELECT * FROM tasks WHERE id = $1', [tid]);
  if (!task) fail(404, '任务不存在。');
  const { role } = await requireChannelRole(ctx, task.channel, 'member');
  if (ctx.body.delete) {
    if (task.creator !== ctx.uid && role !== 'owner' && role !== 'admin') fail(403, '无权删除此任务。');
    await ctx.rows('DELETE FROM tasks WHERE id = $1', [tid]);
    return { ok: true, deleted: true };
  }
  const status = ctx.body.status || task.status;
  if (!['todo', 'doing', 'done'].includes(status)) fail(400, '状态无效。');
  const title = typeof ctx.body.title === 'string' && ctx.body.title.trim() ? field(ctx.body, 'title', 140) : task.title;
  await ctx.rows('UPDATE tasks SET status = $1, title = $2 WHERE id = $3', [status, title, tid]);
  return { ok: true, status, title };
}

export async function eventsHandler(ctx) {
  if (ctx.write) {
    const sid = Number(ctx.body.space || 0) || null;
    const cid = Number(ctx.body.channel || 0) || null;
    if (sid) await requireSpaceRole(ctx, sid, 'member');
    const title = field(ctx.body, 'title', 120);
    const location = field(ctx.body, 'location', 120, true);
    const description = field(ctx.body, 'description', 1000, true);
    const startTs = Number(ctx.body.start_ts || (ctx.now + 3600));
    const endTs = Math.max(startTs + 900, Number(ctx.body.end_ts || (startTs + 3600)));
    const row = await ctx.one(
      `INSERT INTO events(space, channel, creator, title, start_ts, end_ts, location, description, created)
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [sid, cid, ctx.uid, title, startTs, endTs, location, description, ctx.now]
    );
    await ctx.rows("INSERT INTO event_rsvps(event, user_id, status) VALUES($1, $2, 'going')", [row.id, ctx.uid]);
    return { ok: true, id: row.id };
  }
  const sidFilter = intParam(ctx.url, 'space');
  let evRows;
  if (sidFilter) {
    await requireSpaceRole(ctx, sidFilter);
    evRows = await ctx.rows(
      `SELECT e.*, COALESCE(s.name, '个人日程') AS space_name, u.name AS creator_name,
         (SELECT count(*)::int FROM event_rsvps r WHERE r.event = e.id AND r.status = 'going') AS going_count,
         COALESCE((SELECT status FROM event_rsvps r WHERE r.event = e.id AND r.user_id = $1), '') AS my_status
       FROM events e
       LEFT JOIN spaces s ON s.id = e.space
       JOIN users u ON u.id = e.creator
       WHERE e.space = $2
       ORDER BY e.start_ts ASC LIMIT 200`,
      [ctx.uid, sidFilter]
    );
  } else {
    evRows = await ctx.rows(
      `SELECT e.*, COALESCE(s.name, '个人日程') AS space_name, u.name AS creator_name,
         (SELECT count(*)::int FROM event_rsvps r WHERE r.event = e.id AND r.status = 'going') AS going_count,
         COALESCE((SELECT status FROM event_rsvps r WHERE r.event = e.id AND r.user_id = $1), '') AS my_status
       FROM events e
       LEFT JOIN spaces s ON s.id = e.space
       JOIN users u ON u.id = e.creator
       WHERE e.space IS NULL AND e.creator = $1
          OR e.space IN (SELECT id FROM spaces WHERE public = 1 UNION SELECT space FROM members WHERE user_id = $1)
       ORDER BY e.start_ts ASC LIMIT 200`,
      [ctx.uid]
    );
  }
  for (const e of evRows) {
    e.start_ts = Number(e.start_ts);
    e.end_ts = Number(e.end_ts);
    e.created = Number(e.created);
  }
  return { items: evRows };
}

export async function rsvpEvent(ctx, eid) {
  const ev = await ctx.one('SELECT * FROM events WHERE id = $1', [eid]);
  if (!ev) fail(404, '日程不存在。');
  if (ev.space) await requireSpaceRole(ctx, ev.space, 'member');
  const status = ctx.body.status || 'going';
  if (!['going', 'maybe', 'none'].includes(status)) fail(400, '反馈状态无效。');
  if (status === 'none') {
    await ctx.rows('DELETE FROM event_rsvps WHERE event = $1 AND user_id = $2', [eid, ctx.uid]);
  } else {
    await ctx.rows(
      `INSERT INTO event_rsvps(event, user_id, status) VALUES($1, $2, $3)
       ON CONFLICT(event, user_id) DO UPDATE SET status = EXCLUDED.status`,
      [eid, ctx.uid, status]
    );
  }
  const cnt = await ctx.one("SELECT count(*)::int AS c FROM event_rsvps WHERE event = $1 AND status = 'going'", [eid]);
  return { ok: true, my_status: status === 'none' ? '' : status, going_count: cnt.c };
}

export async function listNotifications(ctx) {
  if (!ctx.uid) return { items: [], unread: 0 };
  const [items, unreadRow] = await Promise.all([
    ctx.rows(
      `SELECT n.id, n.user_id AS "user", n.actor, n.kind, n.space, n.channel, n.post, n.room,
         n.title, n.body, n.read, n.created::bigint AS created,
         COALESCE(u.name, '系统') AS actor_name, COALESCE(u.avatar, '') AS actor_avatar
       FROM notifications n LEFT JOIN users u ON u.id = n.actor
       WHERE n.user_id = $1 ORDER BY n.id DESC LIMIT 100`,
      [ctx.uid]
    ),
    ctx.one('SELECT count(*)::int AS c FROM notifications WHERE user_id = $1 AND read = 0', [ctx.uid])
  ]);
  for (const n of items) n.created = Number(n.created);
  return { items, unread: Number(unreadRow?.c || 0) };
}

export async function markNotificationsRead(ctx) {
  const nid = Number(ctx.body.id || 0);
  if (nid > 0) {
    await ctx.rows('UPDATE notifications SET read = 1 WHERE id = $1 AND user_id = $2', [nid, ctx.uid]);
  } else {
    await ctx.rows('UPDATE notifications SET read = 1 WHERE user_id = $1', [ctx.uid]);
  }
  const unreadRow = await ctx.one('SELECT count(*)::int AS c FROM notifications WHERE user_id = $1 AND read = 0', [ctx.uid]);
  return { ok: true, unread: Number(unreadRow?.c || 0) };
}

export async function globalSearch(ctx) {
  const q = (ctx.url.searchParams.get('q') || '').trim();
  if (!q) return { posts: [], files: [], messages: [], people: [] };
  const pat = `%${q.slice(0, 60)}%`;
  const [posts, files, messages, people] = await Promise.all([
    ctx.rows(
      `SELECT p.id, p.channel, p.title, SUBSTR(p.body, 1, 140) AS snippet, p.created,
         c.space, c.name AS channel_name, s.name AS space_name, u.name AS author_name
       FROM posts p
       JOIN channels c ON c.id = p.channel
       JOIN spaces s ON s.id = c.space
       JOIN users u ON u.id = p.user_id
       WHERE (s.public = 1 OR EXISTS(SELECT 1 FROM members m WHERE m.space = s.id AND m.user_id = $1))
         AND (p.title ILIKE $2 OR p.body ILIKE $2)
       ORDER BY p.id DESC LIMIT 15`,
      [ctx.uid, pat]
    ),
    ctx.rows(
      `SELECT a.*, c.name AS channel_name, s.name AS space_name, u.name AS user_name
       FROM attachments a
       JOIN spaces s ON s.id = a.space
       LEFT JOIN channels c ON c.id = a.channel
       JOIN users u ON u.id = a.user_id
       WHERE a.kind IN ('file', 'photo')
         AND (s.public = 1 OR EXISTS(SELECT 1 FROM members m WHERE m.space = s.id AND m.user_id = $1))
         AND a.name ILIKE $2
       ORDER BY a.id DESC LIMIT 12`,
      [ctx.uid, pat]
    ),
    ctx.uid
      ? ctx.rows(
          `SELECT m.id, m.room, SUBSTR(m.body, 1, 120) AS snippet, m.created, u.name AS author_name,
             CASE WHEN r.pair IS NULL THEN r.name ELSE (
               SELECT u2.name FROM participants p2 JOIN users u2 ON u2.id = p2.user_id
               WHERE p2.room = r.id AND p2.user_id <> $1 LIMIT 1
             ) END AS room_name
           FROM messages m
           JOIN rooms r ON r.id = m.room
           JOIN participants pt ON pt.room = r.id AND pt.user_id = $1
           JOIN users u ON u.id = m.user_id
           WHERE m.body ILIKE $2
           ORDER BY m.id DESC LIMIT 12`,
          [ctx.uid, pat]
        )
      : Promise.resolve([]),
    ctx.rows(
      `SELECT DISTINCT u.id, u.name, u.handle, u.avatar, u.presence, u.bio
       FROM users u
       JOIN members m ON m.user_id = u.id
       JOIN spaces s ON s.id = m.space
       WHERE (s.public = 1 OR EXISTS(SELECT 1 FROM members m2 WHERE m2.space = s.id AND m2.user_id = $1))
         AND (u.name ILIKE $2 OR u.handle ILIKE $2)
       LIMIT 12`,
      [ctx.uid, pat]
    )
  ]);
  return {
    posts,
    files: files.map(f => ({
      id: f.id, space: f.space, channel: f.channel, channel_name: f.channel_name || '',
      space_name: f.space_name, kind: f.kind, name: f.name, size: f.size,
      url: f.external_url || `/api/files/${f.id}/raw`
    })),
    messages,
    people
  };
}

export async function updateProfile(ctx) {
  const name = field(ctx.body, 'name', 40);
  let presence = ctx.body.presence || 'online';
  if (!['online', 'busy', 'away', 'offline'].includes(presence)) presence = 'online';
  const bio = field(ctx.body, 'bio', 100, true);
  await ctx.rows(
    'UPDATE users SET name = $1, presence = $2, bio = $3, last_seen = $4 WHERE id = $5',
    [name, presence, bio, ctx.now, ctx.uid]
  );
  const user = await ctx.one('SELECT id, name, handle, avatar, presence, bio FROM users WHERE id = $1', [ctx.uid]);
  return { ok: true, user };
}

export async function uploadAvatar(ctx) {
  const form = await readMultipart(ctx.request);
  const files = await parseUploadedFiles(form);
  const { buf } = files[0];
  const info = inspectImage(buf);
  if (!info) fail(400, '仅支持 PNG、JPG、WebP 或 GIF 图片。');
  const ext = EXT_BY_MIME.get(info.mime) || '.png';
  const skey = await saveBlobBuffer(ctx.context, buf, ext, info.mime);
  const att = await ctx.one(
    `INSERT INTO attachments(user_id, kind, name, mime, size, storage_key, width, height, created)
     VALUES($1, 'avatar', $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [ctx.uid, 'avatar' + ext, info.mime, buf.length, skey, info.width, info.height, ctx.now]
  );
  const url = `/api/avatar/${att.id}`;
  await ctx.rows('UPDATE users SET avatar = $1 WHERE id = $2', [url, ctx.uid]);
  return { ok: true, avatar: url };
}

export async function changePassword(ctx) {
  const oldPwd = ctx.body.current_password || '';
  const newPwd = ctx.body.new_password || '';
  if (typeof oldPwd !== 'string' || typeof newPwd !== 'string' || newPwd.length < 8 || newPwd.length > 128) {
    fail(400, '新密码长度需为 8–128 位。');
  }
  const u = await ctx.one('SELECT password FROM users WHERE id = $1', [ctx.uid]);
  if (!await verifyPassword(oldPwd, u?.password)) fail(401, '当前密码不正确。');
  const nextHash = await hashPassword(newPwd);
  await ctx.rows('UPDATE users SET password = $1 WHERE id = $2', [nextHash, ctx.uid]);
  return { ok: true };
}

export async function peopleDirectory(ctx) {
  const items = await ctx.rows(
    `SELECT u.id, u.name, u.handle, u.avatar, u.presence, u.bio, (u.password IS NOT NULL) AS contact,
       STRING_AGG(DISTINCT s.name, ' · ') AS spaces
     FROM users u
     JOIN members m ON m.user_id = u.id
     JOIN spaces s ON s.id = m.space
     WHERE s.public = 1 OR EXISTS(SELECT 1 FROM members m2 WHERE m2.space = s.id AND m2.user_id = $1)
     GROUP BY u.id ORDER BY contact DESC, u.id ASC`,
    [ctx.uid]
  );
  return { items };
}

export async function meetingsHandler(ctx) {
  await ctx.rows('DELETE FROM meeting_peers WHERE heartbeat < $1', [ctx.now - 25]);
  await ctx.rows('DELETE FROM meeting_signals WHERE created < $1', [ctx.now - 60]);
  if (ctx.write) {
    const title = field(ctx.body, 'title', 80, true) || `${ctx.user.name} 的音视频会议`;
    const sid = Number(ctx.body.space || 0) || null;
    const rid = Number(ctx.body.room || 0) || null;
    if (sid) await requireSpaceRole(ctx, sid, 'member');
    const h = randomBytes(6).toString('hex');
    const code = `${h.slice(0, 3)}-${h.slice(3, 7)}-${h.slice(7, 10)}`;
    const row = await ctx.one(
      'INSERT INTO meetings(code, title, creator, space, room, active, created) VALUES($1, $2, $3, $4, $5, 1, $6) RETURNING id',
      [code, title, ctx.uid, sid, rid, ctx.now]
    );
    return { ok: true, meeting: { id: row.id, code, title, creator: ctx.uid, created: ctx.now, peer_count: 0 } };
  }
  const items = await ctx.rows(
    `SELECT m.id, m.code, m.title, m.creator, m.space, m.room, m.active, m.created::bigint AS created,
       u.name AS creator_name,
       (SELECT count(*)::int FROM meeting_peers mp WHERE mp.meeting = m.id) AS peer_count
     FROM meetings m JOIN users u ON u.id = m.creator
     WHERE m.active = 1
       AND (m.space IS NULL OR m.space IN (SELECT id FROM spaces WHERE public = 1 UNION SELECT space FROM members WHERE user_id = $1))
     ORDER BY m.id DESC LIMIT 30`,
    [ctx.uid]
  );
  for (const m of items) m.created = Number(m.created);
  return { items };
}

export async function meetingSync(ctx, code) {
  const m = await ctx.one('SELECT * FROM meetings WHERE code = $1 AND active = 1', [code]);
  if (!m) fail(404, '会议不存在或已结束。');
  if (m.space) await requireSpaceRole(ctx, m.space, 'member');
  const peerId = field(ctx.body, 'peer_id', 48);
  const action = ctx.body.action || 'sync';
  await ctx.rows('DELETE FROM meeting_peers WHERE heartbeat < $1', [ctx.now - 25]);
  if (action === 'leave') {
    await ctx.rows('DELETE FROM meeting_peers WHERE meeting = $1 AND peer_id = $2', [m.id, peerId]);
    await ctx.rows('DELETE FROM meeting_signals WHERE meeting = $1 AND (from_peer = $2 OR to_peer = $2)', [m.id, peerId]);
    return { ok: true, left: true };
  }
  if (action === 'end' && m.creator === ctx.uid) {
    await ctx.rows('UPDATE meetings SET active = 0 WHERE id = $1', [m.id]);
    await ctx.rows('DELETE FROM meeting_peers WHERE meeting = $1', [m.id]);
    return { ok: true, ended: true };
  }
  const muted = ctx.body.muted ? 1 : 0;
  const video = ctx.body.video ? 1 : 0;
  const screen = ctx.body.screen ? 1 : 0;
  await ctx.rows(
    `INSERT INTO meeting_peers(meeting, peer_id, user_id, name, muted, video, screen, heartbeat)
     VALUES($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(meeting, peer_id) DO UPDATE SET muted = EXCLUDED.muted, video = EXCLUDED.video, screen = EXCLUDED.screen, heartbeat = EXCLUDED.heartbeat`,
    [m.id, peerId, ctx.uid, ctx.user.name, muted, video, screen, ctx.now]
  );
  const outSignals = Array.isArray(ctx.body.signals) ? ctx.body.signals : [];
  for (const sig of outSignals.slice(0, 40)) {
    if (!sig || typeof sig !== 'object') continue;
    const toPeer = String(sig.to || '').slice(0, 48);
    const kind = String(sig.kind || '').slice(0, 24);
    const payload = JSON.stringify(sig.payload || {});
    if (toPeer && ['offer', 'answer', 'candidate'].includes(kind) && payload.length <= 32000) {
      await ctx.rows(
        'INSERT INTO meeting_signals(meeting, from_peer, to_peer, kind, payload, created) VALUES($1, $2, $3, $4, $5, $6)',
        [m.id, peerId, toPeer, kind, payload, ctx.now]
      );
    }
  }
  const chatText = String(ctx.body.chat || '').trim();
  if (chatText) {
    await ctx.rows('INSERT INTO meeting_messages(meeting, user_id, body, created) VALUES($1, $2, $3, $4)', [m.id, ctx.uid, chatText.slice(0, 1000), ctx.now]);
  }
  const incoming = await ctx.rows('SELECT id, from_peer, kind, payload FROM meeting_signals WHERE meeting = $1 AND to_peer = $2 ORDER BY id ASC', [m.id, peerId]);
  if (incoming.length) {
    await ctx.rows('DELETE FROM meeting_signals WHERE id = ANY($1::int[])', [incoming.map(r => r.id)]);
  }
  const [peers, msgs] = await Promise.all([
    ctx.rows('SELECT peer_id, user_id AS "user", name, muted, video, screen FROM meeting_peers WHERE meeting = $1 ORDER BY peer_id', [m.id]),
    ctx.rows(
      `SELECT mm.id, mm.user_id AS "user", mm.body, mm.created::bigint AS created, u.name
       FROM meeting_messages mm JOIN users u ON u.id = mm.user_id
       WHERE mm.meeting = $1 ORDER BY mm.id DESC LIMIT 40`,
      [m.id]
    )
  ]);
  const orderedMsgs = msgs.reverse().map(x => ({ ...x, created: Number(x.created) }));
  return {
    ok: true,
    meeting: { id: m.id, code: m.code, title: m.title, creator: m.creator },
    peers,
    signals: incoming.map(r => ({ from: r.from_peer, kind: r.kind, payload: JSON.parse(r.payload) })),
    messages: orderedMsgs
  };
}
