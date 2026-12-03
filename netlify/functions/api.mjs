import {getDatabase} from '@netlify/database';
import {authenticate,currentUser,limitWrites} from '../lib/auth.mjs';
import {HttpError,fail,json,readBody} from '../lib/http.mjs';
import {home,createSpace,joinSpace,spaceDetail,createChannel,posts,likes,replies} from '../lib/community.mjs';
import {createRoom,messages} from '../lib/chat.mjs';
import {bootstrap,sync} from '../lib/sync.mjs';

const routes = [
  ['GET', /^home$/, home],
  ['GET', /^bootstrap$/, bootstrap],
  ['GET', /^sync$/, sync],
  ['POST', /^spaces$/, createSpace],
  ['POST', /^join$/, joinSpace],
  ['GET', /^spaces\/(\d+)$/, spaceDetail],
  ['POST', /^spaces\/(\d+)\/channels$/, createChannel],
  ['GET POST', /^channels\/(\d+)\/posts$/, posts],
  ['POST', /^posts\/(\d+)\/like$/, likes],
  ['GET POST', /^posts\/(\d+)\/replies$/, replies],
  ['POST', /^rooms$/, createRoom],
  ['GET POST', /^rooms\/(\d+)\/messages$/, messages]
];
let pool;

export default async function handler(request, context) {
  let db, transaction=false;
  try {
    const url=new URL(request.url), path=url.pathname.replace(/^\/api\//,'');
    const write=request.method==='POST';
    const auth=/^auth\/(login|register|logout)$/.exec(path);
    const route=routes.find(([,pattern])=>pattern.test(path));
    if (!auth && !route) fail(404,'请求失败，请重试。');
    if (auth?!write:!route[0].split(' ').includes(request.method)) fail(405,'请求失败，请重试。');
    const body=write?await readBody(request):{};
    pool ??= getDatabase().pool;
    db=await pool.connect();
    if (write) {
      await limitWrites(db,path,context.ip||'unknown');
      await db.query('BEGIN');
      transaction=true;
    }
    const headers={};
    let data;
    if (auth) {
      data=await authenticate(db,request,auth[1],body,headers);
    } else {
      const user=await currentUser(db,request);
      if (!user && (write || path.startsWith('rooms/'))) fail(401,'请先登录。');
      const rows=async(sql,params)=>(await db.query(sql,params)).rows;
      const one=async(sql,params)=>(await rows(sql,params))[0];
      const cursor=Number(url.searchParams.get('before'));
      const before=Number.isSafeInteger(cursor)&&cursor>0?Math.min(cursor,2147483647):0;
      const id=Number(route[1].exec(path)[1]||0);
      if (id>2147483647) fail(404,'请求失败，请重试。');
      data=await route[2]({user,uid:user?.id||0,rows,one,write,body,request,url,before,now:Math.floor(Date.now()/1000)},id);
    }
    if (transaction) await db.query('COMMIT');
    return json(data,200,headers);
  } catch (error) {
    if (transaction) await db.query('ROLLBACK').catch(()=>{});
    if (error instanceof HttpError) return json({error:error.message},error.status);
    // Never log request bodies, user content, cookies or connection strings.
    console.error('Yangteams API error',context.requestId,error.code||error.name);
    return json({error:'请求失败，请重试。'},500);
  } finally {db?.release();}
}

export const config={path:'/api/*'};
