"""Extended Teams modules: Community roles/moderation, Polls, Wiki, Tasks, Events/Calendar,
Activity notifications, Global search, Profile/Presence/Avatar, People directory,
Chat attachments/pins/quotes, WebRTC Meeting rooms, and Teams archive import."""
import hashlib
import json
import mimetypes
import os
import re
import secrets
import time
from pathlib import Path
from urllib.parse import urlsplit

from flask import Blueprint, Response, abort, g, jsonify, request
from werkzeug.security import check_password_hash, generate_password_hash
from storage import upload_dir
from teams_importer import (
    TEAMS_EXPORT_DOC_URL,
    TEAMS_EXPORT_PORTAL_URL,
    build_sample_teams_tar,
    execute_teams_import,
    preview_teams_archive,
)

bp = Blueprint("features", __name__)

KNOWN_DOMAINS = {
    "youtube.com": ("YouTube 视频", "视频与学术讲座分享"),
    "youtu.be": ("YouTube 视频", "视频与学术讲座分享"),
    "bilibili.com": ("Bilibili 视频", "课程录像与学术分享"),
    "arxiv.org": ("arXiv 预印本", "开放获取学术论文预印本"),
    "doi.org": ("DOI 学术文献", "数字对象唯一标识符文献链接"),
    "jstor.org": ("JSTOR 文献库", "人文与社会科学学术期刊归档"),
    "github.com": ("GitHub 仓库", "开源代码与研究复现材料"),
    "scholar.google.com": ("Google Scholar", "学术文献检索与引用追踪"),
}

def rows(sql, params=()):
    return [dict(r) for r in g.db.execute(sql, params)]

def one(sql, params=()):
    return g.db.execute(sql, params).fetchone()

def need_auth():
    if not g.uid:
        abort(401, "请先登录。")

def str_field(key, limit, optional=False, data=None):
    src = data if data is not None else (request.get_json(silent=True) or {})
    val = src.get(key, "")
    if not isinstance(val, str):
        abort(400, "请输入有效文字。")
    val = val.strip()
    if len(val) > limit or (not optional and not val):
        abort(400, f"请输入 1 至 {limit} 个字符。")
    return val

def member_role(sid, uid=None):
    u = g.uid if uid is None else uid
    r = one("SELECT m.role, s.owner, s.public, s.name FROM spaces s LEFT JOIN members m ON m.space=s.id AND m.user=? WHERE s.id=?", (u, sid))
    if not r:
        return None, None
    role = "owner" if r["owner"] == u else r["role"]
    return r, role

def require_space_access(sid, min_role=None):
    sp, role = member_role(sid)
    if not sp or not (sp["public"] or role):
        abort(404, "找不到这个社区。")
    if min_role == "member" and not role:
        abort(403, "请先加入社区。")
    if min_role == "admin" and role not in ("owner", "admin"):
        abort(403, "需要社区管理员权限。")
    if min_role == "owner" and role != "owner":
        abort(403, "只有社区创建者可执行此操作。")
    return sp, role

def require_channel_access(cid, min_role=None):
    ch = one("SELECT * FROM channels WHERE id=?", (cid,))
    if not ch:
        abort(404, "频道不存在。")
    sp, role = require_space_access(ch["space"], min_role)
    return ch, sp, role

def build_link_card(text: str):
    if not text:
        return None
    m = re.search(r"https?://[^\s<>\"'，。！？)]+", text, flags=re.I)
    if not m:
        return None
    url = m.group(0)
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        if not host or host in ("localhost", "127.0.0.1"):
            return None
        bare = host[4:] if host.startswith("www.") else host
        badge, desc = "网页链接", "点击在新标签页打开外部参考链接"
        for dom, info in KNOWN_DOMAINS.items():
            if bare == dom or bare.endswith("." + dom):
                badge, desc = info
                break
        path_hint = parts.path.strip("/")
        title = f"{badge} · {bare}" if not path_hint else f"{bare}/{path_hint[:48]}"
        return {"url": url, "domain": bare, "badge": badge, "title": title, "desc": desc}
    except Exception:
        return None

def push_notification(user_id, actor_id, kind, title, body="", space=None, channel=None, post=None, room=None):
    if not user_id or user_id == actor_id:
        return
    g.db.execute(
        """INSERT INTO notifications(user,actor,kind,space,channel,post,room,title,body,read,created)
           VALUES(?,?,?,?,?,?,?,?,?,0,?)""",
        (user_id, actor_id, kind, space, channel, post, room, title[:160], body[:240], int(time.time()))
    )

def notify_mentions(text, actor_id, actor_name, space=None, channel=None, post=None, room=None):
    handles = {h.lower() for h in re.findall(r"@([a-zA-Z0-9_]{3,32})", text or "")}
    for h in list(handles)[:10]:
        u = one("SELECT id FROM users WHERE handle=?", (h,))
        if not u or u["id"] == actor_id:
            continue
        if space and not one("SELECT 1 FROM members WHERE space=? AND user=?", (space, u["id"])):
            continue
        if room and not one("SELECT 1 FROM participants WHERE room=? AND user=?", (room, u["id"])):
            continue
        push_notification(u["id"], actor_id, "mention", f"{actor_name} 提及了你", (text or "")[:120], space, channel, post, room)

def polls_for_posts(pids):
    if not pids:
        return {}
    marks = ",".join("?" * len(pids))
    poll_rows = rows(f"SELECT * FROM polls WHERE post IN ({marks})", tuple(pids))
    if not poll_rows:
        return {}
    poll_ids = [p["id"] for p in poll_rows]
    pmarks = ",".join("?" * len(poll_ids))
    opts = rows(f"""SELECT o.*,
        (SELECT count(*) FROM poll_votes v WHERE v.option_id=o.id) AS votes,
        EXISTS(SELECT 1 FROM poll_votes v WHERE v.option_id=o.id AND v.user=?) AS me
        FROM poll_options o WHERE o.poll IN ({pmarks}) ORDER BY o.sort_order, o.id""", (g.uid, *poll_ids))
    totals = {r["poll"]: r["c"] for r in rows(f"SELECT poll, count(DISTINCT user) AS c FROM poll_votes WHERE poll IN ({pmarks}) GROUP BY poll", tuple(poll_ids))}
    opt_map = {}
    for o in opts:
        opt_map.setdefault(o["poll"], []).append({"id": o["id"], "label": o["label"], "votes": o["votes"], "me": bool(o["me"])})
    out = {}
    for p in poll_rows:
        out[p["post"]] = {
            "id": p["id"],
            "question": p["question"],
            "multi": bool(p["multi"]),
            "closed": bool(p["closed"]),
            "total_voters": totals.get(p["id"], 0),
            "options": opt_map.get(p["id"], [])
        }
    return out

def recent_replies_for_posts(pids):
    if not pids:
        return {}
    marks = ",".join("?" * len(pids))
    all_r = rows(f"""SELECT r.id, r.post, r.user, r.body, r.created, u.name
        FROM replies r JOIN users u ON u.id=r.user WHERE r.post IN ({marks}) ORDER BY r.id ASC""", tuple(pids))
    grouped = {}
    for r in all_r:
        grouped.setdefault(r["post"], []).append(r)
    return {pid: lst[-2:] for pid, lst in grouped.items()}

# --- 1. Community Settings, Roles, Channel & Post Moderation, Polls ---

@bp.get("/api/spaces/discover")
def discover_spaces():
    items = rows("""SELECT s.id, s.name, s.description, s.icon, s.public, s.owner,
        EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) AS joined,
        EXISTS(SELECT 1 FROM hidden_spaces WHERE space=s.id AND user=?) AS hidden,
        (SELECT count(*) FROM members WHERE space=s.id) AS member_count
        FROM spaces s WHERE s.public=1 ORDER BY s.id ASC""", (g.uid, g.uid))
    return jsonify(items=items)

@bp.post("/api/spaces/<int:sid>/settings")
def update_space_settings(sid):
    need_auth()
    sp, role = require_space_access(sid, "admin")
    if request.json.get("reset_invite"):
        require_space_access(sid, "owner")
        code = secrets.token_urlsafe(12)
        g.db.execute("UPDATE spaces SET invite=? WHERE id=?", (code, sid))
        return jsonify(ok=True, invite=code)
    name = str_field("name", 45)
    desc = str_field("description", 240, True)
    cur = one("SELECT icon, public, invite FROM spaces WHERE id=?", (sid,))
    icon_val = str_field("icon", 120, True) if "icon" in request.json else cur["icon"]
    pub_val = (1 if request.json.get("public") else 0) if ("public" in request.json and role == "owner") else cur["public"]
    inv = cur["invite"] or secrets.token_urlsafe(12)
    g.db.execute("UPDATE spaces SET name=?, description=?, icon=?, public=?, invite=? WHERE id=?",
                 (name, desc, icon_val, pub_val, inv, sid))
    return jsonify(ok=True, name=name, description=desc, icon=icon_val, public=pub_val)

@bp.post("/api/spaces/<int:sid>/icon/upload")
def upload_space_icon(sid):
    need_auth()
    from app import inspect_image
    require_space_access(sid, "admin")
    f = request.files.get("file") or (request.files.getlist("files") or [None])[0]
    if not f or not f.filename:
        abort(400, "请选择社区图标图片。")
    data = f.read(5 * 1024 * 1024 + 1)
    if not data or len(data) > 5 * 1024 * 1024:
        abort(413, "社区图标需在 5 MB 以内。")
    info = inspect_image(data)
    if not info:
        abort(400, "仅支持 PNG、JPG、WebP 或 GIF 图片。")
    mime, w, h = info
    ext = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}[mime]
    skey = hashlib.sha256(data).hexdigest()[:32] + ext
    target = upload_dir() / skey
    if not target.exists():
        target.write_bytes(data)
    existing = one("SELECT id FROM attachments WHERE space=? AND kind='icon' AND storage_key=?", (sid, skey))
    if existing:
        aid = existing[0]
    else:
        aid = g.db.execute(
            """INSERT INTO attachments(space,channel,post,user,kind,name,mime,size,storage_key,width,height,created)
               VALUES(?,NULL,NULL,?,'icon',?,?,?,?,?,?,?)""",
            (sid, g.uid, "space-icon" + ext, mime, len(data), skey, w, h, int(time.time()))
        ).lastrowid
    url = f"/api/files/{aid}/raw"
    g.db.execute("UPDATE spaces SET icon=? WHERE id=?", (url, sid))
    return jsonify(ok=True, icon=url)

def _next_visible_space_id():
    r = one("""SELECT s.id FROM spaces s
        WHERE (s.public=1 AND NOT EXISTS(SELECT 1 FROM hidden_spaces hs WHERE hs.user=? AND hs.space=s.id))
           OR EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?)
        ORDER BY s.id LIMIT 1""", (g.uid, g.uid))
    return r[0] if r else 0

@bp.post("/api/spaces/<int:sid>/leave")
def leave_space(sid):
    need_auth()
    sp = one("SELECT * FROM spaces WHERE id=?", (sid,))
    if not sp:
        abort(404, "找不到这个社区。")
    if sp["owner"] == g.uid:
        abort(400, "你是该社区的创建者，如需移除请使用「删除社区」。")
    joined = one("SELECT 1 FROM members WHERE space=? AND user=?", (sid, g.uid))
    if not sp["public"] and not joined:
        abort(404, "找不到这个社区。")
    g.db.execute("DELETE FROM members WHERE space=? AND user=?", (sid, g.uid))
    if sp["public"]:
        g.db.execute("INSERT OR IGNORE INTO hidden_spaces(user,space) VALUES(?,?)", (g.uid, sid))
    return jsonify(ok=True, left_sid=sid, next_sid=_next_visible_space_id())

@bp.post("/api/spaces/<int:sid>/delete")
def delete_space(sid):
    need_auth()
    require_space_access(sid, "owner")
    cids = [r["id"] for r in rows("SELECT id FROM channels WHERE space=?", (sid,))]
    if cids:
        cmarks = ",".join("?" * len(cids))
        pids = [r["id"] for r in rows(f"SELECT id FROM posts WHERE channel IN ({cmarks})", tuple(cids))]
    else:
        pids = []
    if pids:
        pmarks = ",".join("?" * len(pids))
        rids = [r["id"] for r in rows(f"SELECT id FROM replies WHERE post IN ({pmarks})", tuple(pids))]
        if rids:
            rmarks = ",".join("?" * len(rids))
            g.db.execute(f"DELETE FROM import_records WHERE target_type='reply' AND target_id IN ({rmarks})", tuple(rids))
        g.db.execute(f"DELETE FROM import_records WHERE target_type IN ('post','post_media') AND target_id IN ({pmarks})", tuple(pids))
        for pid in pids:
            _delete_post_cascade(pid)
    if cids:
        cmarks = ",".join("?" * len(cids))
        g.db.execute(f"DELETE FROM wiki_pages WHERE channel IN ({cmarks})", tuple(cids))
    ev_ids = [r["id"] for r in rows("SELECT id FROM events WHERE space=?", (sid,))]
    if ev_ids:
        emarks = ",".join("?" * len(ev_ids))
        g.db.execute(f"DELETE FROM event_rsvps WHERE event IN ({emarks})", tuple(ev_ids))
    mt_ids = [r["id"] for r in rows("SELECT id FROM meetings WHERE space=?", (sid,))]
    if mt_ids:
        mmarks = ",".join("?" * len(mt_ids))
        g.db.execute(f"DELETE FROM meeting_peers WHERE meeting IN ({mmarks})", tuple(mt_ids))
        g.db.execute(f"DELETE FROM meeting_signals WHERE meeting IN ({mmarks})", tuple(mt_ids))
        g.db.execute(f"DELETE FROM meeting_messages WHERE meeting IN ({mmarks})", tuple(mt_ids))
    g.db.execute("DELETE FROM meetings WHERE space=?", (sid,))
    g.db.execute("DELETE FROM events WHERE space=?", (sid,))
    g.db.execute("DELETE FROM tasks WHERE space=?", (sid,))
    g.db.execute("DELETE FROM notifications WHERE space=?", (sid,))
    g.db.execute("DELETE FROM attachments WHERE space=?", (sid,))
    g.db.execute("DELETE FROM channels WHERE space=?", (sid,))
    g.db.execute("DELETE FROM hidden_spaces WHERE space=?", (sid,))
    g.db.execute("DELETE FROM members WHERE space=?", (sid,))
    g.db.execute("DELETE FROM spaces WHERE id=?", (sid,))
    return jsonify(ok=True, deleted_sid=sid, next_sid=_next_visible_space_id())

@bp.post("/api/spaces/<int:sid>/members/<int:target_uid>")
def manage_space_member(sid, target_uid):
    need_auth()
    sp, my_role = require_space_access(sid, "admin")
    if target_uid == sp["owner"]:
        abort(400, "不能修改社区创建者。")
    if request.json.get("remove"):
        if my_role != "owner":
            target_r = one("SELECT role FROM members WHERE space=? AND user=?", (sid, target_uid))
            if target_r and target_r["role"] == "admin":
                abort(403, "只有创建者可以移除管理员。")
        g.db.execute("DELETE FROM members WHERE space=? AND user=?", (sid, target_uid))
        return jsonify(ok=True)
    require_space_access(sid, "owner")
    new_role = request.json.get("role")
    if new_role not in ("admin", "member"):
        abort(400, "角色无效。")
    g.db.execute("UPDATE members SET role=? WHERE space=? AND user=?", (new_role, sid, target_uid))
    return jsonify(ok=True, role=new_role)

PRESET_COVER_URLS = {
    f"/static/covers/{slug}.svg"
    for slug in ("blossom", "scholar", "aurora", "campus", "sunset", "minimal")
}

@bp.post("/api/channels/<int:cid>/cover")
def set_channel_cover(cid):
    need_auth()
    ch, sp, _ = require_channel_access(cid, "admin")
    cover = str_field("cover", 180, True)
    apply_space = bool(request.json.get("apply_space"))
    if cover and cover not in PRESET_COVER_URLS:
        m = re.fullmatch(r"/api/files/(\d+)/raw", cover)
        if not m or not one("SELECT 1 FROM attachments WHERE id=? AND space=? AND kind IN ('cover','photo')", (int(m.group(1)), ch["space"])):
            abort(400, "所选封面图片无效。")
    g.db.execute("UPDATE channels SET cover=? WHERE id=?", (cover, cid))
    space_cover = one("SELECT cover FROM spaces WHERE id=?", (ch["space"],))[0]
    if apply_space and cover:
        g.db.execute("UPDATE spaces SET cover=? WHERE id=?", (cover, ch["space"]))
        space_cover = cover
    return jsonify(ok=True, cover=cover, space_cover=space_cover)

@bp.post("/api/channels/<int:cid>/cover/upload")
def upload_channel_cover(cid):
    need_auth()
    from app import inspect_image
    ch, sp, _ = require_channel_access(cid, "admin")
    f = request.files.get("file") or (request.files.getlist("files") or [None])[0]
    if not f or not f.filename:
        abort(400, "请选择封面图片。")
    data = f.read(10 * 1024 * 1024 + 1)
    if not data or len(data) > 10 * 1024 * 1024:
        abort(413, "封面图片大小需在 10 MB 以内。")
    info = inspect_image(data)
    if not info:
        abort(400, "仅支持 PNG、JPG、WebP 或 GIF 图片。")
    mime, w, h = info
    ext = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}[mime]
    skey = hashlib.sha256(data).hexdigest()[:32] + ext
    target = upload_dir() / skey
    if not target.exists():
        target.write_bytes(data)
    now = int(time.time())
    existing = one("SELECT id FROM attachments WHERE space=? AND kind='cover' AND storage_key=?", (ch["space"], skey))
    if existing:
        aid = existing[0]
    else:
        clean_name = re.sub(r"[\x00-\x1f/\\]+", "_", Path(f.filename).name).strip()[:100] or ("cover" + ext)
        aid = g.db.execute(
            """INSERT INTO attachments(space,channel,post,user,kind,name,mime,size,storage_key,width,height,created)
               VALUES(?,?,NULL,?,'cover',?,?,?,?,?,?,?)""",
            (ch["space"], cid, g.uid, clean_name, mime, len(data), skey, w, h, now)
        ).lastrowid
    url = f"/api/files/{aid}/raw"
    apply_space = request.form.get("apply_space") == "1"
    g.db.execute("UPDATE channels SET cover=? WHERE id=?", (url, cid))
    space_cover = one("SELECT cover FROM spaces WHERE id=?", (ch["space"],))[0]
    if apply_space:
        g.db.execute("UPDATE spaces SET cover=? WHERE id=?", (url, ch["space"]))
        space_cover = url
    return jsonify(ok=True, cover=url, space_cover=space_cover)

@bp.post("/api/channels/<int:cid>/manage")
def manage_channel(cid):
    need_auth()
    ch, sp, _ = require_channel_access(cid, "admin")
    action = request.json.get("action")
    if action == "rename":
        name = str_field("name", 40)
        icon_val = str_field("icon", 120, True)
        try:
            g.db.execute("UPDATE channels SET name=?, icon=? WHERE id=?", (name, icon_val, cid))
        except Exception:
            abort(409, "频道名称已存在。")
        return jsonify(ok=True, name=name, icon=icon_val)
    if action == "delete":
        total = one("SELECT count(*) FROM channels WHERE space=?", (ch["space"],))[0]
        if total <= 1:
            abort(400, "社区至少需保留一个频道。")
        g.db.execute("UPDATE attachments SET post=NULL, channel=NULL WHERE channel=?", (cid,))
        p_ids = [r["id"] for r in rows("SELECT id FROM posts WHERE channel=?", (cid,))]
        for pid in p_ids:
            _delete_post_cascade(pid)
        g.db.execute("DELETE FROM wiki_pages WHERE channel=?", (cid,))
        g.db.execute("DELETE FROM tasks WHERE channel=?", (cid,))
        g.db.execute("DELETE FROM events WHERE channel=?", (cid,))
        g.db.execute("DELETE FROM channels WHERE id=?", (cid,))
        first_cid = one("SELECT id FROM channels WHERE space=? ORDER BY id LIMIT 1", (ch["space"],))[0]
        return jsonify(ok=True, fallback_cid=first_cid)
    abort(400, "操作无效。")

def _delete_post_cascade(pid):
    poll = one("SELECT id FROM polls WHERE post=?", (pid,))
    if poll:
        g.db.execute("DELETE FROM poll_votes WHERE poll=?", (poll["id"],))
        g.db.execute("DELETE FROM poll_options WHERE poll=?", (poll["id"],))
        g.db.execute("DELETE FROM polls WHERE id=?", (poll["id"],))
    g.db.execute("UPDATE attachments SET post=NULL WHERE post=?", (pid,))
    g.db.execute("DELETE FROM likes WHERE post=?", (pid,))
    g.db.execute("DELETE FROM reactions WHERE post=?", (pid,))
    g.db.execute("DELETE FROM replies WHERE post=?", (pid,))
    g.db.execute("DELETE FROM notifications WHERE post=?", (pid,))
    g.db.execute("DELETE FROM posts WHERE id=?", (pid,))

@bp.post("/api/posts/<int:pid>/manage")
def manage_post(pid):
    need_auth()
    p = one("SELECT * FROM posts WHERE id=?", (pid,))
    if not p:
        abort(404, "帖子不存在。")
    ch, sp, role = require_channel_access(p["channel"], "member")
    action = request.json.get("action")
    if action in ("pin", "unpin"):
        if role not in ("owner", "admin"):
            abort(403, "需要社区管理员权限。")
        pinned = 1 if action == "pin" else 0
        g.db.execute("UPDATE posts SET pinned=? WHERE id=?", (pinned, pid))
        return jsonify(ok=True, pinned=bool(pinned))
    if p["user"] != g.uid and role not in ("owner", "admin"):
        abort(403, "无权操作此帖子。")
    if action == "delete":
        _delete_post_cascade(pid)
        return jsonify(ok=True, deleted=True)
    if action == "edit":
        title = str_field("title", 120, p["kind"] == "post")
        body = str_field("body", 6000, optional=False)
        card = build_link_card(body)
        now = int(time.time())
        g.db.execute("UPDATE posts SET title=?, body=?, edited=?, link_card=? WHERE id=?",
                     (title, body, now, json.dumps(card, ensure_ascii=False) if card else "", pid))
        return jsonify(ok=True, title=title, body=body, edited=now, link_card=card)
    abort(400, "操作无效。")

@bp.post("/api/channels/<int:cid>/polls")
def create_poll_post(cid):
    need_auth()
    ch, sp, _ = require_channel_access(cid, "member")
    question = str_field("question", 140)
    body = str_field("body", 2000, True)
    options = request.json.get("options") or []
    multi = 1 if request.json.get("multi") else 0
    if not isinstance(options, list):
        abort(400, "请填写至少 2 个投票选项。")
    cleaned = [str(o).strip()[:80] for o in options if isinstance(o, str) and str(o).strip()]
    if not 2 <= len(cleaned) <= 10:
        abort(400, "投票选项需为 2 至 10 项。")
    now = int(time.time())
    pid = g.db.execute(
        "INSERT INTO posts(channel,user,kind,title,body,created) VALUES(?,?,'post',?,?,?)",
        (cid, g.uid, "📊 " + question, body, now)
    ).lastrowid
    poll_id = g.db.execute("INSERT INTO polls(post,question,multi,closed) VALUES(?,?,?,0)", (pid, question, multi)).lastrowid
    for idx, label in enumerate(cleaned):
        g.db.execute("INSERT INTO poll_options(poll,label,sort_order) VALUES(?,?,?)", (poll_id, label, idx))
    poll_obj = polls_for_posts([pid]).get(pid)
    return jsonify(id=pid, item={
        "id": pid, "channel": cid, "user": g.uid, "kind": "post",
        "title": "📊 " + question, "body": body, "created": now, "name": g.user["name"],
        "pinned": 0, "edited": 0, "link_card": None,
        "replies": 0, "likes": 0, "liked": 0, "attachments": [], "reactions": [], "recent_replies": [],
        "poll": poll_obj
    })

@bp.post("/api/polls/<int:poll_id>/vote")
def vote_poll(poll_id):
    need_auth()
    poll = one("SELECT pl.*, p.channel FROM polls pl JOIN posts p ON p.id=pl.post WHERE pl.id=?", (poll_id,))
    if not poll:
        abort(404, "投票不存在。")
    require_channel_access(poll["channel"], "member")
    if poll["closed"]:
        abort(400, "投票已截止。")
    oid = int(request.json.get("option_id") or 0)
    opt = one("SELECT id FROM poll_options WHERE id=? AND poll=?", (oid, poll_id))
    if not opt:
        abort(404, "选项不存在。")
    already = one("SELECT 1 FROM poll_votes WHERE poll=? AND option_id=? AND user=?", (poll_id, oid, g.uid))
    if already:
        g.db.execute("DELETE FROM poll_votes WHERE poll=? AND option_id=? AND user=?", (poll_id, oid, g.uid))
    else:
        if not poll["multi"]:
            g.db.execute("DELETE FROM poll_votes WHERE poll=? AND user=?", (poll_id, g.uid))
        g.db.execute("INSERT OR IGNORE INTO poll_votes(poll,option_id,user) VALUES(?,?,?)", (poll_id, oid, g.uid))
    return jsonify(ok=True, poll=polls_for_posts([poll["post"]]).get(poll["post"]))

# --- 2. Academic Extensions: Collaborative Channel Wiki & Tasks Kanban ---

@bp.route("/api/channels/<int:cid>/wiki", methods=["GET", "POST"])
def channel_wiki(cid):
    if request.method == "POST":
        need_auth()
        require_channel_access(cid, "member")
        title = str_field("title", 120)
        body = str_field("body", 20000, True)
        now = int(time.time())
        g.db.execute(
            """INSERT INTO wiki_pages(channel,title,body,updated_by,updated) VALUES(?,?,?,?,?)
               ON CONFLICT(channel) DO UPDATE SET title=excluded.title, body=excluded.body,
               updated_by=excluded.updated_by, updated=excluded.updated""",
            (cid, title, body, g.uid, now)
        )
        return jsonify(ok=True, page={"channel": cid, "title": title, "body": body, "updated": now, "editor_name": g.user["name"]})
    ch, _, _ = require_channel_access(cid, None)
    page = one("""SELECT w.*, u.name AS editor_name FROM wiki_pages w
        LEFT JOIN users u ON u.id=w.updated_by WHERE w.channel=?""", (cid,))
    if not page:
        return jsonify(page={"channel": cid, "title": ch["name"] + " · 共享笔记", "body": "", "updated": 0, "editor_name": ""})
    return jsonify(page=dict(page))

@bp.route("/api/channels/<int:cid>/tasks", methods=["GET", "POST"])
def channel_tasks(cid):
    if request.method == "POST":
        need_auth()
        ch, _, _ = require_channel_access(cid, "member")
        title = str_field("title", 160)
        assignee = int(request.json.get("assignee") or 0) or None
        due_ts = max(0, int(request.json.get("due_ts") or 0))
        now = int(time.time())
        tid = g.db.execute(
            "INSERT INTO tasks(space,channel,creator,assignee,title,status,due_ts,created) VALUES(?,?,?,?,?,'todo',?,?)",
            (ch["space"], cid, g.uid, assignee, title, due_ts, now)
        ).lastrowid
        if assignee and assignee != g.uid:
            push_notification(assignee, g.uid, "task", f"{g.user['name']} 指派给你一项任务", title, ch["space"], cid)
        created = one("""SELECT t.*, u.name AS assignee_name FROM tasks t
            LEFT JOIN users u ON u.id=t.assignee WHERE t.id=?""", (tid,))
        return jsonify(ok=True, item=dict(created))
    require_channel_access(cid, None)
    items = rows("""SELECT t.*, u.name AS assignee_name FROM tasks t
        LEFT JOIN users u ON u.id=t.assignee WHERE t.channel=?
        ORDER BY CASE t.status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 ELSE 2 END, t.id DESC""", (cid,))
    return jsonify(items=items)

@bp.post("/api/tasks/<int:tid>")
def update_task(tid):
    need_auth()
    t_row = one("SELECT * FROM tasks WHERE id=?", (tid,))
    if not t_row:
        abort(404, "任务不存在。")
    _, _, role = require_channel_access(t_row["channel"], "member")
    if request.json.get("delete"):
        if t_row["creator"] != g.uid and role not in ("owner", "admin"):
            abort(403, "无权删除此任务。")
        g.db.execute("DELETE FROM tasks WHERE id=?", (tid,))
        return jsonify(ok=True, deleted=True)
    status = request.json.get("status")
    if status in ("todo", "doing", "done"):
        g.db.execute("UPDATE tasks SET status=? WHERE id=?", (status, tid))
    return jsonify(ok=True, status=status)

# --- 3. Community Events & Global Calendar ---

@bp.route("/api/events", methods=["GET", "POST"])
def events_endpoint():
    if request.method == "POST":
        need_auth()
        sid = int(request.json.get("space") or 0)
        cid = int(request.json.get("channel") or 0)
        if sid:
            require_space_access(sid, "member")
            if not cid:
                cid = one("SELECT id FROM channels WHERE space=? ORDER BY id LIMIT 1", (sid,))[0]
        title = str_field("title", 120)
        location = str_field("location", 120, True)
        desc = str_field("description", 2000, True)
        start_ts = int(request.json.get("start_ts") or int(time.time()) + 3600)
        end_ts = max(start_ts + 900, int(request.json.get("end_ts") or start_ts + 3600))
        now = int(time.time())
        eid = g.db.execute(
            """INSERT INTO events(space,channel,creator,title,start_ts,end_ts,location,description,created)
               VALUES(?,?,?,?,?,?,?,?,?)""",
            (sid or None, cid or None, g.uid, title, start_ts, end_ts, location, desc, now)
        ).lastrowid
        g.db.execute("INSERT OR IGNORE INTO event_rsvps VALUES(?,?,'going')", (eid, g.uid))
        if sid:
            for m in rows("SELECT user FROM members WHERE space=? AND user<>?", (sid, g.uid)):
                push_notification(m["user"], g.uid, "event", f"新社区活动：{title}", location, sid, cid)
        return jsonify(ok=True, id=eid)

    sid = request.args.get("sid", default=0, type=int)
    if sid:
        require_space_access(sid, None)
        where = "e.space=?"
        params = (g.uid, sid)
    else:
        where = "(e.space IS NULL AND e.creator=?) OR EXISTS(SELECT 1 FROM spaces s WHERE s.id=e.space AND (s.public=1 OR EXISTS(SELECT 1 FROM members m WHERE m.space=s.id AND m.user=?)))"
        params = (g.uid, g.uid, g.uid)
    items = rows(f"""SELECT e.*, u.name AS creator_name,
        COALESCE(s.name, '个人日程') AS space_name, COALESCE(c.name, '') AS channel_name,
        (SELECT count(*) FROM event_rsvps r WHERE r.event=e.id AND r.status='going') AS going_count,
        (SELECT count(*) FROM event_rsvps r WHERE r.event=e.id AND r.status='interested') AS interested_count,
        COALESCE((SELECT r.status FROM event_rsvps r WHERE r.event=e.id AND r.user=?), '') AS my_status
        FROM events e
        JOIN users u ON u.id=e.creator
        LEFT JOIN spaces s ON s.id=e.space
        LEFT JOIN channels c ON c.id=e.channel
        WHERE {where}
        ORDER BY e.start_ts ASC, e.id DESC LIMIT 120""", params)
    return jsonify(items=items)

@bp.post("/api/events/<int:eid>/rsvp")
def rsvp_event(eid):
    need_auth()
    ev = one("SELECT * FROM events WHERE id=?", (eid,))
    if not ev:
        abort(404, "活动不存在。")
    if ev["space"]:
        require_space_access(ev["space"], "member")
    status = request.json.get("status", "none")
    if status in ("going", "interested"):
        g.db.execute("INSERT INTO event_rsvps(event,user,status) VALUES(?,?,?) ON CONFLICT(event,user) DO UPDATE SET status=excluded.status",
                     (eid, g.uid, status))
    else:
        g.db.execute("DELETE FROM event_rsvps WHERE event=? AND user=?", (eid, g.uid))
        status = ""
    going = one("SELECT count(*) FROM event_rsvps WHERE event=? AND status='going'", (eid,))[0]
    interested = one("SELECT count(*) FROM event_rsvps WHERE event=? AND status='interested'", (eid,))[0]
    return jsonify(ok=True, my_status=status, going_count=going, interested_count=interested)

# --- 4. Activity Notifications & Global Full-Text Search ---

@bp.get("/api/notifications")
def list_notifications():
    if not g.uid:
        return jsonify(items=[], unread_count=0)
    unread_only = request.args.get("unread") == "1"
    sql = """SELECT n.*, COALESCE(u.name, '系统') AS actor_name, COALESCE(s.name, '') AS space_name, COALESCE(c.name, '') AS channel_name
        FROM notifications n
        LEFT JOIN users u ON u.id=n.actor
        LEFT JOIN spaces s ON s.id=n.space
        LEFT JOIN channels c ON c.id=n.channel
        WHERE n.user=?""" + (" AND n.read=0" if unread_only else "") + " ORDER BY n.id DESC LIMIT 80"
    items = rows(sql, (g.uid,))
    unread_count = one("SELECT count(*) FROM notifications WHERE user=? AND read=0", (g.uid,))[0]
    return jsonify(items=items, unread_count=unread_count)

@bp.post("/api/notifications/read")
def read_notifications():
    need_auth()
    if request.json.get("all"):
        g.db.execute("UPDATE notifications SET read=1 WHERE user=?", (g.uid,))
    else:
        nid = int(request.json.get("id") or 0)
        g.db.execute("UPDATE notifications SET read=1 WHERE id=? AND user=?", (nid, g.uid))
    unread_count = one("SELECT count(*) FROM notifications WHERE user=? AND read=0", (g.uid,))[0]
    return jsonify(ok=True, unread_count=unread_count)

@bp.get("/api/search")
def global_search():
    q = (request.args.get("q") or "").strip()
    if not q:
        return jsonify(posts=[], messages=[], files=[], tasks=[], people=[])
    like = f"%{q.lower()}%"
    found_posts = rows("""SELECT p.id, p.channel, p.space_id, p.title, SUBSTR(p.body,1,120) AS snippet, p.created, u.name AS author, c.name AS channel_name, s.name AS space_name
        FROM (SELECT posts.*, channels.space AS space_id FROM posts JOIN channels ON channels.id=posts.channel) p
        JOIN spaces s ON s.id=p.space_id
        JOIN channels c ON c.id=p.channel
        JOIN users u ON u.id=p.user
        WHERE (s.public=1 OR EXISTS(SELECT 1 FROM members m WHERE m.space=s.id AND m.user=?))
          AND (LOWER(p.title) LIKE ? OR LOWER(p.body) LIKE ?)
        ORDER BY p.id DESC LIMIT 15""", (g.uid, like, like))
    found_msgs = rows("""SELECT m.id, m.room, SUBSTR(m.body,1,120) AS snippet, m.created, u.name AS author,
        CASE WHEN r.pair IS NULL THEN r.name ELSE (SELECT u2.name FROM participants p2 JOIN users u2 ON u2.id=p2.user WHERE p2.room=r.id AND p2.user<>?) END AS room_name
        FROM messages m
        JOIN rooms r ON r.id=m.room
        JOIN participants pt ON pt.room=r.id AND pt.user=?
        JOIN users u ON u.id=m.user
        WHERE LOWER(m.body) LIKE ?
        ORDER BY m.id DESC LIMIT 15""", (g.uid, g.uid, like)) if g.uid else []
    found_files = rows("""SELECT a.id, a.space, a.channel, a.kind, a.name, a.size, a.created, c.name AS channel_name, s.name AS space_name
        FROM attachments a
        JOIN spaces s ON s.id=a.space
        JOIN channels c ON c.id=a.channel
        WHERE (s.public=1 OR EXISTS(SELECT 1 FROM members m WHERE m.space=s.id AND m.user=?))
          AND LOWER(a.name) LIKE ?
        ORDER BY a.id DESC LIMIT 15""", (g.uid, like))
    found_people = rows("""SELECT DISTINCT u.id, u.name, u.handle, u.avatar, u.presence, u.bio, (u.password IS NOT NULL) AS contact
        FROM users u
        WHERE (LOWER(u.name) LIKE ? OR LOWER(u.handle) LIKE ?)
          AND EXISTS(SELECT 1 FROM members m JOIN spaces s ON s.id=m.space WHERE m.user=u.id AND (s.public=1 OR EXISTS(SELECT 1 FROM members m2 WHERE m2.space=s.id AND m2.user=?)))
        ORDER BY u.id LIMIT 12""", (like, like, g.uid))
    found_tasks = rows("""SELECT t.id, t.space, t.channel, t.title, t.status, c.name AS channel_name, s.name AS space_name
        FROM tasks t
        JOIN spaces s ON s.id=t.space
        JOIN channels c ON c.id=t.channel
        WHERE (s.public=1 OR EXISTS(SELECT 1 FROM members m WHERE m.space=s.id AND m.user=?))
          AND LOWER(t.title) LIKE ?
        ORDER BY t.id DESC LIMIT 10""", (g.uid, like))
    return jsonify(posts=found_posts, messages=found_msgs, files=found_files, tasks=found_tasks, people=found_people)

# --- 5. Account Profile, Avatar Upload, Presence, Password & People Directory ---

@bp.post("/api/account/profile")
def update_profile():
    need_auth()
    name = str_field("name", 40)
    presence = request.json.get("presence", "online")
    if presence not in ("online", "busy", "away", "offline"):
        presence = "online"
    bio = str_field("bio", 100, True)
    g.db.execute("UPDATE users SET name=?, presence=?, bio=?, last_seen=? WHERE id=?",
                 (name, presence, bio, int(time.time()), g.uid))
    return jsonify(ok=True, user=dict(one("SELECT id,name,handle,avatar,presence,bio FROM users WHERE id=?", (g.uid,))))

@bp.post("/api/account/avatar")
def upload_avatar():
    need_auth()
    from app import inspect_image
    f = request.files.get("file") or (request.files.getlist("files") or [None])[0]
    if not f or not f.filename:
        abort(400, "请选择头像图片。")
    data = f.read(5 * 1024 * 1024 + 1)
    if not data or len(data) > 5 * 1024 * 1024:
        abort(413, "头像图片需在 5 MB 以内。")
    info = inspect_image(data)
    if not info:
        abort(400, "仅支持 PNG、JPG、WebP 或 GIF 图片。")
    mime, w, h = info
    ext = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}[mime]
    skey = hashlib.sha256(data).hexdigest()[:32] + ext
    target = upload_dir() / skey
    if not target.exists():
        target.write_bytes(data)
    aid = g.db.execute(
        """INSERT INTO attachments(space,channel,post,user,kind,name,mime,size,storage_key,width,height,created)
           VALUES(NULL,NULL,NULL,?,'avatar',?,?,?,?,?,?,?)""",
        (g.uid, "avatar" + ext, mime, len(data), skey, w, h, int(time.time()))
    ).lastrowid
    url = f"/api/avatar/{aid}"
    g.db.execute("UPDATE users SET avatar=? WHERE id=?", (url, g.uid))
    return jsonify(ok=True, avatar=url)

@bp.get("/api/avatar/<int:aid>")
def serve_avatar(aid):
    from flask import send_from_directory
    att = one("SELECT * FROM attachments WHERE id=? AND kind='avatar'", (aid,))
    if not att:
        abort(404)
    res = send_from_directory(upload_dir(), att["storage_key"], mimetype=att["mime"])
    res.headers["Cache-Control"] = "public, max-age=604800, immutable"
    return res

@bp.post("/api/account/password")
def change_password():
    need_auth()
    old_pwd = request.json.get("current_password", "")
    new_pwd = request.json.get("new_password", "")
    if not isinstance(old_pwd, str) or not isinstance(new_pwd, str) or not 8 <= len(new_pwd) <= 128:
        abort(400, "新密码长度需为 8–128 位。")
    u = one("SELECT password FROM users WHERE id=?", (g.uid,))
    if not u or not u["password"] or not check_password_hash(u["password"], old_pwd):
        abort(401, "当前密码不正确。")
    g.db.execute("UPDATE users SET password=? WHERE id=?", (generate_password_hash(new_pwd), g.uid))
    return jsonify(ok=True)

@bp.get("/api/people")
def people_directory():
    people = rows("""SELECT u.id, u.name, u.handle, u.avatar, u.presence, u.bio, (u.password IS NOT NULL) AS contact,
        GROUP_CONCAT(s.name, ' · ') AS spaces
        FROM users u
        JOIN members m ON m.user=u.id
        JOIN spaces s ON s.id=m.space
        WHERE s.public=1 OR EXISTS(SELECT 1 FROM members m2 WHERE m2.space=s.id AND m2.user=?)
        GROUP BY u.id ORDER BY contact DESC, u.id ASC""", (g.uid,))
    return jsonify(items=people)

# --- 6. Chat Pin & Chat File/Photo Upload ---

@bp.post("/api/rooms/<int:rid>/pin")
def pin_room(rid):
    need_auth()
    pt = one("SELECT pinned FROM participants WHERE room=? AND user=?", (rid, g.uid))
    if not pt:
        abort(404, "找不到此聊天。")
    nxt = 0 if pt["pinned"] else 1
    g.db.execute("UPDATE participants SET pinned=? WHERE room=? AND user=?", (nxt, rid, g.uid))
    return jsonify(ok=True, pinned=bool(nxt))

@bp.post("/api/rooms/<int:rid>/upload")
def upload_room_media(rid):
    need_auth()
    from app import FILE_EXTS, PHOTO_EXTS, format_attachment, inspect_image
    if not one("SELECT 1 FROM participants WHERE room=? AND user=?", (rid, g.uid)):
        abort(404, "找不到此聊天。")
    incoming = [f for f in request.files.getlist("files") if f and f.filename]
    if not incoming or len(incoming) > 5:
        abort(400, "单次请选择 1–5 个文件。")
    folder = upload_dir()
    now = int(time.time())
    out = []
    for sf in incoming:
        clean_name = re.sub(r"[\x00-\x1f/\\]+", "_", Path(sf.filename).name).strip()[:120] or "file"
        ext = os.path.splitext(clean_name)[1].lower()
        data = sf.read(20 * 1024 * 1024 + 1)
        if not data or len(data) > 20 * 1024 * 1024:
            abort(413, "单个文件大小需在 20 MB 以内。")
        if ext in PHOTO_EXTS:
            info = inspect_image(data)
            if not info:
                abort(400, "图片文件已损坏或格式无效。")
            mime, w, h = info
            kind = "photo"
        elif ext in FILE_EXTS:
            mime = mimetypes.guess_type(clean_name)[0] or "application/octet-stream"
            w = h = 0
            kind = "file"
        else:
            abort(400, "不支持此文件格式。")
        skey = hashlib.sha256(data).hexdigest()[:32] + ext
        target = folder / skey
        if not target.exists():
            target.write_bytes(data)
        aid = g.db.execute(
            """INSERT INTO attachments(space,channel,post,room,user,kind,name,mime,size,storage_key,width,height,created)
               VALUES(NULL,NULL,NULL,?,?,?,?,?,?,?,?,?,?)""",
            (rid, g.uid, kind, clean_name, mime, len(data), skey, w, h, now)
        ).lastrowid
        mid = g.db.execute(
            "INSERT INTO messages(room,user,body,created,attachment) VALUES(?,?,?,?,?)",
            (rid, g.uid, clean_name, now, aid)
        ).lastrowid
        out.append({"message_id": mid, "attachment": format_attachment({
            "id": aid, "space": None, "channel": None, "post": None,
            "user": g.uid, "user_name": g.user["name"], "kind": kind, "name": clean_name,
            "mime": mime, "size": len(data), "width": w, "height": h, "created": now
        })})
    return jsonify(ok=True, items=out)

# --- 7. Meetings & WebRTC Signaling Rooms ---

@bp.route("/api/meetings", methods=["GET", "POST"])
def meetings_endpoint():
    now = int(time.time())
    g.db.execute("DELETE FROM meeting_peers WHERE heartbeat < ?", (now - 30,))
    if request.method == "POST":
        need_auth()
        title = str_field("title", 80, True) or f"{g.user['name']} 的即时会议"
        sid = int(request.json.get("space") or 0) or None
        if sid:
            require_space_access(sid, "member")
        code = "-".join(secrets.token_hex(2) for _ in range(3))
        mid = g.db.execute(
            "INSERT INTO meetings(code,title,creator,space,active,created) VALUES(?,?,?,?,1,?)",
            (code, title, g.uid, sid, now)
        ).lastrowid
        return jsonify(ok=True, meeting={"id": mid, "code": code, "title": title, "creator_name": g.user["name"], "peers": 0, "created": now})

    items = rows("""SELECT m.*, u.name AS creator_name, COALESCE(s.name, '') AS space_name,
        (SELECT count(*) FROM meeting_peers mp WHERE mp.meeting=m.id AND mp.heartbeat>=?) AS peers
        FROM meetings m
        JOIN users u ON u.id=m.creator
        LEFT JOIN spaces s ON s.id=m.space
        WHERE m.active=1 AND (m.space IS NULL OR s.public=1 OR EXISTS(SELECT 1 FROM members mb WHERE mb.space=m.space AND mb.user=?))
        ORDER BY m.id DESC LIMIT 30""", (now - 30, g.uid))
    return jsonify(items=items)

@bp.post("/api/meetings/<code>/sync")
def meeting_sync(code):
    need_auth()
    m = one("SELECT * FROM meetings WHERE code=? AND active=1", (code,))
    if not m:
        abort(404, "会议不存在或已结束。")
    if m["space"]:
        require_space_access(m["space"], "member")
    now = int(time.time())
    peer_id = str_field("peer_id", 48)
    action = request.json.get("action", "heartbeat")
    if action == "leave":
        g.db.execute("DELETE FROM meeting_peers WHERE meeting=? AND peer_id=?", (m["id"], peer_id))
        return jsonify(ok=True)
    if action == "end" and m["creator"] == g.uid:
        g.db.execute("UPDATE meetings SET active=0 WHERE id=?", (m["id"],))
        g.db.execute("DELETE FROM meeting_peers WHERE meeting=?", (m["id"],))
        return jsonify(ok=True, ended=True)

    muted = 1 if request.json.get("muted") else 0
    video = 1 if request.json.get("video") else 0
    screen = 1 if request.json.get("screen") else 0
    g.db.execute(
        """INSERT INTO meeting_peers(meeting,peer_id,user,name,muted,video,screen,heartbeat)
           VALUES(?,?,?,?,?,?,?,?)
           ON CONFLICT(meeting,peer_id) DO UPDATE SET muted=excluded.muted, video=excluded.video,
           screen=excluded.screen, heartbeat=excluded.heartbeat""",
        (m["id"], peer_id, g.uid, g.user["name"], muted, video, screen, now)
    )
    g.db.execute("DELETE FROM meeting_peers WHERE meeting=? AND heartbeat<?", (m["id"], now - 25))
    g.db.execute("DELETE FROM meeting_signals WHERE meeting=? AND created<?", (m["id"], now - 60))

    for sig in (request.json.get("signals") or [])[:20]:
        if isinstance(sig, dict) and sig.get("to") and sig.get("kind") in ("offer", "answer", "ice"):
            g.db.execute(
                "INSERT INTO meeting_signals(meeting,from_peer,to_peer,kind,payload,created) VALUES(?,?,?,?,?,?)",
                (m["id"], peer_id, str(sig["to"])[:48], sig["kind"], json.dumps(sig.get("payload"))[:24000], now)
            )
    if chat_text := (request.json.get("chat") or "").strip():
        g.db.execute("INSERT INTO meeting_messages(meeting,user,body,created) VALUES(?,?,?,?)",
                     (m["id"], g.uid, chat_text[:1000], now))

    inbox = rows("SELECT id, from_peer, kind, payload FROM meeting_signals WHERE meeting=? AND to_peer=? ORDER BY id", (m["id"], peer_id))
    if inbox:
        g.db.execute(f"DELETE FROM meeting_signals WHERE id IN ({','.join('?' * len(inbox))})", tuple(x["id"] for x in inbox))
    peers = rows("SELECT peer_id, user, name, muted, video, screen FROM meeting_peers WHERE meeting=? ORDER BY rowid", (m["id"],))
    chats = rows("""SELECT mm.id, mm.body, mm.created, u.name FROM meeting_messages mm
        JOIN users u ON u.id=mm.user WHERE mm.meeting=? ORDER BY mm.id DESC LIMIT 40""", (m["id"],))
    return jsonify(
        meeting={"id": m["id"], "code": m["code"], "title": m["title"], "creator": m["creator"]},
        peers=peers,
        signals=[{"from": x["from_peer"], "kind": x["kind"], "payload": json.loads(x["payload"])} for x in inbox],
        messages=list(reversed(chats))
    )

# --- 8. Teams Historical Data Archive Import ---

@bp.get("/api/import/teams/meta")
def teams_import_meta():
    return jsonify(
        export_portal_url=TEAMS_EXPORT_PORTAL_URL,
        export_doc_url=TEAMS_EXPORT_DOC_URL,
        sample_url="/api/import/sample-teams.tar",
    )

@bp.get("/api/import/sample-teams.tar")
def download_sample_teams_archive():
    blob = build_sample_teams_tar()
    return Response(
        blob,
        mimetype="application/x-tar",
        headers={
            "Content-Disposition": "attachment; filename=yangteams-sample-teams-export.tar",
            "Cache-Control": "no-store"
        }
    )

@bp.post("/api/import/teams/preview")
def import_teams_preview():
    need_auth()
    f = request.files.get("file")
    if not f or not f.filename:
        abort(400, "请选择 Teams 导出的 .tar、.zip 或 messages.json 文件。")
    payload = f.read(256 * 1024 * 1024 + 1)
    if not payload or len(payload) > 256 * 1024 * 1024:
        abort(413, "归档文件需在 256 MB 以内。")
    try:
        report = preview_teams_archive(g.db, f.filename, payload)
    except ValueError as exc:
        abort(400, str(exc))
    return jsonify(ok=True, report=report)

@bp.post("/api/import/teams/execute")
def import_teams_execute():
    need_auth()
    f = request.files.get("file")
    if not f or not f.filename:
        abort(400, "请选择 Teams 导出文件。")
    payload = f.read(256 * 1024 * 1024 + 1)
    if not payload or len(payload) > 256 * 1024 * 1024:
        abort(413, "归档文件需在 256 MB 以内。")
    space_name = (request.form.get("space_name") or "").strip()
    target_sid = int(request.form.get("target_sid") or 0)
    try:
        result = execute_teams_import(g.db, g.uid, g.user["name"], f.filename, payload, space_name, target_sid)
    except PermissionError as exc:
        abort(403, str(exc))
    except ValueError as exc:
        abort(400, str(exc))
    return jsonify(ok=True, result=result)
