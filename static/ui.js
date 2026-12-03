import {icons} from './fluent-icons.js';
import {locale, apiError, t} from './i18n.js';

export const $ = (s, root = document) => root.querySelector(s);
export const esc = (v = '') => String(v ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
export const icon = key => '<svg class="ico" aria-hidden="true" viewBox="0 0 20 20" fill="currentColor">' + (icons[key] || '') + '</svg>';
export const avatar = (name, id = 0) => '<span aria-hidden="true" class="avatar a' + Number(id) % 5 + '">' + esc(Array.from(name || '?')[0]) + '</span>';

let fmtLocale = '', fmt = null;
export function when(s) {
    if (fmtLocale !== locale || !fmt) {
        fmtLocale = locale;
        fmt = new Intl.DateTimeFormat(locale, {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false});
    }
    return fmt.format(new Date(s * 1000));
}

const EMOJI_HINT = /:(?:motion|fluent)\([a-z0-9_]+\):|\p{Extended_Pictographic}|\u20e3|[\u{1f1e6}-\u{1f1ff}]/u;
let emojiMod = null, emojiPromise = null;

function loadSpritesCss() {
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

export function emojiButton() {
    return '<button type="button" class="emoji-open" aria-haspopup="dialog" aria-label="' + t('选择表情') + '" title="' + t('选择表情') + '">☺</button>';
}

export function bodyText(text) {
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
