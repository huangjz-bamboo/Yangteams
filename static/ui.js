import {icons} from './fluent-icons.js';
import {locale, apiError, t} from './i18n.js';

export const $ = (s, root = document) => root.querySelector(s);
export const esc = (v = '') => String(v ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
export const icon = key => '<svg class="ico" aria-hidden="true" viewBox="0 0 20 20" fill="currentColor">' + (icons[key] || '') + '</svg>';
export const avatar = (name, id = 0, url = '', presence = '') => {
    const inner = url
        ? '<img src="' + esc(url) + '" alt="" class="avatar-img">'
        : esc(Array.from(name || '?')[0]);
    const dot = presence ? '<i class="pres pres-' + esc(presence) + '" aria-hidden="true"></i>' : '';
    return '<span aria-hidden="true" class="avatar a' + Number(id) % 5 + '">' + inner + dot + '</span>';
};

let fmtLocale = '', fmt = null, dayFmt = null;
export function when(s) {
    if (fmtLocale !== locale || !fmt) {
        fmtLocale = locale;
        fmt = new Intl.DateTimeFormat(locale, {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false});
        dayFmt = new Intl.DateTimeFormat(locale, {year: 'numeric', month: 'short', day: 'numeric'});
    }
    return fmt.format(new Date(s * 1000));
}

export function dayLabel(s) {
    when(s);
    return dayFmt.format(new Date(s * 1000));
}

export function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

export const QUICK_REACTIONS = [
    {id: 'thumbs_up', name: 'Thumbs up', glyph: '👍', sprite: 2499},
    {id: 'red_heart', name: 'Red heart', glyph: '❤️', sprite: 2201},
    {id: 'raising_hands', name: 'Raising hands', glyph: '🙌', sprite: 2186},
    {id: 'face_with_tears_of_joy', name: 'Face with tears of joy', glyph: '😂', sprite: 489},
    {id: 'face_with_open_mouth', name: 'Face with open mouth', glyph: '😮', sprite: 482},
    {id: 'party_popper', name: 'Party popper', glyph: '🎉', sprite: 1646}
];

const FAST_SPRITES = new Map([
    ...QUICK_REACTIONS.map(r => [r.id, r]),
    ['thinking_face', {id: 'thinking_face', name: 'Thinking face', glyph: '🤔', sprite: 2486}],
    ['clapping_hands', {id: 'clapping_hands', name: 'Clapping hands', glyph: '👏', sprite: 277}],
    ['fire', {id: 'fire', name: 'Fire', glyph: '🔥', sprite: 523}],
    ['smiling_face_with_hearts', {id: 'smiling_face_with_hearts', name: 'Smiling face with hearts', glyph: '🥰', sprite: 2361}]
]);

const EMOJI_HINT = /:(?:motion|fluent)\([a-z0-9_]+\):|\p{Extended_Pictographic}|\u20e3|[\u{1f1e6}-\u{1f1ff}]/u;
let emojiMod = null, emojiPromise = null;

export function loadSpritesCss() {
    if (document.getElementById('emoji-sprites-css')) return Promise.resolve();
    return new Promise(resolve => {
        const link = document.createElement('link');
        link.id = 'emoji-sprites-css';
        link.rel = 'stylesheet';
        link.href = '/static/emoji/sprites.css';
        const done = () => resolve();
        link.onload = done;
        link.onerror = done;
        setTimeout(done, 1500);
        document.head.append(link);
    });
}

function upgradePendingEmoji() {
    if (!emojiMod) return;
    for (const node of document.querySelectorAll('.emoji-pending')) {
        node.outerHTML = emojiMod.renderEmoji(node.dataset.raw || node.textContent || '');
    }
}

export function ensureEmoji() {
    if (emojiMod) return Promise.resolve(emojiMod);
    emojiPromise ??= Promise.all([import('./emoji.js'), loadSpritesCss()])
        .then(([mod]) => {
            emojiMod = mod;
            upgradePendingEmoji();
            return mod;
        })
        .catch(err => {
            emojiPromise = null;
            throw err;
        });
    return emojiPromise;
}

export function reactionArt(slug) {
    const fast = FAST_SPRITES.get(slug);
    if (fast) {
        loadSpritesCss();
        const cls = 'fluent-emoji emoji-sprite emoji-sheet-' + Math.floor(fast.sprite / 64) + ' emoji-cell-' + (fast.sprite % 64);
        return '<span role="img" aria-label="' + esc(fast.name) + '" class="' + cls + '">' + fast.glyph + '</span>';
    }
    return bodyText(':fluent(' + slug + '):');
}

export function emojiButton() {
    return '<button type="button" class="emoji-open" aria-haspopup="dialog" aria-label="' + t('选择表情') + '" title="' + t('选择表情') + '">☺</button>';
}

function inlineRichText(text) {
    return String(text).split(/(https?:\/\/[^\s<>"，。！？]+)/gi).map(part => {
        if (/^https?:\/\//i.test(part)) {
            return '<a href="' + esc(part) + '" target="_blank" rel="noopener noreferrer">' + esc(part) + '</a>';
        }
        if (!EMOJI_HINT.test(part)) return esc(part);
        if (emojiMod) return emojiMod.renderEmoji(part);
        ensureEmoji().catch(() => {});
        return '<span class="emoji-pending" data-raw="' + esc(part) + '">' + esc(part) + '</span>';
    }).join('');
}

const RICH_BLOCK_RE = /(?:^|\n)(?:```|#{2,3}\s+\S|\|.+\|\s*\n\s*\|\s*[-:]+)/;

function splitPipeRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    for (let i = 0; i < s.length; i++) {
        if (s[i] === '\\' && s[i + 1] === '|') {
            cur += '|';
            i++;
        } else if (s[i] === '|') {
            cells.push(cur.trim());
            cur = '';
        } else {
            cur += s[i];
        }
    }
    cells.push(cur.trim());
    return cells;
}

export function bodyText(text) {
    const str = String(text ?? '');
    if (!RICH_BLOCK_RE.test(str)) return inlineRichText(str);

    const lines = str.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let para = [];
    const flushPara = () => {
        if (!para.length) return;
        out.push('<p class="md-p">' + para.map(inlineRichText).join('<br>') + '</p>');
        para = [];
    };

    for (let i = 0; i < lines.length;) {
        const ln = lines[i];
        if (!ln.trim()) {
            flushPara();
            i++;
            continue;
        }
        if (ln.trim().startsWith('```')) {
            flushPara();
            i++;
            const codeLines = [];
            while (i < lines.length && !lines[i].trim().startsWith('```')) {
                codeLines.push(lines[i]);
                i++;
            }
            if (i < lines.length) i++;
            out.push('<pre class="md-code"><code>' + esc(codeLines.join('\n')) + '</code></pre>');
            continue;
        }
        const hm = ln.match(/^(#{2,3})\s+(.+)$/);
        if (hm) {
            flushPara();
            const isH2 = hm[1].length === 2;
            const tag = isH2 ? 'h4' : 'h5';
            out.push('<' + tag + ' class="' + (isH2 ? 'md-h2' : 'md-h3') + '">' + inlineRichText(hm[2].trim()) + '</' + tag + '>');
            i++;
            continue;
        }
        if (ln.trim().startsWith('|') && i + 1 < lines.length && /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(lines[i + 1])) {
            flushPara();
            const headCells = splitPipeRow(ln);
            i += 2;
            const bodyRows = [];
            while (i < lines.length && lines[i].trim().startsWith('|')) {
                bodyRows.push(splitPipeRow(lines[i]));
                i++;
            }
            const cols = Math.max(headCells.length, ...bodyRows.map(r => r.length));
            const pad = r => Array.from({length: cols}, (_, k) => inlineRichText(r[k] ?? ''));
            const thead = '<thead><tr>' + pad(headCells).map(c => '<th>' + c + '</th>').join('') + '</tr></thead>';
            const tbody = bodyRows.length
                ? '<tbody>' + bodyRows.map(r => '<tr>' + pad(r).map(c => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody>'
                : '';
            out.push('<div class="md-table-wrap"><table class="md-table">' + thead + tbody + '</table></div>');
            continue;
        }
        para.push(ln);
        i++;
    }
    flushPara();
    return '<div class="md-rich">' + out.join('') + '</div>';
}

export async function api(path, data) {
    const options = data === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)};
    options.headers = {...options.headers, 'Accept-Language': locale};
    let response;
    try { response = await fetch('/api/' + path, options); }
    catch { throw Error(t('连接失败，请重试。')); }
    const result = await response.json();
    if (!response.ok) throw Error(apiError(result.error));
    return result;
}

export async function uploadMultipart(path, fd) {
    let response;
    try {
        response = await fetch('/api/' + path, {
            method: 'POST',
            headers: {'Accept-Language': locale},
            body: fd
        });
    } catch {
        throw Error(t('连接失败，请重试。'));
    }
    const result = await response.json();
    if (!response.ok) throw Error(apiError(result.error));
    return result;
}

export async function uploadFiles(cid, fileList, pathPrefix = 'channels/') {
    const fd = new FormData();
    for (const file of fileList) fd.append('files', file);
    return uploadMultipart(pathPrefix + cid + '/upload', fd);
}

let noticeTimer;
export function toast(message) {
    const el = $('#notice');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

export function button(action, label, i, cls = '', attrs = '') {
    return '<button type="button" class="' + cls + '" data-act="' + action + '" ' + attrs + '>' + (i ? icon(i) : '') + esc(label) + '</button>';
}

export function control(label, name, opts = {}) {
    const p = ' name="' + name + '" maxlength="' + (opts.max || 80) + '" ' + (opts.optional ? '' : 'required') + ' placeholder="' + esc(opts.hint || '') + '"';
    const entry = opts.area ? '<textarea ' + p + ' rows="4"></textarea>' : '<input ' + p + ' type="' + (opts.type || 'text') + '" autocomplete="' + (opts.auto || 'off') + '" value="' + esc(opts.value || '') + '">';
    return '<label class="field">' + esc(label) + entry + '</label>' + (opts.area && name === 'body' ? emojiButton() : '');
}
