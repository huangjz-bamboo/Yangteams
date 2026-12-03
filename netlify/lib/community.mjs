import {randomBytes} from 'node:crypto';
import {fail,field} from './http.mjs';

async function space(ctx,id,membership=false) {
  const {one,uid}=ctx;
  const info=await one(`SELECT s.*,EXISTS(SELECT 1 FROM members WHERE space=s.id AND user_id=$2) AS joined
    FROM spaces s WHERE s.id=$1`,[id,uid]);
  if (!info || (!info.public && !info.joined)) fail(404,'找不到这个社区。');
  if (membership && !info.joined) fail(403,'请先加入社区。');
  if (info.owner!==uid) delete info.invite;
  return info;
}

async function channel(ctx,id) {
  const row=await ctx.one(`SELECT c.space, s.public, EXISTS(SELECT 1 FROM members WHERE space=s.id AND user_id=$2) AS joined
    FROM channels c JOIN spaces s ON s.id=c.space WHERE c.id=$1`,[id,ctx.uid]);
  if (!row) fail(404,'频道不存在。');
  if (!row.public && !row.joined) fail(404,'找不到这个社区。');
  if (ctx.write && !row.joined) fail(403,'请先加入社区。');
  return row;
}

async function post(ctx,id) {
  const row=await ctx.one(`SELECT p.channel, s.public, EXISTS(SELECT 1 FROM members WHERE space=s.id AND user_id=$2) AS joined
    FROM posts p JOIN channels c ON c.id=p.channel JOIN spaces s ON s.id=c.space WHERE p.id=$1`,[id,ctx.uid]);
  if (!row) fail(404,'帖子不存在。');
  if (!row.public && !row.joined) fail(404,'找不到这个社区。');
  if (ctx.write && !row.joined) fail(403,'请先加入社区。');
  return row;
}

export async function home(ctx) {
  const {rows,uid,user}=ctx;
  const [spaces,rooms]=await Promise.all([
    rows(`SELECT s.id,s.name,s.public,m.user_id IS NOT NULL AS joined FROM spaces s
      LEFT JOIN members m ON m.space=s.id AND m.user_id=$1 WHERE s.public=1 OR m.user_id IS NOT NULL ORDER BY s.id`,[uid]),
    uid ? rows(`SELECT r.id,CASE WHEN r.pair IS NULL THEN r.name ELSE (SELECT u.name FROM participants other
      JOIN users u ON u.id=other.user_id WHERE other.room=r.id AND other.user_id<>$1) END AS name,
      (SELECT MAX(id) FROM messages WHERE room=r.id) AS latest
      FROM participants p JOIN rooms r ON r.id=p.room WHERE p.user_id=$1 ORDER BY latest DESC NULLS LAST,r.id DESC`,[uid]) : Promise.resolve([])
  ]);
  return {user,spaces,rooms};
}

export async function createSpace(ctx) {
  const {one,rows,body,uid}=ctx;
  const result=await one('INSERT INTO spaces(name,description,owner,invite) VALUES($1,$2,$3,$4) RETURNING id',
    [field(body,'name',45),field(body,'description',240,true),uid,randomBytes(16).toString('base64url')]);
  await rows('INSERT INTO members VALUES($1,$2)',[result.id,uid]);
  const name=ctx.request.headers.get('accept-language')?.toLowerCase().startsWith('en')?'General':'综合讨论';
  await rows('INSERT INTO channels(space,name) VALUES($1,$2)',[result.id,name]);
  return result;
}

export async function joinSpace(ctx) {
  const code=field(ctx.body,'code',80);
  const result=await ctx.one("SELECT id FROM spaces WHERE (public=1 AND $1='public') OR invite=$1",[code]);
  if (!result) fail(404,'邀请码无效，请向社区创建者确认。');
  await ctx.rows('INSERT INTO members VALUES($1,$2) ON CONFLICT DO NOTHING',[result.id,ctx.uid]);
  return result;
}

export async function spaceDetail(ctx,id) {
  const row=await ctx.one(`SELECT s.*, EXISTS(SELECT 1 FROM members WHERE space=s.id AND user_id=$2) AS joined,
    COALESCE((SELECT json_agg(json_build_object('id',c.id,'name',c.name) ORDER BY c.id) FROM channels c WHERE c.space=s.id),'[]'::json) AS channels,
    COALESCE((SELECT json_agg(json_build_object('id',u.id,'name',u.name,'handle',u.handle,'contact',(u.password IS NOT NULL)) ORDER BY u.id)
      FROM users u JOIN members m ON m.user_id=u.id WHERE m.space=s.id),'[]'::json) AS members
    FROM spaces s WHERE s.id=$1`,[id,ctx.uid]);
  if (!row || (!row.public && !row.joined)) fail(404,'找不到这个社区。');
  const {channels,members,...info}=row;
  if (info.owner!==ctx.uid) delete info.invite;
  return {space:info,channels,members};
}

export async function createChannel(ctx,id) {
  if ((await space(ctx,id,true)).owner!==ctx.uid) fail(403,'只有社区创建者可以添加频道。');
  const name=field(ctx.body,'name',40);
  const row=await ctx.one('INSERT INTO channels(space,name) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',[id,name]);
  if (!row) fail(409,'频道名称已存在。');
  return {id:row.id,item:{id:row.id,name}};
}

export async function postsList(ctx,id,before=0) {
  const items=await ctx.rows(`SELECT p.id,p.channel,p.user_id AS "user",p.kind,p.title,p.body,p.created,u.name,
    (SELECT count(*)::int FROM replies WHERE post=p.id) AS replies,(SELECT count(*)::int FROM likes WHERE post=p.id) AS likes,
    EXISTS(SELECT 1 FROM likes WHERE post=p.id AND user_id=$2) AS liked
    FROM posts p JOIN users u ON u.id=p.user_id WHERE p.channel=$1 AND ($3::int=0 OR p.id<$3) ORDER BY p.id DESC LIMIT 31`,
    [id,ctx.uid,before]);
  return {items:items.slice(0,30),more:items.length>30};
}

export async function posts(ctx,id) {
  await channel(ctx,id);
  const {body,uid,user}=ctx;
  if (ctx.write) {
    const kind=field(body,'kind',16);
    if (!['post','announcement'].includes(kind)) fail(400,'发布类型无效。');
    const title=field(body,'title',120,kind==='post');
    const text=field(body,'body',6000);
    const row=await ctx.one('INSERT INTO posts(channel,user_id,kind,title,body,created) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [id,uid,kind,title,text,ctx.now]);
    return {id:row.id,item:{id:row.id,channel:id,user:uid,kind,title,body:text,created:ctx.now,name:user.name,replies:0,likes:0,liked:false}};
  }
  return postsList(ctx,id,ctx.before);
}

export async function likes(ctx,id) {
  await post(ctx,id);
  const liked=ctx.body.liked===true;
  await ctx.rows(liked?'INSERT INTO likes VALUES($1,$2) ON CONFLICT DO NOTHING':'DELETE FROM likes WHERE post=$1 AND user_id=$2',[id,ctx.uid]);
  const count=await ctx.one('SELECT count(*)::int AS likes FROM likes WHERE post=$1',[id]);
  return {ok:true,liked,likes:count.likes};
}

export async function replies(ctx,id) {
  await post(ctx,id);
  if (ctx.write) {
    const text=field(ctx.body,'body',6000);
    const row=await ctx.one('INSERT INTO replies(post,user_id,body,created) VALUES($1,$2,$3,$4) RETURNING id',[id,ctx.uid,text,ctx.now]);
    const count=await ctx.one('SELECT count(*)::int AS replies FROM replies WHERE post=$1',[id]);
    return {ok:true,replies:count.replies,item:{id:row.id,post:id,user:ctx.uid,body:text,created:ctx.now,name:ctx.user.name}};
  }
  const items=await ctx.rows(`SELECT r.id,r.post,r.user_id AS "user",r.body,r.created,u.name FROM replies r
    JOIN users u ON u.id=r.user_id WHERE r.post=$1 ORDER BY r.id`,[id]);
  return {items};
}
