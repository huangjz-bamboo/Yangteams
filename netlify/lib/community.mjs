import { randomBytes } from 'node:crypto';
import { fail, field } from './http.mjs';
import { formatAttachment } from './blobs.mjs';

const KNOWN_DOMAINS = new Map([
  ['youtube.com', ['YouTube 视频', '视频与学术讲座分享']],
  ['youtu.be', ['YouTube 视频', '视频与学术讲座分享']],
  ['bilibili.com', ['Bilibili 视频', '课程录像与学术分享']],
  ['arxiv.org', ['arXiv 预印本', '开放获取学术论文预印本']],
  ['doi.org', ['DOI 学术文献', '数字对象唯一标识符文献链接']],
  ['jstor.org', ['JSTOR 文献库', '人文与社会科学学术期刊归档']],
  ['github.com', ['GitHub 仓库', '开源代码与研究复现材料']],
  ['scholar.google.com', ['Google Scholar', '学术文献检索与引用追踪']]
]);

export function buildLinkCard(text) {
  if (!text) return null;
  const m = /https?:\/\/[^\s<>"'，。！？)]+/i.exec(text);
  if (!m) return null;
  try {
    const parsed = new URL(m[0]);
    const host = (parsed.hostname || '').toLowerCase();
    if (!host || host === 'localhost' || host === '127.0.0.1') return null;
    const bare = host.startsWith('www.') ? host.slice(4) : host;
    let badge = '网页链接', desc = '点击在新标签页打开外部参考链接';
    for (const [dom, info] of KNOWN_DOMAINS) {
      if (bare === dom || bare.endsWith('.' + dom)) {
        [badge, desc] = info;
        break;
      }
    }
    const pathHint = parsed.pathname.replace(/^\/+|\/+$/g, '');
    const title = pathHint ? `${bare}/${pathHint.slice(0, 48)}` : `${badge} · ${bare}`;
    return { url: m[0], domain: bare, badge, title, desc };
  } catch {
    return null;
  }
}

export async function pushNotification(ctx, userId, actorId, kind, title, body = '', space = null, channel = null, post = null, room = null) {
  if (!userId || userId === actorId) return;
  await ctx.rows(
    `INSERT INTO notifications(user_id, actor, kind, space, channel, post, room, title, body, read, created)
     VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, $10)`,
    [userId, actorId, kind, space, channel, post, room, String(title).slice(0, 160), String(body).slice(0, 240), ctx.now]
  );
}

export async function notifyMentions(ctx, text, actorId, actorName, space = null, channel = null, post = null, room = null) {
  const handles = new Set();
  const re = /@([a-zA-Z0-9_]{3,32})/g;
  let m;
  while ((m = re.exec(text || '')) !== null && handles.size < 10) {
    handles.add(m[1].toLowerCase());
  }
  for (const h of handles) {
    const u = await ctx.one('SELECT id FROM users WHERE handle = $1', [h]);
    if (!u || u.id === actorId) continue;
    if (space && !await ctx.one('SELECT 1 FROM members WHERE space = $1 AND user_id = $2', [space, u.id])) continue;
    if (room && !await ctx.one('SELECT 1 FROM participants WHERE room = $1 AND user_id = $2', [room, u.id])) continue;
    await pushNotification(ctx, u.id, actorId, 'mention', `${actorName} 提及了你`, String(text || '').slice(0, 120), space, channel, post, room);
  }
}

export async function requireSpaceRole(ctx, sid, minRole = null) {
  const sp = await ctx.one(
    `SELECT s.*, m.role AS member_role
     FROM spaces s LEFT JOIN members m ON m.space = s.id AND m.user_id = $2
     WHERE s.id = $1`,
    [sid, ctx.uid]
  );
  if (!sp) fail(404, '找不到这个社区。');
  const role = sp.owner === ctx.uid && ctx.uid ? 'owner' : (sp.member_role || '');
  if (!sp.public && !role) fail(404, '找不到这个社区。');
  if (minRole === 'member' && !role) fail(403, '请先加入社区。');
  if (minRole === 'admin' && role !== 'owner' && role !== 'admin') fail(403, '需要社区管理员权限。');
  if (minRole === 'owner' && role !== 'owner') fail(403, '只有社区创建者可执行此操作。');
  return { sp, role };
}

export async function requireChannelRole(ctx, cid, minRole = null) {
  const ch = await ctx.one('SELECT * FROM channels WHERE id = $1', [cid]);
  if (!ch) fail(404, '频道不存在。');
  const { sp, role } = await requireSpaceRole(ctx, ch.space, minRole);
  return { ch, sp, role };
}

export async function reactionsForPosts(ctx, pids) {
  if (!pids.length) return new Map();
  const [counts, names] = await Promise.all([
    ctx.rows(
      `SELECT post, emoji, count(*)::int AS count, bool_or(user_id = $2) AS me, MIN(created)::bigint AS first_ts
       FROM reactions WHERE post = ANY($1::int[])
       GROUP BY post, emoji ORDER BY first_ts ASC`,
      [pids, ctx.uid]
    ),
    ctx.rows(
      `SELECT r.post, r.emoji, u.name
       FROM reactions r JOIN users u ON u.id = r.user_id
       WHERE r.post = ANY($1::int[])
       ORDER BY r.created ASC, u.id ASC`,
      [pids]
    )
  ]);
  const userMap = new Map();
  for (const n of names) {
    const key = `${n.post}:${n.emoji}`;
    let arr = userMap.get(key);
    if (!arr) { arr = []; userMap.set(key, arr); }
    if (!arr.includes(n.name)) arr.push(n.name);
  }
  const out = new Map();
  for (const r of counts) {
    let arr = out.get(r.post);
    if (!arr) { arr = []; out.set(r.post, arr); }
    arr.push({
      emoji: r.emoji,
      count: Number(r.count),
      me: Boolean(r.me),
      users: userMap.get(`${r.post}:${r.emoji}`) || []
    });
  }
  return out;
}

export async function pollsForPosts(ctx, pids) {
  if (!pids.length) return new Map();
  const pollRows = await ctx.rows('SELECT * FROM polls WHERE post = ANY($1::int[])', [pids]);
  if (!pollRows.length) return new Map();
  const pollIds = pollRows.map(p => p.id);
  const [opts, totals] = await Promise.all([
    ctx.rows(
      `SELECT o.*,
         (SELECT count(*)::int FROM poll_votes v WHERE v.option_id = o.id) AS votes,
         EXISTS(SELECT 1 FROM poll_votes v WHERE v.option_id = o.id AND v.user_id = $2) AS me
       FROM poll_options o WHERE o.poll = ANY($1::int[]) ORDER BY o.sort_order, o.id`,
      [pollIds, ctx.uid]
    ),
    ctx.rows(
      'SELECT poll, count(DISTINCT user_id)::int AS c FROM poll_votes WHERE poll = ANY($1::int[]) GROUP BY poll',
      [pollIds]
    )
  ]);
  const totalMap = new Map(totals.map(t => [t.poll, Number(t.c)]));
  const optMap = new Map();
  for (const o of opts) {
    let list = optMap.get(o.poll);
    if (!list) { list = []; optMap.set(o.poll, list); }
    list.push({ id: o.id, label: o.label, votes: Number(o.votes), me: Boolean(o.me) });
  }
  const out = new Map();
  for (const p of pollRows) {
    out.set(p.post, {
      id: p.id,
      question: p.question,
      multi: Boolean(p.multi),
      closed: Boolean(p.closed),
      total_voters: totalMap.get(p.id) || 0,
      options: optMap.get(p.id) || []
    });
  }
  return out;
}

export async function enrichPosts(ctx, items) {
  if (!items.length) return items;
  const pids = items.map(p => p.id);
  const [attRows, rxMap, pollMap, repRows] = await Promise.all([
    ctx.rows(
      `SELECT a.*, u.name AS user_name, c.name AS channel_name
       FROM attachments a JOIN users u ON u.id = a.user_id
       LEFT JOIN channels c ON c.id = a.channel
       WHERE a.post = ANY($1::int[]) AND a.reply IS NULL ORDER BY a.id ASC`,
      [pids]
    ),
    reactionsForPosts(ctx, pids),
    pollsForPosts(ctx, pids),
    ctx.rows(
      `SELECT r.id, r.post, r.user_id AS "user", r.body, r.created, u.name
       FROM replies r JOIN users u ON u.id = r.user_id
       WHERE r.post = ANY($1::int[]) ORDER BY r.id ASC`,
      [pids]
    )
  ]);
  const attMap = new Map();
  for (const a of attRows) {
    let arr = attMap.get(a.post);
    if (!arr) { arr = []; attMap.set(a.post, arr); }
    arr.push(formatAttachment(a));
  }
  const repMap = new Map();
  for (const r of repRows) {
    let arr = repMap.get(r.post);
    if (!arr) { arr = []; repMap.set(r.post, arr); }
    arr.push(r);
  }
  for (const p of items) {
    p.created = Number(p.created);
    p.edited = Number(p.edited || 0);
    p.pinned = Number(p.pinned || 0);
    p.attachments = attMap.get(p.id) || [];
    p.reactions = rxMap.get(p.id) || [];
    p.poll = pollMap.get(p.id) || null;
    p.recent_replies = (repMap.get(p.id) || []).slice(-2);
    const rawCard = p.link_card || '';
    if (rawCard) {
      try {
        p.link_card = typeof rawCard === 'string' ? JSON.parse(rawCard) : rawCard;
      } catch {
        p.link_card = null;
      }
    } else {
      p.link_card = buildLinkCard(p.body || '');
    }
  }
  return items;
}

export async function home(ctx) {
  const { rows, one, uid, user } = ctx;
  const [spaces, rooms, unreadRow, portalSp] = await Promise.all([
    rows(
      `SELECT s.id, s.name, s.icon, s.public, s.owner,
         (m.user_id IS NOT NULL) AS joined,
         CASE WHEN s.owner = $1 AND $1 > 0 THEN 'owner' ELSE COALESCE(m.role, '') END AS role
       FROM spaces s LEFT JOIN members m ON m.space = s.id AND m.user_id = $1
       WHERE (s.public = 1 AND NOT EXISTS(SELECT 1 FROM hidden_spaces hs WHERE hs.user_id = $1 AND hs.space = s.id))
          OR m.user_id IS NOT NULL
       ORDER BY CASE
         WHEN m.user_id IS NOT NULL AND s.public = 0 THEN 0
         WHEN m.user_id IS NOT NULL THEN 1
         ELSE 2 END, s.id`,
      [uid]
    ),
    uid
      ? rows(
          `SELECT r.id, p.pinned,
             CASE WHEN r.pair IS NULL THEN r.name ELSE (
               SELECT u.name FROM participants other JOIN users u ON u.id = other.user_id
               WHERE other.room = r.id AND other.user_id <> $1 LIMIT 1
             ) END AS name,
             (SELECT MAX(id) FROM messages WHERE room = r.id) AS latest
           FROM participants p JOIN rooms r ON r.id = p.room
           WHERE p.user_id = $1
           ORDER BY p.pinned DESC, latest DESC NULLS LAST, r.id DESC`,
          [uid]
        )
      : Promise.resolve([]),
    uid ? one('SELECT count(*)::int AS c FROM notifications WHERE user_id = $1 AND read = 0', [uid]) : Promise.resolve({ c: 0 }),
    one(
      `SELECT id, name, description, icon FROM spaces
       WHERE public = 0 ORDER BY CASE WHEN LOWER(name) LIKE '%meso%' THEN 0 ELSE 1 END, id ASC LIMIT 1`,
      []
    )
  ]);
  const invite_portal = portalSp
    ? { title: portalSp.name, description: portalSp.description, icon: portalSp.icon }
    : null;
  return { user, spaces, rooms, unread_notifications: Number(unreadRow?.c || 0), invite_portal };
}

export async function createSpace(ctx) {
  const { one, rows, body, uid } = ctx;
  const pub = body.public ? 1 : 0;
  const invite = randomBytes(12).toString('base64url');
  const iconVal = field(body, 'icon', 120, true);
  const firstChan = field(body, 'first_channel', 40, true);
  const result = await one(
    'INSERT INTO spaces(name, description, owner, invite, public, icon) VALUES($1, $2, $3, $4, $5, $6) RETURNING id',
    [field(body, 'name', 45), field(body, 'description', 240, true), uid, invite, pub, iconVal]
  );
  await rows("INSERT INTO members(space, user_id, role) VALUES($1, $2, 'owner')", [result.id, uid]);
  const name = firstChan || (ctx.request.headers.get('accept-language')?.toLowerCase().startsWith('en') ? 'General' : '综合讨论');
  await rows('INSERT INTO channels(space, name) VALUES($1, $2)', [result.id, name]);
  return result;
}

export async function joinSpace(ctx) {
  const targetSid = ctx.body?.space_id;
  let result;
  if (Number.isInteger(targetSid) && targetSid > 0) {
    result = await ctx.one('SELECT id, public FROM spaces WHERE id = $1 AND public = 1', [targetSid]);
    if (!result) fail(404, '找不到该公开社区。');
  } else {
    const code = field(ctx.body, 'code', 80);
    result = await ctx.one("SELECT id, public FROM spaces WHERE (public = 1 AND $1 = 'public') OR invite = $1", [code]);
    if (!result) fail(404, '邀请码无效，请向社区创建者确认。');
  }
  await ctx.rows('DELETE FROM hidden_spaces WHERE user_id = $1 AND space = $2', [ctx.uid, result.id]);
  await ctx.rows("INSERT INTO members(space, user_id, role) VALUES($1, $2, 'member') ON CONFLICT DO NOTHING", [result.id, ctx.uid]);
  if (!result.public && result.id !== 1) {
    const inSeed = await ctx.one('SELECT 1 FROM members WHERE space = 1 AND user_id = $1', [ctx.uid]);
    if (!inSeed) {
      await ctx.rows('INSERT INTO hidden_spaces(user_id, space) VALUES($1, 1) ON CONFLICT DO NOTHING', [ctx.uid]);
    }
  }
  return { id: result.id };
}

export async function spaceDetail(ctx, id) {
  const { sp, role } = await requireSpaceRole(ctx, id);
  const { member_role, ...info } = sp;
  info.joined = Boolean(role);
  info.role = role;
  if (info.owner !== ctx.uid) delete info.invite;

  const [channels, members, counts, evRow] = await Promise.all([
    ctx.rows('SELECT id, name, icon, cover FROM channels WHERE space = $1 ORDER BY id', [id]),
    ctx.rows(
      `SELECT u.id, u.name, u.handle, u.avatar, u.presence, u.bio,
         CASE WHEN u.id = $2 THEN 'owner' ELSE m.role END AS role,
         (u.password IS NOT NULL) AS contact
       FROM users u JOIN members m ON m.user_id = u.id
       WHERE m.space = $1
       ORDER BY CASE WHEN u.id = $2 THEN 0 WHEN m.role = 'admin' THEN 1 ELSE 2 END, u.id`,
      [id, info.owner]
    ),
    ctx.rows('SELECT kind, count(*)::int AS c FROM attachments WHERE space = $1 GROUP BY kind', [id]),
    ctx.one('SELECT count(*)::int AS c FROM events WHERE space = $1 AND end_ts >= $2', [id, ctx.now])
  ]);
  const cMap = new Map(counts.map(r => [r.kind, Number(r.c)]));
  return {
    space: info,
    channels,
    members,
    upcoming_events: Number(evRow?.c || 0),
    media_counts: { file: cMap.get('file') || 0, photo: cMap.get('photo') || 0 }
  };
}

export async function createChannel(ctx, id) {
  await requireSpaceRole(ctx, id, 'admin');
  const name = field(ctx.body, 'name', 40);
  const icon = field(ctx.body, 'icon', 120, true);
  const row = await ctx.one(
    'INSERT INTO channels(space, name, icon) VALUES($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id',
    [id, name, icon]
  );
  if (!row) fail(409, '频道名称已存在。');
  return { id: row.id, item: { id: row.id, name, icon, cover: '' } };
}

export async function postsList(ctx, id, before = 0) {
  const orderSql = before === 0 ? 'p.pinned DESC, p.id DESC' : 'p.id DESC';
  const raw = await ctx.rows(
    `SELECT p.id, p.channel, p.user_id AS "user", p.kind, p.title, p.body, p.created,
       p.pinned, p.edited::bigint AS edited, p.link_card,
       u.name, u.avatar, u.presence,
       (SELECT count(*)::int FROM replies WHERE post = p.id) AS replies,
       (SELECT count(*)::int FROM likes WHERE post = p.id) AS likes,
       EXISTS(SELECT 1 FROM likes WHERE post = p.id AND user_id = $2) AS liked
     FROM posts p JOIN users u ON u.id = p.user_id
     WHERE p.channel = $1 AND ($3::int = 0 OR p.id < $3)
     ORDER BY ${orderSql} LIMIT 31`,
    [id, ctx.uid, before]
  );
  const slice = raw.slice(0, 30);
  await enrichPosts(ctx, slice);
  return { items: slice, more: raw.length > 30 };
}

export async function posts(ctx, id) {
  const { ch } = await requireChannelRole(ctx, id, ctx.write ? 'member' : null);
  const { body, uid, user } = ctx;
  if (ctx.write) {
    const kind = field(body, 'kind', 16);
    if (!['post', 'announcement'].includes(kind)) fail(400, '发布类型无效。');
    const title = field(body, 'title', 120, kind === 'post');
    const attIds = Array.isArray(body.attachment_ids)
      ? body.attachment_ids.filter(x => Number.isInteger(x) && x > 0).slice(0, 12)
      : [];
    const text = field(body, 'body', 6000, attIds.length > 0);
    const card = buildLinkCard(text);
    const cardJson = card ? JSON.stringify(card) : '';
    const row = await ctx.one(
      'INSERT INTO posts(channel, user_id, kind, title, body, created, link_card) VALUES($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [id, uid, kind, title, text, ctx.now, cardJson]
    );
    let attached = [];
    if (attIds.length) {
      await ctx.rows(
        'UPDATE attachments SET post = $1 WHERE id = ANY($2::int[]) AND user_id = $3 AND channel = $4 AND post IS NULL',
        [row.id, attIds, uid, id]
      );
      const attRows = await ctx.rows(
        `SELECT a.*, u.name AS user_name, c.name AS channel_name
         FROM attachments a JOIN users u ON u.id = a.user_id LEFT JOIN channels c ON c.id = a.channel
         WHERE a.post = $1 ORDER BY a.id ASC`,
        [row.id]
      );
      attached = attRows.map(formatAttachment);
    }
    await notifyMentions(ctx, text, uid, user.name, ch.space, id, row.id);
    return {
      id: row.id,
      item: {
        id: row.id, channel: id, user: uid, kind, title, body: text, created: ctx.now,
        name: user.name, avatar: user.avatar || '', presence: user.presence || 'online',
        pinned: 0, edited: 0, link_card: card,
        replies: 0, likes: 0, liked: false, attachments: attached, reactions: [], recent_replies: [], poll: null
      }
    };
  }
  return postsList(ctx, id, ctx.before);
}

export async function likes(ctx, id) {
  const p = await ctx.one(
    `SELECT p.id, p.user_id, p.title, p.body, p.channel, c.space, s.public,
       EXISTS(SELECT 1 FROM members WHERE space = s.id AND user_id = $2) AS joined
     FROM posts p JOIN channels c ON c.id = p.channel JOIN spaces s ON s.id = c.space WHERE p.id = $1`,
    [id, ctx.uid]
  );
  if (!p || (!p.public && !p.joined)) fail(404, '帖子不存在。');
  if (!p.joined) fail(403, '请先加入社区。');
  const liked = ctx.body.liked === true;
  if (liked) {
    const ins = await ctx.rows('INSERT INTO likes VALUES($1, $2) ON CONFLICT DO NOTHING RETURNING post', [id, ctx.uid]);
    if (ins.length) {
      await pushNotification(ctx, p.user_id, ctx.uid, 'like', `${ctx.user.name} 赞了你的帖子`, p.title || p.body || '', p.space, p.channel, id);
    }
  } else {
    await ctx.rows('DELETE FROM likes WHERE post = $1 AND user_id = $2', [id, ctx.uid]);
  }
  const count = await ctx.one('SELECT count(*)::int AS likes FROM likes WHERE post = $1', [id]);
  return { ok: true, liked, likes: count.likes };
}

export async function reactPost(ctx, id) {
  const p = await ctx.one(
    `SELECT p.id, p.channel, c.space, s.public,
       EXISTS(SELECT 1 FROM members WHERE space = s.id AND user_id = $2) AS joined
     FROM posts p JOIN channels c ON c.id = p.channel JOIN spaces s ON s.id = c.space WHERE p.id = $1`,
    [id, ctx.uid]
  );
  if (!p || (!p.public && !p.joined)) fail(404, '帖子不存在。');
  if (!p.joined) fail(403, '请先加入社区。');
  const emoji = field(ctx.body, 'emoji', 64);
  if (!/^[a-z0-9_]{1,64}$/.test(emoji)) fail(400, '表情标识无效。');
  const exists = await ctx.one('SELECT 1 FROM reactions WHERE post = $1 AND user_id = $2 AND emoji = $3', [id, ctx.uid, emoji]);
  if (exists) {
    await ctx.rows('DELETE FROM reactions WHERE post = $1 AND user_id = $2 AND emoji = $3', [id, ctx.uid, emoji]);
  } else {
    await ctx.rows('INSERT INTO reactions(post, user_id, emoji, created) VALUES($1, $2, $3, $4)', [id, ctx.uid, emoji, ctx.now]);
  }
  const rxMap = await reactionsForPosts(ctx, [id]);
  return { ok: true, reactions: rxMap.get(id) || [] };
}

export async function replies(ctx, id) {
  const p = await ctx.one(
    `SELECT p.id, p.user_id AS author, p.channel, c.space, s.public,
       EXISTS(SELECT 1 FROM members WHERE space = s.id AND user_id = $2) AS joined
     FROM posts p JOIN channels c ON c.id = p.channel JOIN spaces s ON s.id = c.space WHERE p.id = $1`,
    [id, ctx.uid]
  );
  if (!p || (!p.public && !p.joined)) fail(404, '帖子不存在。');
  if (ctx.write && !p.joined) fail(403, '请先加入社区。');
  if (ctx.write) {
    const text = field(ctx.body, 'body', 6000);
    const row = await ctx.one('INSERT INTO replies(post, user_id, body, created) VALUES($1, $2, $3, $4) RETURNING id', [id, ctx.uid, text, ctx.now]);
    const count = await ctx.one('SELECT count(*)::int AS replies FROM replies WHERE post = $1', [id]);
    await pushNotification(ctx, p.author, ctx.uid, 'reply', `${ctx.user.name} 回复了你的帖子`, text, p.space, p.channel, id);
    await notifyMentions(ctx, text, ctx.uid, ctx.user.name, p.space, p.channel, id);
    return {
      ok: true,
      replies: count.replies,
      item: {
        id: row.id, post: id, user: ctx.uid, body: text, created: ctx.now,
        name: ctx.user.name, avatar: ctx.user.avatar || '', presence: ctx.user.presence || 'online', attachments: []
      }
    };
  }
  const items = await ctx.rows(
    `SELECT r.id, r.post, r.user_id AS "user", r.body, r.created, u.name, u.avatar, u.presence
     FROM replies r JOIN users u ON u.id = r.user_id WHERE r.post = $1 ORDER BY r.id`,
    [id]
  );
  if (items.length) {
    const rids = items.map(r => r.id);
    const attRows = await ctx.rows(
      `SELECT a.*, u.name AS user_name FROM attachments a JOIN users u ON u.id = a.user_id
       WHERE a.reply = ANY($1::int[]) ORDER BY a.id ASC`,
      [rids]
    );
    const byReply = new Map();
    for (const a of attRows) {
      let arr = byReply.get(a.reply);
      if (!arr) { arr = []; byReply.set(a.reply, arr); }
      arr.push(formatAttachment(a));
    }
    for (const r of items) {
      r.created = Number(r.created);
      r.attachments = byReply.get(r.id) || [];
    }
  }
  return { items };
}
