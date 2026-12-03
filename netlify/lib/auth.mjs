import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { field, fail } from './http.mjs';
const derive = promisify(scrypt);
const COOKIE = '__Host-yangteams';
const ttl = 30 * 86400;
const now = () => Math.floor(Date.now()/1000);
const digest = value => createHash('sha256').update(value).digest('hex');

function token(request) {
  return (request.headers.get('cookie') || '').split(';').map(x=>x.trim())
    .find(x=>x.startsWith(COOKIE+'='))?.slice(COOKIE.length+1) || '';
}

async function passwordKey(password, salt) {
  return derive(password, salt, 64, {N:32768,r:8,p:1,maxmem:64*1024*1024});
}

export async function currentUser(db, request) {
  const raw = token(request);
  if (!raw) return null;
  return (await db.query('SELECT u.id,u.name,u.handle FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=$1 AND s.expires>$2',
    [digest(raw),now()])).rows[0] || null;
}

// Outside the application transaction so failed sign-ins also consume attempts.
export async function limitWrites(pool, route, ip) {
  const register = route === 'auth/register', login = route === 'auth/login';
  const seconds = register ? 3600 : login ? 600 : 60;
  const maximum = register ? 10 : login ? 30 : 120;
  const current = now();
  const end = (Math.floor(current/seconds)+1)*seconds;
  const key = digest([ip,register?'register':login?'login':'write',end].join('|'));
  if (Math.random() < 0.05) await pool.query('DELETE FROM auth_limits WHERE expires < $1', [current]);
  const result = await pool.query(`INSERT INTO auth_limits VALUES($1,$2,1)
    ON CONFLICT(bucket) DO UPDATE SET attempts=auth_limits.attempts+1 RETURNING attempts`, [key,end]);
  if (result.rows[0].attempts > maximum) fail(429, '请求过于频繁，请稍后再试。');
}

export async function authenticate(db, request, mode, body, headers) {
  const old = token(request);
  if (old) await db.query('DELETE FROM sessions WHERE token=$1', [digest(old)]);
  const cookie = '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=';
  if (mode === 'logout') {
    headers['Set-Cookie'] = COOKIE + '=' + cookie + '0';
    return {ok:true};
  }
  const handle = field(body,'handle',32).toLowerCase(), password = body.password;
  if (!/^[a-z0-9_]{3,32}$/.test(handle) || typeof password!=='string' || [...password].length<8 || [...password].length>128)
    fail(400,'账号需为 3–32 位字母、数字或下划线，密码需为 8–128 位。');
  let uid;
  if (mode === 'register') {
    const name=field(body,'name',40), salt=randomBytes(16).toString('hex');
    const hash='scrypt:32768:8:1$'+salt+'$'+(await passwordKey(password,salt)).toString('hex');
    const result=await db.query('INSERT INTO users(handle,name,password) VALUES($1,$2,$3) ON CONFLICT(handle) DO NOTHING RETURNING id',[handle,name,hash]);
    if (!result.rowCount) fail(409,'这个账号已被使用。');
    uid=result.rows[0].id;
  } else {
    const user=(await db.query('SELECT id,password FROM users WHERE handle=$1',[handle])).rows[0];
    const match=/^scrypt:32768:8:1\$([^$]+)\$([a-f0-9]{128})$/.exec(user?.password || '');
    const candidate=await passwordKey(password,match?.[1] || 'yangteams-invalid-account');
    if (!match || !timingSafeEqual(candidate,Buffer.from(match[2],'hex'))) fail(401,'账号或密码不正确。');
    uid=user.id;
  }
  const raw=randomBytes(32).toString('base64url');
  await db.query('DELETE FROM sessions WHERE expires<=$1',[now()]);
  await db.query('INSERT INTO sessions VALUES($1,$2,$3)',[digest(raw),uid,now()+ttl]);
  headers['Set-Cookie']=COOKIE+'='+raw+cookie+ttl;
  return {ok:true};
}
