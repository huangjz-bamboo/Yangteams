const PUBLIC_BOOT_KEY = 'yangteams.publicBoot.v2';
const SESSION_BOOT_KEY = 'yangteams.sessionBoot.v2';
const FRESH_MS = 15000;

export const cache = {
    spaces: new Map(),
    feeds: new Map(),
    threads: new Map(),
    chats: new Map(),
    media: new Map(),
    inflight: new Map()
};

export function deduped(key, task) {
    if (cache.inflight.has(key)) return cache.inflight.get(key);
    const promise = Promise.resolve().then(task).finally(() => cache.inflight.delete(key));
    cache.inflight.set(key, promise);
    return promise;
}

export function isFresh(entry, maxAge = FRESH_MS) {
    return Boolean(entry && Date.now() - entry.ts < maxAge);
}

export function saveSpace(sid, detail) {
    if (sid && detail) cache.spaces.set(Number(sid), {...detail, ts: Date.now()});
}

export function saveFeed(cid, items, more) {
    if (cid) cache.feeds.set(Number(cid), {items: [...items], more: Boolean(more), ts: Date.now()});
}

export function saveThread(pid, items) {
    if (pid) cache.threads.set(Number(pid), {items: [...items], ts: Date.now()});
}

export function saveChat(rid, items, members, more) {
    if (rid) cache.chats.set(Number(rid), {items: [...items], members: [...(members || [])], more: Boolean(more), ts: Date.now()});
}

export function saveMedia(key, items) {
    cache.media.set(key, {items: [...items], ts: Date.now()});
}

export function invalidateMedia(sid) {
    const prefix = String(sid) + ':';
    for (const k of cache.media.keys()) {
        if (k.startsWith(prefix)) cache.media.delete(k);
    }
}

export function clearSessionCache() {
    cache.spaces.clear();
    cache.feeds.clear();
    cache.threads.clear();
    cache.chats.clear();
    cache.media.clear();
    cache.inflight.clear();
    try { sessionStorage.removeItem(SESSION_BOOT_KEY); } catch {}
}

export function hydrateFromBootstrap(data) {
    if (!data?.home) return;
    if (data.mode === 'space' && data.sid && data.detail) {
        saveSpace(data.sid, data.detail);
        if (data.cid && data.posts) saveFeed(data.cid, data.posts.items, data.posts.more);
    } else if (data.mode === 'chat' && data.rid && data.chat) {
        saveChat(data.rid, data.chat.items, data.chat.members, data.chat.more);
    }
}

export function readBootSnapshot(mode, reqSid, reqCid, reqRid) {
    const sources = [];
    try {
        const sessionRaw = sessionStorage.getItem(SESSION_BOOT_KEY);
        if (sessionRaw) sources.push(JSON.parse(sessionRaw));
    } catch {}
    if (mode === 'space') {
        try {
            const publicRaw = localStorage.getItem(PUBLIC_BOOT_KEY);
            if (publicRaw) sources.push(JSON.parse(publicRaw));
        } catch {}
    }
    for (const snap of sources) {
        if (!snap?.home || snap.mode !== mode) continue;
        if (mode === 'space') {
            if (!snap.detail || !snap.sid) continue;
            if (reqSid && snap.sid !== reqSid) continue;
            if (reqCid && snap.cid !== reqCid) continue;
            hydrateFromBootstrap(snap);
            return snap;
        }
        if (mode === 'chat') {
            if (reqRid && snap.rid !== reqRid) continue;
            hydrateFromBootstrap(snap);
            return snap;
        }
    }
    return null;
}

let persistTimer = 0;
export function persistBootSnapshot(state) {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
        if (!state?.home) return;
        const payload = state.mode === 'chat'
            ? {
                mode: 'chat',
                home: state.home,
                rid: state.rid,
                chat: {items: (state.messages || []).slice(-35), members: state.chatMembers || [], more: Boolean(state.moreMessages)}
            }
            : state.detail ? {
                mode: 'space',
                home: state.home,
                sid: state.sid,
                cid: state.cid,
                detail: state.detail,
                posts: {items: (state.posts || []).slice(0, 20), more: Boolean(state.more || (state.posts || []).length > 20)}
            } : null;
        if (!payload) return;
        const serialized = JSON.stringify(payload);
        try { sessionStorage.setItem(SESSION_BOOT_KEY, serialized); } catch {}
        if (!state.home.user && payload.mode === 'space' && payload.detail?.space?.public) {
            try { localStorage.setItem(PUBLIC_BOOT_KEY, serialized); } catch {}
        }
    }, 80);
}
