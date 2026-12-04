import {t, locale, replyCount} from './i18n.js';
import {$, esc, icon, avatar, when, dayLabel, formatBytes, reactionArt, bodyText, button, emojiButton} from './ui.js';
import {renderLinkCard, renderPollCard, renderInlineReplies, wikiSection, tasksSection} from './extensions.js';

const ident = id => 'data-id="' + Number(id) + '"';
const current = active => active ? ' aria-current="page"' : '';
let lastNavSig = '';

export const COVER_PRESETS = [
    {id: 'blossom', name: '春日繁花', desc: '粉紫庆典与花束插画', url: '/static/covers/blossom.svg'},
    {id: 'scholar', name: '学术书院', desc: '人文典籍与文献手札', url: '/static/covers/scholar.svg'},
    {id: 'aurora',  name: '山海极光', desc: '极光云霞与远山倒影', url: '/static/covers/aurora.svg'},
    {id: 'campus',  name: '数智图谱', desc: '量化曲线与数据卡片', url: '/static/covers/campus.svg'},
    {id: 'sunset',  name: '暮色茶叙', desc: '暖霞水波与轻松漫谈', url: '/static/covers/sunset.svg'},
    {id: 'minimal', name: '极简流光', desc: '轻盈磨砂微渐变横条', url: '/static/covers/minimal.svg'}
];

export function resolveChannelCover(s, channel) {
    if (channel?.cover) return channel.cover;
    if (s?.detail?.space?.cover) return s.detail.space.cover;
    if (Number(s?.sid) === 2 || /meso\s*sosci/i.test(s?.detail?.space?.name || '')) return '/static/covers/blossom.svg';
    const idx = Math.abs(Number(s?.sid || 1)) % 5;
    return COVER_PRESETS[idx].url;
}

function renderCustomIcon(ic, fallback = 'hash') {
    if (!ic) return icon(fallback);
    if (ic.startsWith('/') || ic.startsWith('http')) {
        return '<img src="' + esc(ic) + '" alt="" class="chan-ico" aria-hidden="true">';
    }
    return '<span class="chan-emoji" aria-hidden="true">' + bodyText(ic) + '</span>';
}

function renderSpaceBadge(name, spIcon) {
    if (spIcon && (spIcon.startsWith('/') || spIcon.startsWith('http'))) {
        return '<span aria-hidden="true" class="space-badge has-logo"><img src="' + esc(spIcon) + '" alt="" class="space-logo"></span>';
    }
    if (spIcon) {
        return '<span aria-hidden="true" class="space-badge has-emoji">' + bodyText(spIcon) + '</span>';
    }
    const badgeText = Array.from(name || '?').slice(0, 2).join('');
    return '<span aria-hidden="true" class="space-badge">' + esc(badgeText) + '</span>';
}

export { renderSpaceBadge };

export function shouldShowInviteGate(s) {
    if (!s.home?.invite_portal || s.guestPreview) return false;
    if (!s.home.user) return true;
    const hasJoinedPrivate = s.home.spaces.some(sp => sp.joined && !sp.public);
    const hasAnyOwned = s.home.spaces.some(sp => sp.owner === s.home.user.id || sp.role === 'owner');
    return !hasJoinedPrivate && !hasAnyOwned && Boolean(s.prefillInvite || !s.home.spaces.some(sp => sp.joined));
}

export function inviteGatePage(s) {
    const portal = s.home.invite_portal;
    const title = portal?.title || 'MeSo SoSci @ SYSU';
    const desc = portal?.description || '邀请制学术交流社区';
    const prefill = s.prefillInvite || '';
    const isLogin = s.portalTab === 'login';
    const badge = renderSpaceBadge(title, portal?.icon || '');

    let formBody = '';
    if (s.home.user) {
        formBody =
            '<p class="portal-user-tip">当前已登录账号：<b>' + esc(s.home.user.name) + '</b>（@' + esc(s.home.user.handle) + '），输入邀请码即可解锁全部频道。</p>' +
            '<form id="portal-form" data-form="join-code">' +
            '<label class="field">社区邀请码<input name="code" maxlength="80" required autocomplete="off" value="' + esc(prefill) + '" placeholder="粘贴管理员分享的社区邀请码"></label>' +
            '<p class="err" role="alert"></p>' +
            '<button type="submit" class="primary wide portal-submit">' + icon('join') + '立即加入 ' + esc(title) + ' 全部频道</button></form>';
    } else {
        const tabs =
            '<div class="seg-group portal-tabs" role="tablist">' +
            '<button type="button" role="tab" class="seg-btn' + (!isLogin ? ' seg-active' : '') + '" data-act="portal-tab" data-ptab="join" aria-selected="' + (!isLogin) + '">凭邀请码首次加入</button>' +
            '<button type="button" role="tab" class="seg-btn' + (isLogin ? ' seg-active' : '') + '" data-act="portal-tab" data-ptab="login" aria-selected="' + isLogin + '">已有账号直接登录</button></div>';
        if (!isLogin) {
            formBody = tabs +
                '<form id="portal-form" data-form="portal-join-register">' +
                '<label class="field">社区邀请码<input name="code" maxlength="80" required autocomplete="off" value="' + esc(prefill) + '" placeholder="请输入社区邀请码"></label>' +
                '<div class="portal-grid2">' +
                '<label class="field">显示名称<input name="name" maxlength="40" required autocomplete="nickname" placeholder="社区内展示的名字"></label>' +
                '<label class="field">设置账号<input name="handle" maxlength="32" required autocomplete="username" placeholder="3–32 位字母/数字/下划线"></label>' +
                '</div>' +
                '<label class="field">设置登录密码<input name="password" type="password" maxlength="128" required autocomplete="new-password" placeholder="至少 8 位，方便后续跨设备登录"></label>' +
                '<p class="err" role="alert"></p>' +
                '<button type="submit" class="primary wide portal-submit">' + icon('join') + '验证邀请码并加入 ' + esc(title) + '</button></form>';
        } else {
            formBody = tabs +
                '<form id="portal-form" data-form="portal-login">' +
                '<label class="field">登录账号<input name="handle" maxlength="32" required autocomplete="username" placeholder="输入你的账号"></label>' +
                '<label class="field">登录密码<input name="password" type="password" maxlength="128" required autocomplete="current-password" placeholder="输入登录密码"></label>' +
                '<label class="field">社区邀请码（选填）<input name="code" maxlength="80" autocomplete="off" value="' + esc(prefill) + '" placeholder="如尚未加入该社区，可一并填入邀请码"></label>' +
                '<p class="err" role="alert"></p>' +
                '<button type="submit" class="primary wide portal-submit">登录进入 ' + esc(title) + '</button></form>';
        }
    }

    return '<section class="portal-wrap" aria-label="邀请码加入门户"><div class="portal-card">' +
        '<div class="portal-banner"><img src="/static/covers/blossom.svg" alt=""></div>' +
        '<div class="portal-body">' +
        '<div class="portal-head">' + badge +
        '<div class="portal-title-box"><span class="portal-kicker">' + icon('lock') + '邀请制学术社区</span>' +
        '<h1>' + esc(title) + '</h1><p>' + esc(desc) + ' · 输入邀请码即可加入社区全部频道，查看完整历史讨论、共享文献与照片时间轴。</p></div></div>' +
        formBody +
        '<div class="portal-foot">' + button('enter-guest-preview', '暂不输入邀请码，先浏览公开示例社区 →', null, 'linkbtn') + '</div>' +
        '</div></div></section>';
}

export function navigation(s, force = false) {
    const user = s.home.user;
    const unread = Number(s.home.unread_notifications) || 0;
    const inGate = shouldShowInviteGate(s);
    const sig = [
        locale,
        s.mode,
        inGate ? 'gate' : 'open',
        s.sid,
        s.cid,
        s.rid,
        unread,
        user ? [user.id, user.name, user.avatar || '', user.presence || ''].join(':') : '0',
        s.home.spaces.map(x => [x.id, x.name, x.icon || '', x.joined ? 1 : 0, x.role || ''].join(':')).join('|'),
        s.mode === 'space' && s.detail ? s.detail.channels.map(c => [c.id, c.name, c.icon || ''].join(':')).join('|') : '',
        s.mode === 'chat' ? s.home.rooms.map(r => r.id + ':' + r.name + ':' + (r.pinned || 0)).join('|') : ''
    ].join('~');
    if (!force && sig === lastNavSig) return;
    lastNavSig = sig;

    const prevScroll = $('#side .sidelist')?.scrollTop || 0;
    const badgeHtml = unread ? '<span class="nav-badge" aria-hidden="true">' + (unread > 99 ? '99+' : unread) + '</span>' : '';
    const modules =
        '<button type="button" class="' + (s.mode === 'activity' ? 'selected' : '') + '" data-act="activity-mode"' + current(s.mode === 'activity') + '>' + icon('bell') + esc(t('通知')) + badgeHtml + '</button>' +
        button('space-mode', t('社区'), 'layers', s.mode === 'space' ? 'selected' : '', current(s.mode === 'space')) +
        button('chat-mode', t('聊天'), 'chat', s.mode === 'chat' ? 'selected' : '', current(s.mode === 'chat')) +
        button('calendar-mode', t('日历'), 'calendar', s.mode === 'calendar' ? 'selected' : '', current(s.mode === 'calendar')) +
        button('meet-mode', t('会议'), 'video', s.mode === 'meet' ? 'selected' : '', current(s.mode === 'meet')) +
        button('people-mode', t('通讯录'), 'people', s.mode === 'people' ? 'selected' : '', current(s.mode === 'people'));

    const spaces = s.home.spaces.map(sp => {
        const selected = sp.id === s.sid && s.mode === 'space';
        const spIcon = sp.icon || (selected && s.detail?.space?.icon) || '';
        const badge = renderSpaceBadge(sp.name, spIcon);
        const allChans = selected && s.detail ? s.detail.channels : [];
        const hasHomeChannel = allChans.length > 1 && allChans[0].name === sp.name;
        const visibleChans = hasHomeChannel ? allChans.slice(1) : allChans;
        const homeSelected = hasHomeChannel && s.cid === allChans[0].id;
        const channels = visibleChans.map(c =>
            '<button type="button" class="' + (c.id === s.cid ? 'active' : '') + '" data-act="channel" ' +
            ident(c.id) + current(c.id === s.cid) + '>' + renderCustomIcon(c.icon, 'hash') + esc(c.name) + '</button>'
        ).join('');
        const moreBtn = '<button type="button" class="icon space-more" data-act="more" data-scope="space-item" ' +
            ident(sp.id) + ' aria-haspopup="menu" aria-expanded="false" aria-controls="commands" aria-label="' +
            esc('社区选项：' + sp.name) + '" title="社区选项">' + icon('more') + '</button>';
        return '<div class="spacebranch"><div class="spacecard-wrap"><button type="button" class="spacename' +
            (selected ? ' current-space' : '') + (homeSelected ? ' home-channel-active' : '') +
            '" data-act="open-space" ' + ident(sp.id) + (homeSelected ? current(true) : '') + '>' + badge +
            '<span class="spacename-text">' + esc(sp.name) + '</span></button>' + moreBtn + '</div>' +
            (channels ? '<div class="channels">' + channels + '</div>' : '') + '</div>';
    });
    const rooms = s.home.rooms.map(r =>
        '<button type="button" class="' + (r.id === s.rid && s.mode === 'chat' ? 'active' : '') + '" data-act="room" ' + ident(r.id) + current(r.id === s.rid && s.mode === 'chat') + '>' +
        icon(r.pinned ? 'pin' : 'chat') + esc(r.name) + '</button>'
    );

    let sideBody = '';
    if (s.mode === 'chat') {
        const sideHead = '<div class="side-head"><h2 class="sidelabel">' + t('聊天') + '</h2>' +
            button('new-chat', '', 'plus', 'side-add', 'aria-label="' + t('添加会话') + '" title="' + t('添加会话') + '"') + '</div>';
        sideBody = sideHead + (rooms.join('') || '<p class="side-empty">' + t('还没有聊天') + '</p>');
    } else if (inGate && s.home.invite_portal) {
        const pt = s.home.invite_portal;
        const sideHead = '<div class="side-head"><h2 class="sidelabel">' + t('社区') + '</h2>' +
            button('space-actions', '', 'plus', 'side-add', 'aria-label="' + t('管理社区列表') + '" title="' + t('管理社区列表') + '"') + '</div>';
        const gateCard = '<div class="spacebranch"><div class="spacecard-wrap"><button type="button" class="spacename current-space home-channel-active" data-act="space-mode">' +
            renderSpaceBadge(pt.title, pt.icon || '') + '<span class="spacename-text">' + esc(pt.title) + '</span></button></div>' +
            '<p class="side-empty">🔒 输入右侧邀请码即可解锁全部频道</p></div>';
        sideBody = sideHead + gateCard;
    } else {
        const sideHead = '<div class="side-head"><h2 class="sidelabel">' + t('社区') + '</h2>' +
            button('space-actions', '', 'plus', 'side-add', 'aria-label="' + t('管理社区列表') + '" title="' + t('管理社区列表') + '"') + '</div>';
        sideBody = sideHead + (spaces.join('') || '<p class="side-empty">暂未添加社区，点击右上角 + 创建或加入</p>');
    }

    $('#app-nav').innerHTML = modules;
    $('#side').innerHTML = '<div class="mobile-navhead"><strong>' + t('工作区导航') + '</strong>' + button('close-nav', '', 'close', 'icon', 'aria-label="' + t('关闭导航') + '"') + '</div><nav class="mobile-modules primarynav" aria-label="' + t('应用导航') + '">' + modules + '</nav>' +
        '<div class="sidelist">' + sideBody + '</div>';
    const nextList = $('#side .sidelist');
    if (nextList && prevScroll) nextList.scrollTop = prevScroll;
    $('#account').innerHTML = user
        ? '<button data-act="account" class="profile" aria-label="' + t('账号设置') + '" title="' + esc(user.name) + '">' +
          avatar(user.name, user.id, user.avatar || '', user.presence || 'online') + '</button>'
        : button('login', t('登录 / 注册'), null, 'account');
}

function heading(title, subtitle, symbol, primary, scope, activeTab = '', customIcon = '') {
    const label = t(scope === 'channel' ? '频道选项' : '会话选项');
    const overflow = scope ? button('more', '', 'more', 'icon', 'id="context-more" data-scope="' + scope +
        '" aria-haspopup="menu" aria-expanded="false" aria-controls="commands" aria-label="' + label + '" title="' + label + '"') : '';
    const tabBar = activeTab ? '<div class="head-tabs" role="tablist" aria-label="' + t('频道视图') + '">' +
        [['posts', '帖子'], ['files', '文件'], ['photos', '照片'], ['wiki', '笔记'], ['tasks', '任务']].map(([key, name]) =>
            '<button type="button" role="tab" class="head-tab' + (activeTab === key ? ' is-active' : '') +
            '" aria-selected="' + (activeTab === key) + '" data-act="tab" data-tab="' + key + '">' + esc(t(name)) + '</button>'
        ).join('') + '</div>' : '';
    const iconBox = '<div class="title-icon' + (customIcon ? ' has-custom-ico' : '') + '">' + renderCustomIcon(customIcon, symbol) + '</div>';
    return '<header class="heading">' + iconBox + '<div class="heading-text">' +
        (subtitle ? '<small id="crumb">' + esc(subtitle) + '</small>' : '') +
        '<div class="title-row"><h1>' + esc(title) + '</h1>' + tabBar +
        '</div></div><div class="heading-actions">' + primary + overflow + '</div></header>';
}

export function feedSkeleton() {
    const row = '<div class="sk-post" aria-hidden="true"><div class="author"><span class="sk-avatar"></span><div class="sk-meta"><span class="sk-line w24"></span><span class="sk-line w16"></span></div></div><div class="sk-body"><span class="sk-line w48"></span><span class="sk-line w88"></span><span class="sk-line w64"></span></div></div>';
    return row + row + row;
}

export function workspaceSkeleton() {
    return '<div class="heading" aria-hidden="true"><span class="sk-icon"></span><div class="heading-text"><span class="sk-line w16"></span><span class="sk-line w32 sk-title"></span></div></div><section class="stream">' + feedSkeleton() + '</section>';
}

export function communityPanel(s) {
    const {space, members} = s.detail;
    const uid = s.home.user?.id || 0;
    const owner = Boolean(uid && space.owner === uid);
    const isAdmin = owner || space.role === 'admin';
    return '<aside class="info"><section><div class="section-h">' + icon('people') + '<h2>' + t('关于社区') + '</h2></div><h3>' + esc(space.name) + '</h3>' +
        (space.description ? '<p>' + esc(space.description) + '</p>' : '') +
        '<div class="privacy">' + icon(space.public ? 'globe' : 'lock') + (space.public ? t('公开社区') : t('邀请制社区')) + '</div>' +
        '<div class="choices">' +
        (!space.joined ? button('join-current', t('加入社区'), 'plus', 'outline wide') : '') +
        (owner ? button('invite', t('邀请成员'), 'plus', 'outline wide') + button('reset-invite', t('重置邀请码'), 'lock', 'outline wide') : '') +
        (isAdmin ? button('edit-space', t('编辑社区设置'), 'edit', 'outline wide') : '') +
        (owner ? button('delete-space-prompt', '删除社区', 'trash', 'outline danger-btn wide', ident(space.id)) : '') +
        (!owner && uid ? button('leave-space-prompt', space.joined ? '退出社区' : '从侧栏移除', 'close', 'outline danger-btn wide', ident(space.id)) : '') +
        '</div></section>' +
        '<section><div class="section-h"><h2>' + t('社区成员') + '</h2><span class="count">' + members.length + '</span></div>' +
        members.slice(0, 5).map(m => '<div class="member">' + avatar(m.name, m.id, m.avatar, m.presence) + '<div><b>' + esc(m.name) + '</b><small>' +
            (m.role === 'owner' ? t('创建者') : m.role === 'admin' ? t('管理员') : m.contact ? t('社区成员') : t('示例成员')) + '</small></div></div>').join('') +
        button('members', t('查看全部成员'), 'arrow', 'linkbtn') + '</section></aside>';
}

function extLabel(name = '') {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toUpperCase().slice(0, 4) : 'FILE';
}

function extCategory(name = '') {
    const ext = extLabel(name).toLowerCase();
    if (['pdf'].includes(ext)) return 'pdf';
    if (['csv', 'xls', 'xlsx'].includes(ext)) return 'sheet';
    if (['doc', 'docx', 'md', 'txt', 'tex'].includes(ext)) return 'doc';
    if (['zip', '7z', 'rar'].includes(ext)) return 'zip';
    return 'gen';
}

export function renderPostMedia(attachments = []) {
    if (!attachments.length) return '';
    const photos = attachments.filter(a => a.kind === 'photo');
    const files = attachments.filter(a => a.kind !== 'photo');
    const photoGrid = photos.length ? '<div class="post-photos cols-' + Math.min(photos.length, 2) + '">' +
        photos.map(a => '<button type="button" class="photo-thumb" data-act="open-photo" ' + ident(a.id) +
            ' aria-label="' + esc(a.name) + '"><img src="' + esc(a.url) + '" alt="' + esc(a.name) + '" loading="lazy"></button>').join('') + '</div>' : '';
    const fileCards = files.length ? '<div class="post-files">' +
        files.map(a => {
            const href = a.external ? esc(a.url) : esc(a.url) + '?download=1';
            const dlAttr = a.external ? 'target="_blank" rel="noopener noreferrer"' : 'download="' + esc(a.name) + '"';
            const subMeta = a.size ? formatBytes(a.size) : '云端共享文档';
            return '<a class="file-card" href="' + href + '" ' + dlAttr + '>' +
                '<span class="ext-badge ext-' + extCategory(a.name) + '">' + esc(extLabel(a.name)) + '</span>' +
                '<span class="file-meta"><b>' + esc(a.name) + '</b><small>' + esc(subMeta) + '</small></span>' +
                '<span class="file-dl" aria-hidden="true">' + icon(a.external ? 'globe' : 'download') + '</span></a>';
        }).join('') + '</div>' : '';
    return '<div class="post-media">' + photoGrid + fileCards + '</div>';
}

export function renderPostReactions(p) {
    const pills = (p.reactions || []).map(r => {
        const usersList = Array.isArray(r.users) ? r.users : [];
        const names = usersList.join(locale === 'en' ? ', ' : '、');
        const tip = names ? (locale === 'en' ? names + ' reacted' : names) : '';
        return '<button type="button" class="react-pill' + (r.me ? ' reacted' : '') + '" data-act="react" ' + ident(p.id) +
            ' data-emoji="' + esc(r.emoji) + '"' +
            (tip ? ' data-tip="' + esc(tip) + '" data-users="' + esc(names) + '"' : '') +
            ' aria-label="' + esc(names ? names + ' (' + Number(r.count) + ')' : String(Number(r.count))) + '"' +
            ' aria-pressed="' + Boolean(r.me) + '">' +
            reactionArt(r.emoji) + '<span>' + Number(r.count) + '</span></button>';
    }).join('');
    const addBtn = '<button type="button" class="react-add" data-act="open-react" ' + ident(p.id) +
        ' aria-label="' + t('添加表情回应') + '" title="' + t('添加表情回应') + '">' + icon('smileplus') + '</button>';
    return pills + addBtn;
}

export function renderPostActions(p) {
    return button('like', p.likes || t('喜欢'), 'heart', p.liked ? 'liked' : '', 'aria-label="' + t('喜欢') + (p.likes ? ' · ' + p.likes : '') + '" aria-pressed="' + Boolean(p.liked) + '" ' + ident(p.id)) +
        button('replies', p.replies ? replyCount(p.replies) : t('回复'), 'reply', '', ident(p.id));
}

export function renderPost(p, s = null) {
    const announcement = p.kind === 'announcement';
    const uid = s?.home?.user?.id || 0;
    const role = s?.detail?.space?.role || (s?.detail?.space?.owner === uid && uid ? 'owner' : '');
    const canManage = uid && (p.user === uid || role === 'owner' || role === 'admin');
    const pinBadge = p.pinned ? '<span class="pin-badge">' + icon('pin') + t('已置顶') + '</span>' : '';
    const editTag = p.edited ? ' · ' + t('已编辑') : '';
    const modBtn = canManage ? button('post-mod', '', 'more', 'icon post-more', ident(p.id) + ' aria-label="帖子管理"') : '';

    return '<article class="post' + (p.pinned ? ' post-pinned' : '') + '" data-post="' + p.id + '">' +
        '<div class="author">' + avatar(p.name, p.user, p.avatar || '', p.presence || '') +
        '<div><b>' + esc(p.name) + '</b><small>' + when(p.created) + editTag + '</small>' + pinBadge + '</div>' + modBtn + '</div>' +
        (announcement ? '<div class="banner"><span class="banner-label">' + icon('meg') + t('频道公告') + '</span><h3>' + esc(p.title) + '</h3></div>' :
        p.title && !p.poll ? '<h3 class="post-title">' + esc(p.title) + '</h3>' : '') +
        (p.body ? '<div class="post-text">' + bodyText(p.body) + '</div>' : '') +
        (p.poll ? renderPollCard(p.poll) : '') +
        (p.link_card ? renderLinkCard(p.link_card) : '') +
        renderPostMedia(p.attachments) +
        '<div class="post-reactions">' + renderPostReactions(p) + '</div>' +
        renderInlineReplies(p) +
        '<div class="post-actions">' + renderPostActions(p) + '</div></article>';
}

export function threadItem(r) {
    return '<div class="threaditem">' + avatar(r.name, r.user, r.avatar || '', r.presence || '') +
        '<div><b>' + esc(r.name) + '</b> <small>' + when(r.created) + '</small><p>' + bodyText(r.body) + '</p>' +
        (r.attachments?.length ? renderPostMedia(r.attachments) : '') + '</div></div>';
}

function groupByDay(items) {
    const groups = [];
    let currentDay = '', bucket = null;
    for (const item of items) {
        const label = dayLabel(item.created);
        if (label !== currentDay) {
            currentDay = label;
            bucket = {day: label, items: []};
            groups.push(bucket);
        }
        bucket.items.push(item);
    }
    return groups;
}

function mediaToolbar(s, isPhoto) {
    const allScope = s.mediaScope !== 'channel';
    const desc = s.mediaOrder !== 'asc';
    const uploadLabel = isPhoto ? t('上传照片') : t('上传文件');
    const uploadKind = isPhoto ? 'photo' : 'file';
    return '<div class="media-toolbar">' +
        '<div class="seg-group" role="group">' +
        '<button type="button" class="seg-btn' + (allScope ? ' seg-active' : '') + '" data-act="media-scope" data-scope="space">' + esc(t('整个社区')) + '</button>' +
        '<button type="button" class="seg-btn' + (!allScope ? ' seg-active' : '') + '" data-act="media-scope" data-scope="channel">' + esc(t('当前频道')) + '</button></div>' +
        '<button type="button" class="outline sort-btn" data-act="media-order">' + esc(desc ? t('最新优先') + ' ↓' : t('最早优先') + ' ↑') + '</button>' +
        '<input type="search" id="media-query" class="media-search" value="' + esc(s.mediaQuery || '') + '" placeholder="' + esc(t('搜索文件名或上传者…')) + '" aria-label="' + esc(t('搜索文件名或上传者…')) + '">' +
        button('pick-upload', uploadLabel, isPhoto ? 'image' : 'attach', 'primary', 'data-kind="' + uploadKind + '"') +
        '</div>';
}

function filterMedia(s) {
    const term = (s.mediaQuery || '').trim().toLowerCase();
    if (!term) return s.mediaItems || [];
    return (s.mediaItems || []).filter(a =>
        a.name.toLowerCase().includes(term) ||
        (a.user_name || '').toLowerCase().includes(term) ||
        (a.channel_name || '').toLowerCase().includes(term)
    );
}

function filesSection(s) {
    const list = filterMedia(s);
    if (s.loadingMedia) return '<section class="stream">' + mediaToolbar(s, false) + feedSkeleton() + '</section>';
    if (!list.length) {
        return '<section class="stream">' + mediaToolbar(s, false) +
            '<div class="blank">' + icon('post') + '<h3>' + t('还没有共享文件') + '</h3><p>' + t('上传研究资料、文档或表格，这里会按时间顺序自动归档。') + '</p>' +
            button('pick-upload', t('上传文件'), 'attach', 'primary', 'data-kind="file"') + '</div></section>';
    }
    const sections = groupByDay(list).map(g =>
        '<div class="timeline-group"><h3 class="timeline-date">' + esc(g.day) + ' <small>' + t('共 {count} 项', {count: g.items.length}) + '</small></h3>' +
        '<div class="file-table">' + g.items.map(a => {
            const href = a.external ? esc(a.url) : esc(a.url) + '?download=1';
            const dlAttr = a.external ? 'target="_blank" rel="noopener noreferrer"' : 'download="' + esc(a.name) + '"';
            const sizeText = a.size ? ' · ' + formatBytes(a.size) : ' · OneDrive';
            return '<div class="file-row">' +
            '<span class="ext-badge ext-' + extCategory(a.name) + '">' + esc(extLabel(a.name)) + '</span>' +
            '<div class="file-row-main"><a class="file-row-name" href="' + href + '" ' + dlAttr + '>' + esc(a.name) + '</a>' +
            '<div class="file-row-sub"><span class="chan-pill">#' + esc(a.channel_name) + '</span>' +
            '<span>' + esc(a.user_name) + ' · ' + when(a.created) + sizeText + '</span>' +
            (a.post ? '<button type="button" class="linkbtn jump-link" data-act="jump-post" data-cid="' + a.channel + '" ' + ident(a.post) + '>' + esc(t('来自帖子：') + (a.post_title || '#' + a.post)) + '</button>' : '<span>' + t('直接上传') + '</span>') +
            '</div></div>' +
            '<a class="outline file-dl-btn" href="' + href + '" ' + dlAttr + ' title="' + t('下载') + '">' + icon(a.external ? 'globe' : 'download') + '<span>' + (a.external ? '打开' : t('下载')) + '</span></a></div>';
        }).join('') + '</div></div>'
    ).join('');
    return '<section class="stream" aria-label="' + t('文件') + '">' + mediaToolbar(s, false) + sections + '</section>';
}

function photosSection(s) {
    const list = filterMedia(s);
    if (s.loadingMedia) return '<section class="stream">' + mediaToolbar(s, true) + feedSkeleton() + '</section>';
    if (!list.length) {
        return '<section class="stream">' + mediaToolbar(s, true) +
            '<div class="blank">' + icon('image') + '<h3>' + t('还没有共享照片') + '</h3><p>' + t('在帖子中附带图片或直接上传照片，这里会按时间线自动汇总。') + '</p>' +
            button('pick-upload', t('上传照片'), 'image', 'primary', 'data-kind="photo"') + '</div></section>';
    }
    const sections = groupByDay(list).map(g =>
        '<div class="timeline-group"><h3 class="timeline-date">' + esc(g.day) + ' <small>' + t('共 {count} 项', {count: g.items.length}) + '</small></h3>' +
        '<div class="photo-gallery">' + g.items.map(a =>
            '<figure class="gallery-card"><button type="button" class="gallery-img" data-act="open-photo" ' + ident(a.id) + ' aria-label="' + esc(a.name) + '">' +
            '<img src="' + esc(a.url) + '" alt="' + esc(a.name) + '" loading="lazy">' +
            '<span class="chan-badge">#' + esc(a.channel_name) + '</span></button>' +
            '<figcaption class="gallery-cap"><b>' + esc(a.name) + '</b><small>' + esc(a.user_name) + ' · ' + when(a.created) + '</small></figcaption></figure>'
        ).join('') + '</div></div>'
    ).join('');
    return '<section class="stream" aria-label="' + t('照片') + '">' + mediaToolbar(s, true) + sections + '</section>';
}

export function spacePage(s) {
    if (shouldShowInviteGate(s)) return inviteGatePage(s);
    if (!s.detail) {
        if (!s.sid && !s.loadingPosts) {
            return '<div class="blank big">' + icon('layers') +
                '<h2>还没有显示任何社区</h2>' +
                '<p>点击下方按钮创建新的私密或公开社区，也可以浏览公开社区或输入邀请码加入。</p>' +
                '<div class="empty-actions">' +
                button('new-space', t('创建私密社区'), 'plus', 'primary') +
                button('new-public-space', '创建公开社区', 'globe', 'outline') +
                button('browse-spaces', '浏览公开社区', 'layers', 'outline') +
                button('join-code', t('使用邀请码加入'), 'join', 'outline') +
                '</div></div>';
        }
        return workspaceSkeleton();
    }
    const channel = s.detail.channels.find(c => c.id === s.cid);
    const activeTab = s.tab || 'posts';
    const coverUrl = resolveChannelCover(s, channel);
    const isMinimalCover = coverUrl.endsWith('/minimal.svg');
    const role = s.detail.space.role || (s.detail.space.owner === s.home.user?.id && s.home.user?.id ? 'owner' : '');
    const canEditCover = Boolean(s.home.user?.id && (role === 'owner' || role === 'admin'));
    const coverEditBtn = canEditCover
        ? '<button type="button" class="cover-edit-btn" data-act="edit-cover" title="更换顶部封面" aria-label="更换顶部封面">' +
          icon('image') + '<span>更换封面</span></button>'
        : '';
    const cover = '<div class="space-cover has-banner' + (isMinimalCover ? ' is-minimal' : '') + '">' +
        '<img class="space-cover-img" src="' + esc(coverUrl) + '" alt="">' +
        coverEditBtn + '</div>';
    const evCount = Number(s.detail.upcoming_events) || 0;
    const evBtn = button('space-events', t('社区活动') + (evCount ? ' (' + evCount + ')' : ''), 'calendar', 'outline');
    const headIcon = channel?.icon || (channel?.name === s.detail.space.name ? (s.detail.space.icon || '') : '');
    const head = heading(channel?.name || '', s.detail.space.name, 'hash', evBtn, 'channel', activeTab, headIcon);
    if (activeTab === 'files') return cover + head + filesSection(s);
    if (activeTab === 'photos') return cover + head + photosSection(s);
    if (activeTab === 'wiki') return cover + head + wikiSection(s);
    if (activeTab === 'tasks') return cover + head + tasksSection(s);

    const actor = s.home.user;
    const composeCard = '<div class="compose-wrap"><div class="compose-card"><div class="compose-prompt">' +
        avatar(actor?.name || s.detail.space.name, actor?.id || s.sid, actor?.avatar || '', actor?.presence || '') +
        '<div class="compose-copy"><strong>' + t('在频道中发布') + '</strong><small>' + t('分享新发现、文献笔记或发起讨论…') + '</small></div></div>' +
        '<div class="compose-bar">' +
        button('compose', t('发布帖子'), 'edit', 'primary soft-brand') +
        button('new-poll', t('发起投票'), 'poll', 'outline') +
        button('pick-upload', t('上传照片'), 'image', 'outline', 'data-kind="photo"') +
        button('pick-upload', t('上传文件'), 'attach', 'outline', 'data-kind="file"') +
        '</div></div></div>';
    return cover + head + composeCard +
        '<section class="stream" aria-label="' + t('帖子') + '">' +
        (s.loadingPosts ? feedSkeleton() :
        (s.posts.map(p => renderPost(p, s)).join('') || '<div class="blank">' + icon('post') + '<h3>' + t('频道里还没有帖子') + '</h3><p>' + t('写下第一条讨论，和社区成员打个招呼。') + '</p></div>') +
        (s.more ? button('older-posts', t('加载更早的帖子'), 'down', 'outline wide') : '')) + '</section>';
}

export function renderMessage(m, currentUserId) {
    const mine = m.user === currentUserId ? ' mine' : '';
    const state = m.pending ? ' pending' : '';
    const attr = m.tempId ? ' data-temp-id="' + esc(m.tempId) + '"' : (m.id ? ' data-msg-id="' + Number(m.id) + '"' : '');
    const quoteHtml = m.quote ? '<div class="msg-quote"><b>' + esc(m.quote.name) + '：</b>' + esc(m.quote.body) + '</div>' : '';
    const att = m.attachment_item;
    const attHtml = att
        ? (att.kind === 'photo'
            ? '<button type="button" class="photo-thumb chat-photo" data-act="open-chat-photo" data-url="' + esc(att.url) + '" data-name="' + esc(att.name) + '"><img src="' + esc(att.url) + '" alt="' + esc(att.name) + '" loading="lazy"></button>'
            : '<a class="file-card chat-file" href="' + esc(att.url) + '?download=1" download="' + esc(att.name) + '">' + icon('attach') + '<span>' + esc(att.name) + ' (' + formatBytes(att.size) + ')</span>' + icon('download') + '</a>')
        : '';
    const bodyHtml = (!att || m.body !== att.name) ? bodyText(m.body) : '';
    const quoteBtn = m.id ? '<button type="button" class="msg-reply-btn icon" data-act="quote-msg" data-id="' + m.id + '" title="' + t('引用回复') + '" aria-label="' + t('引用回复') + '">' + icon('reply') + '</button>' : '';

    return '<div class="message' + mine + state + '"' + attr + '>' + avatar(m.name, m.user, m.avatar || '', m.presence || '') +
        '<div><small>' + esc(m.name) + ' · ' + when(m.created) + '</small><div class="bubble">' + quoteHtml + attHtml + bodyHtml + '</div></div>' + quoteBtn + '</div>';
}

export function messageItems(s) {
    const uid = s.home.user?.id;
    return s.messages.map(m => renderMessage(m, uid)).join('');
}

export function chatPage(s) {
    const room = s.home.rooms.find(r => r.id === s.rid);
    const quoteBanner = s.replyQuote
        ? '<div class="quote-banner"><span>' + t('引用回复') + ' <b>' + esc(s.replyQuote.name) + '</b>：' + esc(s.replyQuote.body.slice(0, 60)) + '</span>' +
          button('clear-quote', '×', null, 'icon', 'aria-label="' + t('取消引用') + '"') + '</div>'
        : '';
    return heading(room?.name || t('我的聊天'), room ? t('聊天') : '', 'chat',
        room ? button('new-chat', t('发起聊天'), 'edit', 'outline') : '', room ? 'chat' : null) +
        (!room ? '<div class="blank big">' + icon('chat') + '<h2>' + t('开始一段对话') + '</h2><p>' + t('用对方的 Yangteams 账号发起私聊，也可以邀请多位成员组成群聊。') + '</p>' + button('new-chat', t('新建聊天'), 'plus', 'primary') + '</div>' :
        '<div class="chatbox">' +
        '<div class="messages" id="messages">' +
        (s.loadingChat ? '<div class="sk-chat" aria-hidden="true"><span class="sk-line w48"></span><span class="sk-line w64"></span></div>' :
        (s.moreMessages ? button('older-messages', t('更早的消息'), 'down', 'linkbtn') : '') +
        (messageItems(s) || '<div class="blank">' + t('还没有消息，发送第一句问候吧。') + '</div>')) + '</div>' +
        quoteBanner +
        '<form id="send-message">' +
        button('chat-upload', '', 'attach', 'icon', 'aria-label="' + t('发送文件或图片') + '" title="' + t('发送文件或图片') + '"') +
        '<textarea name="body" maxlength="6000" rows="2" required aria-label="' + t('消息内容') + '" placeholder="' + t('写消息…') + '"></textarea>' +
        emojiButton() + '<button class="primary" type="submit">' + icon('send') + t('发送') + '</button></form></div>');
}
