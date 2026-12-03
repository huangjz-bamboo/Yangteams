import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

class Collaboration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder=tempfile.TemporaryDirectory()
        cls.env=patch.dict(os.environ,YANGTEAMS_DB=str(Path(cls.folder.name)/"test.sqlite3"))
        cls.env.start()
        from app import app
        cls.app=app

    @classmethod
    def tearDownClass(cls):
        cls.env.stop()
        cls.folder.cleanup()

    def account(self, name):
        client=self.app.test_client()
        result=client.post("/api/auth/register",json={"name":name,"handle":name,"password":"local-example-42"})
        self.assertEqual(result.status_code,200)
        return client

    def test_private_community(self):
        owner,guest,outsider=[self.account(n) for n in ("owner01","member02","outside03")]
        sid=owner.post("/api/spaces",json={"name":"私密社区","description":"用于讨论"}).json["id"]
        detail=owner.get(f"/api/spaces/{sid}").json
        cid=detail["channels"][0]["id"]
        self.assertEqual(outsider.get(f"/api/spaces/{sid}").status_code,404)
        self.assertEqual(outsider.get(f"/api/channels/{cid}/posts").status_code,404)
        self.assertEqual(guest.post("/api/join",json={"code":detail["space"]["invite"]}).json["id"],sid)
        self.assertNotIn("invite",guest.get(f"/api/spaces/{sid}").json["space"])
        self.assertEqual(guest.post(f"/api/spaces/{sid}/channels",json={"name":"拒绝创建"}).status_code,403)
        cid=owner.post(f"/api/spaces/{sid}/channels",json={"name":"子频道"}).json["id"]
        pid=guest.post(f"/api/channels/{cid}/posts",json={"title":"周会","body":"请回复","kind":"announcement"}).json["id"]
        owner.post(f"/api/posts/{pid}/replies",json={"body":"收到"})
        for _ in range(2):
            owner.post(f"/api/posts/{pid}/like",json={"liked":True})
        item=guest.get(f"/api/channels/{cid}/posts").json["items"][0]
        self.assertEqual((item["likes"],item["replies"]),(1,1))
        self.assertEqual(outsider.get(f"/api/posts/{pid}/replies").status_code,404)
        self.assertEqual(guest.get(f"/api/posts/{pid}/replies").json["items"][0]["body"],"收到")

    def test_private_and_group_chat(self):
        a,b,c=[self.account(n) for n in ("alice04","bob05","carol06")]
        rid=a.post("/api/rooms",json={"handles":["bob05"]}).json["id"]
        again=b.post("/api/rooms",json={"handles":["alice04"]}).json["id"]
        self.assertEqual(rid,again)
        url=f"/api/rooms/{rid}/messages"
        a.post(url,json={"body":"私聊消息"})
        self.assertEqual(b.get(url).json["items"][0]["body"],"私聊消息")
        self.assertEqual(c.get(url).status_code,404)
        self.assertEqual(c.post(url,json={"body":"旁观"}).status_code,404)
        group=a.post("/api/rooms",json={"handles":["bob05","carol06"],"name":"研究群"}).json["id"]
        self.assertNotEqual(group,rid)
        c.post(f"/api/rooms/{group}/messages",json={"body":"大家好"})
        self.assertEqual(b.get(f"/api/rooms/{group}/messages").json["items"][0]["body"],"大家好")
        b.post("/api/auth/logout",json={})
        self.assertEqual(b.get(url).status_code,401)
        b.post("/api/auth/login",json={"handle":"bob05","password":"local-example-42"})
        self.assertEqual(b.get(url).json["items"][0]["body"],"私聊消息")

    def test_guests_and_cross_origin(self):
        guest=self.app.test_client()
        self.assertIsNone(guest.get("/api/home").json["user"])
        self.assertTrue(guest.get("/api/channels/1/posts").json["items"])
        self.assertEqual(guest.post("/api/channels/1/posts",json={"kind":"post","body":"guest"}).status_code,403)
        result=guest.post("/api/auth/register",headers={"Origin":"https://unrelated.example"},
                          json={"name":"other","handle":"other07","password":"local-example-42"})
        self.assertEqual(result.status_code,403)

    def test_bootstrap_and_delta_sync(self):
        u1, u2 = [self.account(n) for n in ("sync01", "sync02")]
        guest = self.app.test_client()
        boot = guest.get("/api/bootstrap?mode=space").json
        self.assertEqual(boot["mode"], "space")
        self.assertEqual(boot["sid"], 1)
        self.assertTrue(boot["detail"]["channels"])
        self.assertTrue(boot["posts"]["items"])

        u1.post("/api/join", json={"code": "public"})
        top_before = boot["posts"]["items"][0]["id"]
        created = u1.post("/api/channels/1/posts", json={"kind": "post", "title": "增量测试", "body": "你好世界"}).json
        self.assertEqual(created["item"]["title"], "增量测试")
        like_res = u1.post(f"/api/posts/{created['id']}/like", json={"liked": True}).json
        self.assertEqual((like_res["ok"], like_res["likes"]), (True, 1))

        delta_space = guest.get(f"/api/sync?mode=space&cid=1&after={top_before}").json
        self.assertEqual(delta_space["added"][0]["id"], created["id"])
        self.assertTrue(any(s["id"] == created["id"] and s["likes"] == 1 for s in delta_space["stats"]))

        rid = u1.post("/api/rooms", json={"handles": ["sync02"]}).json["id"]
        m1 = u1.post(f"/api/rooms/{rid}/messages", json={"body": "第一条"}).json
        m2 = u2.post(f"/api/rooms/{rid}/messages", json={"body": "第二条"}).json
        chat_boot = u1.get(f"/api/bootstrap?mode=chat&rid={rid}").json
        self.assertEqual(len(chat_boot["chat"]["items"]), 2)
        chat_delta = u1.get(f"/api/sync?mode=chat&rid={rid}&after={m1['id']}").json
        self.assertEqual([x["id"] for x in chat_delta["added"]], [m2["id"]])
