import { getDatabase } from '@netlify/database';
import { authenticate, currentUser, limitWrites } from '../lib/auth.mjs';
import { HttpError, fail, json, readBody } from '../lib/http.mjs';
import {
  home, createSpace, joinSpace, spaceDetail,
  createChannel, posts, likes, reactPost, replies
} from '../lib/community.mjs';
import { createRoom, messages, pinRoom, uploadRoomFiles } from '../lib/chat.mjs';
import { bootstrap, sync } from '../lib/sync.mjs';
import {
  updateSpaceSettings, manageSpaceMember, manageChannel,
  setChannelCover, uploadChannelCover, uploadChannelFiles,
  spaceMedia, serveRawFile, serveAvatar, managePost,
  createPollPost, votePoll, channelWiki, channelTasks, updateTask,
  eventsHandler, rsvpEvent, listNotifications, markNotificationsRead,
  globalSearch, updateProfile, uploadAvatar, changePassword,
  peopleDirectory, meetingsHandler, meetingSync
} from '../lib/features.mjs';
import {
  serveSampleTar, previewTeamsImport, executeTeamsImport,
  archiveBlobUpload, archiveDataSync
} from '../lib/importer.mjs';

const MULTIPART_PATHS = [
  /^channels\/\d+\/upload$/,
  /^channels\/\d+\/cover\/upload$/,
  /^rooms\/\d+\/upload$/,
  /^account\/avatar$/,
  /^import\/teams\/preview$/,
  /^import\/teams\/execute$/
];

const routes = [
  ['GET', /^home$/, home, false],
  ['GET', /^bootstrap$/, bootstrap, false],
  ['GET', /^sync$/, sync, false],
  ['POST', /^spaces$/, createSpace, true],
  ['POST', /^join$/, joinSpace, true],
  ['GET', /^spaces\/(\d+)$/, spaceDetail, false],
  ['POST', /^spaces\/(\d+)\/settings$/, updateSpaceSettings, true],
  ['POST', /^spaces\/(\d+)\/members\/(\d+)$/, (ctx, sid, m) => manageSpaceMember(ctx, sid, Number(m[2])), true],
  ['POST', /^spaces\/(\d+)\/channels$/, createChannel, true],
  ['GET', /^spaces\/(\d+)\/media$/, spaceMedia, false],
  ['POST', /^channels\/(\d+)\/manage$/, manageChannel, true],
  ['POST', /^channels\/(\d+)\/cover$/, setChannelCover, true],
  ['POST', /^channels\/(\d+)\/cover\/upload$/, uploadChannelCover, true],
  ['POST', /^channels\/(\d+)\/upload$/, uploadChannelFiles, true],
  ['GET POST', /^channels\/(\d+)\/posts$/, posts, false],
  ['POST', /^channels\/(\d+)\/polls$/, createPollPost, true],
  ['GET POST', /^channels\/(\d+)\/wiki$/, channelWiki, false],
  ['GET POST', /^channels\/(\d+)\/tasks$/, channelTasks, false],
  ['POST', /^tasks\/(\d+)$/, updateTask, true],
  ['POST', /^polls\/(\d+)\/vote$/, votePoll, true],
  ['POST', /^posts\/(\d+)\/manage$/, managePost, true],
  ['POST', /^posts\/(\d+)\/like$/, likes, true],
  ['POST', /^posts\/(\d+)\/react$/, reactPost, true],
  ['GET POST', /^posts\/(\d+)\/replies$/, replies, false],
  ['GET', /^files\/(\d+)\/raw$/, serveRawFile, false],
  ['GET', /^avatar\/(\d+)$/, serveAvatar, false],
  ['GET POST', /^events$/, eventsHandler, false],
  ['POST', /^events\/(\d+)\/rsvp$/, rsvpEvent, true],
  ['GET', /^notifications$/, listNotifications, false],
  ['POST', /^notifications\/read$/, markNotificationsRead, true],
  ['GET', /^search$/, globalSearch, false],
  ['GET', /^people$/, peopleDirectory, false],
  ['POST', /^account\/profile$/, updateProfile, true],
  ['POST', /^account\/avatar$/, uploadAvatar, true],
  ['POST', /^account\/password$/, changePassword, true],
  ['POST', /^rooms$/, createRoom, true],
  ['GET POST', /^rooms\/(\d+)\/messages$/, messages, false],
  ['POST', /^rooms\/(\d+)\/pin$/, pinRoom, true],
  ['POST', /^rooms\/(\d+)\/upload$/, uploadRoomFiles, true],
  ['GET POST', /^meetings$/, meetingsHandler, false],
  ['POST', /^meetings\/([a-z0-9-]+)\/sync$/, (ctx, _id, m) => meetingSync(ctx, m[1]), true],
  ['GET', /^import\/sample-teams\.tar$/, serveSampleTar, false],
  ['POST', /^import\/teams\/preview$/, previewTeamsImport, true],
  ['POST', /^import\/teams\/execute$/, executeTeamsImport, true],
  ['POST', /^import\/archive-blob$/, archiveBlobUpload, false],
  ['POST', /^import\/archive-sync$/, archiveDataSync, false]
];

let pool;

export default async function handler(request, context) {
  let db, transaction = false;
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\//, '');
    const write = request.method === 'POST';
    const auth = /^auth\/(login|register|logout)$/.exec(path);
    const route = routes.find(([, pattern]) => pattern.test(path));
    if (!auth && !route) fail(404, '请求失败，请重试。');
    if (auth ? !write : !route[0].split(' ').includes(request.method)) {
      fail(405, '请求失败，请重试。');
    }

    if (path === 'import/sample-teams.tar') {
      return serveSampleTar();
    }
    if (path === 'import/archive-blob') {
      return json(await archiveBlobUpload({ request, context }));
    }

    const isMultipart = write && MULTIPART_PATHS.some(re => re.test(path));
    const maxBodyBytes = path === 'import/archive-sync' ? 4.5 * 1024 * 1024 : 65536;
    const body = (write && !isMultipart) ? await readBody(request, maxBodyBytes) : {};

    pool ??= getDatabase().pool;
    db = await pool.connect();

    const tsNow = Math.floor(Date.now() / 1000);
    if (write && path !== 'import/archive-sync') {
      await limitWrites(db, path, context.ip || 'unknown');
    }
    if (write) {
      await db.query('BEGIN');
      transaction = true;
    }

    const headers = {};
    let data;
    if (auth) {
      data = await authenticate(db, request, auth[1], body, headers);
    } else {
      const user = await currentUser(db, request);
      if (user && !write && tsNow - (user.last_seen || 0) > 60) {
        await db.query('UPDATE users SET last_seen = $1 WHERE id = $2', [tsNow, user.id]).catch(() => {});
      }
      const needLogin = path !== 'import/archive-sync' && (write || route[3] || path.startsWith('rooms/'));
      if (!user && needLogin) fail(401, '请先登录。');

      const rows = async (sql, params) => (await db.query(sql, params)).rows;
      const one = async (sql, params) => (await rows(sql, params))[0];
      const cursor = Number(url.searchParams.get('before'));
      const before = Number.isSafeInteger(cursor) && cursor > 0 ? Math.min(cursor, 2147483647) : 0;
      const match = route[1].exec(path);
      const idNum = match?.[1] && /^\d+$/.test(match[1]) ? Number(match[1]) : 0;
      if (idNum > 2147483647) fail(404, '请求失败，请重试。');

      data = await route[2](
        { user, uid: user?.id || 0, rows, one, write, body, request, context, url, before, now: tsNow },
        idNum,
        match
      );
    }

    if (transaction) await db.query('COMMIT');
    if (data instanceof Response) return data;
    return json(data, 200, headers);
  } catch (error) {
    if (transaction) await db.query('ROLLBACK').catch(() => {});
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    console.error('Yangteams API error', context?.requestId, error?.code || error?.name);
    return json({ error: '请求失败，请重试。' }, 500);
  } finally {
    db?.release();
  }
}

export const config = { path: '/api/*' };
