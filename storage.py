"""SQLite storage, schema migrations, local uploads, and rich starter community seed."""
import hashlib
import os
import sqlite3
import struct
import time
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password TEXT,
 avatar TEXT NOT NULL DEFAULT '', presence TEXT NOT NULL DEFAULT 'online',
 bio TEXT NOT NULL DEFAULT '', last_seen INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER NOT NULL REFERENCES users, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS spaces(id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
 owner INTEGER NOT NULL REFERENCES users, invite TEXT UNIQUE, public INTEGER NOT NULL DEFAULT 0,
 icon TEXT NOT NULL DEFAULT '', cover TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS members(space INTEGER REFERENCES spaces, user INTEGER REFERENCES users,
 role TEXT NOT NULL DEFAULT 'member', PRIMARY KEY(space,user));
CREATE TABLE IF NOT EXISTS channels(id INTEGER PRIMARY KEY, space INTEGER NOT NULL REFERENCES spaces, name TEXT NOT NULL,
 icon TEXT NOT NULL DEFAULT '', cover TEXT NOT NULL DEFAULT '', UNIQUE(space,name));
CREATE TABLE IF NOT EXISTS posts(id INTEGER PRIMARY KEY, channel INTEGER NOT NULL REFERENCES channels, user INTEGER NOT NULL REFERENCES users,
 kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL,
 pinned INTEGER NOT NULL DEFAULT 0, edited INTEGER NOT NULL DEFAULT 0, link_card TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS replies(id INTEGER PRIMARY KEY, post INTEGER NOT NULL REFERENCES posts, user INTEGER NOT NULL REFERENCES users,
 body TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS likes(post INTEGER REFERENCES posts, user INTEGER REFERENCES users, PRIMARY KEY(post,user));
CREATE TABLE IF NOT EXISTS rooms(id INTEGER PRIMARY KEY, name TEXT NOT NULL, pair TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS participants(room INTEGER REFERENCES rooms, user INTEGER REFERENCES users,
 pinned INTEGER NOT NULL DEFAULT 0, last_read INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(room,user));
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, room INTEGER NOT NULL REFERENCES rooms, user INTEGER NOT NULL REFERENCES users,
 body TEXT NOT NULL, created INTEGER NOT NULL, reply_to INTEGER REFERENCES messages, attachment INTEGER REFERENCES attachments);
CREATE TABLE IF NOT EXISTS attachments(
 id INTEGER PRIMARY KEY, space INTEGER REFERENCES spaces, channel INTEGER REFERENCES channels,
 post INTEGER REFERENCES posts, reply INTEGER REFERENCES replies, room INTEGER REFERENCES rooms,
 user INTEGER NOT NULL REFERENCES users, kind TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
 size INTEGER NOT NULL, storage_key TEXT NOT NULL, external_url TEXT NOT NULL DEFAULT '',
 width INTEGER NOT NULL DEFAULT 0, height INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reactions(
 post INTEGER NOT NULL REFERENCES posts, user INTEGER NOT NULL REFERENCES users,
 emoji TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(post,user,emoji));

CREATE TABLE IF NOT EXISTS notifications(
 id INTEGER PRIMARY KEY, user INTEGER NOT NULL REFERENCES users, actor INTEGER REFERENCES users,
 kind TEXT NOT NULL, space INTEGER, channel INTEGER, post INTEGER, room INTEGER,
 title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', read INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events(
 id INTEGER PRIMARY KEY, space INTEGER REFERENCES spaces, channel INTEGER REFERENCES channels,
 creator INTEGER NOT NULL REFERENCES users, title TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL,
 location TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS event_rsvps(
 event INTEGER NOT NULL REFERENCES events, user INTEGER NOT NULL REFERENCES users,
 status TEXT NOT NULL, PRIMARY KEY(event,user));
CREATE TABLE IF NOT EXISTS wiki_pages(
 channel INTEGER PRIMARY KEY REFERENCES channels, title TEXT NOT NULL, body TEXT NOT NULL,
 updated_by INTEGER REFERENCES users, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS polls(
 id INTEGER PRIMARY KEY, post INTEGER NOT NULL UNIQUE REFERENCES posts,
 question TEXT NOT NULL, multi INTEGER NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS poll_options(
 id INTEGER PRIMARY KEY, poll INTEGER NOT NULL REFERENCES polls, label TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS poll_votes(
 poll INTEGER NOT NULL REFERENCES polls, option_id INTEGER NOT NULL REFERENCES poll_options,
 user INTEGER NOT NULL REFERENCES users, PRIMARY KEY(poll,option_id,user));
CREATE TABLE IF NOT EXISTS tasks(
 id INTEGER PRIMARY KEY, space INTEGER NOT NULL REFERENCES spaces, channel INTEGER NOT NULL REFERENCES channels,
 creator INTEGER NOT NULL REFERENCES users, assignee INTEGER REFERENCES users,
 title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'todo', due_ts INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meetings(
 id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
 creator INTEGER NOT NULL REFERENCES users, space INTEGER REFERENCES spaces, room INTEGER REFERENCES rooms,
 active INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meeting_peers(
 meeting INTEGER NOT NULL REFERENCES meetings, peer_id TEXT NOT NULL, user INTEGER NOT NULL REFERENCES users,
 name TEXT NOT NULL, muted INTEGER NOT NULL DEFAULT 0, video INTEGER NOT NULL DEFAULT 0, screen INTEGER NOT NULL DEFAULT 0,
 heartbeat INTEGER NOT NULL, PRIMARY KEY(meeting,peer_id));
CREATE TABLE IF NOT EXISTS meeting_signals(
 id INTEGER PRIMARY KEY, meeting INTEGER NOT NULL REFERENCES meetings,
 from_peer TEXT NOT NULL, to_peer TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meeting_messages(
 id INTEGER PRIMARY KEY, meeting INTEGER NOT NULL REFERENCES meetings,
 user INTEGER NOT NULL REFERENCES users, body TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS import_records(
 source_key TEXT PRIMARY KEY, target_type TEXT NOT NULL, target_id INTEGER NOT NULL, imported_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS hidden_spaces(
 user INTEGER NOT NULL REFERENCES users, space INTEGER NOT NULL REFERENCES spaces, PRIMARY KEY(user,space));
"""

INDEXES_SCHEMA = """
CREATE INDEX IF NOT EXISTS ix_posts ON posts(channel,id);
CREATE INDEX IF NOT EXISTS ix_replies ON replies(post,id);
CREATE INDEX IF NOT EXISTS ix_messages ON messages(room,id);
CREATE INDEX IF NOT EXISTS ix_members_user ON members(user,space);
CREATE INDEX IF NOT EXISTS ix_participants_user ON participants(user,room);
CREATE INDEX IF NOT EXISTS ix_sessions_expiry ON sessions(expires);
CREATE INDEX IF NOT EXISTS ix_attachments_space ON attachments(space,kind,created DESC,id DESC);
CREATE INDEX IF NOT EXISTS ix_attachments_channel ON attachments(channel,kind,created DESC,id DESC);
CREATE INDEX IF NOT EXISTS ix_attachments_post ON attachments(post,id);
CREATE INDEX IF NOT EXISTS ix_attachments_room ON attachments(room,id);
CREATE INDEX IF NOT EXISTS ix_reactions_post ON reactions(post);
CREATE INDEX IF NOT EXISTS ix_notifications_user ON notifications(user,read,id DESC);
CREATE INDEX IF NOT EXISTS ix_events_space ON events(space,start_ts);
CREATE INDEX IF NOT EXISTS ix_tasks_channel ON tasks(channel,status,id);
"""

MIGRATIONS = [
    ("users", "avatar", "TEXT NOT NULL DEFAULT ''"),
    ("users", "presence", "TEXT NOT NULL DEFAULT 'online'"),
    ("users", "bio", "TEXT NOT NULL DEFAULT ''"),
    ("users", "last_seen", "INTEGER NOT NULL DEFAULT 0"),
    ("members", "role", "TEXT NOT NULL DEFAULT 'member'"),
    ("posts", "pinned", "INTEGER NOT NULL DEFAULT 0"),
    ("posts", "edited", "INTEGER NOT NULL DEFAULT 0"),
    ("posts", "link_card", "TEXT NOT NULL DEFAULT ''"),
    ("participants", "pinned", "INTEGER NOT NULL DEFAULT 0"),
    ("participants", "last_read", "INTEGER NOT NULL DEFAULT 0"),
    ("messages", "reply_to", "INTEGER"),
    ("messages", "attachment", "INTEGER"),
    ("attachments", "room", "INTEGER"),
    ("attachments", "external_url", "TEXT NOT NULL DEFAULT ''"),
    ("spaces", "icon", "TEXT NOT NULL DEFAULT ''"),
    ("channels", "icon", "TEXT NOT NULL DEFAULT ''"),
    ("spaces", "cover", "TEXT NOT NULL DEFAULT ''"),
    ("channels", "cover", "TEXT NOT NULL DEFAULT ''"),
]

def db_path():
    return Path(os.environ.get("YANGTEAMS_DB", ROOT / "data" / "community.sqlite3"))

def upload_dir():
    folder = db_path().parent / "uploads"
    folder.mkdir(parents=True, exist_ok=True)
    return folder

def connect():
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("pragma foreign_keys=on")
    db.execute("pragma synchronous=normal")
    db.execute("pragma temp_store=memory")
    return db

def _ensure_columns(db):
    att_cols = {r[1]: r[3] for r in db.execute("pragma table_info(attachments)")}
    if att_cols.get("space") == 1:
        db.executescript("""
            CREATE TABLE _attachments_new(
             id INTEGER PRIMARY KEY, space INTEGER REFERENCES spaces, channel INTEGER REFERENCES channels,
             post INTEGER REFERENCES posts, reply INTEGER REFERENCES replies, room INTEGER REFERENCES rooms,
             user INTEGER NOT NULL REFERENCES users, kind TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
             size INTEGER NOT NULL, storage_key TEXT NOT NULL, width INTEGER NOT NULL DEFAULT 0, height INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
            INSERT INTO _attachments_new(id,space,channel,post,reply,user,kind,name,mime,size,storage_key,width,height,created)
             SELECT id,space,channel,post,reply,user,kind,name,mime,size,storage_key,width,height,created FROM attachments;
            DROP TABLE attachments;
            ALTER TABLE _attachments_new RENAME TO attachments;
            CREATE INDEX IF NOT EXISTS ix_attachments_space ON attachments(space,kind,created DESC,id DESC);
            CREATE INDEX IF NOT EXISTS ix_attachments_channel ON attachments(channel,kind,created DESC,id DESC);
            CREATE INDEX IF NOT EXISTS ix_attachments_post ON attachments(post,id);
            CREATE INDEX IF NOT EXISTS ix_attachments_room ON attachments(room,id);
        """)
    for table, col, decl in MIGRATIONS:
        existing = {r[1] for r in db.execute(f"pragma table_info({table})")}
        if col not in existing:
            db.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")
    db.execute("UPDATE members SET role='owner' WHERE role='member' AND EXISTS(SELECT 1 FROM spaces s WHERE s.id=members.space AND s.owner=members.user)")
    db.commit()

def _make_sample_png(width, height, top_rgb, bottom_rgb, accent_rgb):
    rows = []
    for y in range(height):
        t = y / max(1, height - 1)
        r = int(top_rgb[0] * (1 - t) + bottom_rgb[0] * t)
        g = int(top_rgb[1] * (1 - t) + bottom_rgb[1] * t)
        b = int(top_rgb[2] * (1 - t) + bottom_rgb[2] * t)
        row = bytearray([0])
        for x in range(width):
            in_card = (48 <= x <= width - 48 and 44 <= y <= height - 44)
            in_bar = (48 <= x <= 60 and 44 <= y <= height - 44)
            in_circle = ((x - width + 120) ** 2 + (y - 110) ** 2) <= 46 ** 2
            if in_bar or in_circle:
                row.extend(accent_rgb)
            elif in_card:
                row.extend((min(255, r + 18), min(255, g + 18), min(255, b + 16)))
            else:
                row.extend((r, g, b))
        rows.append(bytes(row))
    raw = b"".join(rows)
    def chunk(tag, data):
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    ihdr = struct.pack("!IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")

def _store_blob(folder, payload, ext):
    key = hashlib.sha256(payload).hexdigest()[:32] + ext
    target = folder / key
    if not target.exists():
        target.write_bytes(payload)
    return key, len(payload)

def _seed_media_and_extensions(db, now):
    posts_exist = {r[0] for r in db.execute("SELECT id FROM posts WHERE id IN (1,2,3,4)")}
    if not {1, 2, 3}.issubset(posts_exist):
        return
    if not db.execute("SELECT 1 FROM attachments WHERE space=1 LIMIT 1").fetchone():
        folder = upload_dir()
        png1 = _make_sample_png(640, 380, (226, 230, 250), (206, 214, 245), (91, 95, 199))
        png2 = _make_sample_png(640, 380, (245, 233, 216), (234, 215, 192), (168, 104, 52))
        doc1 = ("# 田野访谈提纲（2026 秋季学期）\n\n"
                "1. 受访者在街区日常动线中的停留节点与时间段\n"
                "2. 公共空间非正式交流的触发场景\n"
                "3. 田野手记按「地点 × 主题」双维归档模板\n").encode("utf-8")
        doc2 = ("序号,书名,作者,共读周次,负责记录人\n"
                "1,街角社会,威廉·富特·怀特,第1-2周,林舟\n"
                "2,都市村落,赫伯特·甘斯,第3-4周,陈予\n"
                "3,公共人的衰落,理查德·桑内特,第5-6周,Yangteams 编辑部\n").encode("utf-8-sig")
        k_doc1, s_doc1 = _store_blob(folder, doc1, ".md")
        k_png1, s_png1 = _store_blob(folder, png1, ".png")
        k_doc2, s_doc2 = _store_blob(folder, doc2, ".csv")
        k_png2, s_png2 = _store_blob(folder, png2, ".png")
        db.executemany(
            """INSERT INTO attachments(space,channel,post,user,kind,name,mime,size,storage_key,width,height,created)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
            [
                (1, 1, 1, 3, "file", "田野访谈提纲_2026秋.md", "text/markdown", s_doc1, k_doc1, 0, 0, now - 7400),
                (1, 1, 2, 2, "photo", "街区日常动线示意图.png", "image/png", s_png2, k_png2, 640, 380, now - 4400),
                (1, 2, 4, 2, "file", "山海研究社_共读书单索引.csv", "text/csv", s_doc2, k_doc2, 0, 0, now - 3500),
                (1, 1, 3, 1, "photo", "本周共读_街角观察导图.png", "image/png", s_png1, k_png1, 640, 380, now - 1700),
            ]
        )
        db.executemany(
            "INSERT OR IGNORE INTO reactions(post,user,emoji,created) VALUES(?,?,?,?)",
            [
                (3, 2, "thumbs_up", now - 1600),
                (3, 3, "thumbs_up", now - 1500),
                (3, 2, "raising_hands", now - 1450),
                (2, 3, "thumbs_up", now - 4000),
                (1, 2, "thinking_face", now - 7000),
            ]
        )

    # Seed starter Wiki, Poll, Tasks, and Community Event idempotently
    if not db.execute("SELECT 1 FROM wiki_pages WHERE channel=1").fetchone():
        db.execute(
            "INSERT INTO wiki_pages(channel,title,body,updated_by,updated) VALUES(?,?,?,?,?)",
            (1, "山海研究社 · 频道共享笔记（Wiki）",
             "## 欢迎来到学术客厅\n"
             "- **共读节奏**：每周五晚 20:00 线上讨论，阅读笔记请直接发在频道或上传至「文件」标签页。\n"
             "- **田野归档规范**：建议文件名统一采用 `日期_地点_主题` 格式，方便全社区按时间轴检索。\n"
             "- **常用学术导航**：\n"
             "  - JSTOR 城市社会学专题：https://www.jstor.org\n"
             "  - arXiv 社会与信息网络：https://arxiv.org/list/cs.SI/recent\n",
             1, now - 1200)
        )
    if 4 in posts_exist and not db.execute("SELECT 1 FROM polls WHERE post=4").fetchone():
        pid = db.execute("INSERT INTO polls(post,question,multi,closed) VALUES(4,'下一期共读你最想读哪一本？',0,0)").lastrowid
        o1 = db.execute("INSERT INTO poll_options(poll,label,sort_order) VALUES(?,?,0)", (pid, "《都市村落》赫伯特·甘斯")).lastrowid
        o2 = db.execute("INSERT INTO poll_options(poll,label,sort_order) VALUES(?,?,1)", (pid, "《公共人的衰落》理查德·桑内特")).lastrowid
        db.execute("INSERT INTO poll_options(poll,label,sort_order) VALUES(?,?,2)", (pid, "《乡土中国》费孝通"))
        db.executemany("INSERT OR IGNORE INTO poll_votes(poll,option_id,user) VALUES(?,?,?)", [(pid, o1, 2), (pid, o2, 3), (pid, o1, 1)])
    if not db.execute("SELECT 1 FROM tasks WHERE space=1 LIMIT 1").fetchone():
        db.executemany(
            "INSERT INTO tasks(space,channel,creator,assignee,title,status,due_ts,created) VALUES(1,1,?,?,?,?,?,?)",
            [
                (1, 2, "整理《街角社会》前四章导读提纲", "done", now - 86400, now - 7200),
                (2, 3, "汇总成员提交的街区观察手记与照片", "doing", now + 86400 * 2, now - 3600),
                (1, 1, "发布下周五线上共读会议链接", "todo", now + 86400 * 4, now - 1800),
            ]
        )
    if not db.execute("SELECT 1 FROM events WHERE space=1 LIMIT 1").fetchone():
        start_ev = (now // 3600 + 26) * 3600
        eid = db.execute(
            """INSERT INTO events(space,channel,creator,title,start_ts,end_ts,location,description,created)
               VALUES(1,1,1,?,?,?,?,?,?)""",
            ("第一期线上共读会：从街角观察城市", start_ev, start_ev + 5400, "Yangteams 线上会议室 #学术客厅",
             "围绕《街角社会》与本周田野速写展开 90 分钟自由讨论，欢迎提前在频道上传观察照片。", now - 1500)
        ).lastrowid
        db.executemany("INSERT OR IGNORE INTO event_rsvps VALUES(?,?,?)", [(eid, 1, "going"), (eid, 2, "going"), (eid, 3, "interested")])

def initialize():
    db = connect()
    try:
        db.execute("pragma journal_mode=wal")
        db.executescript(SCHEMA)
        _ensure_columns(db)
        db.executescript(INDEXES_SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        now = int(time.time())
        if db.execute("SELECT 1 FROM spaces LIMIT 1").fetchone():
            db.execute("""UPDATE users SET name='Yangteams 编辑部'
                          WHERE id=1 AND handle='editor' AND password IS NULL AND name=?""", ("同屿编辑部",))
            _seed_media_and_extensions(db, now)
            db.commit()
            return
        db.executemany("INSERT INTO users(id,handle,name,bio) VALUES(?,?,?,?)", [
            (1, "editor", "Yangteams 编辑部", "社区公共学术秘书"),
            (2, "linzhou", "林舟", "关注城市公共空间与日常民族志"),
            (3, "chenyu", "陈予", "田野笔记整理控")])
        db.execute("INSERT INTO spaces(id,name,description,owner,invite,public) VALUES(1,'山海研究社','一起读书、交换田野笔记，讨论研究里还没想明白的问题。',1,NULL,1)")
        db.executemany("INSERT INTO members(space,user,role) VALUES(1,?,?)", [(1, "owner"), (2, "admin"), (3, "member")])
        db.executemany("INSERT INTO channels(id,space,name) VALUES(?,1,?)", [(1, "学术客厅"), (2, "文献共读"), (3, "茶水间")])
        db.executemany("INSERT INTO posts(id,channel,user,kind,title,body,created,pinned) VALUES(?,?,?,?,?,?,?,?)", [
            (1, 1, 3, "post", "大家的田野笔记都怎么整理？", "最近在把访谈手记整理成主题索引。有人试过用地点而非日期来归档吗？想听听你们的方法。", now - 7500, 0),
            (2, 1, 2, "post", "分享一本关于城市日常的书", "最近重读了《街角社会》。走出图书馆再观察街区，那些看似平常的交往忽然有了新的意思。参考导读：https://www.jstor.org 大家最近在读什么？", now - 4500, 0),
            (3, 1, 1, "announcement", "本周共读｜从街角观察城市", "这一周，我们从身边的一条街出发。欢迎在回复里留下你的观察、阅读片段，或者一个还没有答案的问题。", now - 1800, 1),
            (4, 2, 2, "post", "我们的共读书单", "第一本从《街角社会》开始。你希望接下来一起读哪一本？", now - 3600, 0)])
        db.execute("INSERT INTO replies(post,user,body,created) VALUES(3,2,?,?)", ("我想从学校附近的旧书摊开始，周末带几条笔记回来。", now - 600))
        db.executemany("INSERT INTO likes VALUES(?,?)", [(3, 2), (3, 3), (2, 3)])
        _seed_media_and_extensions(db, now)
        db.commit()
    finally:
        db.close()
