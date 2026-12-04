import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { deflateSync, gunzipSync } from 'node:zlib';
import { fail, readMultipart, verifyOrigin } from './http.mjs';
import { PHOTO_EXTS, extOf, guessMime, inspectImage, saveBlobBuffer, uploadStore } from './blobs.mjs';
import { buildLinkCard } from './community.mjs';

const TEAMS_EXPORT_PORTAL_URL = 'https://teams.live.com/dataexport';
const TEAMS_EXPORT_DOC_URL = 'https://support.microsoft.com/en-us/teams/personal/files-search/export-or-delete-your-data-in-microsoft-teams-personal';

const SKIP_TYPES = new Set([
  'ThreadActivity/AddMember', 'ThreadActivity/DeleteMember', 'ThreadActivity/TopicUpdate',
  'ThreadActivity/TopicTopicUpdated', 'ThreadActivity/TopicDeleted', 'ThreadActivity/MemberJoined',
  'ThreadActivity/HistoryDisclosedUpdate', 'ThreadActivity/JoiningEnabledUpdate',
  'Event/Call', 'Control/Typing', 'Control/ClearTyping', 'Control/LiveState'
]);

const EMOTION_MAP = {
  like: 'thumbs_up', yes: 'thumbs_up', heart: 'red_heart', rainbowheart2: 'red_heart',
  loveletter: 'red_heart', handsinair: 'raising_hands', salute: 'raising_hands',
  '1f4af_hundredpointssymbol': 'raising_hands', laugh: 'face_with_tears_of_joy',
  surprised: 'face_with_open_mouth', '1f92f_explodinghead': 'face_with_open_mouth',
  '1f440_eyes': 'face_with_open_mouth', fire: 'fire', launch: 'party_popper',
  '1f393_graduationcap': 'party_popper', hearteyes: 'smiling_face_with_hearts',
  stareyes: 'smiling_face_with_hearts', think: 'thinking_face', pensive: 'thinking_face',
  idea: 'thinking_face', '1f4d6_openbook': 'clapping_hands', ok: 'clapping_hands', fistbump: 'clapping_hands'
};

const INLINE_EMOJI_MAP = {
  like: '👍', yes: '👍', heart: '❤️', rainbowheart2: '❤️', loveletter: '💌',
  handsinair: '🙌', salute: '🫡', '1f4af_hundredpointssymbol': '💯',
  '1f440_eyes': '👀', '1f9d0_facewithmonocle': '🧐', '1f4ab_dizzysymbol': '💫',
  '2620_skullandcrossbones': '☠️', rofl: '🤣', laugh: '😂', sweatgrinning: '😅',
  cry: '😢', cool: '😎', think: '🤔', pensive: '😔', surprised: '😮',
  highfive: '🙏', xmastree: '🎄', devil: '😈', rock: '🤘', fire: '🔥', launch: '🚀', party: '🎉'
};

const ALLOWED_MEDIA_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.md', '.txt', '.csv',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip'
]);

function unescapeHtml(str = '') {
  return String(str)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function skypeEmoji(key = '', alt = '') {
  const k = key.trim().toLowerCase();
  if (INLINE_EMOJI_MAP[k]) return INLINE_EMOJI_MAP[k];
  const m = /^([0-9a-f]{4,5})(?:_|$)/.exec(k);
  if (m) {
    const cp = parseInt(m[1], 16);
    if (cp >= 0x2000 && cp <= 0x1faff) return String.fromCodePoint(cp);
  }
  const a = unescapeHtml(alt).trim();
  if (a && !/^[\x00-\x7f]+$/.test(a) && [...a].length <= 4) return a;
  return '';
}

function cleanTeamsHtml(raw) {
  if (!raw) return '';
  if (typeof raw === 'object') return JSON.stringify(raw).slice(0, 400);
  let text = String(raw);
  text = text.replace(/<img\b[^>]*itemtype=["']http:\/\/schema\.skype\.com\/AMSImage["'][^>]*>/gi, '');
  text = text.replace(/<span\b[^>]*type=["']\(([^)]+)\)["'][^>]*>[\s\S]*?<\/span>/gi, (_, k) => skypeEmoji(k));
  text = text.replace(/<img\b[^>]*itemtype=["']http:\/\/schema\.skype\.com\/Emoji["'][^>]*>/gi, tag => {
    const iid = /itemid=["']([^"']+)["']/i.exec(tag);
    const alt = /alt=["']([^"']*)["']/i.exec(tag);
    return skypeEmoji(iid?.[1] || '', alt?.[1] || '');
  });
  text = text.replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, rawHref, rawLabel) => {
    let href = unescapeHtml(rawHref).trim();
    if (href.toLowerCase().includes('safelinks.protection.outlook.com')) {
      try {
        const u = new URL(href).searchParams.get('url');
        if (u) href = decodeURIComponent(u).trim();
      } catch {}
    }
    const label = unescapeHtml(rawLabel.replace(/<[^>]+>/g, '')).trim();
    if (!label || label.includes(href) || /^(https?:\/\/|www\.)/i.test(label)) return href;
    return `${label} (${href})`;
  });
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
    const code = unescapeHtml(inner.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/```/g, "'''").trim();
    return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : '';
  });
  text = text.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, tbl) => {
    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let trM;
    while ((trM = trRe.exec(tbl)) !== null) {
      const cells = [];
      const tdRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let tdM;
      while ((tdM = tdRe.exec(trM[1])) !== null) {
        const c = unescapeHtml(tdM[1].replace(/<br\s*\/?>|<\/(?:p|div|li)\s*>/gi, ' ').replace(/<[^>]+>/g, ''))
          .replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
        cells.push(c);
      }
      if (cells.some(Boolean)) rows.push(cells);
    }
    if (!rows.length) return '';
    const cols = Math.max(...rows.map(r => r.length));
    const pad = r => Array.from({ length: cols }, (_, i) => r[i] || '');
    const out = [
      '| ' + pad(rows[0]).join(' | ') + ' |',
      '| ' + Array(cols).fill('---').join(' | ') + ' |',
      ...rows.slice(1).map(r => '| ' + pad(r).join(' | ') + ' |')
    ];
    return '\n\n' + out.join('\n') + '\n\n';
  });
  text = text.replace(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi, (_, h) => {
    const c = unescapeHtml(h.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    return c ? `\n\n## ${c}\n\n` : '\n';
  });
  text = text.replace(/<h[3-6]\b[^>]*>([\s\S]*?)<\/h[3-6]>/gi, (_, h) => {
    const c = unescapeHtml(h.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    return c ? `\n\n### ${c}\n\n` : '\n';
  });
  text = text.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, b) => '\n> ' + b.replace(/<[^>]+>/g, '').trim() + '\n');
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li|tr)\s*>/gi, '\n').replace(/<li\b[^>]*>/gi, '• ');
  text = text.replace(/<ss\s+type=["'][^"']+["'][^>]*>([\s\S]*?)<\/ss>/gi, (_, s) => s || '');
  text = unescapeHtml(text.replace(/<[^>]+>/g, '')).replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

function parseIsoTs(val) {
  if (!val) return Math.floor(Date.now() / 1000);
  if (typeof val === 'number') return val > 1e11 ? Math.floor(val / 1000) : Math.floor(val);
  const s = String(val).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 1e11 ? Math.floor(n / 1000) : n;
  }
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? Math.floor(Date.now() / 1000) : Math.floor(ms / 1000);
}

function parseTarBuffer(buf) {
  const entries = [];
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every(b => b === 0)) break;
    let name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    if (prefix) name = prefix + '/' + name;
    const sizeOct = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOct || '0', 8) || 0;
    const typeFlag = header[156];
    const dataStart = offset + 512;
    if ((typeFlag === 0 || typeFlag === 48) && size > 0 && dataStart + size <= buf.length) {
      entries.push({ name: name.replace(/\\/g, '/'), data: buf.subarray(dataStart, dataStart + size) });
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function extractArchiveBundle(filename, buf) {
  const lower = (filename || '').toLowerCase();
  const mediaFiles = new Map();
  let rawJson = null;

  if (lower.endsWith('.json')) {
    rawJson = buf;
  } else {
    let tarBuf = buf;
    if (lower.endsWith('.gz') || lower.endsWith('.tgz') || (buf[0] === 0x1f && buf[1] === 0x8b)) {
      tarBuf = gunzipSync(buf);
    }
    for (const entry of parseTarBuffer(tarBuf)) {
      if (entry.name.endsWith('messages.json')) {
        rawJson = entry.data;
      } else if (('/' + entry.name).includes('/media/') && ALLOWED_MEDIA_EXTS.has(extOf(entry.name))) {
        const base = entry.name.split('/').pop();
        mediaFiles.set(base, Buffer.from(entry.data));
      }
    }
  }
  if (!rawJson) fail(400, '归档中未找到 messages.json 文件（公网在线直传支持 .tar / .tar.gz / messages.json）。');
  let data;
  try {
    const txt = rawJson.toString('utf8').replace(/^\uFEFF/, '');
    data = JSON.parse(txt);
  } catch {
    fail(400, 'messages.json 解析失败，请确认是有效的 Teams 导出文件。');
  }
  if (!data || !Array.isArray(data.conversations)) fail(400, 'JSON 结构缺少 conversations 列表。');
  return { data, mediaFiles };
}

function stripObjId(base) {
  const m = /^(.+?)(?:\.\d+)?\.[a-z0-9]+$/i.exec(base);
  return m ? m[1] : base;
}

function parseTeamsArchive(filename, buf) {
  const { data, mediaFiles } = extractArchiveBundle(filename, buf);
  const exporterId = String(data.userId || '');
  const exportDate = String(data.exportDate || '');
  const objMap = new Map();
  for (const k of mediaFiles.keys()) {
    objMap.set(k, k);
    objMap.set(stripObjId(k), k);
  }

  const parsedConvs = [];
  let defaultSpaceName = '', defaultSpaceDesc = '', defaultGuidelines = '', defaultSpaceIconKey = '';

  for (let idx = 0; idx < data.conversations.length; idx++) {
    const conv = data.conversations[idx];
    if (!conv || typeof conv !== 'object') continue;
    const cidRaw = String(conv.id || `conv-${idx}`);
    const props = conv.threadProperties && typeof conv.threadProperties === 'object' ? conv.threadProperties : {};
    let name = String(conv.displayName || props.topic || props.spaceThreadTopic || '').trim();
    const memberCount = Number(props.membercount || 0);
    if (cidRaw.includes('stream01_') && memberCount <= 1 && !name) continue;
    const rawMsgs = Array.isArray(conv.MessageList) ? conv.MessageList : (Array.isArray(conv.messages) ? conv.messages : []);
    const isChat = cidRaw.includes('uni01_') || cidRaw.includes('meeting_') ||
      (props.consumptionhorizons != null && memberCount <= 2 && !cidRaw.includes('@thread.tacv2'));
    const isChannel = !isChat;

    let iconMediaKey = '';
    const picRaw = String(props.picture || '').trim();
    if (picRaw) {
      const pm = /\/objects\/([0-9a-zA-Z_-]+)\//.exec(picRaw);
      if (pm) iconMediaKey = objMap.get(pm[1]) || '';
    }
    if (isChannel && !defaultSpaceName && (props.description || props.guidelines)) {
      defaultSpaceName = name;
      defaultSpaceDesc = String(props.description || '').trim();
      defaultGuidelines = String(props.guidelines || '').trim();
      if (iconMediaKey) defaultSpaceIconKey = iconMediaKey;
    }

    const cleaned = [];
    const authors = new Set();
    for (const m of rawMsgs) {
      if (!m || typeof m !== 'object') continue;
      const mtype = String(m.messagetype || 'Text');
      if (SKIP_TYPES.has(mtype) || mtype.startsWith('ThreadActivity/') || mtype.startsWith('Control/') || mtype.startsWith('Event/')) continue;
      let mProps = m.properties || {};
      if (typeof mProps === 'string') {
        try { mProps = JSON.parse(mProps); } catch { mProps = {}; }
      }
      if (mProps.deletetime || mProps.hardDeleteTime || mProps.adminDelete) continue;
      const rawStr = typeof m.content === 'string' ? m.content : '';
      const body = cleanTeamsHtml(m.content);
      const title = cleanTeamsHtml(mProps.title || mProps.subject || '').slice(0, 120);
      const midRaw = String(m.id || createHash('sha1').update(`${cidRaw}:${m.originalarrivaltime}:${body}`).digest('hex').slice(0, 16));

      const matchedMedia = [];
      if (Array.isArray(m.amsreferences)) {
        for (const ref of m.amsreferences) {
          const mk = objMap.get(String(ref));
          if (mk && !matchedMedia.includes(mk)) matchedMedia.push(mk);
        }
      }
      for (const match of rawStr.matchAll(/\/objects\/([0-9a-zA-Z_-]+)\//g)) {
        const mk = objMap.get(match[1]);
        if (mk && !matchedMedia.includes(mk)) matchedMedia.push(mk);
      }
      if (!matchedMedia.length) {
        for (const mk of mediaFiles.keys()) {
          if ((mk.includes(midRaw) || rawStr.includes(mk)) && !matchedMedia.includes(mk)) matchedMedia.push(mk);
        }
      }
      if (!body && !title && !matchedMedia.length) continue;

      const isSelf = Boolean(exporterId && String(m.from || '').includes(exporterId));
      const senderDn = String(m.displayName || '').trim();
      const sender = isSelf ? '我（导出账号）' : (senderDn && senderDn !== 'Unknown User' ? senderDn : '社区原成员');
      const senderKey = isSelf ? '__self__' : (senderDn && senderDn !== 'Unknown User' ? senderDn : '__anon__');
      authors.add(sender);

      const reactions = [];
      let emoList = mProps.emotions;
      if (typeof emoList === 'string') { try { emoList = JSON.parse(emoList); } catch { emoList = null; } }
      if (Array.isArray(emoList)) {
        for (const emo of emoList) {
          const k = String(emo?.key || '').toLowerCase();
          const slug = EMOTION_MAP[k];
          if (slug && Array.isArray(emo.users) && emo.users.length) {
            reactions.push([slug, emo.users.map((u, i) => [u?.DisplayName || `__anon_${i}__`, u?.DisplayName || '社区原成员'])]);
          }
        }
      }

      cleaned.push({
        mid_raw: midRaw,
        source_key: `teams:${cidRaw}:${midRaw}`,
        sender,
        sender_key: senderKey,
        is_self: isSelf,
        title,
        body,
        created: parseIsoTs(m.originalarrivaltime || mProps.composetime || m.composetime || m.version),
        reactions,
        media_keys: matchedMedia
      });
    }
    if (!cleaned.length) continue;
    cleaned.sort((a, b) => a.created - b.created || a.source_key.localeCompare(b.source_key));
    if (!name) name = `Teams 会话 ${idx + 1}`;
    parsedConvs.push({
      conv_id: cidRaw,
      name: name.slice(0, 40),
      kind: isChannel ? 'channel' : 'chat',
      icon_media_key: iconMediaKey,
      description: String(props.description || '').trim(),
      guidelines: String(props.guidelines || '').trim(),
      message_count: cleaned.length,
      post_count: isChannel ? cleaned.length : 0,
      reply_count: 0,
      authors: [...authors].sort(),
      first_ts: cleaned[0].created,
      last_ts: cleaned.at(-1).created,
      messages: cleaned
    });
  }
  if (!defaultSpaceName) {
    const firstCh = parsedConvs.find(c => c.kind === 'channel');
    defaultSpaceName = firstCh ? firstCh.name : 'Teams 历史归档';
    if (firstCh && !defaultSpaceIconKey) defaultSpaceIconKey = firstCh.icon_media_key || '';
  }
  return {
    exporter_id: exporterId,
    export_date: exportDate,
    default_space_name: defaultSpaceName.slice(0, 45),
    default_space_desc: defaultSpaceDesc,
    default_guidelines: defaultGuidelines,
    default_space_icon_key: defaultSpaceIconKey,
    conversations: parsedConvs,
    media_files: mediaFiles
  };
}

function makeSamplePng() {
  const w = 160, h = 96;
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    row[0] = 0;
    for (let x = 0; x < w; x++) {
      const off = 1 + x * 3;
      row[off] = 224; row[off + 1] = 231; row[off + 2] = 252;
    }
    rows.push(row);
  }
  const raw = Buffer.concat(rows);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = b => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (tag, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const tb = Buffer.from(tag, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
    return Buffer.concat([len, tb, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function tarEntry(name, contentBuf) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = 48; // '0'
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const pad = (512 - (contentBuf.length % 512)) % 512;
  return Buffer.concat([header, contentBuf, Buffer.alloc(pad, 0)]);
}

export function serveSampleTar() {
  const sampleJson = {
    userId: '8:live:yang_researcher',
    exportDate: '2026-12-01T08:00:00.000Z',
    conversations: [
      {
        id: '19:meso_lounge@thread.tacv2',
        displayName: '学术灌水 Lounge',
        threadProperties: { productType: 'Community', spaceThreadTopic: '学术灌水 Lounge' },
        MessageList: [
          {
            id: '1764403200001',
            from: '8:live:yang_yousef',
            displayName: 'Yang Yousef',
            messagetype: 'RichText/Html',
            properties: {
              title: '迁移通知｜Teams 历史归档样本',
              emotions: [{ key: 'like', users: [{ time: 1764406800100, DisplayName: 'Lin Xiaoli' }] }]
            },
            content: '<p>大家好！这是从原版 Teams 导出的社区频道历史样本，包含富文本链接 <a href="https://arxiv.org">arXiv 预印本库</a> 与配图附件 media_sample_chart.png。</p>',
            originalarrivaltime: '2026-11-29T09:20:00.000Z'
          },
          {
            id: '1764406800002',
            from: '8:live:lin_member',
            displayName: 'Lin Xiaoli',
            messagetype: 'RichText/Html',
            content: '<p>收到！时间轴、原作者姓名和图片都能一起完整迁入 Yangteams。</p>',
            originalarrivaltime: '2026-11-29T10:20:00.000Z'
          }
        ]
      },
      {
        id: '19:reading_seminar@thread.v2',
        displayName: '文献研讨组',
        MessageList: [
          {
            id: '1764493200003',
            from: '8:live:chen_member',
            displayName: 'Chen Yu',
            messagetype: 'Text',
            content: '下周读书会的 PDF 提纲我已经整理好了，迁移后直接在文件时间轴就能查到。',
            originalarrivaltime: '2026-11-30T14:00:00.000Z'
          }
        ]
      }
    ]
  };
  const jsonBuf = Buffer.from(JSON.stringify(sampleJson, null, 2), 'utf8');
  const pngBuf = makeSamplePng();
  const tar = Buffer.concat([
    tarEntry('messages.json', jsonBuf),
    tarEntry('media/1764403200001_media_sample_chart.png', pngBuf),
    Buffer.alloc(1024, 0)
  ]);
  return new Response(tar, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-tar',
      'Content-Disposition': 'attachment; filename="sample-teams-export.tar"',
      'Cache-Control': 'no-store'
    }
  });
}

export async function previewTeamsImport(ctx) {
  const form = await readMultipart(ctx.request);
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') fail(400, '请选择 Teams 导出的 .tar 或 messages.json 文件。');
  if (file.size > 4.5 * 1024 * 1024) fail(413, '公网浏览器单次直传归档需在 4.5 MB 以内；大型归档请使用命令行导入同步工具。');
  const buf = Buffer.from(await file.arrayBuffer());
  const parsed = parseTeamsArchive(file.name || 'export.tar', buf);
  const existingRows = await ctx.rows('SELECT source_key FROM import_records', []);
  const existingKeys = new Set(existingRows.map(r => r.source_key));
  let totalMsgs = 0, dupMsgs = 0;
  const convs = parsed.conversations.map(c => {
    const dups = c.messages.filter(m => existingKeys.has(m.source_key)).length;
    totalMsgs += c.message_count;
    dupMsgs += dups;
    return {
      conv_id: c.conv_id, name: c.name, kind: c.kind,
      message_count: c.message_count, post_count: c.post_count, reply_count: c.reply_count,
      new_count: c.message_count - dups, duplicate_count: dups,
      authors: c.authors.slice(0, 6), first_ts: c.first_ts, last_ts: c.last_ts
    };
  });
  return {
    ok: true,
    report: {
      export_portal_url: TEAMS_EXPORT_PORTAL_URL,
      export_doc_url: TEAMS_EXPORT_DOC_URL,
      exporter_id: parsed.exporter_id,
      export_date: parsed.export_date,
      default_space_name: parsed.default_space_name,
      total_conversations: convs.length,
      total_messages: totalMsgs,
      new_messages: totalMsgs - dupMsgs,
      duplicate_messages: dupMsgs,
      media_count: parsed.media_files.size,
      conversations: convs
    }
  };
}

async function resolveHistoricalUser(ctx, senderKey, displayName, selfUid, cacheMap) {
  if (senderKey === '__self__') return selfUid;
  if (cacheMap.has(senderKey)) return cacheMap.get(senderKey);
  let slug = senderKey.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!slug || slug.length < 2) slug = createHash('sha1').update(senderKey).digest('hex').slice(0, 10);
  const handle = ('tm_' + slug).slice(0, 30);
  let row = await ctx.one('SELECT id FROM users WHERE handle = $1', [handle]);
  if (!row) {
    row = await ctx.one(
      "INSERT INTO users(handle, name, password, presence, bio) VALUES($1, $2, NULL, 'offline', 'Teams 历史归档成员') RETURNING id",
      [handle, (displayName || '社区原成员').slice(0, 40)]
    );
  }
  cacheMap.set(senderKey, row.id);
  return row.id;
}

export async function executeTeamsImport(ctx) {
  const form = await readMultipart(ctx.request);
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') fail(400, '请选择 Teams 导出的 .tar 或 messages.json 文件。');
  if (file.size > 4.5 * 1024 * 1024) fail(413, '公网浏览器单次直传归档需在 4.5 MB 以内。');
  const buf = Buffer.from(await file.arrayBuffer());
  const parsed = parseTeamsArchive(file.name || 'export.tar', buf);
  if (!parsed.conversations.length) fail(400, '归档中没有可导入的有效消息。');

  const targetSid = Number(form.get('target_sid') || 0);
  const spaceName = String(form.get('space_name') || '').trim();
  let sid = 0;
  if (targetSid > 0) {
    const sp = await ctx.one('SELECT id, owner FROM spaces WHERE id = $1', [targetSid]);
    if (!sp || sp.owner !== ctx.uid) fail(403, '只能导入到你创建的社区，或选择新建归档社区。');
    sid = targetSid;
  } else {
    const chosen = (!spaceName || spaceName === 'Teams 历史归档') ? (parsed.default_space_name || 'Teams 历史归档社区') : spaceName;
    const existingSp = await ctx.one('SELECT id FROM spaces WHERE owner = $1 AND name = $2', [ctx.uid, chosen.slice(0, 45)]);
    if (existingSp) {
      sid = existingSp.id;
    } else {
      const created = await ctx.one(
        'INSERT INTO spaces(name, description, owner, invite, public) VALUES($1, $2, $3, $4, 0) RETURNING id',
        [chosen.slice(0, 45), `由 ${ctx.user.name} 从 Microsoft Teams 迁入的历史归档。`, ctx.uid, randomBytes(12).toString('base64url')]
      );
      sid = created.id;
      await ctx.rows("INSERT INTO members(space, user_id, role) VALUES($1, $2, 'owner') ON CONFLICT DO NOTHING", [sid, ctx.uid]);
    }
  }

  const existingRecs = await ctx.rows('SELECT source_key FROM import_records', []);
  const existingSet = new Set(existingRecs.map(r => r.source_key));
  const chanRows = await ctx.rows('SELECT id, name FROM channels WHERE space = $1', [sid]);
  const chanMap = new Map(chanRows.map(r => [r.name, r.id]));
  const userCache = new Map();

  let importedPosts = 0, importedMedia = 0, skippedDups = 0, createdChannels = 0;
  for (const conv of parsed.conversations.filter(c => c.kind === 'channel')) {
    const cname = conv.name.slice(0, 36) || '综合讨论';
    let cid = chanMap.get(cname);
    if (!cid) {
      const crow = await ctx.one('INSERT INTO channels(space, name) VALUES($1, $2) RETURNING id', [sid, cname]);
      cid = crow.id;
      chanMap.set(cname, cid);
      createdChannels++;
    }
    for (const m of conv.messages) {
      if (existingSet.has(m.source_key)) {
        skippedDups++;
        continue;
      }
      const authorUid = await resolveHistoricalUser(ctx, m.sender_key, m.sender, ctx.uid, userCache);
      if (authorUid !== ctx.uid) {
        await ctx.rows("INSERT INTO members(space, user_id, role) VALUES($1, $2, 'member') ON CONFLICT DO NOTHING", [sid, authorUid]);
      }
      const card = buildLinkCard(m.body);
      const prow = await ctx.one(
        "INSERT INTO posts(channel, user_id, kind, title, body, created, link_card) VALUES($1, $2, 'post', $3, $4, $5, $6) RETURNING id",
        [cid, authorUid, m.title, m.body, m.created, card ? JSON.stringify(card) : '']
      );
      await ctx.rows(
        "INSERT INTO import_records(source_key, target_type, target_id, imported_at) VALUES($1, 'post', $2, $3)",
        [m.source_key, prow.id, ctx.now]
      );
      existingSet.add(m.source_key);
      importedPosts++;

      for (const mkey of m.media_keys) {
        const blob = parsed.media_files.get(mkey);
        if (!blob) continue;
        const ext = extOf(mkey);
        let mime = guessMime(mkey), width = 0, height = 0, akind = 'file';
        if (PHOTO_EXTS.has(ext)) {
          const info = inspectImage(blob);
          if (info) ({ mime, width, height } = info);
          akind = 'photo';
        }
        const skey = await saveBlobBuffer(ctx.context, blob, ext, mime);
        await ctx.rows(
          `INSERT INTO attachments(space, channel, post, user_id, kind, name, mime, size, storage_key, width, height, created)
           VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [sid, cid, prow.id, authorUid, akind, mkey.slice(0, 120), mime, blob.length, skey, width, height, m.created]
        );
        importedMedia++;
      }
    }
  }

  return {
    ok: true,
    result: {
      space_id: sid,
      created_channels: createdChannels,
      created_rooms: 0,
      imported_posts: importedPosts,
      imported_replies: 0,
      imported_chat_messages: 0,
      imported_media: importedMedia,
      imported_files: 0,
      skipped_duplicates: skippedDups
    }
  };
}

function checkSyncToken(request) {
  const expected = process.env.MIGRATION_SYNC_TOKEN || '';
  if (!expected || expected.length < 24) fail(404, '请求失败，请重试。');
  const provided = request.headers.get('x-sync-token') || '';
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) fail(403, '同步令牌无效。');
}

export async function archiveBlobUpload(ctx) {
  checkSyncToken(ctx.request);
  const skey = (ctx.request.headers.get('x-storage-key') || '').trim();
  const mime = (ctx.request.headers.get('x-mime') || 'application/octet-stream').trim();
  if (!/^[a-f0-9]{32}\.[a-z0-9]{1,8}$/.test(skey)) fail(400, 'Invalid storage_key');
  const ab = await ctx.request.arrayBuffer();
  if (!ab.byteLength || ab.byteLength > 4.5 * 1024 * 1024) fail(413, 'Blob chunk > 4.5 MB');
  const store = uploadStore(ctx.context);
  await store.set(skey, ab, { metadata: { mime } });
  return { ok: true, storage_key: skey, size: ab.byteLength };
}

export async function archiveDataSync(ctx) {
  checkSyncToken(ctx.request);
  verifyOrigin(ctx.request);
  const payload = ctx.body;
  const userIdMap = new Map(); // local uid -> prod uid

  for (const u of (payload.users || [])) {
    let row = await ctx.one('SELECT id FROM users WHERE handle = $1', [u.handle]);
    if (!row) {
      row = await ctx.one(
        `INSERT INTO users(handle, name, password, avatar, presence, bio, last_seen)
         VALUES($1, $2, $3, '', $4, $5, $6) RETURNING id`,
        [u.handle, u.name, u.password || null, u.presence || 'offline', u.bio || '', Number(u.last_seen || 0)]
      );
    }
    userIdMap.set(Number(u.id), row.id);
  }

  let prodSid = 0;
  const spIn = payload.space;
  if (spIn) {
    const ownerUid = userIdMap.get(Number(spIn.owner));
    let spRow = await ctx.one('SELECT id FROM spaces WHERE owner = $1 AND name = $2', [ownerUid, spIn.name]);
    if (!spRow) {
      spRow = await ctx.one(
        'INSERT INTO spaces(name, description, owner, invite, public, icon, cover) VALUES($1, $2, $3, $4, $5, $6, $7) RETURNING id',
        [spIn.name, spIn.description || '', ownerUid, spIn.invite || randomBytes(12).toString('base64url'), Number(spIn.public || 0), '', spIn.cover || '']
      );
    }
    prodSid = spRow.id;
    for (const m of (payload.members || [])) {
      const mUid = userIdMap.get(Number(m.user));
      if (mUid) {
        await ctx.rows(
          'INSERT INTO members(space, user_id, role) VALUES($1, $2, $3) ON CONFLICT(space, user_id) DO UPDATE SET role = EXCLUDED.role',
          [prodSid, mUid, m.role || 'member']
        );
      }
    }
  }

  const chanIdMap = new Map();
  for (const ch of (payload.channels || [])) {
    let crow = await ctx.one('SELECT id FROM channels WHERE space = $1 AND name = $2', [prodSid, ch.name]);
    if (!crow) {
      crow = await ctx.one(
        'INSERT INTO channels(space, name, icon, cover) VALUES($1, $2, $3, $4) RETURNING id',
        [prodSid, ch.name, '', ch.cover || '']
      );
    }
    chanIdMap.set(Number(ch.id), crow.id);
  }

  // Save space/channel icon attachments & update icon URLs
  for (const ic of (payload.icons || [])) {
    const icUid = userIdMap.get(Number(ic.user)) || [...userIdMap.values()][0];
    const icCid = ic.channel ? (chanIdMap.get(Number(ic.channel)) || null) : null;
    let attRow = await ctx.one(
      "SELECT id FROM attachments WHERE space = $1 AND kind = 'icon' AND storage_key = $2",
      [prodSid, ic.storage_key]
    );
    if (!attRow) {
      attRow = await ctx.one(
        `INSERT INTO attachments(space, channel, user_id, kind, name, mime, size, storage_key, width, height, created)
         VALUES($1, $2, $3, 'icon', $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [prodSid, icCid, icUid, ic.name, ic.mime, ic.size, ic.storage_key, ic.width, ic.height, ic.created]
      );
    }
    const iconUrl = `/api/files/${attRow.id}/raw`;
    if (ic.for_space) {
      await ctx.rows('UPDATE spaces SET icon = $1 WHERE id = $2', [iconUrl, prodSid]);
    }
    if (icCid) {
      await ctx.rows('UPDATE channels SET icon = $1 WHERE id = $2', [iconUrl, icCid]);
    }
  }

  for (const w of (payload.wiki_pages || [])) {
    const wCid = chanIdMap.get(Number(w.channel));
    const wUid = userIdMap.get(Number(w.updated_by)) || null;
    if (wCid) {
      await ctx.rows(
        `INSERT INTO wiki_pages(channel, title, body, updated_by, updated) VALUES($1, $2, $3, $4, $5)
         ON CONFLICT(channel) DO UPDATE SET title = EXCLUDED.title, body = EXCLUDED.body, updated = EXCLUDED.updated`,
        [wCid, w.title, w.body, wUid, w.updated]
      );
    }
  }

  const existingRecs = await ctx.rows('SELECT source_key, target_type, target_id FROM import_records', []);
  const recMap = new Map(existingRecs.map(r => [r.source_key, r]));
  const postIdMap = new Map();
  const replyIdMap = new Map();
  let insertedPosts = 0, insertedReplies = 0, insertedAttachments = 0, insertedMessages = 0;

  for (const p of (payload.posts || [])) {
    const existing = p.source_key ? recMap.get(p.source_key) : null;
    if (existing && existing.target_type === 'post') {
      postIdMap.set(Number(p.id), existing.target_id);
      continue;
    }
    const pCid = chanIdMap.get(Number(p.channel));
    const pUid = userIdMap.get(Number(p.user));
    const prow = await ctx.one(
      `INSERT INTO posts(channel, user_id, kind, title, body, created, pinned, edited, link_card)
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [pCid, pUid, p.kind || 'post', p.title || '', p.body || '', p.created, p.pinned || 0, p.edited || 0, p.link_card || '']
    );
    postIdMap.set(Number(p.id), prow.id);
    if (p.source_key) {
      await ctx.rows(
        "INSERT INTO import_records(source_key, target_type, target_id, imported_at) VALUES($1, 'post', $2, $3) ON CONFLICT DO NOTHING",
        [p.source_key, prow.id, ctx.now]
      );
    }
    for (const msk of (p.merged_keys || [])) {
      await ctx.rows(
        "INSERT INTO import_records(source_key, target_type, target_id, imported_at) VALUES($1, 'post_media', $2, $3) ON CONFLICT DO NOTHING",
        [msk, prow.id, ctx.now]
      );
    }
    insertedPosts++;
  }

  for (const r of (payload.replies || [])) {
    const existing = r.source_key ? recMap.get(r.source_key) : null;
    if (existing && existing.target_type === 'reply') {
      replyIdMap.set(Number(r.id), existing.target_id);
      continue;
    }
    const prodPid = postIdMap.get(Number(r.post));
    const rUid = userIdMap.get(Number(r.user));
    if (!prodPid || !rUid) continue;
    const rrow = await ctx.one(
      'INSERT INTO replies(post, user_id, body, created) VALUES($1, $2, $3, $4) RETURNING id',
      [prodPid, rUid, r.body, r.created]
    );
    replyIdMap.set(Number(r.id), rrow.id);
    if (r.source_key) {
      await ctx.rows(
        "INSERT INTO import_records(source_key, target_type, target_id, imported_at) VALUES($1, 'reply', $2, $3) ON CONFLICT DO NOTHING",
        [r.source_key, rrow.id, ctx.now]
      );
    }
    insertedReplies++;
  }

  for (const rx of (payload.reactions || [])) {
    const prodPid = postIdMap.get(Number(rx.post));
    const rxUid = userIdMap.get(Number(rx.user));
    if (prodPid && rxUid) {
      await ctx.rows(
        'INSERT INTO reactions(post, user_id, emoji, created) VALUES($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [prodPid, rxUid, rx.emoji, rx.created]
      );
    }
  }

  for (const a of (payload.attachments || [])) {
    const prodPid = a.post ? postIdMap.get(Number(a.post)) : null;
    const prodRid = a.reply ? replyIdMap.get(Number(a.reply)) : null;
    const aCid = a.channel ? chanIdMap.get(Number(a.channel)) : null;
    const aUid = userIdMap.get(Number(a.user));
    if (!aUid) continue;
    const dup = await ctx.one(
      'SELECT id FROM attachments WHERE space = $1 AND COALESCE(post, 0) = COALESCE($2, 0) AND name = $3 AND storage_key = $4 AND external_url = $5',
      [prodSid, prodPid, a.name, a.storage_key || '', a.external_url || '']
    );
    if (!dup) {
      await ctx.rows(
        `INSERT INTO attachments(space, channel, post, reply, user_id, kind, name, mime, size, storage_key, external_url, width, height, created)
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [prodSid, aCid, prodPid, prodRid, aUid, a.kind, a.name, a.mime, a.size, a.storage_key || '', a.external_url || '', a.width || 0, a.height || 0, a.created]
      );
      insertedAttachments++;
    }
  }

  for (const rm of (payload.rooms || [])) {
    const memberUids = (rm.participant_users || []).map(u => userIdMap.get(Number(u))).filter(Boolean).sort((a, b) => a - b);
    if (memberUids.length < 2) continue;
    const pair = memberUids.length === 2 ? memberUids.join(',') : null;
    let roomRow = pair ? await ctx.one('SELECT id FROM rooms WHERE pair = $1', [pair]) : null;
    if (!roomRow) {
      roomRow = await ctx.one('INSERT INTO rooms(name, pair) VALUES($1, $2) RETURNING id', [rm.name, pair]);
    }
    for (const pUid of memberUids) {
      await ctx.rows('INSERT INTO participants(room, user_id) VALUES($1, $2) ON CONFLICT DO NOTHING', [roomRow.id, pUid]);
    }
    for (const msg of (rm.messages || [])) {
      if (msg.source_key && recMap.has(msg.source_key)) continue;
      const mUid = userIdMap.get(Number(msg.user));
      if (!mUid) continue;
      let attId = null;
      if (msg.att) {
        const aRow = await ctx.one(
          `INSERT INTO attachments(room, user_id, kind, name, mime, size, storage_key, width, height, created)
           VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
          [roomRow.id, mUid, msg.att.kind, msg.att.name, msg.att.mime, msg.att.size, msg.att.storage_key, msg.att.width || 0, msg.att.height || 0, msg.created]
        );
        attId = aRow.id;
      }
      const mRow = await ctx.one(
        'INSERT INTO messages(room, user_id, body, created, attachment) VALUES($1, $2, $3, $4, $5) RETURNING id',
        [roomRow.id, mUid, msg.body, msg.created, attId]
      );
      if (msg.source_key) {
        await ctx.rows(
          "INSERT INTO import_records(source_key, target_type, target_id, imported_at) VALUES($1, 'message', $2, $3) ON CONFLICT DO NOTHING",
          [msg.source_key, mRow.id, ctx.now]
        );
      }
      insertedMessages++;
    }
  }

  return {
    ok: true,
    space_id: prodSid,
    inserted_posts: insertedPosts,
    inserted_replies: insertedReplies,
    inserted_attachments: insertedAttachments,
    inserted_messages: insertedMessages
  };
}
