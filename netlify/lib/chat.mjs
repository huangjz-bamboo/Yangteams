import {fail,field} from './http.mjs';

export async function createRoom(ctx) {
  const {handles}=ctx.body;
  if (!Array.isArray(handles) || handles.length<1 || handles.length>30 || handles.some(h=>typeof h!=='string'||h.length>32))
    fail(400,'请选择 1–30 位聊天成员。');
  const requested=[...new Set(handles.map(h=>h.trim().toLowerCase()))];
  const members=await ctx.rows('SELECT id FROM users WHERE handle=ANY($1::text[]) AND password IS NOT NULL',[requested]);
  if (members.length!==requested.length) fail(404,'有账号不存在或属于示例成员。');
  const ids=[...new Set([ctx.uid,...members.map(u=>u.id)])].sort((a,b)=>a-b);
  if (ids.length<2) fail(400,'请选择其他成员。');
  const pair=ids.length===2?ids.join(','):null;
  const name=field(ctx.body,'name',60,pair!==null);
  const room=await ctx.one(`INSERT INTO rooms(name,pair) VALUES($1,$2)
    ON CONFLICT(pair) DO UPDATE SET pair=EXCLUDED.pair RETURNING id`,[name,pair]);
  await ctx.rows('INSERT INTO participants SELECT $1,unnest($2::int[]) ON CONFLICT DO NOTHING',[room.id,ids]);
  return room;
}

export async function chatList(ctx,id,before=0) {
  const [items,members]=await Promise.all([
    ctx.rows(`SELECT m.id,m.room,m.user_id AS "user",m.body,m.created,u.name FROM messages m
      JOIN users u ON u.id=m.user_id WHERE m.room=$1 AND ($2::int=0 OR m.id<$2) ORDER BY m.id DESC LIMIT 51`,[id,before]),
    ctx.rows('SELECT u.name,u.handle FROM participants p JOIN users u ON u.id=p.user_id WHERE room=$1 ORDER BY u.id',[id])
  ]);
  return {items:items.slice(0,50).reverse(),more:items.length>50,members};
}

export async function messages(ctx,id) {
  if (!await ctx.one('SELECT 1 FROM participants WHERE room=$1 AND user_id=$2',[id,ctx.uid])) fail(404,'找不到此聊天。');
  if (ctx.write) {
    const text=field(ctx.body,'body',6000);
    const row=await ctx.one('INSERT INTO messages(room,user_id,body,created) VALUES($1,$2,$3,$4) RETURNING id',
      [id,ctx.uid,text,ctx.now]);
    return {id:row.id,item:{id:row.id,room:id,user:ctx.uid,body:text,created:ctx.now,name:ctx.user.name}};
  }
  return chatList(ctx,id,ctx.before);
}
