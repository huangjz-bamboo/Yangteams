import {$, button} from './ui.js';
import {t} from './i18n.js';

const menu = $('#commands');
let anchor = null;

function commands(scope, state, trigger) {
    if (scope === 'global') return [
        ['space-actions', '创建或加入社区', 'join'],
        ['teams-import', '导入 Teams 历史数据', 'import'],
        ['preferences', '偏好设置', 'globe'],
        ['modules', '预留模块', 'grid']
    ];
    if (scope === 'chat') return [
        ['chat-members', '聊天成员', 'people'],
        ['pin-room', '置顶或取消置顶会话', 'pin']
    ];
    if (scope === 'space-item') {
        const sid = Number(trigger?.dataset?.id) || state.sid;
        const sp = state.home.spaces.find(x => x.id === sid);
        const uid = state.home.user?.id || 0;
        const extra = 'data-id="' + sid + '"';
        const items = [['open-space', '进入此社区', 'layers', extra]];
        if (!uid) {
            items.push(['login', '登录后管理社区', 'people', extra]);
            return items;
        }
        const isOwner = sp?.owner === uid || sp?.role === 'owner';
        const isAdmin = isOwner || sp?.role === 'admin';
        if (sid === state.sid && isAdmin) {
            items.push(['new-channel', '添加频道', 'plus', extra]);
            items.push(['edit-space', '编辑社区设置', 'edit', extra]);
        }
        if (sid === state.sid && isOwner && state.detail?.space?.invite) {
            items.push(['invite', '邀请成员', 'join', extra]);
        }
        if (isOwner) {
            items.push(['delete-space-prompt', '删除社区', 'trash', extra]);
        } else if (sp?.joined) {
            items.push(['leave-space-prompt', '退出社区', 'close', extra]);
        } else {
            items.push(['join-space-id', '加入此社区', 'plus', extra]);
            items.push(['leave-space-prompt', '从侧栏移除', 'close', extra]);
        }
        return items;
    }
    const items = [
        ['announce', '发布公告', 'meg'],
        ['members', '社区成员', 'people'],
        ['about', '社区资料', 'post']
    ];
    const uid = state.home.user?.id || 0;
    const role = state.detail?.space?.role || (uid && state.detail?.space?.owner === uid ? 'owner' : '');
    if (role === 'owner' || role === 'admin') {
        items.push(['edit-cover', '更换顶部封面', 'image']);
        items.push(['new-channel', '添加频道', 'plus']);
        items.push(['rename-channel', '重命名频道', 'edit']);
        items.push(['edit-space', '编辑社区设置', 'edit']);
        if ((state.detail?.channels?.length || 0) > 1) items.push(['delete-channel', '删除当前频道', 'trash']);
    }
    if (role === 'owner') {
        items.push(['delete-space-prompt', '删除当前社区', 'trash', 'data-id="' + state.sid + '"']);
    } else if (uid && state.detail?.space) {
        items.push(['leave-space-prompt', state.detail.space.joined ? '退出当前社区' : '从侧栏移除社区', 'close', 'data-id="' + state.sid + '"']);
    }
    return items;
}

export function closeCommands(restore = false) {
    if (!anchor) return;
    const trigger = anchor;
    anchor = null;
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restore) trigger.focus();
}

export function openCommands(trigger, state) {
    const toggle = trigger === anchor;
    closeCommands(toggle);
    if (toggle) return;
    anchor = trigger;
    menu.innerHTML = commands(trigger.dataset.scope, state, trigger).map(([action, label, symbol, extra = '']) =>
        button(action, t(label), symbol, action.startsWith('delete-') ? 'danger-item' : '', 'role="menuitem" tabindex="-1"' + (extra ? ' ' + extra : ''))).join('');
    if (trigger.id) menu.setAttribute('aria-labelledby', trigger.id);
    else menu.removeAttribute('aria-labelledby');
    menu.hidden = false;
    const bounds = trigger.getBoundingClientRect();
    const left = Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, bounds.right - menu.offsetWidth));
    const top = bounds.bottom + 4 + menu.offsetHeight <= innerHeight ? bounds.bottom + 4 : Math.max(8, bounds.top - menu.offsetHeight - 4);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    trigger.setAttribute('aria-expanded', 'true');
    menu.firstElementChild.focus();
}

menu.addEventListener('keydown', e => {
    const items = [...menu.children], index = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); closeCommands(true); return; }
    if (e.key === 'Tab') { closeCommands(true); return; }
    const next = {ArrowDown: (index + 1) % items.length, ArrowUp: (index + items.length - 1) % items.length, Home: 0, End: items.length - 1}[e.key];
    if (next !== undefined) { e.preventDefault(); items[next].focus(); }
});
document.addEventListener('pointerdown', e => {
    if (anchor && !menu.contains(e.target) && !anchor.contains(e.target)) closeCommands();
});
window.addEventListener('resize', () => closeCommands(true));
document.addEventListener('scroll', e => { if (anchor && !menu.contains(e.target)) closeCommands(true); }, true);
