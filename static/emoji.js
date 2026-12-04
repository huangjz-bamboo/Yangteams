import {rows, revision} from './emoji/catalog.js';
import {locale, t} from './i18n.js';

// Single-pass O(N) index build; defer sorting until picker opens.
const byId = new Map();
const byGlyph = new Map();
for (let i = 0; i < rows.length; i++) {
    const [id, name, group, tone, glyph, sprite, animation] = rows[i];
    const item = {id, name, group, tone, glyph, sprite, animation};
    byId.set(id, item);
    if (sprite !== null) {
        const existing = byGlyph.get(glyph);
        if (!existing || tone < existing.tone) byGlyph.set(glyph, item);
    }
}

let sortedEntries = null;
function getEntries() {
    if (sortedEntries) return sortedEntries;
    const favorites = ['Grinning face', 'Face with tears of joy', 'Smiling face with hearts', 'Thinking face', 'Waving hand', 'Thumbs up', 'Clapping hands', 'Red heart', 'Party popper', 'Fire'];
    const priority = new Map(favorites.map((name, i) => [name, i]));
    sortedEntries = [...byId.values()].sort((a, b) => (priority.get(a.name) ?? favorites.length) - (priority.get(b.name) ?? favorites.length));
    return sortedEntries;
}

const segments = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const HAS_GLYPH = /\p{Extended_Pictographic}|\u20e3|[\u{1f1e6}-\u{1f1ff}]/u;
const tones = ['默认肤色', '浅肤色', '中浅肤色', '中等肤色', '中深肤色', '深肤色'];
const groups = {'Smileys & Emotion': '笑脸与情感', 'People & Body': '人物与手势', 'Animals & Nature': '动物与自然', 'Food & Drink': '食物与饮料', 'Travel & Places': '旅行与地点', 'Activities': '活动', 'Objects': '物品', 'Symbols': '符号', 'Flags': '旗帜', 'Component': '组成元素'};
const safe = value => String(value).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

function art(item, moving = false) {
    const name = safe(item.name), glyph = safe(item.glyph);
    const sprite = item.sprite;
    const classes = sprite === null ? '' : ' emoji-sprite emoji-sheet-' + Math.floor(sprite / 64) + ' emoji-cell-' + sprite % 64;
    const url = moving && item.animation ? '/emoji-motion/' + revision + '/' + item.animation.split('/').map(encodeURIComponent).join('/') : '';
    const overlay = url ? '<picture><source media="(prefers-reduced-motion: no-preference)" srcset="' + safe(url) + '"><img loading="lazy" alt="" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs="></picture>' : '';
    return '<span role="img" aria-label="' + name + '" title="' + name + '" class="fluent-emoji' + classes + '">' + glyph + overlay + '</span>';
}

document.addEventListener('error', event => {
    if (event.target.matches?.('.fluent-emoji img')) event.target.hidden = true;
}, true);
document.addEventListener('load', event => {
    if (event.target.matches?.('.fluent-emoji img')) event.target.classList.toggle('playing', event.target.currentSrc.includes('/emoji-motion/') || event.target.currentSrc.includes('media.githubusercontent.com'));
}, true);

export function renderEmoji(text) {
    return text.split(/(:(?:motion|fluent)\([a-z0-9_]+\):)/g).map(part => {
        const token = /^:(motion|fluent)\(([a-z0-9_]+)\):$/.exec(part);
        if (token && byId.has(token[2])) return art(byId.get(token[2]), token[1] === 'motion');
        if (!HAS_GLYPH.test(part)) return safe(part);
        return Array.from(segments.segment(part), ({segment}) => {
            const item = byGlyph.get(segment);
            return item ? art(item) : safe(segment);
        }).join('');
    }).join('');
}

function option(value, label) { return '<option value="' + safe(value) + '">' + safe(label) + '</option>'; }
let picker = null, field = null, trigger = null;
let skin = 0;
try { skin = Number(localStorage.getItem('yangteams.emojiTone')) || 0; } catch {}
let mode = 'still';

export function openPicker(button, onPick = null) {
    const target = onPick ? null : button.closest('form')?.querySelector('textarea[name=body]');
    if ((!target && !onPick) || picker) return;
    const entries = getEntries();
    field = target;
    trigger = button;
    picker = document.createElement('dialog');
    picker.className = 'emoji-picker';
    picker.setAttribute('aria-labelledby', 'emoji-heading');
    const groupNames = [...new Set(entries.map(item => item.group))];
    picker.innerHTML = '<header class="modal-head"><h2 id="emoji-heading">' + t('选择表情') + '</h2><button type="button" class="icon dismiss" aria-label="' + t('关闭') + '">×</button></header>' +
        '<div class="emoji-tools"><input type="search" aria-label="' + t('搜索表情') + '" placeholder="' + t('英文名称或表情符号') + '">' +
        '<select class="kind" aria-label="' + t('显示方式') + '">' + option('still', t('静态表情')) + option('motion', t('动态表情')) + '</select>' +
        '<select class="category" aria-label="' + t('分类') + '">' + option('', t('全部分类')) + groupNames.map(g => option(g, locale === 'en' ? g : groups[g] || g)).join('') + '</select>' +
        '<select class="tone" aria-label="' + t('肤色') + '">' + tones.map((label, i) => option(i, t(label))).join('') + '</select></div>' +
        '<div class="emoji-grid"></div><button type="button" class="emoji-next outline">' + t('显示更多表情') + '</button>';
    document.body.append(picker);
    const search = picker.querySelector('input'), kind = picker.querySelector('.kind'), group = picker.querySelector('.category'), tone = picker.querySelector('.tone');
    const grid = picker.querySelector('.emoji-grid'), next = picker.querySelector('.emoji-next');
    kind.value = mode;
    tone.value = String(skin);
    let matches = [], shown = 0;
    function append() {
        const page = matches.slice(shown, shown + 48);
        grid.insertAdjacentHTML('beforeend', page.map(item => '<button type="button" data-emoji="' + item.id + '" aria-label="' + safe(item.name) + '">' + art(item) + '</button>').join(''));
        shown += page.length;
        next.hidden = shown >= matches.length;
    }
    function filter() {
        mode = kind.value;
        skin = Number(tone.value);
        const term = search.value.trim().toLowerCase();
        const chosen = new Map();
        for (const item of entries) {
            if (mode === 'motion' ? !item.animation : item.sprite === null) continue;
            if (group.value && group.value !== item.group) continue;
            if (term && !item.name.toLowerCase().includes(term) && !item.glyph.includes(term)) continue;
            if (item.tone === skin || (!item.tone && !chosen.has(item.name))) chosen.set(item.name, item);
        }
        matches = [...chosen.values()];
        shown = 0;
        grid.textContent = matches.length ? '' : t('没有匹配项');
        grid.scrollTop = 0;
        append();
    }
    filter();
    search.addEventListener('input', filter);
    for (const select of [kind, group, tone]) select.addEventListener('change', filter);
    tone.addEventListener('change', () => { try { localStorage.setItem('yangteams.emojiTone', String(skin)); } catch {} });
    next.onclick = append;
    function preview(event) {
        const btn = event.target.closest('button[data-emoji]');
        if (mode !== 'motion' || !btn || btn.contains(event.relatedTarget)) return;
        btn.innerHTML = art(byId.get(btn.dataset.emoji), true);
    }
    function stopPreview(event) {
        const btn = event.target.closest('button[data-emoji]');
        if (btn && !btn.contains(event.relatedTarget) && btn.querySelector('picture')) btn.innerHTML = art(byId.get(btn.dataset.emoji));
    }
    grid.addEventListener('pointerover', preview);
    grid.addEventListener('focusin', preview);
    grid.addEventListener('pointerout', stopPreview);
    grid.addEventListener('focusout', stopPreview);
    picker.querySelector('.dismiss').onclick = () => picker.close();
    picker.onclose = () => {
        picker.remove();
        picker = null;
        if (trigger?.isConnected) trigger.focus();
        if (inserted && field?.isConnected) field.focus();
    };
    let inserted = false;
    grid.onclick = e => {
        const item = byId.get(e.target.closest('button')?.dataset.emoji);
        if (!item) return;
        if (onPick) {
            picker.close();
            onPick(item.id);
            return;
        }
        const value = mode === 'motion' ? ':motion(' + item.id + '):' : byGlyph.get(item.glyph) === item ? item.glyph : ':fluent(' + item.id + '):';
        if (field.value.length - field.selectionEnd + field.selectionStart + value.length > field.maxLength) {
            search.setCustomValidity(t('已达到字数上限'));
            search.reportValidity();
            search.setCustomValidity('');
            return;
        }
        field.setRangeText(value, field.selectionStart, field.selectionEnd, 'end');
        field.dispatchEvent(new Event('input', {bubbles: true}));
        inserted = true;
        picker.close();
    };
    picker.showModal();
    search.focus();
}
