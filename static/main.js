import {t, locale, setLocale} from './i18n.js';
import {$, esc, icon, avatar, when, formatBytes, QUICK_REACTIONS, reactionArt, bodyText, ensureEmoji, api, uploadFiles, uploadMultipart, toast, button, control} from './ui.js';
import {navigation, spacePage, chatPage, renderPost, renderPostActions, renderPostReactions, renderMessage, messageItems, threadItem, communityPanel, workspaceSkeleton, COVER_PRESETS, resolveChannelCover, renderSpaceBadge, shouldShowInviteGate} from './views.js';
import {activityPage, calendarPage, peoplePage, meetPage, eventsDrawerHtml, accountModalHtml, teamsImportModalHtml, teamsImportPreviewHtml, globalSearchHtml, renderPollCard} from './extensions.js';
import {reservedModules} from './modules.js';
import {setSidebarWidth} from './sidebar-width.js';
import {openCommands, closeCommands} from './commands.js';
import {cache, deduped, isFresh, saveSpace, saveFeed, saveThread, saveChat, saveMedia, invalidateMedia, clearSessionCache, hydrateFromBootstrap, readBootSnapshot, persistBootSnapshot} from './store.js';

const initialInviteParam = (() => {
    try {
        const qp = new URLSearchParams(location.search).get('invite');
        if (qp) return qp.trim();
        const hm = /^#invite\/(.+)$/.exec(location.hash);
        if (hm) return decodeURIComponent(hm[1]).trim();
    } catch {}
    return '';
})();

const s = {
    home: {spaces: [], rooms: [], user: null, unread_notifications: 0, invite_portal: null},
    detail: null,
    mode: 'space',
    tab: 'posts',
    portalTab: 'join',
    guestPreview: false,
    prefillInvite: initialInviteParam,
    sid: 1,
    cid: 1,
    rid: 0,
    posts: [],
    more: false,
    loadingPosts: false,
    mediaScope: 'space',
    mediaOrder: 'desc',
    mediaQuery: '',
    mediaItems: [],
    loadingMedia: false,
    wikiPage: null,
    editingWiki: false,
    taskItems: [],
    messages: [],
    chatMembers: [],
    moreMessages: false,
    loadingChat: false,
    replyQuote: null,
    notifications: [],
    notifUnreadOnly: false,
    calendarEvents: [],
    calMonth: new Date(),
    peopleList: [],
    peopleQuery: '',
    meetingsList: [],
    activeMeeting: null,
    peerId: Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36),
    meetMuted: false,
    meetVideo: false,
    meetScreen: false
};

const dlg = $('#dialog'), main = $('#main'), side = $('#side');
const narrow = matchMedia('(max-width:767px)');
const SPACE_TABS = ['posts', 'files', 'photos', 'wiki', 'tasks'];
const PRIMARY_MODES = ['space', 'chat', 'activity', 'calendar', 'meet', 'people'];

let version = 0, polling = false, resume = null, selectedPost = 0, modTargetPost = 0;
let nextPoll = 0, lastActiveAt = Date.now(), tempSeq = 0;
let collapsed = false, returnTarget = null;
let queuedAttachments = [];
let lightboxList = [], lightboxIndex = 0;
let stagedTeamsFile = null;

// WebRTC state
let localStream = null, screenStream = null, meetTimer = 0, meetBusy = false;
const peerConnections = new Map();
const remoteStreams = new Map();
const pendingSignals = [];
const RTC_CONFIG = {iceServers: [{urls: 'stun:stun.l.google.com:19302'}]};

// Hidden file input & floating 3D Quick Reaction bar
const hiddenUpload = document.createElement('input');
hiddenUpload.type = 'file';
hiddenUpload.multiple = true;
hiddenUpload.hidden = true;
document.body.append(hiddenUpload);
let uploadHandler = null;
hiddenUpload.addEventListener('change', async () => {
    const files = [...(hiddenUpload.files || [])];
    hiddenUpload.value = '';
    if (files.length && uploadHandler) {
        try { await uploadHandler(files); } catch (err) { errorText(err); }
    }
});

const reactBar = document.createElement('div');
reactBar.id = 'react-bar';
reactBar.className = 'react-popover';
reactBar.setAttribute('role', 'toolbar');
reactBar.hidden = true;
document.body.append(reactBar);
let reactTargetPost = 0, reactAnchor = null;

function closeReactPopover(restore = false) {
    if (reactBar.hidden) return;
    reactBar.hidden = true;
    const prev = reactAnchor;
    reactAnchor = null;
    reactTargetPost = 0;
    if (restore && prev?.isConnected) prev.focus();
}

function openReactPopover(trigger, pid) {
    if (!reactBar.hidden && reactAnchor === trigger) {
        closeReactPopover(true);
        return;
    }
    closeCommands();
    reactAnchor = trigger;
    reactTargetPost = pid;
    reactBar.innerHTML = QUICK_REACTIONS.map(r =>
        '<button type="button" class="react-pick" data-act="pick-react" data-emoji="' + r.id + '" aria-label="' + esc(r.name) + '" title="' + esc(r.name) + '">' + reactionArt(r.id) + '</button>'
    ).join('') + '<button type="button" class="react-more" data-act="more-react" aria-label="' + t('更多表情') + '" title="' + t('更多表情') + '">' + icon('plus') + '</button>';
    reactBar.hidden = false;
    const bounds = trigger.getBoundingClientRect();
    const left = Math.max(8, Math.min(innerWidth - reactBar.offsetWidth - 8, bounds.left));
    const top = bounds.top - reactBar.offsetHeight - 6 >= 8 ? bounds.top - reactBar.offsetHeight - 6 : bounds.bottom + 6;
    reactBar.style.left = left + 'px';
    reactBar.style.top = top + 'px';
}

document.addEventListener('pointerdown', e => {
    if (!reactBar.hidden && !reactBar.contains(e.target) && !reactAnchor?.contains(e.target)) {
        closeReactPopover();
    }
});
window.addEventListener('resize', () => closeReactPopover());
document.addEventListener('scroll', e => {
    if (!reactBar.hidden && !reactBar.contains(e.target)) closeReactPopover();
}, true);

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
    const [page, a, b, c] = raw.split('/');
    const mode = PRIMARY_MODES.includes(page) ? page : 'space';
    if (mode === 'chat') return {mode, sid: 0, cid: 0, rid: Number(a) || 0, tab: 'posts', code: ''};
    if (mode === 'meet') return {mode, sid: 0, cid: 0, rid: 0, tab: 'posts', code: a || ''};
    if (mode !== 'space') return {mode, sid: 0, cid: 0, rid: 0, tab: 'posts', code: ''};
    const tab = SPACE_TABS.includes(c) ? c : 'posts';
    return {mode: 'space', sid: Number(a) || 0, cid: Number(b) || 0, rid: 0, tab, code: ''};
}

function renderActivePage() {
    if (s.mode === 'chat') return chatPage(s);
    if (s.mode === 'activity') return activityPage(s);
    if (s.mode === 'calendar') return calendarPage(s);
    if (s.mode === 'meet') return meetPage(s);
    if (s.mode === 'people') return peoplePage(s);
    return spacePage(s);
}

function draw(forceNav = false) {
    closeCommands();
    closeReactPopover();
    const composer = s.mode === 'chat' ? $('#send-message textarea') : null;
    const hadFocus = composer && document.activeElement === composer;
    const draft = composer ? composer.value : undefined;
    const selStart = composer ? composer.selectionStart : 0;
    const selEnd = composer ? composer.selectionEnd : 0;

    const searchInput = $('#media-query') || $('#people-query');
    const searchId = searchInput?.id || '';
    const hadSearchFocus = searchInput && document.activeElement === searchInput;
    const searchPos = searchInput ? searchInput.selectionStart : 0;

    navigation(s, forceNav);
    main.classList.toggle('chat-view', s.mode === 'chat');
    main.removeAttribute('aria-busy');
    main.innerHTML = renderActivePage();

    if (draft !== undefined && $('#send-message textarea')) {
        const nextComposer = $('#send-message textarea');
        nextComposer.value = draft;
        if (hadFocus) {
            nextComposer.focus({preventScroll: true});
            nextComposer.setSelectionRange(selStart, selEnd);
        }
    }
    if (hadSearchFocus && searchId && $('#' + searchId)) {
        const nextInput = $('#' + searchId);
        nextInput.focus({preventScroll: true});
        nextInput.setSelectionRange(searchPos, searchPos);
    }
    if ($('#messages')) $('#messages').scrollTop = $('#messages').scrollHeight;
    if (s.mode === 'meet' && s.activeMeeting) bindMeetingVideos();
}

function patchPostActions(post) {
    const box = main.querySelector('[data-post="' + post.id + '"] .post-actions');
    if (box) box.innerHTML = renderPostActions(post);
}

function patchPostReactions(post) {
    const box = main.querySelector('[data-post="' + post.id + '"] .post-reactions');
    if (box) box.innerHTML = renderPostReactions(post);
}

function mediaCacheKey() {
    const kind = s.tab === 'photos' ? 'photo' : 'file';
    const scopeCid = s.mediaScope === 'channel' ? s.cid : 0;
    return [s.sid, scopeCid, kind, s.mediaOrder].join(':');
}

async function loadMedia(stamp = version) {
    if (s.mode !== 'space' || !['files', 'photos'].includes(s.tab) || !s.sid) return;
    const kind = s.tab === 'photos' ? 'photo' : 'file';
    const scopeCid = s.mediaScope === 'channel' ? s.cid : 0;
    const key = mediaCacheKey();
    const cached = cache.media.get(key);
    if (cached) {
        s.mediaItems = [...cached.items];
        s.loadingMedia = false;
        draw();
        if (isFresh(cached)) return;
    } else {
        s.mediaItems = [];
        s.loadingMedia = true;
        draw();
    }
    const params = new URLSearchParams({kind, order: s.mediaOrder});
    if (scopeCid) params.set('cid', String(scopeCid));
    const data = await deduped('media:' + key, () => api('spaces/' + s.sid + '/media?' + params.toString()));
    saveMedia(key, data.items);
    if (stamp !== version || s.mode !== 'space' || mediaCacheKey() !== key) return;
    s.mediaItems = data.items;
    s.loadingMedia = false;
    draw();
}

async function loadWiki(stamp = version) {
    if (s.mode !== 'space' || s.tab !== 'wiki' || !s.cid) return;
    const cid = s.cid;
    const res = await api('channels/' + cid + '/wiki');
    if (stamp !== version || s.mode !== 'space' || s.cid !== cid || s.tab !== 'wiki') return;
    s.wikiPage = res.page;
    s.editingWiki = false;
    draw();
}

async function loadTasks(stamp = version) {
    if (s.mode !== 'space' || s.tab !== 'tasks' || !s.cid) return;
    const cid = s.cid;
    const res = await api('channels/' + cid + '/tasks');
    if (stamp !== version || s.mode !== 'space' || s.cid !== cid || s.tab !== 'tasks') return;
    s.taskItems = res.items;
    draw();
}

async function loadNotifications(stamp = version) {
    const res = await api('notifications' + (s.notifUnreadOnly ? '?unread=1' : ''));
    if (stamp !== version) return;
    s.notifications = res.items;
    s.home.unread_notifications = res.unread_count;
    draw(true);
}

async function loadCalendar(stamp = version) {
    const res = await api('events');
    if (stamp !== version) return;
    s.calendarEvents = res.items;
    draw();
}

async function loadPeople(stamp = version) {
    const res = await api('people');
    if (stamp !== version) return;
    s.peopleList = res.items;
    draw();
}

async function loadMeetings(stamp = version) {
    const res = await api('meetings');
    if (stamp !== version) return;
    s.meetingsList = res.items;
    draw();
}

// --- WebRTC Meeting Engine ---
function activeVideoTrack() {
    if (s.meetScreen && screenStream) return screenStream.getVideoTracks()[0] || null;
    if (s.meetVideo && localStream) return localStream.getVideoTracks()[0] || null;
    return null;
}

function bindMeetingVideos() {
    const localEl = $('#local-video');
    const localPh = $('#local-placeholder');
    const vTrack = activeVideoTrack();
    if (localEl) {
        if (vTrack) {
            const previewStream = new MediaStream([vTrack]);
            if (localEl.srcObject !== previewStream) localEl.srcObject = previewStream;
            if (localPh) localPh.hidden = true;
        } else {
            localEl.srcObject = null;
            if (localPh) localPh.hidden = false;
        }
    }
    for (const [pid, stream] of remoteStreams.entries()) {
        const el = document.getElementById('vid-' + pid);
        if (el && el.srcObject !== stream) {
            el.srcObject = stream;
            const hasLiveVideo = stream.getVideoTracks().some(tk => tk.readyState === 'live');
            const ph = el.parentElement?.querySelector('.tile-placeholder');
            if (ph) ph.hidden = hasLiveVideo;
        }
    }
}

async function replaceOutgoingVideoTrack() {
    const vTrack = activeVideoTrack();
    for (const pc of peerConnections.values()) {
        const sender = pc.getSenders().find(sn => sn.track?.kind === 'video');
        if (sender) {
            await sender.replaceTrack(vTrack).catch(() => {});
        } else if (vTrack && localStream) {
            pc.addTrack(vTrack, localStream);
        }
    }
    bindMeetingVideos();
}

function getOrCreatePeer(remotePeerId, initiator) {
    if (peerConnections.has(remotePeerId)) return peerConnections.get(remotePeerId);
    if (typeof RTCPeerConnection === 'undefined') return null;
    const pc = new RTCPeerConnection(RTC_CONFIG);
    peerConnections.set(remotePeerId, pc);
    if (localStream) {
        for (const tk of localStream.getAudioTracks()) pc.addTrack(tk, localStream);
    }
    const vTrack = activeVideoTrack();
    if (vTrack) pc.addTrack(vTrack, localStream || new MediaStream([vTrack]));

    pc.onicecandidate = ev => {
        if (ev.candidate) pendingSignals.push({to: remotePeerId, kind: 'ice', payload: ev.candidate});
    };
    pc.ontrack = ev => {
        const stream = ev.streams?.[0] || new MediaStream([ev.track]);
        remoteStreams.set(remotePeerId, stream);
        bindMeetingVideos();
    };
    pc.onnegotiationneeded = async () => {
        if (!initiator || pc.signalingState !== 'stable') return;
        try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            pendingSignals.push({to: remotePeerId, kind: 'offer', payload: pc.localDescription});
        } catch {}
    };
    if (initiator) {
        pc.createOffer().then(offer => pc.setLocalDescription(offer)).then(() => {
            pendingSignals.push({to: remotePeerId, kind: 'offer', payload: pc.localDescription});
        }).catch(() => {});
    }
    return pc;
}

async function handleMeetingSignals(signals) {
    for (const sig of signals || []) {
        const pc = getOrCreatePeer(sig.from, false);
        if (!pc) continue;
        try {
            if (sig.kind === 'offer') {
                await pc.setRemoteDescription(new RTCSessionDescription(sig.payload));
                const ans = await pc.createAnswer();
                await pc.setLocalDescription(ans);
                pendingSignals.push({to: sig.from, kind: 'answer', payload: pc.localDescription});
            } else if (sig.kind === 'answer') {
                await pc.setRemoteDescription(new RTCSessionDescription(sig.payload));
            } else if (sig.kind === 'ice' && sig.payload) {
                await pc.addIceCandidate(new RTCIceCandidate(sig.payload));
            }
        } catch {}
    }
}

function cleanupMeetingClient() {
    clearInterval(meetTimer);
    meetTimer = 0;
    for (const pc of peerConnections.values()) {
        try { pc.close(); } catch {}
    }
    peerConnections.clear();
    remoteStreams.clear();
    pendingSignals.length = 0;
    if (localStream) {
        for (const tk of localStream.getTracks()) tk.stop();
        localStream = null;
    }
    if (screenStream) {
        for (const tk of screenStream.getTracks()) tk.stop();
        screenStream = null;
    }
    s.activeMeeting = null;
    s.meetVideo = false;
    s.meetScreen = false;
    s.meetMuted = false;
}

async function syncMeetingRoom(chatText = '') {
    if (!s.activeMeeting || meetBusy) return;
    meetBusy = true;
    const code = s.activeMeeting.code;
    const outSignals = pendingSignals.splice(0, 20);
    try {
        const res = await api('meetings/' + encodeURIComponent(code) + '/sync', {
            peer_id: s.peerId,
            muted: s.meetMuted,
            video: s.meetVideo,
            screen: s.meetScreen,
            signals: outSignals,
            chat: chatText
        });
        const prevPeersSig = JSON.stringify((s.activeMeeting?.peers || []).map(p => p.peer_id + ':' + p.muted + ':' + p.video + ':' + p.screen));
        const nextPeersSig = JSON.stringify((res.peers || []).map(p => p.peer_id + ':' + p.muted + ':' + p.video + ':' + p.screen));
        const prevMsgLen = s.activeMeeting?.messages?.length || 0;

        s.activeMeeting = {...res.meeting, peers: res.peers, messages: res.messages};

        const activeIds = new Set((res.peers || []).map(p => p.peer_id));
        for (const pid of [...peerConnections.keys()]) {
            if (!activeIds.has(pid)) {
                try { peerConnections.get(pid).close(); } catch {}
                peerConnections.delete(pid);
                remoteStreams.delete(pid);
            }
        }
        for (const p of res.peers || []) {
            if (p.peer_id !== s.peerId && !peerConnections.has(p.peer_id)) {
                getOrCreatePeer(p.peer_id, s.peerId < p.peer_id);
            }
        }
        await handleMeetingSignals(res.signals);

        if (s.mode === 'meet') {
            if (prevPeersSig !== nextPeersSig) {
                draw();
            } else if ((res.messages?.length || 0) !== prevMsgLen && $('#meet-msgs')) {
                $('#meet-msgs').innerHTML = res.messages.map(m =>
                    '<div class="meet-msg"><b>' + esc(m.name) + '</b> <small>' + when(m.created) + '</small><p>' + esc(m.body) + '</p></div>'
                ).join('');
                $('#meet-msgs').scrollTop = $('#meet-msgs').scrollHeight;
            }
        }
    } catch (err) {
        cleanupMeetingClient();
        if (s.mode === 'meet') {
            errorText(err);
            await loadMeetings();
        }
    } finally {
        meetBusy = false;
    }
}

async function joinMeeting(code) {
    const cleanCode = String(code || '').trim().toLowerCase();
    if (!cleanCode) return;
    return requireUser(async () => {
        cleanupMeetingClient();
        if (navigator.mediaDevices?.getUserMedia) {
            try {
                localStream = await navigator.mediaDevices.getUserMedia({audio: true, video: false});
            } catch {
                localStream = null;
            }
        }
        s.activeMeeting = {code: cleanCode, title: cleanCode, peers: [], messages: [], creator: 0};
        s.mode = 'meet';
        if (location.hash !== '#meet/' + cleanCode) history.pushState(null, '', '#meet/' + cleanCode);
        await syncMeetingRoom();
        if (s.activeMeeting) {
            draw();
            meetTimer = setInterval(() => syncMeetingRoom(), 1600);
        }
    });
}

async function leaveMeeting(endForAll = false) {
    const code = s.activeMeeting?.code;
    const pid = s.peerId;
    cleanupMeetingClient();
    if (code) {
        await api('meetings/' + encodeURIComponent(code) + '/sync', {
            peer_id: pid,
            action: endForAll ? 'end' : 'leave'
        }).catch(() => {});
    }
    if (s.mode === 'meet') {
        if (location.hash !== '#meet') history.pushState(null, '', '#meet');
        await loadMeetings();
    }
}

function applyBootstrap(data, tab = s.tab, targetMode = data.mode) {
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
        draw(true);
    } else {
        Object.assign(s, {
            mode: targetMode && PRIMARY_MODES.includes(targetMode) ? targetMode : 'space',
            tab: SPACE_TABS.includes(tab) ? tab : 'posts',
            home: data.home,
            sid: data.sid,
            cid: data.cid,
            detail: data.detail,
            posts: data.posts.items,
            more: data.posts.more,
            loadingPosts: false
        });
        draw(true);
        if (s.mode === 'space') {
            if (['files', 'photos'].includes(s.tab)) loadMedia(version).catch(errorText);
            else if (s.tab === 'wiki') loadWiki(version).catch(errorText);
            else if (s.tab === 'tasks') loadTasks(version).catch(errorText);
        }
    }
    persistBootSnapshot(s);
}

async function loadBootstrap(stamp, opts = {}) {
    const route = opts.mode ? opts : parseHash();
    const bootMode = route.mode === 'chat' ? 'chat' : 'space';
    const params = new URLSearchParams({mode: bootMode});
    if (route.sid) params.set('sid', String(route.sid));
    if (route.cid) params.set('cid', String(route.cid));
    if (route.rid) params.set('rid', String(route.rid));
    const prevUserId = s.home.user?.id || 0;
    const data = await api('bootstrap?' + params.toString());
    if (stamp !== version) return;
    if ((data.home.user?.id || 0) !== prevUserId) clearSessionCache();
    applyBootstrap(data, route.tab || 'posts', route.mode);
    if (route.mode === 'activity') await loadNotifications(stamp);
    else if (route.mode === 'calendar') await loadCalendar(stamp);
    else if (route.mode === 'people') await loadPeople(stamp);
    else if (route.mode === 'meet') {
        if (route.code) await joinMeeting(route.code);
        else await loadMeetings(stamp);
    }
}

async function refresh(opts = {}) {
    nextPoll = 0;
    const stamp = ++version;
    await loadBootstrap(stamp, opts);
}

function errorText(e) {
    toast(e.message || t('连接失败，请重试。'));
}

async function switchTab(nextTab) {
    if (!SPACE_TABS.includes(nextTab) || s.mode !== 'space') return;
    s.tab = nextTab;
    s.editingWiki = false;
    const suffix = nextTab === 'posts' ? '' : '/' + nextTab;
    const targetHash = 'space/' + s.sid + '/' + s.cid + suffix;
    if (location.hash !== '#' + targetHash) history.pushState(null, '', '#' + targetHash);
    main.scrollTop = 0;
    if (nextTab === 'posts') {
        draw();
        return;
    }
    if (nextTab === 'wiki') {
        draw();
        await loadWiki(++version);
        return;
    }
    if (nextTab === 'tasks') {
        draw();
        await loadTasks(++version);
        return;
    }
    await loadMedia(++version);
}

async function go(hash) {
    closeNav();
    if (dlg.open) dlg.close();
    if (location.hash !== '#' + hash) history.pushState(null, '', '#' + hash);
    const route = parseHash(hash);
    if (route.mode !== 'meet' && s.activeMeeting) {
        leaveMeeting(false).catch(() => {});
    }
    nextPoll = 0;
    const stamp = ++version;

    if (['activity', 'calendar', 'people', 'meet'].includes(route.mode)) {
        if (!s.home.spaces.length) {
            await loadBootstrap(stamp, route);
            return;
        }
        s.mode = route.mode;
        main.scrollTop = 0;
        draw(true);
        if (route.mode === 'activity') await loadNotifications(stamp);
        else if (route.mode === 'calendar') await loadCalendar(stamp);
        else if (route.mode === 'people') await loadPeople(stamp);
        else if (route.mode === 'meet') {
            if (route.code) await joinMeeting(route.code);
            else await loadMeetings(stamp);
        }
        return;
    }

    if (route.mode === 'space') {
        const targetSid = route.sid || s.sid || s.home.spaces[0]?.id || 0;
        const cachedSpace = targetSid === s.sid && s.detail ? s.detail : cache.spaces.get(targetSid);
        if (cachedSpace) {
            const cid = cachedSpace.channels.find(c => c.id === route.cid)?.id || cachedSpace.channels[0]?.id || 0;
            const cachedFeed = cache.feeds.get(cid);
            Object.assign(s, {
                mode: 'space',
                tab: route.tab || 'posts',
                sid: targetSid,
                cid,
                detail: cachedSpace,
                posts: cachedFeed ? [...cachedFeed.items] : [],
                more: Boolean(cachedFeed?.more),
                loadingPosts: !cachedFeed && route.tab === 'posts',
                editingWiki: false
            });
            main.scrollTop = 0;
            if (['files', 'photos'].includes(s.tab)) {
                await loadMedia(stamp);
                return;
            }
            if (s.tab === 'wiki') {
                draw();
                await loadWiki(stamp);
                return;
            }
            if (s.tab === 'tasks') {
                draw();
                await loadTasks(stamp);
                return;
            }
            draw();
            if (cachedFeed) {
                persistBootSnapshot(s);
                if (!isFresh(cachedFeed)) {
                    deduped('feed:' + cid, () => api('channels/' + cid + '/posts')).then(batch => {
                        saveFeed(cid, batch.items, batch.more);
                        if (stamp === version && s.mode === 'space' && s.cid === cid && s.tab === 'posts') {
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
        s.tab = route.tab || 'posts';
        if (targetSid) s.sid = targetSid;
        s.loadingPosts = true;
        navigation(s);
        main.classList.remove('chat-view');
        main.setAttribute('aria-busy', 'true');
        main.innerHTML = workspaceSkeleton();
        main.scrollTop = 0;
        await loadBootstrap(stamp, {mode: 'space', sid: targetSid, cid: route.cid, tab: route.tab});
        return;
    }

    const rid = route.rid || s.rid || s.home.rooms[0]?.id || 0;
    s.mode = 'chat';
    s.rid = rid;
    s.replyQuote = null;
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

function modal(title, content, extraClass = '') {
    if (!dlg.open) {
        const el = document.activeElement;
        returnTarget = {el, id: el?.id, act: el?.dataset?.act, item: el?.dataset?.id};
    }
    dlg.className = '';
    if ([t('帖子讨论'), t('社区成员'), t('社区资料'), t('聊天成员'), t('社区活动')].includes(title)) dlg.classList.add('drawer');
    if (extraClass) dlg.classList.add(extraClass);
    $('#dialog-body').innerHTML = '<header class="modal-head"><h2 id="dlg-title">' + esc(title) + '</h2>' + button('close', '', 'close', 'icon', 'aria-label="' + t('关闭') + '"') + '</header>' + content;
    if (!dlg.open) dlg.showModal();
    const input = dlg.querySelector('input:not([readonly]):not([type=file]),textarea');
    if (input) input.focus();
}

dlg.addEventListener('close', () => {
    queuedAttachments = [];
    stagedTeamsFile = null;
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
    return requireUser(() => {
        if (s.detail?.space?.joined) return next();
        resume = next;
        form(t('加入社区：{name}', {name: s.detail.space.name}), 'join-public', '<p class="hint">' + t('加入后即可发帖、回复和参与讨论。') + '</p>', t('加入社区'));
    });
}

function spaceActions() {
    const uid = s.home.user?.id || 0;
    const listHtml = uid && s.home.spaces.length
        ? '<div class="space-mgmt-sec"><h4 class="cover-section-title">管理当前社区列表（共 ' + s.home.spaces.length + ' 个）</h4>' +
          '<div class="space-mgmt-list">' + s.home.spaces.map(sp => {
              const isOwner = sp.owner === uid || sp.role === 'owner';
              const roleTag = isOwner ? '创建者' : (sp.joined ? '已加入' : '公开推荐');
              const actBtn = isOwner
                  ? button('delete-space-prompt', '删除社区', 'trash', 'outline danger-btn sm-btn', 'data-id="' + sp.id + '"')
                  : button('leave-space-prompt', sp.joined ? '退出社区' : '移除显示', 'close', 'outline danger-btn sm-btn', 'data-id="' + sp.id + '"');
              return '<div class="space-mgmt-row">' + renderSpaceBadge(sp.name, sp.icon || '') +
                  '<div class="space-mgmt-meta"><b>' + esc(sp.name) + '</b><small>' + esc(roleTag) + '</small></div>' +
                  button('open-space', '进入', null, 'outline sm-btn', 'data-id="' + sp.id + '"') + actBtn + '</div>';
          }).join('') + '</div></div>'
        : '';
    modal('管理社区（新增与删减）', '<div class="choices">' +
        button('new-space', t('创建私密社区'), 'lock', 'choice') +
        button('new-public-space', '创建公开社区', 'globe', 'choice') +
        button('join-code', t('使用邀请码加入'), 'join', 'choice') +
        button('browse-spaces', '浏览公开社区', 'layers', 'choice') +
        button('teams-import', t('导入 Teams 历史数据'), 'import', 'choice') +
        '</div>' + listHtml);
}

function openNewSpaceForm(isPublic = false) {
    return requireUser(() => form(
        isPublic ? '创建公开社区' : t('创建私密社区'),
        'new-space',
        '<input type="hidden" name="public_flag" value="' + (isPublic ? '1' : '0') + '">' +
        control(t('社区名称'), 'name', {max: 45}) +
        control(t('社区介绍'), 'description', {area: true, optional: true, max: 240}) +
        control('社区徽标表情（可选）', 'icon', {optional: true, max: 32, hint: '例如：📚、🧪、🌏，创建后也可上传图片 Logo'}) +
        control('首个频道名称（可选）', 'first_channel', {optional: true, max: 40, hint: '留空默认创建「综合讨论」'}),
        t('创建社区')
    ));
}

function openEditSpaceForm() {
    const sp = s.detail?.space;
    if (!sp) return;
    const isOwner = sp.owner === s.home.user?.id;
    const iconPreview = sp.icon
        ? '<div class="space-icon-row">' + renderSpaceBadge(sp.name, sp.icon) +
          button('upload-space-icon', '更换图片 Logo', 'image', 'outline sm-btn') + '</div>'
        : '<div class="space-icon-row">' + button('upload-space-icon', '上传社区图片 Logo', 'image', 'outline sm-btn') + '</div>';
    const visSelect = isOwner
        ? '<label class="field">社区可见性<select name="public_flag">' +
          '<option value="0"' + (!sp.public ? ' selected' : '') + '>邀请制私密社区（仅受邀成员可见）</option>' +
          '<option value="1"' + (sp.public ? ' selected' : '') + '>公开社区（所有人可浏览加入）</option></select></label>'
        : '';
    form(
        t('编辑社区设置'),
        'edit-space',
        iconPreview +
        control(t('社区名称'), 'name', {max: 45, value: sp.name}) +
        control(t('社区介绍'), 'description', {area: true, optional: true, max: 240, value: sp.description || ''}) +
        control('社区徽标表情或路径（留空恢复文字徽标）', 'icon', {optional: true, max: 120, value: sp.icon || '', hint: '可填 Emoji 如 📚，或使用上方按钮上传图片'}) +
        visSelect,
        t('保存个人资料')
    );
}

async function browsePublicSpaces() {
    const res = await api('spaces/discover');
    const items = res.items || [];
    const rowsHtml = items.length
        ? '<div class="space-mgmt-list">' + items.map(sp => {
              const statusText = (sp.member_count || 0) + ' 位成员' + (sp.hidden ? ' · 已从侧栏隐藏' : '');
              const actionBtn = sp.joined && !sp.hidden
                  ? button('open-space', '已加入 · 打开', null, 'outline sm-btn', 'data-id="' + sp.id + '"')
                  : button('join-space-id', sp.hidden ? '恢复并加入' : '加入社区', 'plus', 'primary sm-btn', 'data-id="' + sp.id + '"');
              return '<div class="space-mgmt-row">' + renderSpaceBadge(sp.name, sp.icon || '') +
                  '<div class="space-mgmt-meta"><b>' + esc(sp.name) + '</b><small>' + esc(sp.description || statusText) + '</small></div>' +
                  actionBtn + '</div>';
          }).join('') + '</div>'
        : '<p class="hint">当前暂无公开社区，你可以点击「创建公开社区」新建一个。</p>';
    modal('浏览公开社区', rowsHtml + '<div class="formfoot">' + button('space-actions', '返回社区管理', null, 'linkbtn') + '</div>');
}

function newChat(handle = '') {
    return requireUser(() => form(t('发起聊天'), 'new-chat',
        control(t('对方账号'), 'handles', {value: handle, max: 1000, hint: t('多个账号用逗号分隔')}) +
        control(t('群聊名称'), 'name', {optional: true, max: 60, hint: t('选择两位及以上联系人时填写')}),
        t('开始聊天')));
}

function renderQueuedAttachments() {
    const box = dlg.querySelector('.attach-queue');
    if (!box) return;
    const area = dlg.querySelector('textarea[name=body]');
    if (area) area.required = queuedAttachments.length === 0;
    box.innerHTML = queuedAttachments.map(a =>
        '<span class="attach-chip">' +
        (a.kind === 'photo' ? '<img src="' + esc(a.url) + '" alt="">' : icon('attach')) +
        '<span>' + esc(a.name) + ' <small>(' + formatBytes(a.size) + ')</small></span>' +
        '<button type="button" class="chip-rm" data-act="rm-attach" data-id="' + a.id + '" aria-label="' + t('移除附件') + '">×</button></span>'
    ).join('');
}

function compose(announcement = false, initialFiles = null) {
    return memberAction(() => {
        queuedAttachments = [];
        form(t('在「{name}」发布', {name: s.detail.channels.find(c => c.id === s.cid).name}), 'compose',
            '<label class="field">' + t('类型') + '<select name="kind"><option value="post">' + t('帖子') + '</option><option value="announcement"' + (announcement ? ' selected' : '') + '>' + t('公告') + '</option></select></label>' +
            control(t('标题'), 'title', {max: 120, optional: true, hint: t('普通帖子可选，公告必填')}) +
            control(t('正文'), 'body', {area: true, max: 6000, hint: t('分享一个发现，或提出一个问题…')}) +
            '<div class="attach-bar">' + button('compose-attach', t('添加图片或文件'), 'attach', 'outline') + '</div>' +
            '<div class="attach-queue"></div>',
            t('发布'));
        if (initialFiles?.length) {
            uploadIntoComposer(initialFiles);
        }
    });
}

function openPollComposer() {
    return memberAction(() => {
        form(t('发起投票'), 'new-poll',
            control('投票主题', 'question', {max: 140, hint: '例如：本周读书会研讨哪篇文献？'}) +
            control('选项（每行一项，2–10 项）', 'options_raw', {area: true, max: 900, hint: '选项一\n选项二\n选项三'}) +
            control('补充说明', 'body', {area: true, optional: true, max: 2000, hint: '可选：补充背景或参考链接…'}) +
            '<label class="check-field"><input type="checkbox" name="multi" value="1"> <span>允许多选</span></label>',
            t('发起投票'));
    });
}

function openEventComposer() {
    return requireUser(() => {
        const defaultStart = new Date(Date.now() + 3600 * 1000);
        defaultStart.setMinutes(0, 0, 0);
        const pad = n => String(n).padStart(2, '0');
        const localIso = defaultStart.getFullYear() + '-' + pad(defaultStart.getMonth() + 1) + '-' + pad(defaultStart.getDate()) + 'T' + pad(defaultStart.getHours()) + ':00';
        const inSpace = s.mode === 'space' && s.detail?.space?.joined;
        form(t('新建活动'), 'new-event',
            '<input type="hidden" name="space" value="' + (inSpace ? s.sid : 0) + '">' +
            '<input type="hidden" name="channel" value="' + (inSpace ? s.cid : 0) + '">' +
            control('活动名称', 'title', {max: 120, hint: '例如：周五田野方法工作坊'}) +
            '<label class="field">开始时间<input type="datetime-local" name="start_dt" required value="' + localIso + '"></label>' +
            control('地点或线上会议室', 'location', {optional: true, max: 120, hint: '例如：社会学系 204 / 会议室'}) +
            control('活动简介', 'description', {area: true, optional: true, max: 1000, hint: '议程、阅读材料或注意事项…'}),
            t('新建活动'));
    });
}

async function openSpaceEventsDrawer() {
    const res = await api('events?sid=' + s.sid);
    modal(t('社区活动'), eventsDrawerHtml(res.items), 'drawer');
}

async function uploadIntoComposer(files) {
    const status = dlg.querySelector('.err');
    if (status) status.textContent = '';
    toast(t('正在上传…'));
    const res = await uploadFiles(s.cid, files);
    queuedAttachments.push(...res.items);
    invalidateMedia(s.sid);
    renderQueuedAttachments();
    toast(t('已上传'));
}

function promptUpload(kind, intoComposer = false) {
    memberAction(() => {
        hiddenUpload.accept = kind === 'photo'
            ? 'image/png,image/jpeg,image/webp,image/gif'
            : '.png,.jpg,.jpeg,.webp,.gif,.pdf,.txt,.md,.csv,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.7z,.rar,.py,.r,.ipynb,.tex,.bib,.mp3,.mp4,.wav';
        uploadHandler = async files => {
            if (intoComposer) {
                if (!dlg.open) compose(false, files);
                else await uploadIntoComposer(files);
                return;
            }
            toast(t('正在上传…'));
            const res = await uploadFiles(s.cid, files);
            invalidateMedia(s.sid);
            toast(t('已上传'));
            if (s.tab === 'posts') {
                const hasPhoto = res.items.some(x => x.kind === 'photo');
                await switchTab(hasPhoto && kind === 'photo' ? 'photos' : 'files');
            } else {
                await loadMedia(++version);
            }
        };
        hiddenUpload.click();
    });
}

function renderLightboxBody() {
    const item = lightboxList[lightboxIndex];
    if (!item) return '';
    const hasMany = lightboxList.length > 1;
    return '<div class="lightbox-stage"><img src="' + esc(item.url) + '" alt="' + esc(item.name) + '"></div>' +
        '<div class="lightbox-foot"><div class="lightbox-meta"><b>' + esc(item.name) + '</b><small>' +
        (item.channel_name ? '#' + esc(item.channel_name) + ' · ' : '') +
        (item.user_name ? esc(item.user_name) + ' · ' : '') +
        (item.created ? when(item.created) : '') + (item.width ? ' · ' + item.width + '×' + item.height : '') +
        (item.size ? ' · ' + formatBytes(item.size) : '') + '</small></div>' +
        '<div class="lightbox-actions">' +
        (hasMany ? button('lb-prev', t('上一张'), null, 'outline') + button('lb-next', t('下一张'), null, 'outline') : '') +
        (item.post ? button('jump-post', t('来自帖子：') + (item.post_title || '#' + item.post), null, 'outline', 'data-cid="' + item.channel + '" data-id="' + item.post + '"') : '') +
        '<a class="primary file-dl-btn" href="' + esc(item.url) + '?download=1" download="' + esc(item.name) + '">' + icon('download') + '<span>' + t('下载原图') + '</span></a></div></div>';
}

function openLightbox(attId) {
    const threadPhotos = selectedPost && cache.threads.get(selectedPost)
        ? (cache.threads.get(selectedPost).items || []).flatMap(r => (r.attachments || []).filter(a => a.kind === 'photo'))
        : [];
    const pool = s.tab === 'photos' && s.mediaItems.length
        ? s.mediaItems.filter(a => a.kind === 'photo')
        : [
            ...s.posts.flatMap(p => (p.attachments || []).filter(a => a.kind === 'photo').map(a => ({
                ...a,
                user_name: a.user_name || p.name,
                post_title: a.post_title || p.title || p.body?.slice(0, 28) || ''
            }))),
            ...threadPhotos
        ];
    const idx = pool.findIndex(a => a.id === attId);
    if (idx < 0) return;
    lightboxList = pool;
    lightboxIndex = idx;
    modal(pool[idx].name, renderLightboxBody(), 'lightbox');
}

function stepLightbox(delta) {
    if (!lightboxList.length) return;
    lightboxIndex = (lightboxIndex + delta + lightboxList.length) % lightboxList.length;
    const item = lightboxList[lightboxIndex];
    $('#dlg-title').textContent = item.name;
    const prevHead = $('#dialog-body .modal-head').outerHTML;
    $('#dialog-body').innerHTML = prevHead + renderLightboxBody();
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
    const uid = s.home.user?.id || 0;
    const myRole = s.detail?.space?.owner === uid && uid ? 'owner' : (s.detail?.space?.role || '');
    return list.map(m => {
        const roleTag = m.role === 'owner' ? t('创建者') : m.role === 'admin' ? t('管理员') : (m.contact ? t('社区成员') : t('示例成员'));
        const actions = [];
        if (m.contact && m.id !== uid) {
            actions.push(button('contact', t('私聊'), 'chat', 'outline', 'data-handle="' + esc(m.handle) + '"'));
        }
        if (myRole === 'owner' && m.contact && m.role !== 'owner') {
            const nextRole = m.role === 'admin' ? 'member' : 'admin';
            actions.push(button('member-role', m.role === 'admin' ? t('取消管理员') : t('设为管理员'), null, 'outline', 'data-id="' + m.id + '" data-role="' + nextRole + '"'));
        }
        if ((myRole === 'owner' || (myRole === 'admin' && m.role === 'member')) && m.role !== 'owner' && m.id !== uid) {
            actions.push(button('kick-member', t('移除'), null, 'outline', 'data-id="' + m.id + '"'));
        }
        return '<div class="member">' + avatar(m.name, m.id, m.avatar, m.presence) +
            '<div><b>' + esc(m.name) + '</b><small>@' + esc(m.handle) + ' · ' + roleTag + '</small></div>' +
            '<div class="member-acts">' + actions.join('') + '</div></div>';
    }).join('');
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
    modal(t('快速查找'), control(t('搜索帖子、消息、文件或联系人'), 'query', {type: 'search', optional: true}) + '<div class="find-results"></div>');
    const input = dlg.querySelector('[name=query]');
    const items = [
        ...s.home.spaces.map(x => ({name: x.name, route: 'space/' + x.id, icon: 'people'})),
        ...(s.detail?.channels || []).map(x => ({name: x.name, route: 'space/' + s.sid + '/' + x.id, icon: 'hash'})),
        ...s.home.rooms.map(x => ({name: x.name, route: 'chat/' + x.id, icon: 'chat'}))
    ];
    let searchTimer = 0, reqId = 0;
    function showMatches() {
        const raw = input.value.trim();
        const term = raw.toLocaleLowerCase(locale);
        const matches = items.filter(x => x.name.toLocaleLowerCase(locale).includes(term));
        const box = dlg.querySelector('.find-results');
        if (box) box.innerHTML = globalSearchHtml(matches, null);
        clearTimeout(searchTimer);
        if (!raw) return;
        const myReq = ++reqId;
        searchTimer = setTimeout(async () => {
            try {
                const remote = await api('search?q=' + encodeURIComponent(raw));
                if (myReq !== reqId || !dlg.open || !input.isConnected) return;
                const liveBox = dlg.querySelector('.find-results');
                if (liveBox) liveBox.innerHTML = globalSearchHtml(matches, remote);
            } catch {}
        }, 180);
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
    s.posts = fresh.items;
    s.more = fresh.more;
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

const reactInflight = new Set();
async function toggleReaction(pid, emoji) {
    const key = pid + ':' + emoji;
    if (reactInflight.has(key)) return;
    const post = s.posts.find(p => p.id === pid);
    if (!post) return;
    const prev = (post.reactions || []).map(r => ({...r, users: [...(r.users || [])]}));
    const list = (post.reactions || []).map(r => ({...r, users: [...(r.users || [])]}));
    const myName = s.home.user?.name || '';
    const idx = list.findIndex(r => r.emoji === emoji);
    if (idx >= 0) {
        if (list[idx].me) {
            list[idx].me = false;
            list[idx].count -= 1;
            if (myName) list[idx].users = list[idx].users.filter(n => n !== myName);
            if (list[idx].count <= 0) list.splice(idx, 1);
        } else {
            list[idx].me = true;
            list[idx].count += 1;
            if (myName && !list[idx].users.includes(myName)) list[idx].users.push(myName);
        }
    } else {
        list.push({emoji, count: 1, me: true, users: myName ? [myName] : []});
    }
    post.reactions = list;
    patchPostReactions(post);
    reactInflight.add(key);
    try {
        const res = await api('posts/' + pid + '/react', {emoji});
        if (Array.isArray(res.reactions)) {
            post.reactions = res.reactions;
            patchPostReactions(post);
        }
        saveFeed(s.cid, s.posts, s.more);
    } catch (err) {
        post.reactions = prev;
        patchPostReactions(post);
        throw err;
    } finally {
        reactInflight.delete(key);
    }
}

function coverModalHtml(state) {
    const ch = state.detail?.channels?.find(c => c.id === state.cid);
    const activeUrl = resolveChannelCover(state, ch);
    const isHomeChan = ch && state.detail?.space && ch.name === state.detail.space.name;
    const resetBtn = ch?.cover
        ? button('reset-channel-cover', '恢复社区默认', null, 'outline')
        : '';
    const presetCards = COVER_PRESETS.map(p =>
        '<button type="button" class="cover-preset-card' + (activeUrl === p.url ? ' is-selected' : '') +
        '" data-act="pick-cover-preset" data-url="' + esc(p.url) + '" aria-pressed="' + (activeUrl === p.url) + '">' +
        '<img src="' + esc(p.url) + '" alt="' + esc(p.name) + '">' +
        '<span class="cover-preset-meta"><b>' + esc(p.name) + '</b><small>' + esc(p.desc) + '</small></span></button>'
    ).join('');
    return '<div class="cover-preview-box"><img src="' + esc(activeUrl) + '" alt="当前封面预览"></div>' +
        '<div class="cover-upload-row"><div class="cover-upload-actions">' +
        button('upload-cover', '上传自定义图片', 'image', 'primary') + resetBtn +
        '</div><label class="cover-scope-opt"><input type="checkbox" id="cover-apply-space"' + (isHomeChan ? ' checked' : '') + '> 同时设为整个社区默认封面</label></div>' +
        '<h4 class="cover-section-title">选择默认封面图库（建议横幅比例约 5:1，支持 PNG / JPG / WebP / GIF）</h4>' +
        '<div class="cover-preset-grid">' + presetCards + '</div>';
}

async function perform(el) {
    const id = Number(el.dataset.id);
    switch (el.dataset.act) {
    case 'menu':
        if (narrow.matches) { document.body.classList.add('nav-open'); syncNav(); side.querySelector('button')?.focus(); }
        else { collapsed = !collapsed; syncNav(); }
        break;
    case 'tab': await switchTab(el.dataset.tab); break;
    case 'media-scope':
        s.mediaScope = el.dataset.scope === 'channel' ? 'channel' : 'space';
        await loadMedia(++version);
        break;
    case 'media-order':
        s.mediaOrder = s.mediaOrder === 'asc' ? 'desc' : 'asc';
        await loadMedia(++version);
        break;
    case 'pick-upload':
        promptUpload(el.dataset.kind || 'file', s.tab === 'posts');
        break;
    case 'compose-attach':
        hiddenUpload.accept = '.png,.jpg,.jpeg,.webp,.gif,.pdf,.txt,.md,.csv,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.7z,.rar,.py,.r,.ipynb,.tex,.bib,.mp3,.mp4,.wav';
        uploadHandler = files => uploadIntoComposer(files);
        hiddenUpload.click();
        break;
    case 'rm-attach':
        queuedAttachments = queuedAttachments.filter(a => a.id !== id);
        renderQueuedAttachments();
        break;
    case 'open-photo': openLightbox(id); break;
    case 'open-chat-photo':
        lightboxList = [{id: 0, url: el.dataset.url, name: el.dataset.name || 'image', size: 0, created: 0}];
        lightboxIndex = 0;
        modal(el.dataset.name || '图片', renderLightboxBody(), 'lightbox');
        break;
    case 'lb-prev': stepLightbox(-1); break;
    case 'lb-next': stepLightbox(1); break;
    case 'jump-post': {
        const targetCid = Number(el.dataset.cid) || s.cid;
        if (dlg.open) dlg.close();
        await go('space/' + s.sid + '/' + targetCid);
        const card = main.querySelector('[data-post="' + id + '"]');
        if (card) {
            card.scrollIntoView({behavior: 'smooth', block: 'center'});
            card.classList.add('post-flash');
            setTimeout(() => card.classList.remove('post-flash'), 1600);
        }
        break;
    }
    case 'jump-search-post': {
        const sid = Number(el.dataset.sid) || s.sid;
        const cid = Number(el.dataset.cid) || s.cid;
        if (dlg.open) dlg.close();
        await go('space/' + sid + '/' + cid);
        const card = main.querySelector('[data-post="' + id + '"]');
        if (card) {
            card.scrollIntoView({behavior: 'smooth', block: 'center'});
            card.classList.add('post-flash');
            setTimeout(() => card.classList.remove('post-flash'), 1600);
        }
        break;
    }
    case 'open-react': openReactPopover(el, id); break;
    case 'pick-react': {
        const pid = reactTargetPost;
        const emoji = el.dataset.emoji;
        closeReactPopover();
        return memberAction(() => toggleReaction(pid, emoji));
    }
    case 'more-react': {
        const pid = reactTargetPost;
        const anchor = reactAnchor;
        closeReactPopover();
        return memberAction(async () => {
            const mod = await ensureEmoji();
            mod.openPicker(anchor || main, slug => toggleReaction(pid, slug).catch(errorText));
        });
    }
    case 'react':
        return memberAction(() => toggleReaction(id, el.dataset.emoji));
    case 'more': openCommands(el, s); break;
    case 'preferences': preferences(); break;
    case 'chat-members':
        modal(t('聊天成员'), '<div class="member-list">' + s.chatMembers.map(m => '<div class="member">' + avatar(m.name, m.id, m.avatar, m.presence) + '<div><b>' + esc(m.name) + '</b><small>@' + esc(m.handle) + '</small></div></div>').join('') + '</div>');
        break;
    case 'pin-room': {
        const res = await api('rooms/' + s.rid + '/pin', {});
        await refresh({mode: 'chat', rid: s.rid});
        toast(res.pinned ? '已置顶会话' : '已取消置顶');
        break;
    }
    case 'quote-msg': {
        const msg = s.messages.find(m => m.id === id);
        if (msg) {
            s.replyQuote = {id: msg.id, name: msg.name, body: msg.body};
            draw();
            $('#send-message textarea')?.focus();
        }
        break;
    }
    case 'clear-quote':
        s.replyQuote = null;
        draw();
        break;
    case 'chat-upload':
        hiddenUpload.accept = '.png,.jpg,.jpeg,.webp,.gif,.pdf,.txt,.md,.csv,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.7z,.rar,.py,.r,.ipynb,.tex,.bib,.mp3,.mp4,.wav';
        uploadHandler = async files => {
            toast(t('正在上传…'));
            await uploadFiles(s.rid, files, 'rooms/');
            await syncNow();
            toast(t('已上传'));
        };
        hiddenUpload.click();
        break;
    case 'retry': await refresh(); break;
    case 'close-nav': closeNav(); break;
    case 'find': quickFind(); break;
    case 'find-target': return go(el.dataset.route);
    case 'login': auth(); break;
    case 'register': auth('register'); break;
    case 'close': closeModal(); break;
    case 'account':
        modal(t('个人资料与状态'), accountModalHtml(s.home.user));
        break;
    case 'pick-avatar':
        hiddenUpload.accept = 'image/png,image/jpeg,image/webp,image/gif';
        uploadHandler = async files => {
            const fd = new FormData();
            fd.append('file', files[0]);
            toast(t('正在上传…'));
            const res = await uploadMultipart('account/avatar', fd);
            s.home.user.avatar = res.avatar;
            navigation(s, true);
            if (dlg.open) modal(t('个人资料与状态'), accountModalHtml(s.home.user));
            toast(t('资料已更新'));
        };
        hiddenUpload.click();
        break;
    case 'logout':
        cleanupMeetingClient();
        await api('auth/logout', {});
        clearSessionCache();
        resume = null;
        if (dlg.open) dlg.close();
        if (location.hash !== '#space') history.pushState(null, '', '#space');
        await refresh({mode: 'space'});
        break;
    case 'space-actions': closeNav(); spaceActions(); break;
    case 'teams-import':
        return requireUser(() => {
            stagedTeamsFile = null;
            modal(t('导入 Teams 历史数据'), teamsImportModalHtml(s));
        });
    case 'preview-import': {
        const input = $('#teams-archive-input');
        const file = input?.files?.[0] || stagedTeamsFile;
        const errEl = dlg.querySelector('.err');
        if (errEl) errEl.textContent = '';
        if (!file) {
            if (errEl) errEl.textContent = '请先选择 .tar、.zip 或 messages.json 导出文件。';
            return;
        }
        stagedTeamsFile = file;
        const fd = new FormData();
        fd.append('file', file);
        const res = await uploadMultipart('import/teams/preview', fd);
        const slot = $('#import-preview-slot');
        if (slot) slot.innerHTML = teamsImportPreviewHtml(s, res.report);
        break;
    }
    case 'new-space':
        return openNewSpaceForm(false);
    case 'new-public-space':
        return openNewSpaceForm(true);
    case 'browse-spaces':
        return browsePublicSpaces();
    case 'edit-space':
        return requireUser(() => openEditSpaceForm());
    case 'upload-space-icon':
        hiddenUpload.accept = 'image/png,image/jpeg,image/webp,image/gif';
        uploadHandler = async files => {
            const fd = new FormData();
            fd.append('file', files[0]);
            toast(t('正在上传…'));
            const res = await uploadMultipart('spaces/' + s.sid + '/icon/upload', fd);
            if (s.detail?.space) {
                s.detail.space.icon = res.icon;
                saveSpace(s.sid, s.detail);
            }
            const spItem = s.home.spaces.find(x => x.id === s.sid);
            if (spItem) spItem.icon = res.icon;
            draw(true);
            if (dlg.open) openEditSpaceForm();
            toast('社区图标已更新');
        };
        hiddenUpload.click();
        break;
    case 'join-space-id':
        return requireUser(async () => {
            const targetSid = id || s.sid;
            const res = await api('join', {space_id: targetSid});
            clearSessionCache();
            if (dlg.open) dlg.close();
            if (location.hash !== '#space/' + res.id) history.pushState(null, '', '#space/' + res.id);
            await refresh({mode: 'space', sid: res.id});
            toast(t('已加入社区'));
        });
    case 'leave-space-prompt':
        return requireUser(() => {
            const targetSid = id || s.sid;
            const sp = s.home.spaces.find(x => x.id === targetSid) || (s.detail?.space?.id === targetSid ? s.detail.space : null);
            if (!sp) return;
            const joined = Boolean(sp.joined);
            form(
                joined ? '退出社区' : '从侧栏移除社区',
                'leave-space',
                '<input type="hidden" name="sid" value="' + targetSid + '">' +
                '<p class="hint">确定要' + (joined ? '退出' : '从左侧社区列表移除') + '「<b>' + esc(sp.name) + '</b>」吗？' +
                (sp.public ? '移除后随时可在「+ → 浏览公开社区」中恢复显示。' : '退出后如需再次访问，需凭邀请码重新加入。') + '</p>',
                joined ? '确认退出' : '确认移除'
            );
        });
    case 'delete-space-prompt':
        return requireUser(() => {
            const targetSid = id || s.sid;
            const sp = s.home.spaces.find(x => x.id === targetSid) || (s.detail?.space?.id === targetSid ? s.detail.space : null);
            if (!sp) return;
            form(
                '删除社区',
                'delete-space',
                '<input type="hidden" name="sid" value="' + targetSid + '">' +
                '<p class="hint">此操作不可撤销：删除「<b>' + esc(sp.name) + '</b>」将永久清理该社区下的所有频道、帖子、回复、共享文件与成员记录。</p>' +
                control('请输入社区名称「' + sp.name + '」以确认删除', 'confirm_name', {max: 60, hint: sp.name}),
                '确认永久删除'
            );
        });
    case 'portal-tab':
        s.portalTab = el.dataset.ptab === 'login' ? 'login' : 'join';
        draw();
        main.querySelector('#portal-form input')?.focus();
        break;
    case 'enter-guest-preview':
        s.guestPreview = true;
        draw(true);
        break;
    case 'reset-invite': {
        const res = await api('spaces/' + s.sid + '/settings', {reset_invite: true});
        s.detail.space.invite = res.invite;
        saveSpace(s.sid, s.detail);
        toast(t('邀请码已重置'));
        const invUrl = location.origin + '/?invite=' + encodeURIComponent(res.invite);
        modal(t('邀请成员'), '<p class="hint">其他成员打开网站首屏输入邀请码即可加入，或直接发送专属直达链接（打开自动填入邀请码）：</p>' +
            '<label class="field">' + t('社区邀请码') + '<input id="inv-code-input" readonly value="' + esc(res.invite) + '"></label>' +
            '<div class="invite-btn-row">' + button('copy', t('复制邀请码'), null, 'primary') + '</div>' +
            '<label class="field">专属直达邀请链接<input id="inv-link-input" readonly value="' + esc(invUrl) + '"></label>' +
            '<div class="invite-btn-row">' + button('copy-link', '复制直达链接', null, 'outline') + '</div>');
        break;
    }
    case 'member-role': {
        await api('spaces/' + s.sid + '/members/' + id, {role: el.dataset.role});
        cache.spaces.delete(s.sid);
        await openMembers();
        toast(t('资料已更新'));
        break;
    }
    case 'kick-member': {
        await api('spaces/' + s.sid + '/members/' + id, {remove: true});
        cache.spaces.delete(s.sid);
        await openMembers();
        break;
    }
    case 'edit-cover':
        return requireUser(() => modal('更换频道顶部封面', coverModalHtml(s), 'cover-dialog'));
    case 'pick-cover-preset': {
        const applySpace = Boolean($('#cover-apply-space')?.checked);
        const res = await api('channels/' + s.cid + '/cover', {cover: el.dataset.url, apply_space: applySpace});
        const ch = s.detail?.channels?.find(c => c.id === s.cid);
        if (ch) ch.cover = res.cover;
        if (s.detail?.space) s.detail.space.cover = res.space_cover;
        saveSpace(s.sid, s.detail);
        draw();
        if (dlg.open) modal('更换频道顶部封面', coverModalHtml(s), 'cover-dialog');
        toast('顶部封面已更新');
        break;
    }
    case 'reset-channel-cover': {
        const res = await api('channels/' + s.cid + '/cover', {cover: '', apply_space: false});
        const ch = s.detail?.channels?.find(c => c.id === s.cid);
        if (ch) ch.cover = '';
        if (s.detail?.space) s.detail.space.cover = res.space_cover;
        saveSpace(s.sid, s.detail);
        draw();
        if (dlg.open) modal('更换频道顶部封面', coverModalHtml(s), 'cover-dialog');
        toast('已恢复社区默认封面');
        break;
    }
    case 'upload-cover':
        hiddenUpload.accept = 'image/png,image/jpeg,image/webp,image/gif';
        uploadHandler = async files => {
            const applySpace = Boolean($('#cover-apply-space')?.checked);
            const fd = new FormData();
            fd.append('file', files[0]);
            if (applySpace) fd.append('apply_space', '1');
            toast(t('正在上传…'));
            const res = await uploadMultipart('channels/' + s.cid + '/cover/upload', fd);
            const ch = s.detail?.channels?.find(c => c.id === s.cid);
            if (ch) ch.cover = res.cover;
            if (s.detail?.space) s.detail.space.cover = res.space_cover;
            saveSpace(s.sid, s.detail);
            draw();
            if (dlg.open) modal('更换频道顶部封面', coverModalHtml(s), 'cover-dialog');
            toast('自定义封面已上传');
        };
        hiddenUpload.click();
        break;
    case 'rename-channel': {
        const cur = s.detail?.channels?.find(c => c.id === s.cid);
        form(t('重命名频道'), 'rename-channel',
            control(t('频道名称'), 'name', {max: 40, value: cur?.name || ''}) +
            control('频道表情或图标（可选）', 'icon', {optional: true, max: 120, value: cur?.icon || '', hint: '例如：🧐、💦、📚，留空则显示 #'}),
            t('重命名频道'));
        break;
    }
    case 'delete-channel':
        form(t('删除当前频道'), 'delete-channel', '<p class="hint">删除后该频道下的帖子与笔记将被清理，社区已归档的独立文件仍会保留。</p>', t('删除当前频道'));
        break;
    case 'join-code':
        return requireUser(() => form(t('使用邀请码加入'), 'join-code', control(t('社区邀请码'), 'code'), t('加入社区')));
    case 'join-current':
        return memberAction(() => { if (dlg.open) dlg.close(); toast(t('已加入社区')); });
    case 'join-reply':
        return memberAction(() => thread(id));
    case 'new-channel':
        form(t('添加频道'), 'new-channel',
            control(t('频道名称'), 'name', {max: 40}) +
            control('频道表情或图标（可选）', 'icon', {optional: true, max: 120, hint: '例如：🧐、💦、📚，留空则显示 #'}),
            t('添加频道'));
        break;
    case 'invite': {
        const code = s.detail.space.invite || '';
        const invUrl = location.origin + '/?invite=' + encodeURIComponent(code);
        modal(t('邀请成员'), '<p class="hint">其他成员打开网站首屏输入邀请码即可加入，或直接发送专属直达链接（打开自动填入邀请码）：</p>' +
            '<label class="field">' + t('社区邀请码') + '<input id="inv-code-input" readonly value="' + esc(code) + '"></label>' +
            '<div class="invite-btn-row">' + button('copy', t('复制邀请码'), null, 'primary') + '</div>' +
            '<label class="field">专属直达邀请链接<input id="inv-link-input" readonly value="' + esc(invUrl) + '"></label>' +
            '<div class="invite-btn-row">' + button('copy-link', '复制直达链接', null, 'outline') + '</div>');
        break;
    }
    case 'copy': {
        const input = $('#inv-code-input') || dlg.querySelector('input');
        input.select();
        try { await navigator.clipboard.writeText(input.value); toast(t('已复制邀请码')); }
        catch { toast(t('已选中邀请码，可手动复制。')); }
        break;
    }
    case 'copy-link': {
        const input = $('#inv-link-input') || dlg.querySelector('input');
        input.select();
        try { await navigator.clipboard.writeText(input.value); toast('已复制直达邀请链接'); }
        catch { toast('已选中邀请链接，可手动复制。'); }
        break;
    }
    case 'activity-mode': return go('activity');
    case 'calendar-mode': return go('calendar');
    case 'meet-mode': return go('meet');
    case 'people-mode': return go('people');
    case 'space-mode':
        return go('space/' + s.sid + '/' + s.cid);
    case 'open-space':
        return go('space/' + (id || s.sid));
    case 'channel': return go('space/' + s.sid + '/' + id + (s.tab !== 'posts' ? '/' + s.tab : ''));
    case 'chat-mode': case 'room': return go('chat/' + (id || s.rid));
    case 'new-chat': closeNav(); return newChat();
    case 'contact': return newChat(el.dataset.handle);
    case 'members': await openMembers(); break;
    case 'modules':
        modal(t('预留模块'), '<div class="modulelist">' + reservedModules.map(m => '<p>' + esc(t(m.name)) + '<small>' + t(m.active ? '已启用' : '预留') + '</small></p>').join('') + '</div>');
        break;
    case 'about': modal(t('社区资料'), communityPanel(s)); break;
    case 'announce': return compose(true);
    case 'compose': return compose();
    case 'new-poll': return openPollComposer();
    case 'vote-poll':
        return memberAction(async () => {
            const pollId = Number(el.dataset.poll);
            const optId = Number(el.dataset.opt);
            const res = await api('polls/' + pollId + '/vote', {option_id: optId});
            const post = s.posts.find(p => p.poll?.id === pollId);
            if (post && res.poll) {
                post.poll = res.poll;
                saveFeed(s.cid, s.posts, s.more);
                const box = main.querySelector('[data-poll-box="' + pollId + '"]');
                if (box) box.outerHTML = renderPollCard(res.poll);
            }
        });
    case 'post-mod': {
        const post = s.posts.find(p => p.id === id);
        if (!post) return;
        modTargetPost = id;
        const uid = s.home.user?.id || 0;
        const role = s.detail?.space?.owner === uid && uid ? 'owner' : (s.detail?.space?.role || '');
        const isAdmin = role === 'owner' || role === 'admin';
        modal('帖子管理', '<div class="choices">' +
            (isAdmin ? button('pin-post', post.pinned ? t('取消置顶') : t('置顶帖子'), 'pin', 'choice', 'data-id="' + id + '"') : '') +
            button('edit-post', t('编辑帖子'), 'edit', 'choice', 'data-id="' + id + '"') +
            button('del-post', t('删除帖子'), 'trash', 'choice', 'data-id="' + id + '"') +
            '</div>');
        break;
    }
    case 'pin-post': {
        const post = s.posts.find(p => p.id === id);
        if (!post) return;
        await api('posts/' + id + '/manage', {action: post.pinned ? 'unpin' : 'pin'});
        if (dlg.open) dlg.close();
        await updateFeed();
        break;
    }
    case 'edit-post': {
        const post = s.posts.find(p => p.id === id);
        if (!post) return;
        modTargetPost = id;
        modal(t('编辑帖子'), '<form data-form="edit-post">' +
            '<label class="field">' + t('标题') + '<input name="title" maxlength="120" ' + (post.kind === 'announcement' ? 'required ' : '') + 'value="' + esc(post.title || '') + '"></label>' +
            '<label class="field">' + t('正文') + '<textarea name="body" rows="5" maxlength="6000" required>' + esc(post.body || '') + '</textarea></label>' +
            '<p class="err" role="alert"></p><div class="formfoot"><button type="submit" class="primary">' + t('发布') + '</button></div></form>');
        break;
    }
    case 'del-post': {
        await api('posts/' + id + '/manage', {action: 'delete'});
        s.posts = s.posts.filter(p => p.id !== id);
        saveFeed(s.cid, s.posts, s.more);
        if (dlg.open) dlg.close();
        draw();
        break;
    }
    case 'edit-wiki':
        return memberAction(() => {
            s.editingWiki = true;
            draw();
        });
    case 'cancel-wiki':
        s.editingWiki = false;
        draw();
        break;
    case 'task-status':
        return memberAction(async () => {
            await api('tasks/' + id, {status: el.dataset.next});
            await loadTasks(++version);
        });
    case 'task-del':
        return memberAction(async () => {
            await api('tasks/' + id, {delete: true});
            await loadTasks(++version);
        });
    case 'space-events': await openSpaceEventsDrawer(); break;
    case 'new-event': openEventComposer(); break;
    case 'rsvp':
        return requireUser(async () => {
            await api('events/' + id + '/rsvp', {status: el.dataset.status});
            if (dlg.open) await openSpaceEventsDrawer();
            if (s.mode === 'calendar') await loadCalendar(++version);
        });
    case 'cal-prev':
        s.calMonth = new Date(s.calMonth.getFullYear(), s.calMonth.getMonth() - 1, 1);
        draw();
        break;
    case 'cal-next':
        s.calMonth = new Date(s.calMonth.getFullYear(), s.calMonth.getMonth() + 1, 1);
        draw();
        break;
    case 'notif-filter':
        s.notifUnreadOnly = el.dataset.unread === '1';
        await loadNotifications(++version);
        break;
    case 'read-all-notif': {
        const res = await api('notifications/read', {all: true});
        s.home.unread_notifications = res.unread_count;
        await loadNotifications(++version);
        break;
    }
    case 'open-notif': {
        const res = await api('notifications/read', {id});
        s.home.unread_notifications = res.unread_count;
        const sid = Number(el.dataset.sid) || 0;
        const cid = Number(el.dataset.cid) || 0;
        const pid = Number(el.dataset.post) || 0;
        const rid = Number(el.dataset.rid) || 0;
        if (rid) return go('chat/' + rid);
        if (sid && cid) {
            await go('space/' + sid + '/' + cid);
            if (pid) {
                const card = main.querySelector('[data-post="' + pid + '"]');
                if (card) {
                    card.scrollIntoView({behavior: 'smooth', block: 'center'});
                    card.classList.add('post-flash');
                    setTimeout(() => card.classList.remove('post-flash'), 1600);
                }
            }
        } else {
            await loadNotifications(++version);
        }
        break;
    }
    case 'start-meet-modal':
        return requireUser(() => form(t('发起即时会议'), 'create-meet',
            control('会议主题', 'title', {optional: true, max: 80, hint: '例如：周五课题组例会'}),
            t('发起即时会议')));
    case 'join-meet':
        return joinMeeting(el.dataset.code);
    case 'copy-meet': {
        try { await navigator.clipboard.writeText(el.dataset.code || ''); toast(t('已复制会议号')); }
        catch { toast(el.dataset.code || ''); }
        break;
    }
    case 'leave-meet': await leaveMeeting(false); break;
    case 'end-meet': await leaveMeeting(true); break;
    case 'toggle-mic':
        s.meetMuted = !s.meetMuted;
        if (localStream) {
            for (const tk of localStream.getAudioTracks()) tk.enabled = !s.meetMuted;
        }
        draw();
        break;
    case 'toggle-cam': {
        if (s.meetVideo) {
            s.meetVideo = false;
            if (localStream) {
                for (const tk of localStream.getVideoTracks()) { tk.stop(); localStream.removeTrack(tk); }
            }
        } else if (navigator.mediaDevices?.getUserMedia) {
            const cam = await navigator.mediaDevices.getUserMedia({video: true});
            const vTrack = cam.getVideoTracks()[0];
            if (!localStream) localStream = new MediaStream();
            localStream.addTrack(vTrack);
            s.meetVideo = true;
        }
        await replaceOutgoingVideoTrack();
        draw();
        break;
    }
    case 'toggle-screen': {
        if (s.meetScreen) {
            s.meetScreen = false;
            if (screenStream) {
                for (const tk of screenStream.getTracks()) tk.stop();
                screenStream = null;
            }
        } else if (navigator.mediaDevices?.getDisplayMedia) {
            screenStream = await navigator.mediaDevices.getDisplayMedia({video: true});
            const sTrack = screenStream.getVideoTracks()[0];
            if (sTrack) {
                sTrack.onended = () => {
                    s.meetScreen = false;
                    screenStream = null;
                    replaceOutgoingVideoTrack();
                    if (s.mode === 'meet') draw();
                };
            }
            s.meetScreen = true;
        }
        await replaceOutgoingVideoTrack();
        draw();
        break;
    }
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
                moreBtn.insertAdjacentHTML('beforebegin', batch.items.map(p => renderPost(p, s)).join(''));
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
    if (['like', 'react', 'pick-react', 'open-react', 'pick-upload', 'compose-attach', 'pick-avatar', 'upload-cover', 'upload-space-icon', 'chat-upload', 'vote-poll'].includes(el.dataset.act)) {
        try { await perform(el); } catch (err) { errorText(err); }
        return;
    }
    pendingActions.add(el);
    try { await perform(el); } catch (err) { errorText(err); } finally { pendingActions.delete(el); }
});

// Intent prefetching on hover / focus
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
    const quote = s.replyQuote;
    s.replyQuote = null;
    if (quote) $('.quote-banner')?.remove();
    const tempId = 'temp-' + (++tempSeq);
    const optimistic = {
        tempId,
        room: rid,
        user: s.home.user?.id || 0,
        name: s.home.user?.name || '',
        avatar: s.home.user?.avatar || '',
        presence: s.home.user?.presence || 'online',
        body: raw.trim(),
        quote: quote ? {id: quote.id, name: quote.name, body: quote.body} : null,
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
        const res = await api('rooms/' + rid + '/messages', {body: raw, reply_to: quote?.id || 0});
        const confirmed = res.item || {
            id: res.id,
            room: rid,
            user: optimistic.user,
            name: optimistic.name,
            body: optimistic.body,
            quote: optimistic.quote,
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
        const res = await api('auth/' + kind, data);
        s.guestPreview = false;
        clearSessionCache();
        dlg.close();
        const next = resume;
        resume = null;
        await refresh(res.sid ? {mode: 'space', sid: res.sid} : {});
        if (next) await next();
        break;
    }
    case 'portal-join-register': case 'portal-login': {
        const endpoint = kind === 'portal-join-register' ? 'auth/join-register' : 'auth/login';
        const res = await api(endpoint, data);
        s.prefillInvite = '';
        s.guestPreview = false;
        clearSessionCache();
        if (dlg.open) dlg.close();
        const targetSid = Number(res.sid) || 0;
        const cleanUrl = location.pathname + (targetSid ? '#space/' + targetSid : '#space');
        history.replaceState(null, '', cleanUrl);
        await refresh({mode: 'space', sid: targetSid});
        toast(kind === 'portal-join-register' ? '已成功加入社区，全部频道已解锁！' : '登录成功');
        break;
    }
    case 'profile': {
        const res = await api('account/profile', data);
        s.home.user = res.user;
        dlg.close();
        draw(true);
        toast(t('资料已更新'));
        break;
    }
    case 'password': {
        await api('account/password', data);
        f.reset();
        toast(t('密码已更新'));
        break;
    }
    case 'teams-import': {
        const file = $('#teams-archive-input')?.files?.[0] || stagedTeamsFile;
        if (!file) throw Error('请选择导出文件。');
        const fd = new FormData();
        fd.append('file', file);
        fd.append('target_sid', data.target_sid || '0');
        fd.append('space_name', data.space_name || 'Teams 历史归档');
        const res = await uploadMultipart('import/teams/execute', fd);
        const targetSid = res.result.space_id;
        cache.spaces.delete(targetSid);
        invalidateMedia(targetSid);
        dlg.close();
        toast(t('导入完成！'));
        if (location.hash !== '#space/' + targetSid) history.pushState(null, '', '#space/' + targetSid);
        await refresh({mode: 'space', sid: targetSid});
        break;
    }
    case 'new-space': {
        const result = await api('spaces', {
            name: data.name,
            description: data.description || '',
            icon: data.icon || '',
            first_channel: data.first_channel || '',
            public: data.public_flag === '1'
        });
        clearSessionCache();
        if (dlg.open) dlg.close();
        if (location.hash !== '#space/' + result.id) history.pushState(null, '', '#space/' + result.id);
        await refresh({mode: 'space', sid: result.id});
        toast('社区已创建');
        break;
    }
    case 'edit-space': {
        const payload = {
            name: data.name,
            description: data.description || '',
            icon: data.icon ?? ''
        };
        if (data.public_flag !== undefined) payload.public = data.public_flag === '1';
        const res = await api('spaces/' + s.sid + '/settings', payload);
        if (s.detail?.space) {
            s.detail.space.name = res.name;
            s.detail.space.description = res.description;
            s.detail.space.icon = res.icon || '';
            s.detail.space.public = res.public;
            saveSpace(s.sid, s.detail);
        }
        const spItem = s.home.spaces.find(x => x.id === s.sid);
        if (spItem) {
            spItem.name = res.name;
            spItem.icon = res.icon || '';
            spItem.public = res.public;
        }
        dlg.close();
        draw(true);
        toast(t('资料已更新'));
        break;
    }
    case 'leave-space': {
        const targetSid = Number(data.sid) || s.sid;
        const res = await api('spaces/' + targetSid + '/leave', {});
        clearSessionCache();
        dlg.close();
        const nextSid = Number(res.next_sid) || 0;
        const nextHash = nextSid ? '#space/' + nextSid : '#space';
        if (location.hash !== nextHash) history.pushState(null, '', nextHash);
        await refresh({mode: 'space', sid: nextSid});
        toast('已移出社区');
        break;
    }
    case 'delete-space': {
        const targetSid = Number(data.sid) || s.sid;
        const sp = s.home.spaces.find(x => x.id === targetSid) || (s.detail?.space?.id === targetSid ? s.detail.space : null);
        if (sp && (data.confirm_name || '').trim() !== sp.name) {
            throw Error('输入的社区名称不一致，请核对后重试。');
        }
        const res = await api('spaces/' + targetSid + '/delete', {});
        clearSessionCache();
        dlg.close();
        const nextSid = Number(res.next_sid) || 0;
        const nextHash = nextSid ? '#space/' + nextSid : '#space';
        if (location.hash !== nextHash) history.pushState(null, '', nextHash);
        await refresh({mode: 'space', sid: nextSid});
        toast('社区已永久删除');
        break;
    }
    case 'rename-channel': {
        const res = await api('channels/' + s.cid + '/manage', {action: 'rename', name: data.name, icon: data.icon || ''});
        const ch = s.detail?.channels?.find(c => c.id === s.cid);
        if (ch) {
            ch.name = res.name;
            ch.icon = res.icon || '';
        }
        if (s.detail) saveSpace(s.sid, s.detail);
        dlg.close();
        draw(true);
        break;
    }
    case 'delete-channel': {
        const res = await api('channels/' + s.cid + '/manage', {action: 'delete'});
        cache.spaces.delete(s.sid);
        cache.feeds.delete(s.cid);
        dlg.close();
        await refresh({mode: 'space', sid: s.sid, cid: res.fallback_cid});
        break;
    }
    case 'join-code': {
        const result = await api('join', data);
        s.prefillInvite = '';
        s.guestPreview = false;
        clearSessionCache();
        if (dlg.open) dlg.close();
        history.replaceState(null, '', location.pathname + '#space/' + result.id);
        await refresh({mode: 'space', sid: result.id});
        toast(t('已加入社区'));
        break;
    }
    case 'join-public': {
        await api('join', {space_id: s.sid, code: 'public'});
        if (s.detail?.space) {
            s.detail.space.joined = true;
            saveSpace(s.sid, s.detail);
        }
        dlg.close();
        const next = resume;
        resume = null;
        refresh({mode: 'space', sid: s.sid, cid: s.cid, tab: s.tab}).catch(() => {});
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
        const payload = {...data, attachment_ids: queuedAttachments.map(a => a.id)};
        const res = await api('channels/' + s.cid + '/posts', payload);
        queuedAttachments = [];
        invalidateMedia(s.sid);
        dlg.close();
        s.tab = 'posts';
        if (res.item) {
            if (!s.posts.some(p => p.id === res.item.id)) {
                const firstUnpinned = s.posts.findIndex(p => !p.pinned);
                if (firstUnpinned < 0) s.posts.push(res.item);
                else s.posts.splice(firstUnpinned, 0, res.item);
            }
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
    case 'new-poll': {
        const options = (data.options_raw || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
        const res = await api('channels/' + s.cid + '/polls', {
            question: data.question,
            body: data.body || '',
            options,
            multi: Boolean(data.multi)
        });
        dlg.close();
        s.tab = 'posts';
        if (res.item) {
            const firstUnpinned = s.posts.findIndex(p => !p.pinned);
            if (firstUnpinned < 0) s.posts.push(res.item);
            else s.posts.splice(firstUnpinned, 0, res.item);
            saveFeed(s.cid, s.posts, s.more);
            draw();
        } else {
            await updateFeed();
        }
        toast(t('已发布'));
        break;
    }
    case 'edit-post': {
        const pid = modTargetPost;
        const res = await api('posts/' + pid + '/manage', {action: 'edit', title: data.title || '', body: data.body});
        const post = s.posts.find(p => p.id === pid);
        if (post) {
            post.title = res.title;
            post.body = res.body;
            post.edited = res.edited;
            post.link_card = res.link_card;
            saveFeed(s.cid, s.posts, s.more);
        }
        dlg.close();
        draw();
        break;
    }
    case 'save-wiki': {
        const res = await api('channels/' + s.cid + '/wiki', data);
        s.wikiPage = res.page;
        s.editingWiki = false;
        draw();
        toast(t('保存笔记'));
        break;
    }
    case 'new-task': {
        const dueTs = data.due_date ? Math.floor(new Date(data.due_date + 'T23:59:59').getTime() / 1000) : 0;
        await api('channels/' + s.cid + '/tasks', {
            title: data.title,
            assignee: Number(data.assignee) || 0,
            due_ts: dueTs
        });
        f.reset();
        await loadTasks(++version);
        break;
    }
    case 'new-event': {
        const startTs = data.start_dt ? Math.floor(new Date(data.start_dt).getTime() / 1000) : Math.floor(Date.now() / 1000) + 3600;
        await api('events', {
            space: Number(data.space) || 0,
            channel: Number(data.channel) || 0,
            title: data.title,
            location: data.location || '',
            description: data.description || '',
            start_ts: startTs,
            end_ts: startTs + 5400
        });
        dlg.close();
        if (s.mode === 'calendar') {
            await loadCalendar(++version);
        } else if (s.mode === 'space' && s.detail) {
            s.detail.upcoming_events = (Number(s.detail.upcoming_events) || 0) + 1;
            draw();
            await openSpaceEventsDrawer();
        }
        break;
    }
    case 'create-meet': {
        const res = await api('meetings', {title: data.title || ''});
        dlg.close();
        await joinMeeting(res.meeting.code);
        break;
    }
    case 'join-meet-code': {
        await joinMeeting(data.code);
        break;
    }
    case 'meet-chat': {
        const text = (data.body || '').trim();
        f.reset();
        if (text) await syncMeetingRoom(text);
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
                post.recent_replies = nextItems.slice(-2);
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
    if (b?.disabled) return;
    if (b) b.disabled = true;
    try {
        const data = Object.fromEntries(new FormData(f));
        await handleForm(f.dataset.form, data, f);
    } catch (err) {
        const status = f.querySelector('.err');
        if (status) status.textContent = err.message;
        else errorText(err);
    } finally {
        if (b) b.disabled = false;
    }
});

document.addEventListener('keydown', e => {
    if (!reactBar.hidden && e.key === 'Escape') {
        e.preventDefault();
        closeReactPopover(true);
        return;
    }
    if (dlg.open && dlg.classList.contains('lightbox') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        stepLightbox(e.key === 'ArrowRight' ? 1 : -1);
        return;
    }
    const tabBtn = e.target.closest?.('.head-tabs [role=tab]');
    if (tabBtn && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
        e.preventDefault();
        const tabs = [...tabBtn.parentElement.querySelectorAll('[role=tab]')];
        const nextIdx = (tabs.indexOf(tabBtn) + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
        const nextEl = tabs[nextIdx];
        switchTab(nextEl.dataset.tab).then(() => {
            main.querySelector('.head-tabs [data-tab="' + nextEl.dataset.tab + '"]')?.focus();
        });
        return;
    }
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
    if (shouldShowInviteGate(s)) return;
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
        const roomsChanged = JSON.stringify(data.home.rooms) !== JSON.stringify(s.home.rooms) ||
            data.home.unread_notifications !== s.home.unread_notifications;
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

    if (s.mode === 'space' && s.tab === 'posts' && s.detail && s.cid) {
        const cid = s.cid;
        const topId = s.posts.reduce((mx, p) => Math.max(mx, p.id || 0), 0);
        const data = await api('sync?mode=space&cid=' + cid + '&after=' + topId);
        if (stamp !== version || s.mode !== 'space' || s.cid !== cid || s.tab !== 'posts') return;
        if ((data.home.user?.id || 0) !== (s.home.user?.id || 0)) {
            clearSessionCache();
            await refresh();
            return;
        }
        if (JSON.stringify(data.home.spaces) !== JSON.stringify(s.home.spaces) ||
            data.home.unread_notifications !== s.home.unread_notifications) {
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
                s.posts.push(...freshPosts);
                s.posts.sort((a, b) => (Number(b.pinned) || 0) - (Number(a.pinned) || 0) || b.id - a.id);
                invalidateMedia(s.sid);
                draw();
            }
        }
        if (data.stats?.length) {
            for (const stat of data.stats) {
                const post = s.posts.find(p => p.id === stat.id);
                if (!post) continue;
                if (post.likes !== stat.likes || post.replies !== stat.replies || Boolean(post.liked) !== Boolean(stat.liked)) {
                    post.likes = stat.likes;
                    post.replies = stat.replies;
                    post.liked = stat.liked;
                    patchPostActions(post);
                }
                if (stat.reactions && JSON.stringify(post.reactions || []) !== JSON.stringify(stat.reactions)) {
                    post.reactions = stat.reactions;
                    patchPostReactions(post);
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
    if (polling || document.hidden || dlg.open || !reactBar.hidden || $('.emoji-picker[open]') || !$('#commands').hidden || document.body.classList.contains('nav-open')) return;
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
    if (event.target.id === 'teams-archive-input') {
        stagedTeamsFile = event.target.files?.[0] || null;
        return;
    }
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
    draw(true);
    if (scroll !== undefined && $('#messages')) $('#messages').scrollTop = scroll;
    preferences();
    $('#language').focus();
});

document.addEventListener('invalid', event => {
    if (event.target.validity.valueMissing) event.target.setCustomValidity(t('请填写此项。'));
}, true);
document.addEventListener('input', event => {
    event.target.setCustomValidity?.('');
    if (event.target.id === 'media-query') {
        s.mediaQuery = event.target.value;
        draw();
    } else if (event.target.id === 'people-query') {
        s.peopleQuery = event.target.value;
        draw();
    }
});

// Local-first SWR boot
const initialRoute = parseHash();
const bootSnap = ['space', 'chat'].includes(initialRoute.mode)
    ? readBootSnapshot(initialRoute.mode, initialRoute.sid, initialRoute.cid, initialRoute.rid)
    : null;
if (bootSnap) {
    applyBootstrap(bootSnap, initialRoute.tab, initialRoute.mode);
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
