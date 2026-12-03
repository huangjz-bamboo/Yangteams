"""Compare public records served over HTTPS to the migration-time SQLite backup."""
import argparse
import sqlite3
from pathlib import Path
import requests


def verify(base, backup):
    db=sqlite3.connect(Path(backup).resolve().as_uri()+"?mode=ro",uri=True)
    db.row_factory=sqlite3.Row
    session=requests.Session()
    def get(path):
        res=session.get(base.rstrip("/")+"/api/"+path,timeout=30)
        res.raise_for_status()
        return res.json()
    def same(local,remote,keys):
        assert all(local[k]==remote[k] for k in keys), (keys,local["id"])
    try:
        detail=get("spaces/1")
        space=db.execute("SELECT * FROM spaces WHERE id=1 AND public=1").fetchone()
        same(space,detail["space"],("id","name","description","owner","public"))
        members={m["id"]:m for m in detail["members"]}
        for member in db.execute("SELECT * FROM users WHERE id IN (1,2,3)"):
            same(member,members[member["id"]],("id","name","handle"))
        channels={c["id"]:c for c in detail["channels"]}
        post_count=reply_count=0
        for chan in db.execute("SELECT * FROM channels WHERE space=1"):
            same(chan,channels[chan["id"]],("id","name"))
            url=f"channels/{chan['id']}/posts"
            batch=get(url)
            items={item["id"]:item for item in batch["items"]}
            while batch["more"]:
                batch=get(url+"?before="+str(batch["items"][-1]["id"]))
                items.update({item["id"]:item for item in batch["items"]})
            for post in db.execute("SELECT * FROM posts WHERE channel=?",(chan["id"],)):
                pid=post["id"]
                same(post,items[pid],("id","channel","user","kind","title","body","created"))
                local_likes=db.execute("SELECT count(*) FROM likes WHERE post=?",(pid,)).fetchone()[0]
                assert items[pid]["likes"]>=local_likes
                replies={r["id"]:r for r in get(f"posts/{pid}/replies")["items"]}
                for reply in db.execute("SELECT * FROM replies WHERE post=?",(pid,)):
                    same(reply,replies[reply["id"]],("id","post","user","body","created"))
                    reply_count+=1
                post_count+=1
        print(f"PASS: original community, members, channels, {post_count} posts, {reply_count} replies, timestamps and baseline likes")
    finally:
        db.close()

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("base")
    parser.add_argument("backup")
    args=parser.parse_args()
    verify(args.base,args.backup)
