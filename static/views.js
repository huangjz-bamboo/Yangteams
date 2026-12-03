import {t, locale, replyCount} from './i18n.js';
import {$, esc, icon, avatar, when, bodyText, button, emojiButton} from './ui.js';

const ident = id => 'data-id="' + Number(id) + '"';
const current = active => active ? ' aria-current="page"' : '';
let lastNavSig = '';

export function navigation(s, force = false) {
    const community = s.mode === 'space', user = s.home.user;
    const sig = [
        locale,
        s.mode,
        s.sid,
        s.cid,
        s.rid,
        user ? user.id + ':' + user.name : '0',
        s.home.spaces.map(x => x.id + ':' + x.name).join('|'),
        community && s.detail ? s.detail.channels.map(c => c.id + ':' + c.name).join('|') : '',
        !community ? s.home.rooms.map(r => r.id + ':' + r.name).join('|') : ''
    ].join('~');
    if (!force && sig === lastNavSig) return;
    lastNavSig = sig;

    const prevScroll = $('#side .sidelist')?.scrollTop || 0;
    const spaces = s.home.spaces.map(sp => {
        const selected = sp.id === s.sid;
        const badgeText = Array.from(sp.name || '?').slice(0, 2).join('');
        const badge = '<span aria-hidden="true" class="space-badge">' + esc(badgeText) + '</span>';
        const channels = selected && s.detail ? s.detail.channels.map(c =>
            button('channel', c.name, 'hash', c.id === s.cid ? 'active' : '', ident(c.id) + current(c.id === s.cid))).join('') : '';
        return '<div class="spacebranch"><button type="button" class="spacename' + (selected ? ' current-space' : '') +
            '" data-act="open-space" ' + ident(sp.id) + '>' + badge + esc(sp.name) + '</button>' +
            (channels ? '<div class="channels">' + channels + '</div>' : '') + '</div>';
    });
    const rooms = s.home.rooms.map(r => button('room', r.name, 'chat', r.id === s.rid ? 'active' : '', ident(r.id) + current(r.id === s.rid)));
    const modules = button('space-mode', t('社区'), 'layers', community ? 'selected' : '', current(community)) +
        button('chat-mode', t('聊天'), 'chat', community ? '' : 'selected', current(!community));
    const sideHead = '<div class="side-head"><h2 class="sidelabel">' + (community ? t('社区') : t('聊天')) + '</h2>' +
        button(community ? 'space-actions' : 'new-chat', '', 'plus', 'side-add',
            'aria-label="' + t(community ? '管理社区列表' : '添加会话') + '" title="' + t(community ? '管理社区列表' : '添加会话') + '"') + '</div>';
    $('#app-nav').innerHTML = modules;
    $('#side').innerHTML = '<div class="mobile-navhead"><strong>' + t('工作区导航') + '</strong>' + button('close-nav', '', 'close', 'icon', 'aria-label="' + t('关闭导航') + '"') + '</div><nav class="mobile-modules primarynav" aria-label="' + t('应用导航') + '">' + modules + '</nav>' +
        '<div class="sidelist">' + sideHead +
        (community ? spaces.join('') : rooms.join('') || '<p class="side-empty">' + t('还没有聊天') + '</p>') + '</div>';
    const nextList = $('#side .sidelist');
    if (nextList && prevScroll) nextList.scrollTop = prevScroll;
    $('#account').innerHTML = user ? '<button data-act="account" class="profile" aria-label="' + t('账号设置') + '" title="' + esc(user.name) + '">' +
        avatar(user.name, user.id) + '</button>' : button('login', t('登录 / 注册'), null, 'account');
}

function heading(title, subtitle, symbol, primary, scope, tabLabel = '') {
    const label = t(scope === 'channel' ? '频道选项' : '会话选项');
    const overflow = scope ? button('more', '', 'more', 'icon', 'id="context-more" data-scope="' + scope +
        '" aria-haspopup="menu" aria-expanded="false" aria-controls="commands" aria-label="' + label + '" title="' + label + '"') : '';
    return '<header class="heading"><div class="title-icon">' + icon(symbol) + '</div><div class="heading-text">' +
        (subtitle ? '<small id="crumb">' + esc(subtitle) + '</small>' : '') +
        '<div class="title-row"><h1>' + esc(title) + '</h1>' +
        (tabLabel ? '<span class="head-tab" aria-hidden="true">' + esc(tabLabel) + '</span>' : '') +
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
    const owner = space.owner === s.home.user?.id;
    return '<aside class="info"><section><div class="section-h">' + icon('people') + '<h2>' + t('关于社区') + '</h2></div><h3>' + esc(space.name) + '</h3>' +
        (space.description ? '<p>' + esc(space.description) + '</p>' : '') +
        '<div class="privacy">' + icon(space.public ? 'globe' : 'lock') + (space.public ? t('公开社区') : t('邀请制社区')) + '</div>' +
        (!space.joined ? button('join-current', t('加入社区'), 'plus', 'outline wide') : owner ? button('invite', t('邀请成员'), 'plus', 'outline wide') : '') + '</section>' +
        '<section><div class="section-h"><h2>' + t('社区成员') + '</h2><span class="count">' + members.length + '</span></div>' +
        members.slice(0, 5).map(m => '<div class="member">' + avatar(m.name, m.id) + '<div><b>' + esc(m.name) + '</b><small>' + (m.id === space.owner ? t('创建者') : m.contact ? t('社区成员') : t('示例成员')) + '</small></div></div>').join('') +
        button('members', t('查看全部成员'), 'arrow', 'linkbtn') + '</section></aside>';
}

export function renderPostActions(p) {
    return button('like', p.likes || t('喜欢'), 'heart', p.liked ? 'liked' : '', 'aria-label="' + t('喜欢') + (p.likes ? ' · ' + p.likes : '') + '" aria-pressed="' + Boolean(p.liked) + '" ' + ident(p.id)) +
        button('replies', p.replies ? replyCount(p.replies) : t('回复'), 'reply', '', ident(p.id));
}

export function renderPost(p) {
    const announcement = p.kind === 'announcement';
    return '<article class="post" data-post="' + p.id + '"><div class="author">' + avatar(p.name, p.user) + '<div><b>' + esc(p.name) + '</b><small>' + when(p.created) + '</small></div></div>' +
        (announcement ? '<div class="banner"><span class="banner-label">' + icon('meg') + t('频道公告') + '</span><h3>' + esc(p.title) + '</h3></div>' :
        p.title ? '<h3 class="post-title">' + esc(p.title) + '</h3>' : '') +
        '<div class="post-text">' + bodyText(p.body) + '</div><div class="post-actions">' + renderPostActions(p) + '</div></article>';
}

export function threadItem(r) {
    return '<div class="threaditem">' + avatar(r.name, r.user) + '<div><b>' + esc(r.name) + '</b> <small>' + when(r.created) + '</small><p>' + bodyText(r.body) + '</p></div></div>';
}

export function spacePage(s) {
    if (!s.detail) return workspaceSkeleton();
    const channel = s.detail.channels.find(c => c.id === s.cid);
    const actor = s.home.user;
    const composeCard = '<div class="compose-wrap"><div class="compose-card"><div class="compose-prompt">' +
        avatar(actor?.name || s.detail.space.name, actor?.id || s.sid) +
        '<div class="compose-copy"><strong>' + t('在频道中发布') + '</strong><small>' + t('分享新发现、文献笔记或发起讨论…') + '</small></div></div>' +
        '<div class="compose-bar">' + button('compose', t('发布帖子'), 'edit', 'primary soft-brand') + '</div></div></div>';
    return heading(channel?.name || '', s.detail.space.name, 'hash', '', 'channel', t('帖子')) +
        composeCard +
        '<section class="stream" aria-label="' + t('帖子') + '">' +
        (s.loadingPosts ? feedSkeleton() :
        (s.posts.map(renderPost).join('') || '<div class="blank">' + icon('post') + '<h3>' + t('频道里还没有帖子') + '</h3><p>' + t('写下第一条讨论，和社区成员打个招呼。') + '</p></div>') +
        (s.more ? button('older-posts', t('加载更早的帖子'), 'down', 'outline wide') : '')) + '</section>';
}

export function renderMessage(m, currentUserId) {
    const mine = m.user === currentUserId ? ' mine' : '';
    const state = m.pending ? ' pending' : '';
    const attr = m.tempId ? ' data-temp-id="' + esc(m.tempId) + '"' : (m.id ? ' data-msg-id="' + Number(m.id) + '"' : '');
    return '<div class="message' + mine + state + '"' + attr + '>' + avatar(m.name, m.user) +
        '<div><small>' + esc(m.name) + ' · ' + when(m.created) + '</small><div class="bubble">' + bodyText(m.body) + '</div></div></div>';
}

export function messageItems(s) {
    const uid = s.home.user?.id;
    return s.messages.map(m => renderMessage(m, uid)).join('');
}

export function chatPage(s) {
    const room = s.home.rooms.find(r => r.id === s.rid);
    return heading(room?.name || t('我的聊天'), room ? t('聊天') : '', 'chat',
        room ? button('new-chat', t('发起聊天'), 'edit', 'outline') : '', room ? 'chat' : null) +
        (!room ? '<div class="blank big">' + icon('chat') + '<h2>' + t('开始一段对话') + '</h2><p>' + t('用对方的 Yangteams 账号发起私聊，也可以邀请多位成员组成群聊。') + '</p>' + button('new-chat', t('新建聊天'), 'plus', 'primary') + '</div>' :
        '<div class="chatbox">' +
        '<div class="messages" id="messages">' +
        (s.loadingChat ? '<div class="sk-chat" aria-hidden="true"><span class="sk-line w48"></span><span class="sk-line w64"></span></div>' :
        (s.moreMessages ? button('older-messages', t('更早的消息'), 'down', 'linkbtn') : '') +
        (messageItems(s) || '<div class="blank">' + t('还没有消息，发送第一句问候吧。') + '</div>')) + '</div>' +
        '<form id="send-message"><textarea name="body" maxlength="6000" rows="2" required aria-label="' + t('消息内容') + '" placeholder="' + t('写消息…') + '"></textarea>' + emojiButton() + '<button class="primary" type="submit">' + icon('send') + t('发送') + '</button></form></div>');
}
