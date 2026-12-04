import { home, spaceDetail, postsList, enrichPosts, reactionsForPosts } from './community.mjs';
import { chatList, enrichMessages } from './chat.mjs';

function paramInt(url, key) {
  const value = Number(url.searchParams.get(key));
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, 2147483647) : 0;
}

export async function bootstrap(ctx) {
  const mode = ctx.url.searchParams.get('mode') === 'chat' ? 'chat' : 'space';
  const overview = await home(ctx);
  if (mode === 'chat') {
    const reqRid = paramInt(ctx.url, 'rid');
    const rid = overview.rooms.find(r => r.id === reqRid)?.id || overview.rooms[0]?.id || 0;
    const chat = rid && ctx.uid ? await chatList(ctx, rid, 0) : { items: [], more: false, members: [] };
    return { mode: 'chat', home: overview, rid, chat };
  }
  const reqSid = paramInt(ctx.url, 'sid');
  const reqCid = paramInt(ctx.url, 'cid');
  const sid = overview.spaces.find(s => s.id === reqSid)?.id || overview.spaces[0]?.id || 0;
  if (!sid) return { mode: 'space', home: overview, sid: 0, cid: 0, detail: null, posts: { items: [], more: false } };
  const detail = await spaceDetail(ctx, sid);
  const cid = detail.channels.find(c => c.id === reqCid)?.id || detail.channels[0]?.id || 0;
  const posts = cid ? await postsList(ctx, cid, 0) : { items: [], more: false };
  return { mode: 'space', home: overview, sid, cid, detail, posts };
}

export async function sync(ctx) {
  const mode = ctx.url.searchParams.get('mode') === 'chat' ? 'chat' : 'space';
  const after = paramInt(ctx.url, 'after');
  const overview = await home(ctx);
  if (mode === 'chat') {
    const rid = paramInt(ctx.url, 'rid');
    if (!ctx.uid || !rid || !await ctx.one('SELECT 1 FROM participants WHERE room = $1 AND user_id = $2', [rid, ctx.uid])) {
      return { mode: 'chat', home: overview, rid: 0, added: [], reset: false, more: false };
    }
    if (after > 0) {
      const added = await ctx.rows(
        `SELECT m.id, m.room, m.user_id AS "user", m.body, m.created, m.reply_to, m.attachment,
           u.name, u.avatar, u.presence
         FROM messages m JOIN users u ON u.id = m.user_id
         WHERE m.room = $1 AND m.id > $2 ORDER BY m.id ASC LIMIT 51`,
        [rid, after]
      );
      if (added.length <= 50) {
        await enrichMessages(ctx, added);
        return { mode: 'chat', home: overview, rid, added, reset: false, more: false };
      }
    }
    const latest = await ctx.rows(
      `SELECT m.id, m.room, m.user_id AS "user", m.body, m.created, m.reply_to, m.attachment,
         u.name, u.avatar, u.presence
       FROM messages m JOIN users u ON u.id = m.user_id
       WHERE m.room = $1 ORDER BY m.id DESC LIMIT 51`,
      [rid]
    );
    const slice = latest.slice(0, 50).reverse();
    await enrichMessages(ctx, slice);
    return { mode: 'chat', home: overview, rid, added: slice, reset: true, more: latest.length > 50 };
  }

  const cid = paramInt(ctx.url, 'cid');
  const chan = cid
    ? await ctx.one(
        `SELECT c.space, s.public, EXISTS(SELECT 1 FROM members WHERE space = s.id AND user_id = $2) AS joined
         FROM channels c JOIN spaces s ON s.id = c.space WHERE c.id = $1`,
        [cid, ctx.uid]
      )
    : null;
  if (!chan || (!chan.public && !chan.joined)) {
    return { mode: 'space', home: overview, cid: 0, added: [], reset: false, stats: [] };
  }

  const [added, stats] = await Promise.all([
    ctx.rows(
      `SELECT p.id, p.channel, p.user_id AS "user", p.kind, p.title, p.body, p.created,
         p.pinned, p.edited::bigint AS edited, p.link_card, u.name, u.avatar, u.presence,
         (SELECT count(*)::int FROM replies WHERE post = p.id) AS replies,
         (SELECT count(*)::int FROM likes WHERE post = p.id) AS likes,
         EXISTS(SELECT 1 FROM likes WHERE post = p.id AND user_id = $2) AS liked
       FROM posts p JOIN users u ON u.id = p.user_id
       WHERE p.channel = $1 AND p.id > $3 ORDER BY p.id DESC LIMIT 31`,
      [cid, ctx.uid, after]
    ),
    ctx.rows(
      `SELECT p.id,
         (SELECT count(*)::int FROM replies WHERE post = p.id) AS replies,
         (SELECT count(*)::int FROM likes WHERE post = p.id) AS likes,
         EXISTS(SELECT 1 FROM likes WHERE post = p.id AND user_id = $2) AS liked
       FROM posts p WHERE p.channel = $1 ORDER BY p.pinned DESC, p.id DESC LIMIT 30`,
      [cid, ctx.uid]
    )
  ]);

  if (added.length > 30) {
    const fresh = await postsList(ctx, cid, 0);
    return { mode: 'space', home: overview, cid, added: fresh.items, reset: true, more: fresh.more, stats: [] };
  }
  await enrichPosts(ctx, added);
  const rxMap = await reactionsForPosts(ctx, stats.map(s => s.id));
  for (const s of stats) {
    s.reactions = rxMap.get(s.id) || [];
  }
  return { mode: 'space', home: overview, cid, added, reset: false, stats };
}
