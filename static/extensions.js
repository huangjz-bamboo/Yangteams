import {t, locale} from './i18n.js';
import {$, esc, icon, avatar, when, dayLabel, formatBytes, bodyText, button} from './ui.js';

export function presenceLabel(p) {
    const map = {online: '在线', busy: '忙碌', away: '离开', offline: '隐身'};
    return t(map[p] || '在线');
}

export function renderLinkCard(card) {
    if (!card || !card.url) return '';
    return '<a class="link-card" href="' + esc(card.url) + '" target="_blank" rel="noopener noreferrer">' +
        '<div class="link-thumb" aria-hidden="true">' + icon('globe') + '</div>' +
        '<div class="link-body"><span class="link-badge">' + esc(card.badge || card.domain) + '</span>' +
        '<b>' + esc(card.title || card.url) + '</b>' +
        (card.desc ? '<small>' + esc(card.desc) + '</small>' : '') +
        '<span class="link-host">' + esc(card.domain || '') + '</span></div></a>';
}

export function renderPollCard(poll) {
    if (!poll || !poll.options?.length) return '';
    const totalVotes = poll.options.reduce((acc, o) => acc + (Number(o.votes) || 0), 0);
    const rows = poll.options.map(o => {
        const pct = totalVotes ? Math.round((o.votes * 100) / totalVotes) : 0;
        return '<button type="button" class="poll-opt' + (o.me ? ' voted' : '') + '" data-act="vote-poll" data-poll="' + poll.id + '" data-opt="' + o.id + '" aria-pressed="' + Boolean(o.me) + '">' +
            '<svg class="poll-meter" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><rect width="' + pct + '" height="10"/></svg>' +
            '<span class="poll-label">' + (o.me ? '✓ ' : '') + esc(o.label) + '</span>' +
            '<span class="poll-stat">' + o.votes + ' (' + pct + '%)</span></button>';
    }).join('');
    return '<div class="poll-card" data-poll-box="' + poll.id + '">' +
        '<div class="poll-head">' + icon('poll') + '<b>' + esc(poll.question) + '</b><small>' + (poll.multi ? '多选' : '单选') + '</small></div>' +
        '<div class="poll-options">' + rows + '</div>' +
        '<small class="poll-foot">' + t('共 {count} 人参与', {count: poll.total_voters || 0}) + '</small></div>';
}

export function renderInlineReplies(p) {
    const list = p.recent_replies || [];
    if (!list.length) return '';
    return '<div class="inline-replies">' + list.map(r =>
        '<div class="inline-reply">' + avatar(r.name, r.user) +
        '<div class="inline-reply-body"><b>' + esc(r.name) + '</b> <small>' + when(r.created) + '</small><p>' + bodyText(r.body) + '</p></div></div>'
    ).join('') + '</div>';
}

export function renderWikiMarkdown(raw = '') {
    if (!raw.trim()) return '<p class="hint">' + t('还没有共享笔记内容，点右上角开始编写频道公约或资料索引。') + '</p>';
    return raw.split(/\r?\n/).map(line => {
        const trimmed = line.trim();
        if (!trimmed) return '<div class="wiki-gap"></div>';
        if (trimmed.startsWith('### ')) return '<h4>' + esc(trimmed.slice(4)) + '</h4>';
        if (trimmed.startsWith('## ')) return '<h3>' + esc(trimmed.slice(3)) + '</h3>';
        if (trimmed.startsWith('# ')) return '<h2>' + esc(trimmed.slice(2)) + '</h2>';
        const fmt = s => bodyText(s)
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/`([^`]+)`/g, '<code>$1</code>');
        if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
            return '<div class="wiki-li"><span>•</span><div>' + fmt(trimmed.slice(2)) + '</div></div>';
        }
        return '<p>' + fmt(line) + '</p>';
    }).join('');
}

export function wikiSection(s) {
    const page = s.wikiPage || {title: '', body: '', updated: 0, editor_name: ''};
    if (s.editingWiki) {
        return '<section class="stream"><form class="wiki-card" data-form="save-wiki">' +
            '<label class="field">' + t('标题') + '<input name="title" maxlength="120" required value="' + esc(page.title) + '"></label>' +
            '<label class="field">' + t('共享笔记') + '<textarea name="body" rows="12" maxlength="20000" placeholder="支持 # 标题、- 列表、**加粗**、`代码` 与网址自动链接…">' + esc(page.body) + '</textarea></label>' +
            '<p class="err" role="alert"></p>' +
            '<div class="formfoot">' + button('cancel-wiki', t('关闭'), null, 'outline') + '<button type="submit" class="primary">' + t('保存笔记') + '</button></div></form></section>';
    }
    return '<section class="stream" aria-label="' + t('笔记') + '"><div class="wiki-card">' +
        '<div class="wiki-head"><div><h2>' + esc(page.title || t('共享笔记')) + '</h2>' +
        (page.updated ? '<small>' + t('最后更新：') + esc(page.editor_name) + ' · ' + when(page.updated) + '</small>' : '') +
        '</div>' + button('edit-wiki', t('编辑共享笔记'), 'edit', 'primary soft-brand') + '</div>' +
        '<div class="wiki-content">' + renderWikiMarkdown(page.body) + '</div></div></section>';
}

export function tasksSection(s) {
    const items = s.taskItems || [];
    const members = s.detail?.members || [];
    const cols = [
        ['todo', t('待开始'), 'doing'],
        ['doing', t('进行中'), 'done'],
        ['done', t('已完成'), 'todo']
    ];
    const memberOpts = '<option value="0">' + t('未指派') + '</option>' +
        members.map(m => '<option value="' + m.id + '">' + esc(m.name) + '</option>').join('');
    const board = cols.map(([key, label, nextKey]) => {
        const subset = items.filter(x => x.status === key);
        return '<div class="kanban-col"><div class="kanban-head"><b>' + esc(label) + '</b><span class="count">' + subset.length + '</span></div>' +
            '<div class="kanban-list">' + (subset.map(item =>
                '<div class="task-card' + (key === 'done' ? ' task-done' : '') + '">' +
                '<div class="task-title">' + esc(item.title) + '</div>' +
                '<div class="task-meta"><span>' + esc(item.assignee_name || t('未指派')) + '</span>' +
                (item.due_ts ? '<span>' + dayLabel(item.due_ts) + '</span>' : '') + '</div>' +
                '<div class="task-acts">' +
                button('task-status', key === 'done' ? t('待开始') : t('推进状态'), 'arrow', 'outline', 'data-id="' + item.id + '" data-next="' + nextKey + '"') +
                button('task-del', '', 'trash', 'icon', 'data-id="' + item.id + '" aria-label="' + t('删除帖子') + '"') +
                '</div></div>'
            ).join('') || '<p class="hint kanban-empty">—</p>') + '</div></div>';
    }).join('');
    return '<section class="stream" aria-label="' + t('任务') + '">' +
        '<form class="media-toolbar task-add-bar" data-form="new-task">' +
        '<input name="title" class="media-search" maxlength="160" required placeholder="' + esc(t('添加新任务…')) + '" aria-label="' + esc(t('添加新任务…')) + '">' +
        '<select name="assignee" class="sort-btn outline" aria-label="负责人">' + memberOpts + '</select>' +
        '<input type="date" name="due_date" class="sort-btn outline" aria-label="截止日期">' +
        '<button type="submit" class="primary">' + icon('plus') + t('任务') + '</button></form>' +
        '<div class="kanban-grid">' + board + '</div></section>';
}

export function renderEventCard(ev) {
    return '<article class="event-card">' +
        '<div class="event-date-box"><b>' + esc(dayLabel(ev.start_ts)) + '</b><small>' + when(ev.start_ts).split(' ').pop() + '</small></div>' +
        '<div class="event-main">' +
        '<div class="event-tags"><span class="chan-pill">' + esc(ev.space_name) + (ev.channel_name ? ' · #' + esc(ev.channel_name) : '') + '</span></div>' +
        '<h3>' + esc(ev.title) + '</h3>' +
        (ev.location ? '<p class="event-loc">📍 ' + esc(ev.location) + '</p>' : '') +
        (ev.description ? '<p class="hint">' + esc(ev.description) + '</p>' : '') +
        '<div class="event-rsvp">' +
        button('rsvp', t('参加') + ' (' + ev.going_count + ')', null, ev.my_status === 'going' ? 'primary' : 'outline', 'data-id="' + ev.id + '" data-status="' + (ev.my_status === 'going' ? 'none' : 'going') + '"') +
        button('rsvp', t('感兴趣') + ' (' + ev.interested_count + ')', null, ev.my_status === 'interested' ? 'soft-brand' : 'outline', 'data-id="' + ev.id + '" data-status="' + (ev.my_status === 'interested' ? 'none' : 'interested') + '"') +
        '</div></div></article>';
}

export function eventsDrawerHtml(events = []) {
    return '<div class="drawer-toolbar">' + button('new-event', t('新建活动'), 'plus', 'primary wide') + '</div>' +
        '<div class="events-stack">' +
        (events.length ? events.map(renderEventCard).join('') : '<p class="hint">' + t('还没有安排日程或活动') + '</p>') +
        '</div>';
}

export function activityPage(s) {
    const items = s.notifications || [];
    const unreadOnly = Boolean(s.notifUnreadOnly);
    return '<header class="heading"><div class="title-icon">' + icon('bell') + '</div><div class="heading-text"><h1>' + t('通知') + '</h1></div>' +
        '<div class="heading-actions">' +
        (s.home.user ? button('read-all-notif', t('全部标为已读'), null, 'outline') : '') +
        '</div></header>' +
        '<section class="stream"><div class="media-toolbar">' +
        '<div class="seg-group">' +
        '<button type="button" class="seg-btn' + (!unreadOnly ? ' seg-active' : '') + '" data-act="notif-filter" data-unread="0">' + t('全部通知') + '</button>' +
        '<button type="button" class="seg-btn' + (unreadOnly ? ' seg-active' : '') + '" data-act="notif-filter" data-unread="1">' + t('未读通知') + '</button></div></div>' +
        (!s.home.user
            ? '<div class="blank">' + icon('bell') + '<h3>' + t('请先登录。') + '</h3>' + button('login', t('登录 / 注册'), null, 'primary') + '</div>'
            : items.length
                ? '<div class="file-table">' + items.map(n =>
                    '<button type="button" class="notif-row' + (n.read ? '' : ' unread') + '" data-act="open-notif" data-id="' + n.id +
                    '" data-sid="' + (n.space || 0) + '" data-cid="' + (n.channel || 0) + '" data-post="' + (n.post || 0) + '" data-rid="' + (n.room || 0) + '">' +
                    avatar(n.actor_name, n.actor || 0) +
                    '<div class="file-row-main"><b>' + esc(n.title) + '</b>' +
                    (n.body ? '<p class="notif-snippet">' + esc(n.body) + '</p>' : '') +
                    '<small>' + (n.space_name ? esc(n.space_name) + ' · ' : '') + when(n.created) + '</small></div>' +
                    (n.read ? '' : '<span class="unread-dot" aria-hidden="true"></span>') + '</button>'
                ).join('') + '</div>'
                : '<div class="blank">' + icon('bell') + '<h3>' + t('还没有新通知') + '</h3><p>' + t('当有人回复、提及 @你、回应帖子或发布新活动时，会在这里集中提示。') + '</p></div>') +
        '</section>';
}

export function calendarPage(s) {
    const events = s.calendarEvents || [];
    const cursor = s.calMonth || new Date();
    const year = cursor.getFullYear(), month = cursor.getMonth();
    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const eventDays = new Set();
    for (const ev of events) {
        const d = new Date(ev.start_ts * 1000);
        if (d.getFullYear() === year && d.getMonth() === month) eventDays.add(d.getDate());
    }
    const today = new Date();
    const cells = [];
    for (let i = 0; i < firstDay; i++) cells.push('<span class="cal-cell empty"></span>');
    for (let d = 1; d <= daysInMonth; d++) {
        const isToday = today.getFullYear() === year && today.getMonth() === month && today.getDate() === d;
        const hasEv = eventDays.has(d);
        cells.push('<span class="cal-cell' + (isToday ? ' today' : '') + (hasEv ? ' has-ev' : '') + '"><b>' + d + '</b>' + (hasEv ? '<i></i>' : '') + '</span>');
    }
    const monthTitle = new Intl.DateTimeFormat(locale, {year: 'numeric', month: 'long'}).format(new Date(year, month, 1));
    const weekdays = locale === 'en' ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] : ['日', '一', '二', '三', '四', '五', '六'];

    return '<header class="heading"><div class="title-icon">' + icon('calendar') + '</div><div class="heading-text"><h1>' + t('日历') + '</h1></div>' +
        '<div class="heading-actions">' + button('new-event', t('新建活动'), 'plus', 'primary') + '</div></header>' +
        '<section class="stream"><div class="cal-layout">' +
        '<div class="cal-panel"><div class="cal-nav">' +
        button('cal-prev', '◀', null, 'icon outline', 'aria-label="上个月"') +
        '<b>' + esc(monthTitle) + '</b>' +
        button('cal-next', '▶', null, 'icon outline', 'aria-label="下个月"') + '</div>' +
        '<div class="cal-grid cal-week">' + weekdays.map(w => '<small>' + w + '</small>').join('') + '</div>' +
        '<div class="cal-grid">' + cells.join('') + '</div></div>' +
        '<div class="cal-agenda"><h2>' + t('社区活动') + ' & ' + t('日历') + '</h2>' +
        (events.length ? events.map(renderEventCard).join('') : '<div class="blank">' + icon('calendar') + '<h3>' + t('还没有安排日程或活动') + '</h3><p>' + t('在社区频道或日历中创建读书会、讲座与日程，所有成员可报名参加。') + '</p></div>') +
        '</div></div></section>';
}

export function peoplePage(s) {
    const q = (s.peopleQuery || '').trim().toLowerCase();
    const list = (s.peopleList || []).filter(p => !q || p.name.toLowerCase().includes(q) || p.handle.toLowerCase().includes(q) || (p.bio || '').toLowerCase().includes(q));
    return '<header class="heading"><div class="title-icon">' + icon('people') + '</div><div class="heading-text"><h1>' + t('通讯录') + '</h1></div></header>' +
        '<section class="stream"><div class="media-toolbar">' +
        '<input type="search" id="people-query" class="media-search" value="' + esc(s.peopleQuery || '') + '" placeholder="' + esc(t('搜索文件名或上传者…')) + '"></div>' +
        '<div class="people-grid">' + list.map(u =>
            '<div class="person-card">' +
            '<div class="person-top">' + avatar(u.name, u.id, u.avatar, u.presence || 'online') +
            '<div class="person-info"><b>' + esc(u.name) + '</b><small>@' + esc(u.handle) + ' · ' + presenceLabel(u.presence) + '</small></div></div>' +
            (u.bio ? '<p class="person-bio">' + esc(u.bio) + '</p>' : '') +
            (u.spaces ? '<small class="person-spaces">' + icon('layers') + ' ' + esc(u.spaces) + '</small>' : '') +
            (u.contact && u.id !== s.home.user?.id ? '<div class="person-foot">' + button('contact', t('私聊'), 'chat', 'primary soft-brand wide', 'data-handle="' + esc(u.handle) + '"') + '</div>' : '') +
            '</div>'
        ).join('') + '</div></section>';
}

export function meetPage(s) {
    const active = s.activeMeeting;
    if (active) {
        const peers = active.peers || [];
        return '<header class="heading"><div class="title-icon">' + icon('video') + '</div>' +
            '<div class="heading-text"><small>' + t('会议') + ' · ' + esc(active.code) + '</small><h1>' + esc(active.title) + '</h1></div>' +
            '<div class="heading-actions">' +
            button('copy-meet', t('复制会议号'), null, 'outline', 'data-code="' + esc(active.code) + '"') +
            button('leave-meet', t('离开会议'), null, 'outline') +
            (active.creator === s.home.user?.id ? button('end-meet', t('结束会议'), null, 'primary') : '') +
            '</div></header>' +
            '<section class="stream"><div class="meet-room">' +
            '<div class="meet-stage">' +
            '<div class="video-grid" id="video-grid">' +
            '<div class="video-tile local-tile"><video id="local-video" autoplay playsinline muted></video>' +
            '<div class="tile-placeholder" id="local-placeholder">' + avatar(s.home.user?.name || '?', s.home.user?.id || 0, s.home.user?.avatar || '') + '</div>' +
            '<span class="tile-name">' + esc(s.home.user?.name || '') + ' (我)' + (s.meetMuted ? ' · 🔇' : '') + '</span></div>' +
            peers.filter(p => p.peer_id !== s.peerId).map(p =>
                '<div class="video-tile" data-peer="' + esc(p.peer_id) + '">' +
                '<video autoplay playsinline id="vid-' + esc(p.peer_id) + '"></video>' +
                '<div class="tile-placeholder">' + avatar(p.name, p.user) + '</div>' +
                '<span class="tile-name">' + esc(p.name) + (p.muted ? ' · 🔇' : '') + (p.screen ? ' · 🖥️' : '') + '</span></div>'
            ).join('') +
            '</div>' +
            '<div class="meet-controls">' +
            button('toggle-mic', s.meetMuted ? t('已静音') : t('麦克风'), null, s.meetMuted ? 'outline' : 'primary soft-brand') +
            button('toggle-cam', t('摄像头'), 'video', s.meetVideo ? 'primary' : 'outline') +
            button('toggle-screen', t('共享屏幕'), 'screen', s.meetScreen ? 'primary' : 'outline') +
            '</div></div>' +
            '<aside class="meet-chat"><h3>' + t('聊天') + '</h3>' +
            '<div class="meet-msgs" id="meet-msgs">' +
            (active.messages || []).map(m => '<div class="meet-msg"><b>' + esc(m.name) + '</b> <small>' + when(m.created) + '</small><p>' + esc(m.body) + '</p></div>').join('') +
            '</div>' +
            '<form data-form="meet-chat" class="meet-chat-form"><input name="body" maxlength="500" required placeholder="' + esc(t('写消息…')) + '"><button type="submit" class="primary">' + t('发送') + '</button></form>' +
            '</aside></div></section>';
    }

    const list = s.meetingsList || [];
    return '<header class="heading"><div class="title-icon">' + icon('video') + '</div><div class="heading-text"><h1>' + t('会议与通话') + '</h1></div>' +
        '<div class="heading-actions">' + button('start-meet-modal', t('发起即时会议'), 'video', 'primary') + '</div></header>' +
        '<section class="stream">' +
        '<form class="media-toolbar" data-form="join-meet-code">' +
        '<input name="code" class="media-search" required placeholder="输入会议号（如 a1b2-c3d4-e5f6）直接加入…">' +
        '<button type="submit" class="outline">' + t('加入会议') + '</button></form>' +
        (list.length
            ? '<div class="file-table">' + list.map(m =>
                '<div class="file-row"><span class="ext-badge">' + icon('video') + '</span>' +
                '<div class="file-row-main"><b>' + esc(m.title) + '</b>' +
                '<div class="file-row-sub"><span class="chan-pill">' + esc(m.code) + '</span>' +
                '<span>' + esc(m.creator_name) + ' · ' + m.peers + ' 人在线 · ' + when(m.created) + '</span></div></div>' +
                button('join-meet', t('加入会议'), 'video', 'primary soft-brand', 'data-code="' + esc(m.code) + '"') + '</div>'
            ).join('') + '</div>'
            : '<div class="blank">' + icon('video') + '<h3>' + t('当前没有进行中的会议') + '</h3><p>' + t('一键创建音视频与屏幕共享房间，同局域网或在线成员输入会议号即可加入。') + '</p>' +
              button('start-meet-modal', t('发起即时会议'), 'video', 'primary') + '</div>') +
        '</section>';
}

export function accountModalHtml(user) {
    const statuses = [['online', '🟢 ' + t('在线')], ['busy', '🔴 ' + t('忙碌')], ['away', '🟡 ' + t('离开')], ['offline', '⚪ ' + t('隐身')]];
    return '<div class="acct-head">' + avatar(user.name, user.id, user.avatar, user.presence || 'online') +
        '<div><b>' + esc(user.name) + '</b><small>@' + esc(user.handle) + '</small></div>' +
        button('pick-avatar', t('更换头像'), 'image', 'outline') + '</div>' +
        '<form data-form="profile">' +
        '<label class="field">' + t('显示名称') + '<input name="name" maxlength="40" required value="' + esc(user.name) + '"></label>' +
        '<label class="field">' + t('在线状态') + '<select name="presence">' +
        statuses.map(([k, label]) => '<option value="' + k + '"' + ((user.presence || 'online') === k ? ' selected' : '') + '>' + esc(label) + '</option>').join('') +
        '</select></label>' +
        '<label class="field">' + t('状态签名') + '<input name="bio" maxlength="100" value="' + esc(user.bio || '') + '" placeholder="' + esc(t('例如：正在整理田野笔记…')) + '"></label>' +
        '<p class="err" role="alert"></p>' +
        '<div class="formfoot"><button type="submit" class="primary">' + t('保存个人资料') + '</button></div></form>' +
        '<details class="pwd-box"><summary>' + t('修改密码') + '</summary>' +
        '<form data-form="password">' +
        '<label class="field">' + t('当前密码') + '<input type="password" name="current_password" required autocomplete="current-password"></label>' +
        '<label class="field">' + t('新密码') + '<input type="password" name="new_password" minlength="8" maxlength="128" required autocomplete="new-password"></label>' +
        '<p class="err" role="alert"></p>' +
        '<div class="formfoot"><button type="submit" class="outline">' + t('更新密码') + '</button></div></form></details>' +
        '<div class="acct-foot">' + button('logout', t('退出登录'), 'join', 'outline wide') + '</div>';
}

export function teamsImportPreviewHtml(s, report) {
    if (!report) return '';
    const ownedSpaces = (s.home.spaces || []).filter(sp => sp.role === 'owner');
    return '<div class="import-report">' +
        '<div class="import-summary"><b>盘点成功：</b>共识别 <strong>' + report.total_conversations + '</strong> 个会话/频道，' +
        '<strong>' + report.total_messages + '</strong> 条消息（新增可导入 <strong>' + report.new_messages + '</strong> 条，已去重跳过 ' + report.duplicate_messages + ' 条），配图/附件 <strong>' + report.media_count + '</strong> 个。</div>' +
        '<div class="import-convs">' + report.conversations.map(c => {
            const breakdown = c.kind === 'channel' && c.post_count
                ? (c.post_count + ' 篇主题帖 + ' + (c.reply_count || 0) + ' 条回复')
                : (c.new_count + ' 条新消息');
            return '<div class="import-conv"><b>' + (c.kind === 'channel' ? '#' : '💬 ') + esc(c.name) + '</b>' +
                '<small>' + breakdown + ' · 参与者：' + esc(c.authors.join('、')) + '</small></div>';
        }).join('') + '</div>' +
        '<label class="field">' + t('或导入到我创建的现有社区') + '<select name="target_sid">' +
        '<option value="0">' + t('新建独立私密归档社区') + '</option>' +
        ownedSpaces.map(sp => '<option value="' + sp.id + '">' + esc(sp.name) + '</option>').join('') +
        '</select></label>' +
        '<label class="field">' + t('导入后新建归档社区名称') + '<input name="space_name" maxlength="45" value="' + esc(report.default_space_name || 'Teams 历史归档') + '"></label>' +
        '<div class="formfoot"><button type="submit" class="primary wide">' + t('第二步：确认幂等导入') + '</button></div></div>';
}

export const TEAMS_EXPORT_PORTAL_URL = 'https://teams.live.com/dataexport';
export const TEAMS_EXPORT_DOC_URL = 'https://support.microsoft.com/en-us/teams/personal/files-search/export-or-delete-your-data-in-microsoft-teams-personal';

export function teamsImportModalHtml(s, report = null) {
    return '<div class="import-box">' +
        '<div class="import-portal-card">' +
        '<a class="primary soft-brand wide import-portal-btn" href="' + TEAMS_EXPORT_PORTAL_URL + '" target="_blank" rel="noopener noreferrer">' +
        icon('globe') + '<span>↗ ' + t('前往微软官方导出页面 (teams.live.com/dataexport)') + '</span></a>' +
        '<small class="hint">' + t('1. 打开上方官方网址登录原微软账号，勾选 Chat history 与 Media 提交导出申请；2. 生成完成后在同一页 Available Exports 点击 Download 下载 .tar 包，再上传至下方。') + '</small>' +
        '<div class="import-portal-links">' +
        '<a class="linkbtn" href="' + TEAMS_EXPORT_DOC_URL + '" target="_blank" rel="noopener noreferrer">📖 ' + t('官方导出说明') + '</a>' +
        '<a class="linkbtn" href="/api/import/sample-teams.tar" download="yangteams-sample-teams-export.tar">⬇ ' + t('下载示例 Teams 导出包 (.tar)') + '</a>' +
        '</div></div>' +
        '<form data-form="teams-import">' +
        '<label class="field">' + t('选择导出文件（.tar / .zip / messages.json）') +
        '<input type="file" id="teams-archive-input" name="file" accept=".tar,.gz,.tgz,.zip,.json" required></label>' +
        '<p class="err" role="alert"></p>' +
        '<div id="import-preview-slot">' + teamsImportPreviewHtml(s, report) + '</div>' +
        '<div class="formfoot" id="import-step1-foot"><button type="button" class="outline wide" data-act="preview-import">' + t('第一步：解析并预览对账单') + '</button></div>' +
        '</form></div>';
}

export function globalSearchHtml(localMatches, remote) {
    const jumpSec = localMatches.length
        ? '<div class="search-sec"><small class="search-h">快速跳转</small>' +
          localMatches.map(x => button('find-target', x.name, x.icon, 'choice', 'data-route="' + x.route + '"')).join('') + '</div>'
        : '';
    if (!remote) return jumpSec || '<p class="hint">' + t('没有匹配项') + '</p>';
    const postSec = remote.posts?.length
        ? '<div class="search-sec"><small class="search-h">' + t('帖子') + '</small>' +
          remote.posts.map(p => '<button type="button" class="choice search-hit" data-act="jump-search-post" data-sid="' + p.space_id + '" data-cid="' + p.channel + '" data-id="' + p.id + '">' +
              '<div><b>' + esc(p.title || p.snippet) + '</b><small>' + esc(p.space_name) + ' #' + esc(p.channel_name) + ' · ' + esc(p.author) + '</small></div></button>').join('') + '</div>'
        : '';
    const msgSec = remote.messages?.length
        ? '<div class="search-sec"><small class="search-h">' + t('聊天') + '</small>' +
          remote.messages.map(m => '<button type="button" class="choice search-hit" data-act="find-target" data-route="chat/' + m.room + '">' +
              '<div><b>' + esc(m.snippet) + '</b><small>' + esc(m.room_name || '') + ' · ' + esc(m.author) + '</small></div></button>').join('') + '</div>'
        : '';
    const fileSec = remote.files?.length
        ? '<div class="search-sec"><small class="search-h">' + t('文件') + '</small>' +
          remote.files.map(f => '<button type="button" class="choice search-hit" data-act="find-target" data-route="space/' + f.space + '/' + f.channel + '/' + (f.kind === 'photo' ? 'photos' : 'files') + '">' +
              '<div><b>' + esc(f.name) + '</b><small>' + esc(f.space_name) + ' #' + esc(f.channel_name) + ' · ' + formatBytes(f.size) + '</small></div></button>').join('') + '</div>'
        : '';
    const peopleSec = remote.people?.length
        ? '<div class="search-sec"><small class="search-h">' + t('通讯录') + '</small>' +
          remote.people.map(u => '<button type="button" class="choice search-hit" data-act="find-target" data-route="people">' +
              '<div><b>' + esc(u.name) + '</b> <small>@' + esc(u.handle) + '</small></div></button>').join('') + '</div>'
        : '';
    const taskSec = remote.tasks?.length
        ? '<div class="search-sec"><small class="search-h">' + t('任务') + '</small>' +
          remote.tasks.map(tk => '<button type="button" class="choice search-hit" data-act="find-target" data-route="space/' + tk.space + '/' + tk.channel + '/tasks">' +
              '<div><b>' + esc(tk.title) + '</b><small>' + esc(tk.space_name) + ' #' + esc(tk.channel_name) + '</small></div></button>').join('') + '</div>'
        : '';
    return (jumpSec + postSec + msgSec + fileSec + taskSec + peopleSec) || '<p class="hint">' + t('没有匹配项') + '</p>';
}
