"""Yangteams · 社区与聊天（含频道/社区文件与照片时间轴、3D 表情回应）"""
import hashlib
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import struct
import time
from functools import wraps
from pathlib import Path
from urllib.parse import quote, urlsplit

from flask import Flask, abort, g, jsonify, redirect, request, send_from_directory
from werkzeug.exceptions import HTTPException
from werkzeug.security import check_password_hash, generate_password_hash
from storage import ROOT, connect, initialize, upload_dir
from features import bp as features_bp, build_link_card, notify_mentions, polls_for_posts, push_notification, recent_replies_for_posts

app = Flask(__name__, static_folder=str(ROOT / "static"))
app.config["MAX_CONTENT_LENGTH"] = 32 * 1024 * 1024
app.register_blueprint(features_bp)
initialize()

PHOTO_EXTS = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif"}
FILE_EXTS = {
    ".pdf", ".txt", ".md", ".csv", ".json", ".doc", ".docx", ".xls", ".xlsx",
    ".ppt", ".pptx", ".zip", ".7z", ".rar", ".py", ".r", ".ipynb", ".tex", ".bib", ".mp3", ".mp4", ".wav"
}

def inspect_image(data: bytes):
    """Verify real image magic bytes and extract (mime, width, height) safely."""
    if len(data) >= 24 and data.startswith(b"\x89PNG\r\n\x1a\n") and data[12:16] == b"IHDR":
        w, h = struct.unpack("!II", data[16:24])
        return "image/png", w, h
    if len(data) >= 10 and data[:6] in (b"GIF87a", b"GIF89a"):
        w, h = struct.unpack("<HH", data[6:10])
        return "image/gif", w, h
    if len(data) >= 30 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        chunk = data[12:16]
        if chunk == b"VP8X" and len(data) >= 30:
            w = 1 + int.from_bytes(data[24:27], "little")
            h = 1 + int.from_bytes(data[27:30], "little")
            return "image/webp", w, h
        return "image/webp", 0, 0
    if len(data) >= 4 and data[:3] == b"\xff\xd8\xff":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                h, w = struct.unpack("!HH", data[i + 5:i + 9])
                return "image/jpeg", w, h
            if marker in (0xD8, 0xD9):
                i += 2
            else:
                seg_len = struct.unpack("!H", data[i + 2:i + 4])[0]
                i += 2 + seg_len
        return "image/jpeg", 0, 0
    return None

@app.get("/emoji-motion/<revision>/assets/<path:asset>")
def emoji_animation(revision, asset):
    if not re.fullmatch(r"[0-9a-f]{40}", revision) or not asset.endswith(".png") or ".." in asset.split("/"):
        abort(404)
    res = redirect(f"https://media.githubusercontent.com/media/microsoft/fluentui-emoji-animated/{revision}/assets/{quote(asset)}")
    res.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return res

def rows(sql, params=()):
    return [dict(r) for r in g.db.execute(sql, params)]

def one(sql, params=()):
    return g.db.execute(sql, params).fetchone()

def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()

@app.before_request
def prepare():
    if not request.path.startswith("/api/"):
        return
    if request.method == "POST":
        origin = request.headers.get("Origin")
        if origin and urlsplit(origin).netloc != request.host:
            abort(403, "请从 Yangteams 页面提交。")
        if request.path.endswith(("/upload", "/api/account/avatar", "/api/import/teams/preview", "/api/import/teams/execute")):
            if not (request.content_type or "").lower().startswith("multipart/form-data"):
                abort(400, "请选择要上传的文件。")
        else:
            if not request.is_json:
                abort(403, "请从 Yangteams 页面提交。")
            if (request.content_length or 0) > 65536:
                abort(413, "提交格式无效。")
            if not isinstance(request.get_json(silent=True), dict):
                abort(400, "提交格式无效。")
    g.db = connect()
    token = request.cookies.get("island_session", "")
    now = int(time.time())
    user = one("""SELECT u.id,u.name,u.handle,u.avatar,u.presence,u.bio,u.last_seen FROM sessions s JOIN users u ON s.user=u.id
        WHERE token=? AND expires>?""", (digest(token), now)) if token else None
    g.user = dict(user) if user else None
    g.uid = user["id"] if user else 0
    if user and now - (user["last_seen"] or 0) > 60:
        g.db.execute("UPDATE users SET last_seen=? WHERE id=?", (now, g.uid))
        g.db.commit()

@app.after_request
def finish(response):
    if db := getattr(g, "db", None):
        if response.status_code < 400:
            db.commit()
        else:
            db.rollback()
        if not request.path.startswith("/api/files/"):
            response.headers["Cache-Control"] = "no-store"
    elif (request.path.startswith(("/static/emoji/", "/static/covers/")) or ".imm." in request.path) and response.status_code == 200:
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "same-origin"
    response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob: https://media.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    return response

@app.teardown_request
def close(_error):
    if db := g.pop("db", None):
        db.close()

@app.errorhandler(HTTPException)
def http_error(error):
    return jsonify(error=error.description), error.code

def signed(fn):
    @wraps(fn)
    def wrapped(*args, **kwargs):
        if not g.uid:
            abort(401, "请先登录。")
        return fn(*args, **kwargs)
    return wrapped

def field(key, limit, optional=False):
    value = request.json.get(key, "")
    if not isinstance(value, str):
        abort(400, "请输入有效文字。")
    value = value.strip()
    if len(value) > limit or (not optional and not value):
        abort(400, f"请输入 1 至 {limit} 个字符。")
    return value

def view_space(sid, write=False):
    space = one("""SELECT s.*, EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) AS joined
        FROM spaces s WHERE s.id=?""", (g.uid, sid))
    if not space or not (space["public"] or space["joined"]):
        abort(404, "找不到这个社区。")
    if write and not space["joined"]:
        abort(403, "请先加入社区。")
    return space

def view_channel(cid, write=False):
    channel = one("""SELECT c.*, s.public, EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) AS joined
        FROM channels c JOIN spaces s ON s.id=c.space WHERE c.id=?""", (g.uid, cid))
    if not channel:
        abort(404, "频道不存在。")
    if not (channel["public"] or channel["joined"]):
        abort(404, "找不到这个社区。")
    if write and not channel["joined"]:
        abort(403, "请先加入社区。")
    return channel

def view_post(pid, write=False):
    post = one("""SELECT p.channel, s.public, EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) AS joined
        FROM posts p JOIN channels c ON c.id=p.channel JOIN spaces s ON s.id=c.space WHERE p.id=?""", (g.uid, pid))
    if not post:
        abort(404, "帖子不存在。")
    if not (post["public"] or post["joined"]):
        abort(404, "找不到这个社区。")
    if write and not post["joined"]:
        abort(403, "请先加入社区。")
    return post

def safe_int(key):
    val = request.args.get(key, default=0, type=int)
    return val if 0 < val <= 2147483647 else 0

def page_cursor():
    return safe_int("before")

def format_attachment(a):
    ext_url = a["external_url"] if "external_url" in a.keys() and a["external_url"] else ""
    return {
        "id": a["id"],
        "space": a["space"],
        "channel": a["channel"],
        "channel_name": a["channel_name"] if "channel_name" in a.keys() else "",
        "post": a["post"],
        "post_title": a["post_title"] if "post_title" in a.keys() else "",
        "user": a["user"],
        "user_name": a["user_name"] if "user_name" in a.keys() else "",
        "kind": a["kind"],
        "name": a["name"],
        "mime": a["mime"],
        "size": a["size"],
        "width": a["width"],
        "height": a["height"],
        "created": a["created"],
        "external": bool(ext_url),
        "url": ext_url or f"/api/files/{a['id']}/raw"
    }

def reactions_for_posts(pids):
    if not pids:
        return {}
    marks = ",".join("?" * len(pids))
    raw = rows(f"""SELECT r.post, r.emoji, r.user, r.created, u.name
        FROM reactions r JOIN users u ON u.id=r.user
        WHERE r.post IN ({marks})
        ORDER BY r.created ASC, r.rowid ASC""", tuple(pids))
    out = {}
    by_key = {}
    for r in raw:
        key = (r["post"], r["emoji"])
        slot = by_key.get(key)
        if not slot:
            slot = {"emoji": r["emoji"], "count": 0, "me": False, "users": []}
            by_key[key] = slot
            out.setdefault(r["post"], []).append(slot)
        slot["count"] += 1
        if r["user"] == g.uid:
            slot["me"] = True
        if r["name"] not in slot["users"]:
            slot["users"].append(r["name"])
    return out

def attachments_for_posts(pids):
    if not pids:
        return {}
    marks = ",".join("?" * len(pids))
    found = rows(f"""SELECT a.*, u.name AS user_name, c.name AS channel_name
        FROM attachments a JOIN users u ON u.id=a.user JOIN channels c ON c.id=a.channel
        WHERE a.post IN ({marks}) AND a.reply IS NULL ORDER BY a.id""", tuple(pids))
    out = {}
    for a in found:
        out.setdefault(a["post"], []).append(format_attachment(a))
    return out

def enrich_posts(items):
    if not items:
        return items
    pids = [p["id"] for p in items]
    att_map = attachments_for_posts(pids)
    rx_map = reactions_for_posts(pids)
    poll_map = polls_for_posts(pids)
    rep_map = recent_replies_for_posts(pids)
    for p in items:
        p["attachments"] = att_map.get(p["id"], [])
        p["reactions"] = rx_map.get(p["id"], [])
        p["poll"] = poll_map.get(p["id"])
        p["recent_replies"] = rep_map.get(p["id"], [])
        raw_card = p.get("link_card") or ""
        if raw_card:
            try:
                p["link_card"] = json.loads(raw_card) if isinstance(raw_card, str) else raw_card
            except Exception:
                p["link_card"] = None
        else:
            p["link_card"] = build_link_card(p.get("body") or "")
    return items

def enrich_messages(items):
    if not items:
        return items
    att_ids = [m["attachment"] for m in items if m.get("attachment")]
    att_by_id = {}
    if att_ids:
        marks = ",".join("?" * len(att_ids))
        for a in rows(f"SELECT a.*, u.name AS user_name FROM attachments a JOIN users u ON u.id=a.user WHERE a.id IN ({marks})", tuple(att_ids)):
            att_by_id[a["id"]] = format_attachment(a)
    reply_ids = [m["reply_to"] for m in items if m.get("reply_to")]
    rep_by_id = {}
    if reply_ids:
        marks = ",".join("?" * len(reply_ids))
        for r in rows(f"SELECT m.id, SUBSTR(m.body,1,80) AS body, u.name FROM messages m JOIN users u ON u.id=m.user WHERE m.id IN ({marks})", tuple(reply_ids)):
            rep_by_id[r["id"]] = r
    for m in items:
        m["attachment_item"] = att_by_id.get(m.get("attachment"))
        m["quote"] = rep_by_id.get(m.get("reply_to"))
    return items

def home_data():
    spaces = rows("""SELECT s.id,s.name,s.icon,s.public,s.owner,
        EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) AS joined,
        CASE WHEN s.owner=? AND ?>0 THEN 'owner' ELSE COALESCE((SELECT role FROM members WHERE space=s.id AND user=?), '') END AS role
        FROM spaces s
        WHERE (s.public=1 AND NOT EXISTS(SELECT 1 FROM hidden_spaces hs WHERE hs.user=? AND hs.space=s.id))
           OR EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?)
        ORDER BY CASE
            WHEN EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) AND s.public=0 THEN 0
            WHEN EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) THEN 1
            ELSE 2 END, s.id""", (g.uid, g.uid, g.uid, g.uid, g.uid, g.uid, g.uid, g.uid))
    rooms = rows("""SELECT r.id, p.pinned,
        CASE WHEN r.pair IS NULL THEN r.name ELSE (SELECT u.name FROM participants p2
        JOIN users u ON u.id=p2.user WHERE p2.room=r.id AND p2.user<>?) END AS name,
        (SELECT MAX(id) FROM messages WHERE room=r.id) AS latest
        FROM rooms r JOIN participants p ON p.room=r.id WHERE p.user=?
        ORDER BY p.pinned DESC, latest DESC, r.id DESC""", (g.uid, g.uid)) if g.uid else []
    unread = one("SELECT count(*) FROM notifications WHERE user=? AND read=0", (g.uid,))[0] if g.uid else 0
    portal_sp = one("""SELECT id, name, description, icon FROM spaces
        WHERE public=0 ORDER BY CASE WHEN LOWER(name) LIKE '%meso%' THEN 0 ELSE 1 END, id ASC LIMIT 1""")
    invite_portal = (
        {"title": portal_sp["name"], "description": portal_sp["description"], "icon": portal_sp["icon"]}
        if portal_sp else None
    )
    return {"user": g.user, "spaces": spaces, "rooms": rooms, "unread_notifications": unread, "invite_portal": invite_portal}

def space_data(sid):
    s = dict(view_space(sid))
    my_role = "owner" if s["owner"] == g.uid else (one("SELECT role FROM members WHERE space=? AND user=?", (sid, g.uid)) or {"role": ""})["role"]
    s["role"] = my_role
    if s["owner"] != g.uid:
        s.pop("invite", None)
    channels = rows("SELECT id,name,icon,cover FROM channels WHERE space=? ORDER BY id", (sid,))
    members = rows("""SELECT u.id,u.name,u.handle,u.avatar,u.presence,u.bio,
        CASE WHEN u.id=? THEN 'owner' ELSE m.role END AS role,
        (u.password IS NOT NULL) AS contact FROM users u
        JOIN members m ON m.user=u.id WHERE m.space=? ORDER BY CASE WHEN u.id=? THEN 0 WHEN m.role='admin' THEN 1 ELSE 2 END, u.id""",
        (s["owner"], sid, s["owner"]))
    counts = {r["kind"]: r["c"] for r in rows("SELECT kind, count(*) AS c FROM attachments WHERE space=? GROUP BY kind", (sid,))}
    upcoming_events = one("SELECT count(*) FROM events WHERE space=? AND end_ts>=?", (sid, int(time.time())))[0]
    return {"space": s, "channels": channels, "members": members, "upcoming_events": upcoming_events,
            "media_counts": {"file": counts.get("file", 0), "photo": counts.get("photo", 0)}}

def posts_data(cid, cursor=0):
    order_clause = "p.pinned DESC, p.id DESC" if cursor == 0 else "p.id DESC"
    posts = rows(f"""SELECT p.*,u.name,u.avatar,u.presence,(SELECT count(*) FROM replies WHERE post=p.id) AS replies,
       (SELECT count(*) FROM likes WHERE post=p.id) AS likes,EXISTS(SELECT 1 FROM likes WHERE post=p.id AND user=?) AS liked
       FROM posts p JOIN users u ON u.id=p.user WHERE channel=? AND (?=0 OR p.id<?) ORDER BY {order_clause} LIMIT 31""",
       (g.uid, cid, cursor, cursor))
    return {"items": enrich_posts(posts[:30]), "more": len(posts) > 30}

def chat_data(rid, cursor=0):
    batch = rows("""SELECT m.*,u.name,u.avatar,u.presence FROM messages m JOIN users u ON u.id=m.user WHERE room=?
        AND (?=0 OR m.id<?) ORDER BY m.id DESC LIMIT 51""", (rid, cursor, cursor))
    people = rows("""SELECT u.id,u.name,u.handle,u.avatar,u.presence,u.bio FROM participants p JOIN users u ON u.id=p.user WHERE room=? ORDER BY u.id""", (rid,))
    return {"items": enrich_messages(list(reversed(batch[:50]))), "more": len(batch) > 50, "members": people}

@app.get("/")
def home():
    return send_from_directory(app.static_folder, "index.html")

@app.post("/api/auth/<mode>")
def authenticate(mode):
    if mode == "logout":
        g.db.execute("DELETE FROM sessions WHERE token=?", (digest(request.cookies.get("island_session", "")),))
        response = jsonify(ok=True)
        response.delete_cookie("island_session", path="/")
        return response
    if mode not in ("login", "register", "join-register"):
        abort(404)
    joined_sid = 0
    invite_code = field("code", 80, True)
    target_space = None
    if mode == "join-register":
        if not invite_code:
            abort(400, "请输入社区邀请码。")
        target_space = one("SELECT id FROM spaces WHERE invite=?", (invite_code,))
        if not target_space:
            abort(404, "邀请码无效，请向社区管理员确认。")
    elif invite_code:
        target_space = one("SELECT id FROM spaces WHERE invite=?", (invite_code,))
        if not target_space:
            abort(404, "邀请码无效，请向社区管理员确认。")

    handle = field("handle", 32).lower()
    pwd = request.json.get("password")
    if not re.fullmatch(r"[a-z0-9_]{3,32}", handle) or not isinstance(pwd, str) or not 8 <= len(pwd) <= 128:
        abort(400, "账号需为 3–32 位字母、数字或下划线，密码需为 8–128 位。")

    if mode in ("register", "join-register"):
        name = field("name", 40)
        existing_u = one("SELECT * FROM users WHERE handle=?", (handle,)) if mode == "join-register" else None
        if existing_u and existing_u["password"] and check_password_hash(existing_u["password"], pwd):
            uid = existing_u["id"]
        else:
            try:
                uid = g.db.execute("INSERT INTO users(handle,name,password) VALUES(?,?,?)",
                                   (handle, name, generate_password_hash(pwd))).lastrowid
            except sqlite3.IntegrityError:
                abort(409, "这个账号已被使用，如已有账号请切换至「已有账号登录」。")
    else:
        user = one("SELECT * FROM users WHERE handle=?", (handle,))
        if not user or not user["password"] or not check_password_hash(user["password"], pwd):
            abort(401, "账号或密码不正确。")
        uid = user["id"]

    if target_space:
        joined_sid = target_space["id"]
        g.db.execute("DELETE FROM hidden_spaces WHERE user=? AND space=?", (uid, joined_sid))
        g.db.execute("INSERT OR IGNORE INTO members(space,user,role) VALUES(?,?,'member')", (joined_sid, uid))
        if joined_sid != 1 and not one("SELECT 1 FROM members WHERE space=1 AND user=?", (uid,)):
            g.db.execute("INSERT OR IGNORE INTO hidden_spaces(user,space) VALUES(?,1)", (uid,))

    token = secrets.token_urlsafe(32)
    ttl = 60 * 60 * 24 * 30
    g.db.execute("DELETE FROM sessions WHERE expires<=? OR token=?", (time.time(), digest(request.cookies.get("island_session", ""))))
    g.db.execute("INSERT INTO sessions VALUES(?,?,?)", (digest(token), uid, int(time.time()) + ttl))
    response = jsonify(ok=True, sid=joined_sid)
    response.set_cookie("island_session", token, max_age=ttl, httponly=True, samesite="Lax", secure=os.getenv("COOKIE_SECURE") == "1")
    return response

@app.get("/api/home")
def overview():
    return jsonify(home_data())

@app.get("/api/bootstrap")
def bootstrap():
    mode = "chat" if request.args.get("mode") == "chat" else "space"
    home = home_data()
    if mode == "chat":
        req_rid = safe_int("rid")
        valid_rids = {r["id"] for r in home["rooms"]}
        rid = req_rid if req_rid in valid_rids else (home["rooms"][0]["id"] if home["rooms"] else 0)
        chat = chat_data(rid) if (rid and g.uid) else {"items": [], "more": False, "members": []}
        return jsonify(mode="chat", home=home, rid=rid, chat=chat)
    req_sid = safe_int("sid")
    req_cid = safe_int("cid")
    valid_sids = {s["id"] for s in home["spaces"]}
    sid = req_sid if req_sid in valid_sids else (home["spaces"][0]["id"] if home["spaces"] else 0)
    if not sid:
        return jsonify(mode="space", home=home, sid=0, cid=0, detail=None, posts={"items": [], "more": False})
    detail = space_data(sid)
    valid_cids = {c["id"] for c in detail["channels"]}
    cid = req_cid if req_cid in valid_cids else (detail["channels"][0]["id"] if detail["channels"] else 0)
    posts = posts_data(cid) if cid else {"items": [], "more": False}
    return jsonify(mode="space", home=home, sid=sid, cid=cid, detail=detail, posts=posts)

@app.get("/api/sync")
def sync():
    mode = "chat" if request.args.get("mode") == "chat" else "space"
    after = safe_int("after")
    home = home_data()
    if mode == "chat":
        rid = safe_int("rid")
        if not g.uid or not rid or not one("SELECT 1 FROM participants WHERE room=? AND user=?", (rid, g.uid)):
            return jsonify(mode="chat", home=home, rid=0, added=[], reset=False, more=False)
        if after > 0:
            added = rows("""SELECT m.*,u.name,u.avatar,u.presence FROM messages m JOIN users u ON u.id=m.user
                WHERE room=? AND m.id>? ORDER BY m.id ASC LIMIT 51""", (rid, after))
            if len(added) <= 50:
                return jsonify(mode="chat", home=home, rid=rid, added=enrich_messages(added), reset=False, more=False)
        latest = rows("""SELECT m.*,u.name,u.avatar,u.presence FROM messages m JOIN users u ON u.id=m.user
            WHERE room=? ORDER BY m.id DESC LIMIT 51""", (rid,))
        return jsonify(mode="chat", home=home, rid=rid, added=enrich_messages(list(reversed(latest[:50]))), reset=True, more=len(latest) > 50)
    cid = safe_int("cid")
    chan = one("""SELECT c.space, s.public, EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) AS joined
        FROM channels c JOIN spaces s ON s.id=c.space WHERE c.id=?""", (g.uid, cid)) if cid else None
    if not chan or not (chan["public"] or chan["joined"]):
        return jsonify(mode="space", home=home, cid=0, added=[], reset=False, stats=[])
    added = rows("""SELECT p.*,u.name,(SELECT count(*) FROM replies WHERE post=p.id) AS replies,
        (SELECT count(*) FROM likes WHERE post=p.id) AS likes,EXISTS(SELECT 1 FROM likes WHERE post=p.id AND user=?) AS liked
        FROM posts p JOIN users u ON u.id=p.user WHERE channel=? AND p.id>? ORDER BY p.id DESC LIMIT 31""",
        (g.uid, cid, after))
    if len(added) > 30:
        fresh = posts_data(cid)
        return jsonify(mode="space", home=home, cid=cid, added=fresh["items"], reset=True, more=fresh["more"], stats=[])
    enrich_posts(added)
    stats = rows("""SELECT p.id,(SELECT count(*) FROM replies WHERE post=p.id) AS replies,
        (SELECT count(*) FROM likes WHERE post=p.id) AS likes,EXISTS(SELECT 1 FROM likes WHERE post=p.id AND user=?) AS liked
        FROM posts p WHERE channel=? ORDER BY p.id DESC LIMIT 30""", (g.uid, cid))
    rx_map = reactions_for_posts([s["id"] for s in stats])
    for st in stats:
        st["reactions"] = rx_map.get(st["id"], [])
    return jsonify(mode="space", home=home, cid=cid, added=added, reset=False, stats=stats)

@app.post("/api/spaces")
@signed
def create_space():
    name = field("name", 45)
    desc = field("description", 240, True)
    icon_val = field("icon", 120, True)
    first_chan = field("first_channel", 40, True)
    pub = 1 if request.json.get("public") else 0
    sid = g.db.execute(
        "INSERT INTO spaces(name,description,owner,invite,public,icon) VALUES(?,?,?,?,?,?)",
        (name, desc, g.uid, secrets.token_urlsafe(12), pub, icon_val)
    ).lastrowid
    g.db.execute("INSERT INTO members(space,user,role) VALUES(?,?,'owner')", (sid, g.uid))
    default_channel = first_chan or ("General" if request.accept_languages.best_match(["zh-CN", "en"]) == "en" else "综合讨论")
    g.db.execute("INSERT INTO channels(space,name) VALUES(?,?)", (sid, default_channel))
    return jsonify(id=sid)

@app.post("/api/join")
@signed
def join():
    target_sid = request.json.get("space_id")
    if isinstance(target_sid, int) and target_sid > 0:
        space = one("SELECT id, public FROM spaces WHERE id=? AND public=1", (target_sid,))
        if not space:
            abort(404, "找不到该公开社区。")
    else:
        code = field("code", 80)
        space = one("SELECT id, public FROM spaces WHERE (public=1 AND ?='public') OR invite=?", (code, code))
        if not space:
            abort(404, "邀请码无效，请向社区创建者确认。")
    g.db.execute("DELETE FROM hidden_spaces WHERE user=? AND space=?", (g.uid, space["id"]))
    g.db.execute("INSERT OR IGNORE INTO members(space,user,role) VALUES(?,?,'member')", (space["id"], g.uid))
    if not space["public"] and space["id"] != 1 and not one("SELECT 1 FROM members WHERE space=1 AND user=?", (g.uid,)):
        g.db.execute("INSERT OR IGNORE INTO hidden_spaces(user,space) VALUES(?,1)", (g.uid,))
    return jsonify(id=space["id"])

@app.get("/api/spaces/<int:sid>")
def space_detail(sid):
    return jsonify(space_data(sid))

@app.post("/api/spaces/<int:sid>/channels")
@signed
def create_channel(sid):
    sp = view_space(sid, True)
    role_row = one("SELECT role FROM members WHERE space=? AND user=?", (sid, g.uid))
    if sp["owner"] != g.uid and (not role_row or role_row["role"] != "admin"):
        abort(403, "只有社区创建者或管理员可以添加频道。")
    name = field("name", 40)
    icon_val = field("icon", 120, True)
    try:
        cid = g.db.execute("INSERT INTO channels(space,name,icon) VALUES(?,?,?)", (sid, name, icon_val)).lastrowid
    except sqlite3.IntegrityError:
        abort(409, "频道名称已存在。")
    return jsonify(id=cid, item={"id": cid, "name": name, "icon": icon_val})

@app.post("/api/channels/<int:cid>/upload")
@signed
def upload_media(cid):
    chan = view_channel(cid, True)
    incoming = [f for f in request.files.getlist("files") if f and f.filename]
    if not incoming or len(incoming) > 10:
        abort(400, "单次请选择 1–10 个文件。")
    folder = upload_dir()
    now = int(time.time())
    created_items = []
    for storage_file in incoming:
        clean_name = re.sub(r"[\x00-\x1f/\\]+", "_", Path(storage_file.filename).name).strip() or "unnamed"
        if len(clean_name) > 120:
            stem, ext = os.path.splitext(clean_name)
            clean_name = stem[:120 - len(ext)] + ext
        ext = os.path.splitext(clean_name)[1].lower()
        data = storage_file.read(20 * 1024 * 1024 + 1)
        if not data or len(data) > 20 * 1024 * 1024:
            abort(413, "单个文件大小需在 20 MB 以内。")
        if ext in PHOTO_EXTS:
            info = inspect_image(data)
            if not info:
                abort(400, "图片文件已损坏或格式无效。")
            mime, width, height = info
            kind = "photo"
        elif ext in FILE_EXTS:
            mime = mimetypes.guess_type(clean_name)[0] or "application/octet-stream"
            width = height = 0
            kind = "file"
        else:
            abort(400, "不支持此文件格式。")
        storage_key = hashlib.sha256(data).hexdigest()[:32] + ext
        target = folder / storage_key
        if not target.exists():
            target.write_bytes(data)
        aid = g.db.execute(
            """INSERT INTO attachments(space,channel,post,user,kind,name,mime,size,storage_key,width,height,created)
               VALUES(?,?,NULL,?,?,?,?,?,?,?,?,?)""",
            (chan["space"], cid, g.uid, kind, clean_name, mime, len(data), storage_key, width, height, now)
        ).lastrowid
        created_items.append(format_attachment({
            "id": aid, "space": chan["space"], "channel": cid, "channel_name": chan["name"],
            "post": None, "post_title": "", "user": g.uid, "user_name": g.user["name"],
            "kind": kind, "name": clean_name, "mime": mime, "size": len(data),
            "width": width, "height": height, "created": now
        }))
    return jsonify(items=created_items)

@app.get("/api/files/<int:fid>/raw")
def serve_file(fid):
    att = one("SELECT * FROM attachments WHERE id=?", (fid,))
    if not att:
        abort(404, "文件不存在。")
    if att["kind"] in ("avatar", "icon"):
        pass
    elif att["space"]:
        view_space(att["space"], False)
    elif att["room"]:
        if not g.uid or not one("SELECT 1 FROM participants WHERE room=? AND user=?", (att["room"], g.uid)):
            abort(404, "文件不存在。")
    else:
        abort(404, "文件不存在。")
    force_download = request.args.get("download") == "1" or att["kind"] not in ("photo", "avatar", "icon", "cover")
    res = send_from_directory(
        upload_dir(),
        att["storage_key"],
        mimetype=att["mime"] if not force_download else "application/octet-stream",
        as_attachment=force_download,
        download_name=att["name"]
    )
    res.headers["Cache-Control"] = "private, max-age=86400, immutable"
    return res

@app.get("/api/spaces/<int:sid>/media")
def space_media(sid):
    view_space(sid, False)
    kind = request.args.get("kind", "all")
    if kind not in ("file", "photo", "all"):
        kind = "all"
    cid = safe_int("cid")
    order = "ASC" if request.args.get("order") == "asc" else "DESC"
    term = (request.args.get("q") or "").strip()
    sql = f"""SELECT a.*, u.name AS user_name, c.name AS channel_name,
        COALESCE(NULLIF(p.title,''), SUBSTR(p.body,1,36), '') AS post_title
        FROM attachments a
        JOIN users u ON u.id=a.user
        JOIN channels c ON c.id=a.channel
        LEFT JOIN posts p ON p.id=a.post
        WHERE a.space=?
          AND a.kind IN ('file','photo')
          AND (?='all' OR a.kind=?)
          AND (?=0 OR a.channel=?)
          AND (?='' OR LOWER(a.name) LIKE ? OR LOWER(u.name) LIKE ?)
        ORDER BY a.created {order}, a.id {order} LIMIT 300"""
    like_term = f"%{term.lower()}%"
    found = rows(sql, (sid, kind, kind, cid, cid, term, like_term, like_term))
    return jsonify(items=[format_attachment(a) for a in found])

@app.route("/api/channels/<int:cid>/posts", methods=["GET", "POST"])
def channel_posts(cid):
    writing = request.method == "POST"
    chan = view_channel(cid, writing)
    if writing:
        kind = field("kind", 16)
        if kind not in ("post", "announcement"):
            abort(400, "发布类型无效。")
        title = field("title", 120, kind == "post")
        att_ids = request.json.get("attachment_ids") or []
        if not isinstance(att_ids, list) or len(att_ids) > 10 or not all(isinstance(x, int) and x > 0 for x in att_ids):
            abort(400, "附件列表无效。")
        body = field("body", 6000, optional=bool(att_ids))
        card = build_link_card(body)
        now = int(time.time())
        pid = g.db.execute("INSERT INTO posts(channel,user,kind,title,body,created,link_card) VALUES(?,?,?,?,?,?,?)",
                           (cid, g.uid, kind, title, body, now, json.dumps(card, ensure_ascii=False) if card else "")).lastrowid
        linked = []
        if att_ids:
            marks = ",".join("?" * len(att_ids))
            g.db.execute(f"""UPDATE attachments SET post=?, created=?
                WHERE id IN ({marks}) AND user=? AND channel=? AND post IS NULL""",
                (pid, now, *att_ids, g.uid, cid))
            linked = attachments_for_posts([pid]).get(pid, [])
        notify_mentions(body, g.uid, g.user["name"], chan["space"], cid, pid)
        if kind == "announcement":
            for m in rows("SELECT user FROM members WHERE space=? AND user<>?", (chan["space"], g.uid)):
                push_notification(m["user"], g.uid, "announcement", f"频道公告：{title}", body[:120], chan["space"], cid, pid)
        return jsonify(id=pid, item={
            "id": pid, "channel": cid, "user": g.uid, "kind": kind,
            "title": title, "body": body, "created": now, "name": g.user["name"],
            "avatar": g.user.get("avatar", ""), "presence": g.user.get("presence", "online"),
            "pinned": 0, "edited": 0, "link_card": card,
            "replies": 0, "likes": 0, "liked": 0, "attachments": linked, "reactions": [], "recent_replies": [], "poll": None
        })
    return jsonify(posts_data(cid, page_cursor()))

@app.post("/api/posts/<int:pid>/like")
@signed
def like(pid):
    view_post(pid, True)
    liked = request.json.get("liked") is True
    p_info = one("SELECT p.user, p.title, p.body, p.channel, c.space FROM posts p JOIN channels c ON c.id=p.channel WHERE p.id=?", (pid,))
    if liked:
        cur = g.db.execute("INSERT OR IGNORE INTO likes VALUES(?,?)", (pid, g.uid))
        if cur.rowcount and p_info:
            push_notification(p_info["user"], g.uid, "like", f"{g.user['name']} 喜欢了你的帖子", p_info["title"] or p_info["body"][:80], p_info["space"], p_info["channel"], pid)
    else:
        g.db.execute("DELETE FROM likes WHERE post=? AND user=?", (pid, g.uid))
    total = one("SELECT count(*) FROM likes WHERE post=?", (pid,))[0]
    return jsonify(ok=True, liked=liked, likes=total)

@app.post("/api/posts/<int:pid>/react")
@signed
def react(pid):
    view_post(pid, True)
    emoji = request.json.get("emoji", "")
    if not isinstance(emoji, str) or not re.fullmatch(r"[a-z0-9_]{1,48}", emoji):
        abort(400, "表情标识无效。")
    existing = one("SELECT 1 FROM reactions WHERE post=? AND user=? AND emoji=?", (pid, g.uid, emoji))
    if existing:
        g.db.execute("DELETE FROM reactions WHERE post=? AND user=? AND emoji=?", (pid, g.uid, emoji))
    else:
        g.db.execute("INSERT INTO reactions(post,user,emoji,created) VALUES(?,?,?,?)", (pid, g.uid, emoji, int(time.time())))
        p_info = one("SELECT p.user, p.title, p.body, p.channel, c.space FROM posts p JOIN channels c ON c.id=p.channel WHERE p.id=?", (pid,))
        if p_info:
            push_notification(p_info["user"], g.uid, "react", f"{g.user['name']} 回应了你的帖子", p_info["title"] or p_info["body"][:80], p_info["space"], p_info["channel"], pid)
    return jsonify(ok=True, reactions=reactions_for_posts([pid]).get(pid, []))

@app.route("/api/posts/<int:pid>/replies", methods=["GET", "POST"])
def replies(pid):
    view_post(pid, request.method == "POST")
    if request.method == "POST":
        body = field("body", 6000)
        now = int(time.time())
        rid = g.db.execute("INSERT INTO replies(post,user,body,created) VALUES(?,?,?,?)",
                           (pid, g.uid, body, now)).lastrowid
        p_info = one("SELECT p.user, p.title, p.channel, c.space FROM posts p JOIN channels c ON c.id=p.channel WHERE p.id=?", (pid,))
        if p_info:
            push_notification(p_info["user"], g.uid, "reply", f"{g.user['name']} 回复了你的帖子", body[:120], p_info["space"], p_info["channel"], pid)
            notify_mentions(body, g.uid, g.user["name"], p_info["space"], p_info["channel"], pid)
        total = one("SELECT count(*) FROM replies WHERE post=?", (pid,))[0]
        return jsonify(ok=True, replies=total, item={"id": rid, "post": pid, "user": g.uid, "body": body, "created": now, "name": g.user["name"], "attachments": []})
    rep_items = rows("""SELECT r.*,u.name,u.avatar,u.presence FROM replies r JOIN users u ON r.user=u.id
        WHERE post=? ORDER BY r.id""", (pid,))
    if rep_items:
        rids = [r["id"] for r in rep_items]
        rmarks = ",".join("?" * len(rids))
        ratts = rows(f"""SELECT a.*, u.name AS user_name, c.name AS channel_name
            FROM attachments a JOIN users u ON u.id=a.user JOIN channels c ON c.id=a.channel
            WHERE a.reply IN ({rmarks}) ORDER BY a.id""", tuple(rids))
        att_by_rep = {}
        for a in ratts:
            att_by_rep.setdefault(a["reply"], []).append(format_attachment(a))
        for r in rep_items:
            r["attachments"] = att_by_rep.get(r["id"], [])
    return jsonify(items=rep_items)

@app.post("/api/rooms")
@signed
def new_room():
    handles = request.json.get("handles")
    if not isinstance(handles, list) or not 1 <= len(handles) <= 30 or not all(isinstance(h, str) and len(h) <= 32 for h in handles):
        abort(400, "请选择 1–30 位聊天成员。")
    ids = {g.uid}
    for h in handles:
        user = one("SELECT id FROM users WHERE handle=? AND password IS NOT NULL", (h.strip().lower(),))
        if not user:
            abort(404, "有账号不存在或属于示例成员。")
        ids.add(user[0])
    if len(ids) < 2:
        abort(400, "请选择其他成员。")
    pair = ",".join(map(str, sorted(ids))) if len(ids) == 2 else None
    name = field("name", 60, pair is not None)
    g.db.execute("BEGIN IMMEDIATE")
    existing = one("SELECT id FROM rooms WHERE pair=?", (pair,))
    if existing:
        return jsonify(id=existing[0])
    rid = g.db.execute("INSERT INTO rooms(name,pair) VALUES(?,?)", (name, pair)).lastrowid
    g.db.executemany("INSERT INTO participants(room,user) VALUES(?,?)", [(rid, i) for i in ids])
    return jsonify(id=rid)

@app.route("/api/rooms/<int:rid>/messages", methods=["GET", "POST"])
@signed
def messages(rid):
    if not one("SELECT 1 FROM participants WHERE room=? AND user=?", (rid, g.uid)):
        abort(404,"找不到此聊天。")
    if request.method == "POST":
        body = field("body", 6000)
        reply_to = int(request.json.get("reply_to") or 0) or None
        if reply_to and not one("SELECT 1 FROM messages WHERE id=? AND room=?", (reply_to, rid)):
            reply_to = None
        now = int(time.time())
        mid = g.db.execute("INSERT INTO messages(room,user,body,created,reply_to) VALUES(?,?,?,?,?)",
                           (rid, g.uid, body, now, reply_to)).lastrowid
        notify_mentions(body, g.uid, g.user["name"], room=rid)
        created_item = enrich_messages([{"id": mid, "room": rid, "user": g.uid, "body": body, "created": now,
                                         "name": g.user["name"], "avatar": g.user.get("avatar", ""),
                                         "presence": g.user.get("presence", "online"), "reply_to": reply_to, "attachment": None}])[0]
        return jsonify(id=mid, item=created_item)
    return jsonify(chat_data(rid, page_cursor()))

if __name__ == "__main__":
    app.run(host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", "7840")), debug=False)
