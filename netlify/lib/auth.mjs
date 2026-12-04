import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { field, fail } from './http.mjs';

const derive = promisify(scrypt);
const COOKIE = '__Host-yangteams';
const ttl = 30 * 86400;
const now = () => Math.floor(Date.now() / 1000);
export const digest = value => createHash('sha256').update(value).digest('hex');

function token(request) {
  return (request.headers.get('cookie') || '')
    .split(';')
    .map(x => x.trim())
    .find(x => x.startsWith(COOKIE + '='))
    ?.slice(COOKIE.length + 1) || '';
}

export async function passwordKey(password, salt) {
  return derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const dk = await passwordKey(password, salt);
  return 'scrypt:32768:8:1$' + salt + '$' + dk.toString('hex');
}

export async function verifyPassword(password, storedHash) {
  const match = /^scrypt:32768:8:1\$([^$]+)\$([a-f0-9]{128})$/.exec(storedHash || '');
  const candidate = await passwordKey(password, match?.[1] || 'yangteams-invalid-account');
  return Boolean(match && timingSafeEqual(candidate, Buffer.from(match[2], 'hex')));
}

export async function currentUser(db, request) {
  const raw = token(request);
  if (!raw) return null;
  const ts = now();
  const row = (await db.query(
    `SELECT u.id, u.name, u.handle, u.avatar, u.presence, u.bio, u.last_seen::bigint AS last_seen
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = $1 AND s.expires > $2`,
    [digest(raw), ts]
  )).rows[0];
  if (!row) return null;
  row.last_seen = Number(row.last_seen || 0);
  return row;
}

// Outside the application transaction so failed sign-ins also consume attempts.
export async function limitWrites(pool, route, ip) {
  const register = route === 'auth/register' || route === 'auth/join-register', login = route === 'auth/login';
  const seconds = register ? 3600 : login ? 600 : 60;
  const maximum = register ? 20 : login ? 40 : 240;
  const current = now();
  const end = (Math.floor(current / seconds) + 1) * seconds;
  const key = digest([ip, register ? 'register' : login ? 'login' : 'write', end].join('|'));
  if (Math.random() < 0.05) await pool.query('DELETE FROM auth_limits WHERE expires < $1', [current]);
  const result = await pool.query(
    `INSERT INTO auth_limits VALUES($1, $2, 1)
     ON CONFLICT(bucket) DO UPDATE SET attempts = auth_limits.attempts + 1 RETURNING attempts`,
    [key, end]
  );
  if (result.rows[0].attempts > maximum) fail(429, '请求过于频繁，请稍后再试。');
}

export async function authenticate(db, request, mode, body, headers) {
  const old = token(request);
  if (old) await db.query('DELETE FROM sessions WHERE token = $1', [digest(old)]);
  const cookie = '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=';
  if (mode === 'logout') {
    headers['Set-Cookie'] = COOKIE + '=' + cookie + '0';
    return { ok: true };
  }

  const inviteCode = field(body, 'code', 80, true);
  let targetSpace = null;
  if (mode === 'join-register') {
    if (!inviteCode) fail(400, '请输入社区邀请码。');
    targetSpace = (await db.query('SELECT id FROM spaces WHERE invite = $1', [inviteCode])).rows[0];
    if (!targetSpace) fail(404, '邀请码无效，请向社区管理员确认。');
  } else if (inviteCode) {
    targetSpace = (await db.query('SELECT id FROM spaces WHERE invite = $1', [inviteCode])).rows[0];
    if (!targetSpace) fail(404, '邀请码无效，请向社区管理员确认。');
  }

  const handle = field(body, 'handle', 32).toLowerCase();
  const password = body.password;
  if (!/^[a-z0-9_]{3,32}$/.test(handle) || typeof password !== 'string' || [...password].length < 8 || [...password].length > 128) {
    fail(400, '账号需为 3–32 位字母、数字或下划线，密码需为 8–128 位。');
  }
  let uid;
  const ts = now();
  if (mode === 'register' || mode === 'join-register') {
    const name = field(body, 'name', 40);
    const existing = mode === 'join-register'
      ? (await db.query('SELECT id, password FROM users WHERE handle = $1', [handle])).rows[0]
      : null;
    if (existing && await verifyPassword(password, existing.password)) {
      uid = existing.id;
      await db.query("UPDATE users SET last_seen = $1, presence = 'online' WHERE id = $2", [ts, uid]);
    } else {
      const hash = await hashPassword(password);
      const result = await db.query(
        `INSERT INTO users(handle, name, password, presence, last_seen)
         VALUES($1, $2, $3, 'online', $4) ON CONFLICT(handle) DO NOTHING RETURNING id`,
        [handle, name, hash, ts]
      );
      if (!result.rowCount) fail(409, '这个账号已被使用，如已有账号请切换至「已有账号登录」。');
      uid = result.rows[0].id;
    }
  } else {
    const user = (await db.query('SELECT id, password FROM users WHERE handle = $1', [handle])).rows[0];
    if (!await verifyPassword(password, user?.password)) fail(401, '账号或密码不正确。');
    uid = user.id;
    await db.query("UPDATE users SET last_seen = $1, presence = CASE WHEN presence = 'offline' THEN 'online' ELSE presence END WHERE id = $2", [ts, uid]);
  }

  let joinedSid = 0;
  if (targetSpace) {
    joinedSid = targetSpace.id;
    await db.query('DELETE FROM hidden_spaces WHERE user_id = $1 AND space = $2', [uid, joinedSid]);
    await db.query("INSERT INTO members(space, user_id, role) VALUES($1, $2, 'member') ON CONFLICT DO NOTHING", [joinedSid, uid]);
    if (joinedSid !== 1) {
      const inSeed = (await db.query('SELECT 1 FROM members WHERE space = 1 AND user_id = $1', [uid])).rows[0];
      if (!inSeed) {
        await db.query('INSERT INTO hidden_spaces(user_id, space) VALUES($1, 1) ON CONFLICT DO NOTHING', [uid]);
      }
    }
  }

  const raw = randomBytes(32).toString('base64url');
  await db.query('DELETE FROM sessions WHERE expires <= $1', [ts]);
  await db.query('INSERT INTO sessions VALUES($1, $2, $3)', [digest(raw), uid, ts + ttl]);
  headers['Set-Cookie'] = COOKIE + '=' + raw + cookie + ttl;
  return { ok: true, sid: joinedSid };
}
