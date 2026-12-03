import {t, locale, setLocale} from './i18n.js';
import {$, esc, icon, avatar, bodyText, ensureEmoji, api, toast, button, control} from './ui.js';
import {navigation, spacePage, chatPage, renderPost, renderPostActions, renderMessage, messageItems, threadItem, communityPanel, workspaceSkeleton} from './views.js';
import {reservedModules} from './modules.js';
import {setSidebarWidth} from './sidebar-width.js';
import {openCommands, closeCommands} from './commands.js';
import {cache, deduped, isFresh, saveSpace, saveFeed, saveThread, saveChat, clearSessionCache, hydrateFromBootstrap, readBootSnapshot, persistBootSnapshot} from './store.js';

const s = {
    home: {spaces: [], rooms: [], user: null},
    detail: null,
    mode: 'space',
    sid: 1,
    cid: 1,
    rid: 0,
    posts: [],
    more: false,
    loadingPosts: false,
    messages: [],
    chatMembers: [],
    moreMessages: false,
    loadingChat: false
};

const dlg = $('#dialog'), main = $('#main'), side = $('#side');
const narrow = matchMedia('(max-width:767px)');
let version = 0, polling = false, resume = null, selectedPost = 0;
let nextPoll = 0, lastActiveAt = Date.now(), tempSeq = 0;
let collapsed = false, returnTarget = null;

function markActive() {
    lastActiveAt = Date.now();
}
for (const evt of ['pointerdown', 'keydown']) {
    document.addEventListener(evt, markActive, {passive: true});
}

function syncNav() {
    const overlay = narrow.matches && document.body.classList.contains('nav-open');
    const visible = narrow.matches ? overlay : !collapsed;
    side.inert = !visible;
    $('.workspace').inert = overlay;
    $('.top').inert = overlay;
    $('.scrim').hidden = !overlay;
    $('#menu-btn').setAttribute('aria-expanded', String(visible));
    document.body.classList.toggle('nav-collapsed', !narrow.matches && collapsed);
}

function closeNav() {
    const open = document.body.classList.contains('nav-open');
    document.body.classList.remove('nav-open');
    syncNav();
    if (open) $('#menu-btn').focus();
}

narrow.addEventListener('change', closeNav);
side.addEventListener('keydown', e => {
    if (!narrow.matches) return;
    if (e.key === 'Escape') { e.preventDefault(); closeNav(); }
    if (e.key !== 'Tab') return;
    const buttons = [...side.querySelectorAll('button')];
    if (e.shiftKey && document.activeElement === buttons[0]) { e.preventDefault(); buttons.at(-1).focus(); }
    else if (!e.shiftKey && document.activeElement === buttons.at(-1)) { e.preventDefault(); buttons[0].focus(); }
});

function parseHash(raw = location.hash.slice(1)) {
    const [page, a, b] = raw.split('/');
    const mode = page === 'chat' ? 'chat' : 'space';
    return mode === 'chat'
        ? {mode, sid: 0, cid: 0, rid: Number(a) || 0}
        : {mode, sid: Number(a) || 0, cid: Number(b) || 0, rid: 0};
}

function draw(forceNav = false) {
    closeCommands();
    const composer = s.mode === 'chat' ? $('#send-message textarea') : null;
    const hadFocus = composer && document.activeElement === composer;
    const draft = composer ? composer.value : undefined;
    const selStart = composer ? composer.selectionStart : 0;
    const selEnd = composer ? composer.selectionEnd : 0;

    navigation(s, forceNav);
    main.classList.toggle('chat-view', s.mode === 'chat');
    main.removeAttribute('aria-busy');
    main.innerHTML = s.mode === 'space' ? spacePage(s) : chatPage(s);

    if (draft !== undefined && $('#send-message textarea')) {
        const nextComposer = $('#send-message textarea');
        nextComposer.value = draft;
        if (hadFocus) {
            nextComposer.focus({preventScroll: true});
            nextComposer.setSelectionRange(selStart, selEnd);
        }
    }
    if ($('#messages')) $('#messages').scrollTop = $('#messages').scrollHeight;
}

function patchPostActions(post) {
    const box = main.querySelector('[data-post="' + post.id + '"] .post-actions');
    if (box) box.innerHTML = renderPostActions(post);
}

function applyBootstrap(data) {
    hydrateFromBootstrap(data);
    if (data.mode === 'chat') {
        Object.assign(s, {
            mode: 'chat',
            home: data.home,
            rid: data.rid,
            messages: data.chat.items,
            chatMembers: data.chat.members,
            moreMessages: data.chat.more,
            loadingChat: false
        });
    } else {
        Object.assign(s, {
            mode: 'space',
            home: data.home,
            sid: data.sid,
            cid: data.cid,
            detail: data.detail,
            posts: data.posts.items,
            more: data.posts.more,
            loadingPosts: false
        });
    }
    draw();
    persistBootSnapshot(s);
}

async function loadBootstrap(stamp, opts = {}) {
    const route = opts.mode ? opts : parseHash();
    const params = new URLSearchParams({mode: route.mode});
    if (route.sid) params.set('sid', String(route.sid));
    if (route.cid) params.set('cid', String(route.cid));
    if (route.rid) params.set('rid', String(route.rid));
    const prevUserId = s.home.user?.id || 0;
    const data = await api('bootstrap?' + params.toString());
    if (stamp !== version) return;
    if ((data.home.user?.id || 0) !== prevUserId) clearSessionCache();
    applyBootstrap(data);
}

async function refresh(opts = {}) {
    nextPoll = 0;
    const stamp = ++version;
    await loadBootstrap(stamp, opts);
}

function errorText(e) {
    toast(e.message || t('连接失败，请重试。'));
}

async function go(hash) {
    closeNav();
    if (dlg.open) dlg.close();
    if (location.hash !== '#' + hash) history.pushState(null, '', '#' + hash);
    const route = parseHash(hash);
    nextPoll = 0;
    const stamp = ++version;

    if (route.mode === 'space') {
        const targetSid = route.sid || s.sid || s.home.spaces[0]?.id || 0;
        const cachedSpace = targetSid === s.sid && s.detail ? s.detail : cache.spaces.get(targetSid);
        if (cachedSpace) {
            const cid = cachedSpace.channels.find(c => c.id === route.cid)?.id || cachedSpace.channels[0]?.id || 0;
            const cachedFeed = cache.feeds.get(cid);
            Object.assign(s, {
                mode: 'space',
                sid: targetSid,
                cid,
                detail: cachedSpace,
                posts: cachedFeed ? [...cachedFeed.items] : [],
                more: Boolean(cachedFeed?.more),
                loadingPosts: !cachedFeed
            });
            main.scrollTop = 0;
            draw();
            if (cachedFeed) {
                persistBootSnapshot(s);
                if (!isFresh(cachedFeed)) {
                    deduped('feed:' + cid, () => api('channels/' + cid + '/posts')).then(batch => {
                        saveFeed(cid, batch.items, batch.more);
                        if (stamp === version && s.mode === 'space' && s.cid === cid) {
                            s.posts = batch.items;
                            s.more = batch.more;
                            draw();
                            persistBootSnapshot(s);
                        }
                    }).catch(() => {});
                }
                return;
            }
            const batch = await deduped('feed:' + cid, () => api('channels/' + cid + '/posts'));
            saveFeed(cid, batch.items, batch.more);
            if (stamp !== version) return;
            s.posts = batch.items;
            s.more = batch.more;
            s.loadingPosts = false;
            draw();
            persistBootSnapshot(s);
            return;
        }
        s.mode = 'space';
        if (targetSid) s.sid = targetSid;
        s.loadingPosts = true;
        navigation(s);
        main.classList.remove('chat-view');
        main.setAttribute('aria-busy', 'true');
        main.innerHTML = workspaceSkeleton();
        main.scrollTop = 0;
        await loadBootstrap(stamp, {mode: 'space', sid: targetSid, cid: route.cid});
        return;
    }

    const rid = route.rid || s.rid || s.home.rooms[0]?.id || 0;
    s.mode = 'chat';
    s.rid = rid;
    main.scrollTop = 0;
    if (!rid) {
        s.messages = [];
        s.chatMembers = [];
        s.moreMessages = false;
        s.loadingChat = false;
        draw();
        await loadBootstrap(stamp, {mode: 'chat', rid: 0});
        return;
    }
    const cachedChat = cache.chats.get(rid);
    if (cachedChat) {
        s.messages = [...cachedChat.items];
        s.chatMembers = cachedChat.members;
        s.moreMessages = cachedChat.more;
        s.loadingChat = false;
        draw();
        persistBootSnapshot(s);
        syncNow().catch(() => {});
        return;
    }
    s.messages = [];
    s.chatMembers = [];
    s.moreMessages = false;
    s.loadingChat = true;
    draw();
    if (!s.home.user) {
        await loadBootstrap(stamp, {mode: 'chat', rid});
        return;
    }
    const chat = await deduped('chat:' + rid, () => api('rooms/' + rid + '/messages'));
    saveChat(rid, chat.items, chat.members, chat.more);
    if (stamp !== version) return;
    s.messages = chat.items;
    s.chatMembers = chat.members;
    s.moreMessages = chat.more;
    s.loadingChat = false;
    draw();
    persistBootSnapshot(s);
}

window.addEventListener('popstate', () => {
    if (dlg.open) dlg.close();
    closeNav();
    go(location.hash.slice(1)).catch(errorText);
});

function modal(title, content) {
    if (!dlg.open) {
        const el = document.activeElement;
        returnTarget = {el, id: el?.id, act: el?.dataset?.act, item: el?.dataset?.id};
    }
    dlg.classList.toggle('drawer', [t('帖子讨论'), t('社区成员'), t('社区资料'), t('聊天成员')].includes(title));
    $('#dialog-body').innerHTML = '<header class="modal-head"><h2 id="dlg-title">' + esc(title) + '</h2>' + button('close', '', 'close', 'icon', 'aria-label="' + t('关闭') + '"') + '</header>' + content;
    if (!dlg.open) dlg.showModal();
    const input = dlg.querySelector('input:not([readonly]),textarea');
    if (input) input.focus();
}

dlg.addEventListener('close', () => {
    if (dlg.open || !returnTarget) return;
    const {el, id, act, item} = returnTarget;
    const successor = el?.isConnected ? el : (id && document.getElementById(id)) ||
        [...document.querySelectorAll('[data-act]')].find(x => x.dataset.act === act && x.dataset.id === item);
    (successor || main).focus({preventScroll: true});
    returnTarget = null;
});

function form(title, kind, fields, submit, extra = '') {
    modal(title, '<form data-form="' + kind + '">' + fields + '<p class="err" role="alert"></p><div class="formfoot">' + extra + '<button type="submit" class="primary">' + esc(submit) + '</button></div></form>');
}

function auth(mode = 'login') {
    const register = mode === 'register';
    form(register ? t('注册 Yangteams 账号') : t('登录 Yangteams'), mode,
        (register ? control(t('显示名称'), 'name', {max: 40}) : '') +
        control(t('账号'), 'handle', {hint: t('3–32 位字母、数字或下划线'), max: 32, auto: 'username'}) +
        control(t('密码'), 'password', {hint: t('至少 8 位'), max: 128, type: 'password', auto: register ? 'new-password' : 'current-password'}),
        register ? t('注册并登录') : t('登录'),
        button(register ? 'login' : 'register', register ? t('已有账号，去登录') : t('创建账号'), null, 'linkbtn'));
}

function requireUser(next) {
    if (s.home.user) return next();
    resume = next;
    auth();
}

function memberAction(next) {
    return requireUser(async () => {
        if (s.detail?.space?.joined) return next();
        resume = next;
        form(t('加入社区：{name}', {name: s.detail.space.name}), 'join-public', '<p class="hint">' + t('加入后即可发帖、回复和参与讨论。') + '</p>', t('加入社区'));
    });
}

function spaceActions() {
    modal(t('社区'), '<div class="choices">' + button('new-space', t('创建私密社区'), 'plus', 'choice') + button('join-code', t('使用邀请码加入'), 'join', 'choice') + '</div>');
}

function newChat(handle = '') {
    return requireUser(() => form(t('发起聊天'), 'new-chat',
        control(t('对方账号'), 'handles', {value: handle, max: 1000, hint: t('多个账号用逗号分隔')}) +
        control(t('群聊名称'), 'name', {optional: true, max: 60, hint: t('选择两位及以上联系人时填写')}),
        t('开始聊天')));
}

function compose(announcement = false) {
    return memberAction(() => form(t('在「{name}」发布', {name: s.detail.channels.find(c => c.id === s.cid).name}), 'compose',
        '<label class="field">' + t('类型') + '<select name="kind"><option value="post">' + t('帖子') + '</option><option value="announcement"' + (announcement ? ' selected' : '') + '>' + t('公告') + '</option></select></label>' +
        control(t('标题'), 'title', {max: 120, optional: true, hint: t('普通帖子可选，公告必填')}) +
        control(t('正文'), 'body', {area: true, max: 6000, hint: t('分享一个发现，或提出一个问题…')}),
        t('发布')));
}

function renderThreadItems(items) {
    return items.length ? items.map(threadItem).join('') : '<p class="hint">' + t('还没有回复。') + '</p>';
}

async function thread(pid) {
    const post = s.posts.find(p => p.id === pid);
    if (!post) return;
    selectedPost = pid;
    const cached = cache.threads.get(pid);
    const listHtml = cached ? renderThreadItems(cached.items) : '<p class="hint">' + t('正在加载回复…') + '</p>';
    modal(t('帖子讨论'),
        '<div class="threadpost"><b>' + esc(post.title || post.name) + '</b><p>' + bodyText(post.body) + '</p></div>' +
        '<div class="threadlist">' + listHtml + '</div>' +
        (s.detail.space.joined
            ? '<form data-form="reply">' + control(t('回复'), 'body', {area: true, max: 6000, hint: t('写下你的回复…')}) +
              '<p class="err" role="alert"></p><div class="formfoot"><button class="primary">' + t('发送回复') + '</button></div></form>'
            : button('join-reply', t('加入后回复'), 'reply', 'outline', 'data-id="' + pid + '"')));
    const stamp = version;
    const data = await deduped('thread:' + pid, () => api('posts/' + pid + '/replies'));
    saveThread(pid, data.items);
    if (stamp !== version || !dlg.open || selectedPost !== pid) return;
    const listBox = dlg.querySelector('.threadlist');
    if (listBox) listBox.innerHTML = renderThreadItems(data.items);
    if (post.replies !== data.items.length) {
        post.replies = data.items.length;
        patchPostActions(post);
        saveFeed(s.cid, s.posts, s.more);
    }
}

function renderMembersHtml(list) {
    return list.map(m => '<div class="member">' + avatar(m.name, m.id) +
        '<div><b>' + esc(m.name) + '</b><small>@' + esc(m.handle) + (m.contact ? '' : ' · ' + t('示例成员')) + '</small></div>' +
        (m.contact && m.id !== s.home.user?.id ? button('contact', t('私聊'), 'chat', 'outline', 'data-handle="' + esc(m.handle) + '"') : '') + '</div>').join('');
}

async function openMembers() {
    if (s.detail?.members) {
        modal(t('社区成员'), '<div class="member-list">' + renderMembersHtml(s.detail.members) + '</div>');
    }
    const stamp = version, sid = s.sid;
    const detail = await deduped('space:' + sid, () => api('spaces/' + sid));
    saveSpace(sid, detail);
    if (stamp !== version || s.sid !== sid) return;
    s.detail = detail;
    const box = dlg.open ? dlg.querySelector('.member-list') : null;
    if (box) box.innerHTML = renderMembersHtml(detail.members);
    else if (!dlg.open) modal(t('社区成员'), '<div class="member-list">' + renderMembersHtml(detail.members) + '</div>');
}

function quickFind() {
    modal(t('快速查找'), control(t('查找社区、当前社区的频道或聊天'), 'query', {type: 'search', optional: true}) + '<div class="find-results"></div>');
    const input = dlg.querySelector('[name=query]');
    const items = [
        ...s.home.spaces.map(x => ({name: x.name, route: 'space/' + x.id, icon: 'people'})),
        ...(s.detail?.channels || []).map(x => ({name: x.name, route: 'space/' + s.sid + '/' + x.id, icon: 'hash'})),
        ...s.home.rooms.map(x => ({name: x.name, route: 'chat/' + x.id, icon: 'chat'}))
    ];
    function showMatches() {
        const term = input.value.trim().toLocaleLowerCase(locale);
        const matches = items.filter(x => x.name.toLocaleLowerCase(locale).includes(term));
        dlg.querySelector('.find-results').innerHTML = matches.map(x => button('find-target', x.name, x.icon, 'choice', 'data-route="' + x.route + '"')).join('') || '<p class="hint">' + t('没有匹配项') + '</p>';
    }
    input.addEventListener('input', showMatches);
    showMatches();
}

function closeModal() {
    resume = null;
    dlg.close();
}
dlg.addEventListener('cancel', () => { resume = null; });
dlg.addEventListener('click', e => { if (e.target === dlg) closeModal(); });

async function updateFeed() {
    const stamp = version, cid = s.cid;
    const fresh = await api('channels/' + cid + '/posts');
    if (stamp !== version || s.cid !== cid) return;
    const oldest = fresh.items.at(-1)?.id ?? 0;
    const tail = s.posts.filter(p => p.id < oldest);
    s.posts = [...fresh.items, ...tail];
    if (!tail.length) s.more = fresh.more;
    saveFeed(cid, s.posts, s.more);
    draw();
    persistBootSnapshot(s);
}

const likeInflight = new Set();
async function toggleLike(id) {
    if (likeInflight.has(id)) return;
    const post = s.posts.find(p => p.id === id);
    if (!post) return;
    const prevLiked = Boolean(post.liked), prevLikes = Number(post.likes) || 0;
    const nextLiked = !prevLiked;
    post.liked = nextLiked;
    post.likes = Math.max(0, prevLikes + (nextLiked ? 1 : -1));
    patchPostActions(post);
    likeInflight.add(id);
    try {
        const res = await api('posts/' + id + '/like', {liked: nextLiked});
        if (typeof res.likes === 'number') {
            post.liked = Boolean(res.liked);
            post.likes = res.likes;
            patchPostActions(post);
        }
        saveFeed(s.cid, s.posts, s.more);
    } catch (err) {
        post.liked = prevLiked;
        post.likes = prevLikes;
        patchPostActions(post);
        throw err;
    } finally {
        likeInflight.delete(id);
    }
}

async function perform(el) {
    const id = Number(el.dataset.id);
    switch (el.dataset.act) {
    case 'menu':
        if (narrow.matches) { document.body.classList.add('nav-open'); syncNav(); side.querySelector('button')?.focus(); }
        else { collapsed = !collapsed; syncNav(); }
        break;
    case 'more': openCommands(el, s); break;
    case 'preferences': preferences(); break;
    case 'chat-members':
        modal(t('聊天成员'), '<div class="member-list">' + s.chatMembers.map(m => '<div class="member">' + avatar(m.name) + '<div><b>' + esc(m.name) + '</b><small>@' + esc(m.handle) + '</small></div></div>').join('') + '</div>');
        break;
    case 'retry': await refresh(); break;
    case 'close-nav': closeNav(); break;
    case 'find': quickFind(); break;
    case 'find-target': return go(el.dataset.route);
    case 'login': auth(); break;
    case 'register': auth('register'); break;
    case 'close': closeModal(); break;
    case 'account':
        modal(s.home.user.name, '<p class="hint">' + t('Yangteams 账号') + ' @' + esc(s.home.user.handle) + '</p>' + button('logout', t('退出登录'), 'join', 'outline'));
        break;
    case 'logout':
        await api('auth/logout', {});
        clearSessionCache();
        resume = null;
        if (dlg.open) dlg.close();
        if (location.hash !== '#space') history.pushState(null, '', '#space');
        await refresh({mode: 'space'});
        break;
    case 'space-actions': closeNav(); spaceActions(); break;
    case 'new-space':
        return requireUser(() => form(t('创建私密社区'), 'new-space',
            control(t('社区名称'), 'name', {max: 45}) +
            control(t('社区介绍'), 'description', {area: true, optional: true, max: 240}),
            t('创建社区')));
    case 'join-code':
        return requireUser(() => form(t('使用邀请码加入'), 'join-code', control(t('社区邀请码'), 'code'), t('加入社区')));
    case 'join-current':
        return memberAction(() => { if (dlg.open) dlg.close(); toast(t('已加入社区')); });
    case 'join-reply':
        return memberAction(() => thread(id));
    case 'new-channel':
        form(t('添加频道'), 'new-channel', control(t('频道名称'), 'name', {max: 40}), t('添加频道'));
        break;
    case 'invite':
        modal(t('邀请成员'), '<p class="hint">' + t('将下方邀请码发给对方，对方登录后可从「创建或加入社区」输入此码。') + '</p><label class="field">' + t('社区邀请码') + '<input readonly value="' + esc(s.detail.space.invite) + '"></label>' + button('copy', t('复制邀请码'), null, 'primary'));
        break;
    case 'copy': {
        const input = dlg.querySelector('input');
        input.select();
        try { await navigator.clipboard.writeText(input.value); toast(t('已复制邀请码')); }
        catch { toast(t('已选中邀请码，可手动复制。')); }
        break;
    }
    case 'space-mode': case 'open-space': return go('space/' + (id || s.sid) + (id ? '' : '/' + s.cid));
    case 'channel': return go('space/' + s.sid + '/' + id);
    case 'chat-mode': case 'room': return go('chat/' + (id || s.rid));
    case 'new-chat': closeNav(); return newChat();
    case 'contact': return newChat(el.dataset.handle);
    case 'members': await openMembers(); break;
    case 'modules':
        modal(t('预留模块'), '<div class="modulelist">' + reservedModules.map(m => '<p>' + esc(t(m.name)) + '<small>' + t('预留') + '</small></p>').join('') + '</div>');
        break;
    case 'about': modal(t('社区资料'), communityPanel(s)); break;
    case 'announce': return compose(true);
    case 'compose': return compose();
    case 'like': return memberAction(() => toggleLike(id));
    case 'replies': return thread(id);
    case 'older-posts': {
        const stamp = version, cid = s.cid;
        const batch = await api('channels/' + cid + '/posts?before=' + s.posts.at(-1).id);
        if (stamp === version && s.cid === cid) {
            s.posts.push(...batch.items);
            s.more = batch.more;
            saveFeed(cid, s.posts, s.more);
            const stream = main.querySelector('.stream');
            const moreBtn = stream?.querySelector('[data-act="older-posts"]');
            if (stream && moreBtn) {
                moreBtn.insertAdjacentHTML('beforebegin', batch.items.map(renderPost).join(''));
                if (!batch.more) moreBtn.remove();
            } else {
                draw();
            }
        }
        break;
    }
    case 'older-messages': {
        const stamp = version, rid = s.rid, box = $('#messages'), height = box.scrollHeight;
        const batch = await api('rooms/' + rid + '/messages?before=' + s.messages[0].id);
        if (stamp === version && s.rid === rid) {
            s.messages.unshift(...batch.items);
            s.moreMessages = batch.more;
            saveChat(rid, s.messages, s.chatMembers, s.moreMessages);
            box.innerHTML = (batch.more ? button('older-messages', t('更早的消息'), 'down', 'linkbtn') : '') + messageItems(s);
            box.scrollTop = box.scrollHeight - height;
        }
        break;
    }
    }
}

const pendingActions = new WeakSet();
document.addEventListener('click', async e => {
    const emojiBtn = e.target.closest('.emoji-open');
    if (emojiBtn) {
        try {
            const mod = await ensureEmoji();
            mod.openPicker(emojiBtn);
        } catch (err) {
            errorText(err);
        }
        return;
    }
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled || pendingActions.has(el)) return;
    if (el.closest('#commands')) closeCommands(true);
    if (el.dataset.act === 'like') {
        try { await perform(el); } catch (err) { errorText(err); }
        return;
    }
    pendingActions.add(el);
    try { await perform(el); } catch (err) { errorText(err); } finally { pendingActions.delete(el); }
});

// Intent prefetching on hover / focus (65ms debounce, Teams-style pre-warming)
let prefetchTimer = 0;
function schedulePrefetch(target) {
    clearTimeout(prefetchTimer);
    if (target.closest?.('.emoji-open') || target.matches?.('textarea[name=body]')) {
        ensureEmoji().catch(() => {});
        return;
    }
    const el = target.closest?.('[data-act]');
    if (!el) return;
    const act = el.dataset.act, id = Number(el.dataset.id);
    if (!['channel', 'open-space', 'room', 'replies'].includes(act)) return;
    prefetchTimer = setTimeout(() => {
        if (act === 'channel' && id && id !== s.cid && !isFresh(cache.feeds.get(id))) {
            deduped('feed:' + id, () => api('channels/' + id + '/posts'))
                .then(b => saveFeed(id, b.items, b.more)).catch(() => {});
        } else if (act === 'open-space' && id && id !== s.sid && !isFresh(cache.spaces.get(id))) {
            deduped('boot:space:' + id, () => api('bootstrap?mode=space&sid=' + id))
                .then(hydrateFromBootstrap).catch(() => {});
        } else if (act === 'room' && id && id !== s.rid && s.home.user && !isFresh(cache.chats.get(id))) {
            deduped('chat:' + id, () => api('rooms/' + id + '/messages'))
                .then(c => saveChat(id, c.items, c.members, c.more)).catch(() => {});
        } else if (act === 'replies' && id && !isFresh(cache.threads.get(id))) {
            deduped('thread:' + id, () => api('posts/' + id + '/replies'))
                .then(d => saveThread(id, d.items)).catch(() => {});
        }
    }, 65);
}
document.addEventListener('pointerover', e => schedulePrefetch(e.target), {passive: true});
document.addEventListener('focusin', e => schedulePrefetch(e.target));

async function sendChatMessage(f) {
    const area = f.elements.body;
    const raw = area.value;
    if (!raw.trim()) return;
    const rid = s.rid;
    const tempId = 'temp-' + (++tempSeq);
    const optimistic = {
        tempId,
        room: rid,
        user: s.home.user?.id || 0,
        name: s.home.user?.name || '',
        body: raw.trim(),
        created: Math.floor(Date.now() / 1000),
        pending: true
    };
    f.reset();
    area.focus({preventScroll: true});
    const box = $('#messages');
    if (box) {
        box.querySelector('.blank')?.remove();
        box.insertAdjacentHTML('beforeend', renderMessage(optimistic, s.home.user?.id));
        box.scrollTop = box.scrollHeight;
    }
    try {
        const res = await api('rooms/' + rid + '/messages', {body: raw});
        const confirmed = res.item || {
            id: res.id,
            room: rid,
            user: optimistic.user,
            name: optimistic.name,
            body: optimistic.body,
            created: optimistic.created
        };
        if (s.rid === rid) {
            const exists = s.messages.some(m => m.id === confirmed.id);
            if (!exists) s.messages.push(confirmed);
            saveChat(rid, s.messages, s.chatMembers, s.moreMessages);
            persistBootSnapshot(s);
        }
        const liveBox = $('#messages');
        const tempNode = liveBox?.querySelector('[data-temp-id="' + tempId + '"]');
        if (tempNode) {
            if (liveBox.querySelector('[data-msg-id="' + confirmed.id + '"]')) {
                tempNode.remove();
            } else {
                tempNode.outerHTML = renderMessage(confirmed, s.home.user?.id);
            }
        }
    } catch (err) {
        $('#messages')?.querySelector('[data-temp-id="' + tempId + '"]')?.remove();
        if (!area.value) area.value = raw;
        errorText(err);
    }
}

async function handleForm(kind, data, f) {
    switch (kind) {
    case 'login': case 'register': {
        await api('auth/' + kind, data);
        clearSessionCache();
        dlg.close();
        const next = resume;
        resume = null;
        await refresh();
        if (next) await next();
        break;
    }
    case 'new-space': {
        const result = await api('spaces', data);
        cache.spaces.delete(result.id);
        if (dlg.open) dlg.close();
        if (location.hash !== '#space/' + result.id) history.pushState(null, '', '#space/' + result.id);
        await refresh({mode: 'space', sid: result.id});
        break;
    }
    case 'join-code': {
        const result = await api('join', data);
        cache.spaces.delete(result.id);
        if (dlg.open) dlg.close();
        if (location.hash !== '#space/' + result.id) history.pushState(null, '', '#space/' + result.id);
        await refresh({mode: 'space', sid: result.id});
        break;
    }
    case 'join-public': {
        await api('join', {code: 'public'});
        if (s.detail?.space) {
            s.detail.space.joined = true;
            saveSpace(s.sid, s.detail);
        }
        dlg.close();
        const next = resume;
        resume = null;
        refresh({mode: 'space', sid: s.sid, cid: s.cid}).catch(() => {});
        if (next) await next();
        break;
    }
    case 'new-channel': {
        const result = await api('spaces/' + s.sid + '/channels', data);
        if (result.item && s.detail) {
            s.detail.channels.push(result.item);
            saveSpace(s.sid, s.detail);
            saveFeed(result.id, [], false);
        } else {
            cache.spaces.delete(s.sid);
        }
        await go('space/' + s.sid + '/' + result.id);
        break;
    }
    case 'compose': {
        const res = await api('channels/' + s.cid + '/posts', data);
        dlg.close();
        if (res.item) {
            if (!s.posts.some(p => p.id === res.item.id)) s.posts.unshift(res.item);
            saveFeed(s.cid, s.posts, s.more);
            draw();
            persistBootSnapshot(s);
        } else {
            await updateFeed();
        }
        main.scrollTop = 0;
        toast(t('已发布'));
        break;
    }
    case 'reply': {
        const pid = selectedPost;
        const res = await api('posts/' + pid + '/replies', data);
        f.reset();
        const post = s.posts.find(p => p.id === pid);
        if (res.item) {
            const prev = cache.threads.get(pid)?.items || [];
            const nextItems = prev.some(r => r.id === res.item.id) ? prev : [...prev, res.item];
            saveThread(pid, nextItems);
            const listBox = dlg.querySelector('.threadlist');
            if (listBox) listBox.innerHTML = renderThreadItems(nextItems);
            if (post) {
                post.replies = typeof res.replies === 'number' ? res.replies : nextItems.length;
                patchPostActions(post);
                saveFeed(s.cid, s.posts, s.more);
            }
        } else {
            cache.threads.delete(pid);
            await updateFeed();
            await thread(pid);
        }
        toast(t('回复已发送'));
        break;
    }
    case 'new-chat': {
        const handles = data.handles.split(/[,，、\s]+/).filter(Boolean);
        const result = await api('rooms', {handles, name: data.name});
        cache.chats.delete(result.id);
        if (dlg.open) dlg.close();
        if (location.hash !== '#chat/' + result.id) history.pushState(null, '', '#chat/' + result.id);
        await refresh({mode: 'chat', rid: result.id});
        break;
    }
    }
}

document.addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    if (f.id === 'send-message') {
        await sendChatMessage(f);
        return;
    }
    const b = f.querySelector('[type=submit], button.primary');
    if (b.disabled) return;
    b.disabled = true;
    try {
        const data = Object.fromEntries(new FormData(f));
        await handleForm(f.dataset.form, data, f);
    } catch (err) {
        const status = f.querySelector('.err');
        if (status) status.textContent = err.message;
        else errorText(err);
    } finally {
        b.disabled = false;
    }
});

document.addEventListener('keydown', e => {
    if (document.querySelector('.emoji-picker[open]')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !dlg.open) {
        e.preventDefault();
        closeCommands(true);
        closeNav();
        quickFind();
        return;
    }
    if (e.target.closest('#send-message') && e.target.tagName === 'TEXTAREA' && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.target.form.requestSubmit();
    }
});

async function syncNow() {
    const stamp = version;
    if (s.mode === 'chat') {
        if (!s.home.user) return;
        const rid = s.rid;
        const last = s.messages.at(-1)?.id || 0;
        const data = await api('sync?mode=chat&rid=' + rid + '&after=' + last);
        if (stamp !== version || s.mode !== 'chat') return;
        if ((data.home.user?.id || 0) !== (s.home.user?.id || 0)) {
            clearSessionCache();
            await refresh();
            return;
        }
        const roomsChanged = JSON.stringify(data.home.rooms) !== JSON.stringify(s.home.rooms);
        if (roomsChanged) {
            s.home = data.home;
            navigation(s);
            if (!rid && data.home.rooms.length) {
                await go('chat/' + data.home.rooms[0].id);
                return;
            }
        }
        if (!rid || data.rid !== rid || !data.added?.length) return;
        const box = $('#messages');
        const bottom = box ? (box.scrollHeight - box.clientHeight - box.scrollTop < 80) : true;
        if (data.reset) {
            s.messages = data.added;
            s.moreMessages = Boolean(data.more);
            saveChat(rid, s.messages, s.chatMembers, s.moreMessages);
            if (box) box.innerHTML = (s.moreMessages ? button('older-messages', t('更早的消息'), 'down', 'linkbtn') : '') + messageItems(s);
        } else {
            const fresh = data.added.filter(m => !s.messages.some(x => x.id === m.id));
            if (!fresh.length) return;
            s.messages.push(...fresh);
            saveChat(rid, s.messages, s.chatMembers, s.moreMessages);
            if (box) {
                box.querySelector('.blank')?.remove();
                const toInsert = fresh.filter(m => !box.querySelector('[data-msg-id="' + m.id + '"]'));
                if (toInsert.length) box.insertAdjacentHTML('beforeend', toInsert.map(m => renderMessage(m, s.home.user?.id)).join(''));
            }
        }
        if (box && bottom) box.scrollTop = box.scrollHeight;
        persistBootSnapshot(s);
        return;
    }

    if (s.mode === 'space' && s.detail && s.cid) {
        const cid = s.cid;
        const topId = s.posts[0]?.id || 0;
        const data = await api('sync?mode=space&cid=' + cid + '&after=' + topId);
        if (stamp !== version || s.mode !== 'space' || s.cid !== cid) return;
        if ((data.home.user?.id || 0) !== (s.home.user?.id || 0)) {
            clearSessionCache();
            await refresh();
            return;
        }
        if (JSON.stringify(data.home.spaces) !== JSON.stringify(s.home.spaces)) {
            s.home = data.home;
            navigation(s);
        }
        if (data.reset) {
            s.posts = data.added;
            s.more = Boolean(data.more);
            saveFeed(cid, s.posts, s.more);
            draw();
            persistBootSnapshot(s);
            return;
        }
        if (data.added?.length) {
            const freshPosts = data.added.filter(p => !s.posts.some(x => x.id === p.id));
            if (freshPosts.length) {
                s.posts.unshift(...freshPosts);
                const stream = main.querySelector('.stream');
                if (stream && !stream.querySelector('.blank')) {
                    stream.insertAdjacentHTML('afterbegin', freshPosts.map(renderPost).join(''));
                } else {
                    draw();
                }
            }
        }
        if (data.stats?.length) {
            for (const stat of data.stats) {
                const post = s.posts.find(p => p.id === stat.id);
                if (post && (post.likes !== stat.likes || post.replies !== stat.replies || Boolean(post.liked) !== Boolean(stat.liked))) {
                    post.likes = stat.likes;
                    post.replies = stat.replies;
                    post.liked = stat.liked;
                    patchPostActions(post);
                }
            }
        }
        saveFeed(cid, s.posts, s.more);
        persistBootSnapshot(s);
    }
}

document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        markActive();
        nextPoll = 0;
    }
});

setInterval(async () => {
    if (polling || document.hidden || dlg.open || $('.emoji-picker[open]') || !$('#commands').hidden || document.body.classList.contains('nav-open')) return;
    if (Date.now() < nextPoll) return;
    const idleMs = Date.now() - lastActiveAt;
    const baseInterval = s.mode === 'chat' ? 2200 : (s.home.user ? 4400 : 30000);
    const delay = idleMs > 60000 ? Math.min(baseInterval * 2.5, 30000) : baseInterval;
    nextPoll = Date.now() + delay;
    polling = true;
    try {
        await syncNow();
    } catch { /* Next sync retries silently. */ }
    finally { polling = false; }
}, 1100);

function applyLanguage() {
    document.documentElement.lang = locale;
    document.title = t('Yangteams · 社区与聊天');
    $('#find').innerHTML = icon('search') + '<span>' + t('快速查找') + '</span><kbd>Ctrl K</kbd>';
    $('#find').setAttribute('aria-keyshortcuts', 'Control+K Meta+K');
    $('#menu-btn').innerHTML = icon('panel');
    $('#global-more').innerHTML = icon('more');
    $('#global-more').setAttribute('aria-label', t('工作区选项'));
    $('#global-more').title = t('工作区选项');
    $('#app-nav').setAttribute('aria-label', t('应用导航'));
    $('#resize-side').setAttribute('aria-label', t('调整侧栏宽度'));
    $('#side').setAttribute('aria-label', t('工作区导航'));
    $('#menu-btn').setAttribute('aria-label', t('工作区导航'));
    $('.scrim').setAttribute('aria-label', t('关闭导航'));
}

let theme = 'auto';
try { theme = localStorage.getItem('yangteams.theme') || 'auto'; } catch {}
function applyTheme(value) {
    theme = ['light', 'dark'].includes(value) ? value : 'auto';
    document.documentElement.dataset.theme = theme;
}

function preferences() {
    modal(t('偏好设置'),
        '<label class="field">' + t('界面语言') + '<select id="language"><option value="zh-CN">简体中文</option><option value="en">English</option></select></label>' +
        '<label class="field">' + t('外观') + '<select id="theme"><option value="auto">' + t('跟随系统') + '</option><option value="light">' + t('浅色') + '</option><option value="dark">' + t('深色') + '</option></select></label>' +
        '<label class="field width-setting">' + t('侧栏宽度（像素）') + '<input id="sidebar-width" type="number" min="200" max="360" value="' + $('#resize-side').getAttribute('aria-valuenow') + '"></label>');
    $('#language').value = locale;
    $('#theme').value = theme;
}

applyTheme(theme);
applyLanguage();
syncNav();

document.addEventListener('change', event => {
    if (event.target.id === 'sidebar-width') {
        event.target.value = setSidebarWidth(event.target.valueAsNumber);
        return;
    }
    if (event.target.id === 'theme') {
        applyTheme(event.target.value);
        try { localStorage.setItem('yangteams.theme', theme); } catch {}
        return;
    }
    if (event.target.id !== 'language') return;
    const scroll = $('#messages')?.scrollTop;
    setLocale(event.target.value);
    applyLanguage();
    if (s.detail || s.mode === 'chat') draw(true);
    if (scroll !== undefined && $('#messages')) $('#messages').scrollTop = scroll;
    preferences();
    $('#language').focus();
});

document.addEventListener('invalid', event => {
    if (event.target.validity.valueMissing) event.target.setCustomValidity(t('请填写此项。'));
}, true);
document.addEventListener('input', event => event.target.setCustomValidity?.(''));

// Local-first SWR boot: instant paint from snapshot if available, then single-trip /api/bootstrap
const initialRoute = parseHash();
const bootSnap = readBootSnapshot(initialRoute.mode, initialRoute.sid, initialRoute.cid, initialRoute.rid);
if (bootSnap) {
    applyBootstrap(bootSnap);
    refresh(initialRoute).catch(() => {});
} else {
    navigation(s, true);
    main.setAttribute('aria-busy', 'true');
    main.innerHTML = workspaceSkeleton();
    refresh(initialRoute).catch(e => {
        main.removeAttribute('aria-busy');
        main.innerHTML = '<div class="blank" role="alert"><p>' + t('无法打开工作区，请刷新重试。') + '</p>' + button('retry', t('重试'), null, 'outline') + '</div>';
        errorText(e);
    });
}
