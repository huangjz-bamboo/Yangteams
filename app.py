"""Yangteams · 社区与聊天"""
import hashlib
import os
import re
import secrets
import sqlite3
import time
from functools import wraps
from urllib.parse import quote, urlsplit

from flask import Flask, abort, g, jsonify, redirect, request, send_from_directory
from werkzeug.exceptions import HTTPException
from werkzeug.security import check_password_hash, generate_password_hash
from storage import ROOT, connect, initialize

app = Flask(__name__, static_folder=str(ROOT / "static"))
app.config["MAX_CONTENT_LENGTH"] = 64 * 1024
initialize()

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
        if not request.is_json or (origin and urlsplit(origin).netloc != request.host):
            abort(403, "请从 Yangteams 页面提交。")
        if not isinstance(request.get_json(silent=True), dict):
            abort(400, "提交格式无效。")
    g.db = connect()
    token = request.cookies.get("island_session", "")
    user = one("""SELECT u.id,u.name,u.handle FROM sessions s JOIN users u ON s.user=u.id
        WHERE token=? AND expires>?""", (digest(token), time.time())) if token else None
    g.user = dict(user) if user else None
    g.uid = user["id"] if user else 0

@app.after_request
def finish(response):
    if db := getattr(g, "db", None):
        if response.status_code < 400:
            db.commit()
        else:
            db.rollback()
        response.headers["Cache-Control"] = "no-store"
    elif (request.path.startswith("/static/emoji/") or ".imm." in request.path) and response.status_code == 200:
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "same-origin"
    response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://media.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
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
    if len(value)>limit or (not optional and not value):
        abort(400, f"请输入 1 至 {limit} 个字符。")
    return value

def view_space(sid, write=False):
    space = one("""SELECT s.*, EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) AS joined
        FROM spaces s WHERE s.id=?""", (g.uid,sid))
    if not space or not (space["public"] or space["joined"]):
        abort(404, "找不到这个社区。")
    if write and not space["joined"]:
        abort(403,"请先加入社区。")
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

def home_data():
    spaces = rows("""SELECT s.id,s.name,s.public, EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) AS joined
        FROM spaces s WHERE s.public=1 OR EXISTS(SELECT 1 FROM members WHERE space=s.id AND user=?) ORDER BY s.id""", (g.uid, g.uid))
    rooms = rows("""SELECT r.id,CASE WHEN r.pair IS NULL THEN r.name ELSE (SELECT u.name FROM participants p
        JOIN users u ON u.id=p.user WHERE p.room=r.id AND p.user<>?) END AS name,
        (SELECT MAX(id) FROM messages WHERE room=r.id) AS latest
        FROM rooms r JOIN participants p ON p.room=r.id WHERE p.user=? ORDER BY latest DESC,r.id DESC""", (g.uid, g.uid)) if g.uid else []
    return {"user": g.user, "spaces": spaces, "rooms": rooms}

def space_data(sid):
    s = dict(view_space(sid))
    if s["owner"] != g.uid:
        s.pop("invite", None)
    channels = rows("SELECT id,name FROM channels WHERE space=? ORDER BY id", (sid,))
    members = rows("""SELECT u.id,u.name,u.handle,(u.password IS NOT NULL) AS contact FROM users u
        JOIN members m ON m.user=u.id WHERE m.space=? ORDER BY u.id""", (sid,))
    return {"space": s, "channels": channels, "members": members}

def posts_data(cid, cursor=0):
    posts = rows("""SELECT p.*,u.name,(SELECT count(*) FROM replies WHERE post=p.id) AS replies,
       (SELECT count(*) FROM likes WHERE post=p.id) AS likes,EXISTS(SELECT 1 FROM likes WHERE post=p.id AND user=?) AS liked
       FROM posts p JOIN users u ON u.id=p.user WHERE channel=? AND (?=0 OR p.id<?) ORDER BY p.id DESC LIMIT 31""",
       (g.uid, cid, cursor, cursor))
    return {"items": posts[:30], "more": len(posts) > 30}

def chat_data(rid, cursor=0):
    batch = rows("""SELECT m.*,u.name FROM messages m JOIN users u ON u.id=m.user WHERE room=?
        AND (?=0 OR m.id<?) ORDER BY m.id DESC LIMIT 51""", (rid, cursor, cursor))
    people = rows("""SELECT u.name,u.handle FROM participants p JOIN users u ON u.id=p.user WHERE room=? ORDER BY u.id""", (rid,))
    return {"items": list(reversed(batch[:50])), "more": len(batch) > 50, "members": people}

@app.get("/")
def home():
    return send_from_directory(app.static_folder,"index.html")

@app.post("/api/auth/<mode>")
def authenticate(mode):
    if mode == "logout":
        g.db.execute("DELETE FROM sessions WHERE token=?", (digest(request.cookies.get("island_session","")),))
        response = jsonify(ok=True)
        response.delete_cookie("island_session",path="/")
        return response
    if mode not in ("login","register"):
        abort(404)
    handle = field("handle",32).lower()
    pwd = request.json.get("password")
    if not re.fullmatch(r"[a-z0-9_]{3,32}",handle) or not isinstance(pwd,str) or not 8<=len(pwd)<=128:
        abort(400,"账号需为 3–32 位字母、数字或下划线，密码需为 8–128 位。")
    if mode=="register":
        name = field("name",40)
        try:
            uid = g.db.execute("INSERT INTO users(handle,name,password) VALUES(?,?,?)",
                               (handle,name,generate_password_hash(pwd))).lastrowid
        except sqlite3.IntegrityError:
            abort(409,"这个账号已被使用。")
    else:
        user = one("SELECT * FROM users WHERE handle=?", (handle,))
        if not user or not user["password"] or not check_password_hash(user["password"],pwd):
            abort(401,"账号或密码不正确。")
        uid=user["id"]
    token=secrets.token_urlsafe(32)
    ttl=60*60*24*30
    g.db.execute("DELETE FROM sessions WHERE expires<=? OR token=?", (time.time(),digest(request.cookies.get("island_session",""))))
    g.db.execute("INSERT INTO sessions VALUES(?,?,?)", (digest(token),uid,int(time.time())+ttl))
    response=jsonify(ok=True)
    response.set_cookie("island_session",token,max_age=ttl,httponly=True,samesite="Lax",secure=os.getenv("COOKIE_SECURE")=="1")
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
            added = rows("""SELECT m.*,u.name FROM messages m JOIN users u ON u.id=m.user
                WHERE room=? AND m.id>? ORDER BY m.id ASC LIMIT 51""", (rid, after))
            if len(added) <= 50:
                return jsonify(mode="chat", home=home, rid=rid, added=added, reset=False, more=False)
        latest = rows("""SELECT m.*,u.name FROM messages m JOIN users u ON u.id=m.user
            WHERE room=? ORDER BY m.id DESC LIMIT 51""", (rid,))
        return jsonify(mode="chat", home=home, rid=rid, added=list(reversed(latest[:50])), reset=True, more=len(latest) > 50)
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
    stats = rows("""SELECT p.id,(SELECT count(*) FROM replies WHERE post=p.id) AS replies,
        (SELECT count(*) FROM likes WHERE post=p.id) AS likes,EXISTS(SELECT 1 FROM likes WHERE post=p.id AND user=?) AS liked
        FROM posts p WHERE channel=? ORDER BY p.id DESC LIMIT 30""", (g.uid, cid))
    return jsonify(mode="space", home=home, cid=cid, added=added, reset=False, stats=stats)

@app.post("/api/spaces")
@signed
def create_space():
    name=field("name",45)
    desc=field("description",240,True)
    sid=g.db.execute("INSERT INTO spaces(name,description,owner,invite) VALUES(?,?,?,?)",
                     (name,desc,g.uid,secrets.token_urlsafe(12))).lastrowid
    g.db.execute("INSERT INTO members VALUES(?,?)",(sid,g.uid))
    default_channel = "General" if request.accept_languages.best_match(["zh-CN", "en"]) == "en" else "综合讨论"
    g.db.execute("INSERT INTO channels(space,name) VALUES(?,?)",(sid,default_channel))
    return jsonify(id=sid)

@app.post("/api/join")
@signed
def join():
    code=field("code",80)
    space=one("SELECT id FROM spaces WHERE (public=1 AND ?='public') OR invite=?",(code,code))
    if not space:
        abort(404,"邀请码无效，请向社区创建者确认。")
    g.db.execute("INSERT OR IGNORE INTO members VALUES(?,?)",(space[0],g.uid))
    return jsonify(id=space[0])

@app.get("/api/spaces/<int:sid>")
def space_detail(sid):
    return jsonify(space_data(sid))

@app.post("/api/spaces/<int:sid>/channels")
@signed
def create_channel(sid):
    if view_space(sid,True)["owner"]!=g.uid:
        abort(403,"只有社区创建者可以添加频道。")
    name = field("name",40)
    try:
        cid=g.db.execute("INSERT INTO channels(space,name) VALUES(?,?)",(sid,name)).lastrowid
    except sqlite3.IntegrityError:
        abort(409,"频道名称已存在。")
    return jsonify(id=cid, item={"id": cid, "name": name})

@app.route("/api/channels/<int:cid>/posts", methods=["GET","POST"])
def channel_posts(cid):
    writing=request.method=="POST"
    view_channel(cid,writing)
    if writing:
        kind=field("kind",16)
        if kind not in ("post","announcement"):
            abort(400,"发布类型无效。")
        title = field("title",120,kind=="post")
        body = field("body",6000)
        now = int(time.time())
        pid=g.db.execute("INSERT INTO posts(channel,user,kind,title,body,created) VALUES(?,?,?,?,?,?)",
            (cid,g.uid,kind,title,body,now)).lastrowid
        return jsonify(id=pid, item={"id": pid, "channel": cid, "user": g.uid, "kind": kind,
            "title": title, "body": body, "created": now, "name": g.user["name"], "replies": 0, "likes": 0, "liked": 0})
    return jsonify(posts_data(cid, page_cursor()))

@app.post("/api/posts/<int:pid>/like")
@signed
def like(pid):
    view_post(pid,True)
    liked = request.json.get("liked") is True
    if liked:
        g.db.execute("INSERT OR IGNORE INTO likes VALUES(?,?)",(pid,g.uid))
    else:
        g.db.execute("DELETE FROM likes WHERE post=? AND user=?",(pid,g.uid))
    total = one("SELECT count(*) FROM likes WHERE post=?", (pid,))[0]
    return jsonify(ok=True, liked=liked, likes=total)

@app.route("/api/posts/<int:pid>/replies",methods=["GET","POST"])
def replies(pid):
    view_post(pid,request.method=="POST")
    if request.method=="POST":
        body = field("body",6000)
        now = int(time.time())
        rid = g.db.execute("INSERT INTO replies(post,user,body,created) VALUES(?,?,?,?)",
                     (pid,g.uid,body,now)).lastrowid
        total = one("SELECT count(*) FROM replies WHERE post=?", (pid,))[0]
        return jsonify(ok=True, replies=total, item={"id": rid, "post": pid, "user": g.uid, "body": body, "created": now, "name": g.user["name"]})
    return jsonify(items=rows("""SELECT r.*,u.name FROM replies r JOIN users u ON r.user=u.id
        WHERE post=? ORDER BY r.id""",(pid,)))

@app.post("/api/rooms")
@signed
def new_room():
    handles=request.json.get("handles")
    if not isinstance(handles,list) or not 1<=len(handles)<=30 or not all(isinstance(h,str) and len(h)<=32 for h in handles):
        abort(400,"请选择 1–30 位聊天成员。")
    ids={g.uid}
    for h in handles:
        user=one("SELECT id FROM users WHERE handle=? AND password IS NOT NULL",(h.strip().lower(),))
        if not user:
            abort(404,"有账号不存在或属于示例成员。")
        ids.add(user[0])
    if len(ids)<2:
        abort(400,"请选择其他成员。")
    pair=",".join(map(str,sorted(ids))) if len(ids)==2 else None
    name=field("name",60,pair is not None)
    g.db.execute("BEGIN IMMEDIATE")
    existing=one("SELECT id FROM rooms WHERE pair=?",(pair,))
    if existing:
        return jsonify(id=existing[0])
    rid=g.db.execute("INSERT INTO rooms(name,pair) VALUES(?,?)",(name,pair)).lastrowid
    g.db.executemany("INSERT INTO participants VALUES(?,?)",[(rid,i) for i in ids])
    return jsonify(id=rid)

@app.route("/api/rooms/<int:rid>/messages",methods=["GET","POST"])
@signed
def messages(rid):
    if not one("SELECT 1 FROM participants WHERE room=? AND user=?",(rid,g.uid)):
        abort(404,"找不到此聊天。")
    if request.method=="POST":
        body = field("body",6000)
        now = int(time.time())
        mid=g.db.execute("INSERT INTO messages(room,user,body,created) VALUES(?,?,?,?)",
            (rid,g.uid,body,now)).lastrowid
        return jsonify(id=mid, item={"id": mid, "room": rid, "user": g.uid, "body": body, "created": now, "name": g.user["name"]})
    return jsonify(chat_data(rid, page_cursor()))

if __name__=="__main__":
    app.run(host=os.environ.get("HOST","127.0.0.1"),port=int(os.environ.get("PORT","7840")),debug=False)
