"""SQLite storage and the public, read-only-for-guests sample community."""
import os
import sqlite3
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER NOT NULL REFERENCES users, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS spaces(id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
 owner INTEGER NOT NULL REFERENCES users, invite TEXT UNIQUE, public INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS members(space INTEGER REFERENCES spaces, user INTEGER REFERENCES users, PRIMARY KEY(space,user));
CREATE TABLE IF NOT EXISTS channels(id INTEGER PRIMARY KEY, space INTEGER NOT NULL REFERENCES spaces, name TEXT NOT NULL, UNIQUE(space,name));
CREATE TABLE IF NOT EXISTS posts(id INTEGER PRIMARY KEY, channel INTEGER NOT NULL REFERENCES channels, user INTEGER NOT NULL REFERENCES users,
 kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS replies(id INTEGER PRIMARY KEY, post INTEGER NOT NULL REFERENCES posts, user INTEGER NOT NULL REFERENCES users,
 body TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS likes(post INTEGER REFERENCES posts, user INTEGER REFERENCES users, PRIMARY KEY(post,user));
CREATE TABLE IF NOT EXISTS rooms(id INTEGER PRIMARY KEY, name TEXT NOT NULL, pair TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS participants(room INTEGER REFERENCES rooms, user INTEGER REFERENCES users, PRIMARY KEY(room,user));
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, room INTEGER NOT NULL REFERENCES rooms, user INTEGER NOT NULL REFERENCES users,
 body TEXT NOT NULL, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_posts ON posts(channel,id);
CREATE INDEX IF NOT EXISTS ix_replies ON replies(post,id);
CREATE INDEX IF NOT EXISTS ix_messages ON messages(room,id);
CREATE INDEX IF NOT EXISTS ix_members_user ON members(user,space);
CREATE INDEX IF NOT EXISTS ix_participants_user ON participants(user,room);
CREATE INDEX IF NOT EXISTS ix_sessions_expiry ON sessions(expires);
"""

def connect():
    path = Path(os.environ.get("YANGTEAMS_DB", ROOT / "data" / "community.sqlite3"))
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("pragma foreign_keys=on")
    db.execute("pragma synchronous=normal")
    db.execute("pragma temp_store=memory")
    return db

def initialize():
    db = connect()
    try:
        db.execute("pragma journal_mode=wal")
        db.executescript(SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM spaces LIMIT 1").fetchone():
            db.execute("""UPDATE users SET name='Yangteams 编辑部'
                          WHERE id=1 AND handle='editor' AND password IS NULL AND name=?""", ("同屿编辑部",))
            db.commit()
            return
        now = int(time.time())
        db.executemany("INSERT INTO users(id,handle,name) VALUES(?,?,?)",
                       [(1,"editor","Yangteams 编辑部"),(2,"linzhou","林舟"),(3,"chenyu","陈予")])
        db.execute("INSERT INTO spaces VALUES(1,'山海研究社','一起读书、交换田野笔记，讨论研究里还没想明白的问题。',1,NULL,1)")
        db.executemany("INSERT INTO members VALUES(1,?)",[(1,),(2,),(3,)])
        db.executemany("INSERT INTO channels VALUES(?,1,?)",[(1,"学术客厅"),(2,"文献共读"),(3,"茶水间")])
        db.executemany("INSERT INTO posts(id,channel,user,kind,title,body,created) VALUES(?,?,?,?,?,?,?)",[
          (1,1,3,"post","大家的田野笔记都怎么整理？","最近在把访谈手记整理成主题索引。有人试过用地点而非日期来归档吗？想听听你们的方法。",now-7500),
          (2,1,2,"post","分享一本关于城市日常的书","最近重读了《街角社会》。走出图书馆再观察街区，那些看似平常的交往忽然有了新的意思。大家最近在读什么？",now-4500),
          (3,1,1,"announcement","本周共读｜从街角观察城市","这一周，我们从身边的一条街出发。欢迎在回复里留下你的观察、阅读片段，或者一个还没有答案的问题。",now-1800),
          (4,2,2,"post","我们的共读书单","第一本从《街角社会》开始。你希望接下来一起读哪一本？",now-3600)])
        db.execute("INSERT INTO replies(post,user,body,created) VALUES(3,2,?,?)",("我想从学校附近的旧书摊开始，周末带几条笔记回来。",now-600))
        db.executemany("INSERT INTO likes VALUES(?,?)",[(3,2),(3,3),(2,3)])
        db.commit()
    finally:
        db.close()
