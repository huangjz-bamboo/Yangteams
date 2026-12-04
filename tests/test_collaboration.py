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

    def test_chronological_files_photos_and_reactions(self):
        import io
        from storage import _make_sample_png
        owner, member, outsider = [self.account(n) for n in ("media01", "media02", "media03")]
        sid = owner.post("/api/spaces", json={"name": "田野档案室", "description": "文件与照片整合"}).json["id"]
        detail = owner.get(f"/api/spaces/{sid}").json
        c1 = detail["channels"][0]["id"]
        c2 = owner.post(f"/api/spaces/{sid}/channels", json={"name": "影像记录"}).json["id"]
        member.post("/api/join", json={"code": detail["space"]["invite"]})

        doc_res = owner.post(
            f"/api/channels/{c1}/upload",
            data={"files": (io.BytesIO("访谈记录正文".encode("utf-8")), "interview_01.md")},
            content_type="multipart/form-data"
        )
        self.assertEqual(doc_res.status_code, 200)
        doc_item = doc_res.json["items"][0]
        self.assertEqual(doc_item["kind"], "file")

        png_bytes = _make_sample_png(120, 80, (220, 230, 250), (200, 210, 240), (91, 95, 199))
        pic_res = member.post(
            f"/api/channels/{c2}/upload",
            data={"files": (io.BytesIO(png_bytes), "street_photo.png")},
            content_type="multipart/form-data"
        )
        self.assertEqual(pic_res.status_code, 200)
        pic_item = pic_res.json["items"][0]
        self.assertEqual((pic_item["kind"], pic_item["width"], pic_item["height"]), ("photo", 120, 80))

        # Link photo to a post and verify 3D emoji reactions
        post = member.post(
            f"/api/channels/{c2}/posts",
            json={"kind": "post", "title": "今日街景", "body": "", "attachment_ids": [pic_item["id"]]}
        ).json["item"]
        self.assertEqual(len(post["attachments"]), 1)

        r1 = owner.post(f"/api/posts/{post['id']}/react", json={"emoji": "thumbs_up"}).json
        r2 = member.post(f"/api/posts/{post['id']}/react", json={"emoji": "thumbs_up"}).json
        member.post(f"/api/posts/{post['id']}/react", json={"emoji": "raising_hands"})
        self.assertEqual(r1["reactions"][0]["count"], 1)
        self.assertEqual(r2["reactions"][0]["count"], 2)
        self.assertEqual(r2["reactions"][0]["users"], ["media01", "media02"])

        # Community-wide chronological integration & private space access isolation
        all_files = owner.get(f"/api/spaces/{sid}/media?kind=file&order=desc").json["items"]
        all_photos = owner.get(f"/api/spaces/{sid}/media?kind=photo&order=desc").json["items"]
        self.assertEqual([x["name"] for x in all_files], ["interview_01.md"])
        self.assertEqual([x["name"] for x in all_photos], ["street_photo.png"])
        self.assertEqual(outsider.get(f"/api/spaces/{sid}/media?kind=all").status_code, 404)
        self.assertEqual(outsider.get(doc_item["url"]).status_code, 404)
        self.assertEqual(outsider.get(pic_item["url"]).status_code, 404)
        with member.get(doc_item["url"]) as resp:
            self.assertEqual(resp.status_code, 200)


    def test_roles_polls_wiki_tasks_events_and_moderation(self):
        owner, admin, outsider = [self.account(n) for n in ("lead10", "adm11", "out12")]
        sid = owner.post("/api/spaces", json={"name": "社会科学研究组", "description": "初始描述"}).json["id"]
        detail = owner.get(f"/api/spaces/{sid}").json
        cid = detail["channels"][0]["id"]
        admin.post("/api/join", json={"code": detail["space"]["invite"]})
        admin_uid = admin.get("/api/home").json["user"]["id"]

        # Promote member to admin & edit space settings
        self.assertEqual(owner.post(f"/api/spaces/{sid}/members/{admin_uid}", json={"role": "admin"}).status_code, 200)
        self.assertEqual(admin.post(f"/api/spaces/{sid}/settings", json={"name": "社会科学课题组", "description": "已更新"}).status_code, 200)

        # Post with external link card + pin + edit
        post_res = admin.post(f"/api/channels/{cid}/posts", json={"kind": "post", "title": "文献链接", "body": "请阅读 https://arxiv.org/abs/2401.00001"}).json
        pid = post_res["id"]
        self.assertEqual(post_res["item"]["link_card"]["domain"], "arxiv.org")
        self.assertTrue(admin.post(f"/api/posts/{pid}/manage", json={"action": "pin"}).json["pinned"])
        edited = admin.post(f"/api/posts/{pid}/manage", json={"action": "edit", "title": "文献必读", "body": "更新 https://doi.org/10.1000/xyz"}).json
        self.assertEqual(edited["link_card"]["domain"], "doi.org")

        # Interactive Poll + voting
        poll_post = owner.post(f"/api/channels/{cid}/polls", json={
            "question": "周五讨论哪篇？", "body": "", "options": ["论文 A", "论文 B"], "multi": False
        }).json["item"]
        poll_id = poll_post["poll"]["id"]
        opt_a, opt_b = [o["id"] for o in poll_post["poll"]["options"]]
        admin.post(f"/api/polls/{poll_id}/vote", json={"option_id": opt_a})
        voted = admin.post(f"/api/polls/{poll_id}/vote", json={"option_id": opt_b}).json["poll"]
        self.assertEqual(voted["total_voters"], 1)
        self.assertEqual([o["votes"] for o in voted["options"]], [0, 1])

        # Collaborative Wiki & Kanban Tasks
        wiki = admin.post(f"/api/channels/{cid}/wiki", json={"title": "组会规范", "body": "# 导言\n- 准时参加"}).json["page"]
        self.assertEqual(owner.get(f"/api/channels/{cid}/wiki").json["page"]["title"], wiki["title"])
        task = owner.post(f"/api/channels/{cid}/tasks", json={"title": "整理访谈提纲", "assignee": admin_uid, "due_ts": 1800000000}).json["item"]
        self.assertEqual(admin.post(f"/api/tasks/{task['id']}", json={"status": "done"}).json["status"], "done")
        self.assertEqual(outsider.get(f"/api/channels/{cid}/tasks").status_code, 404)

        # Community Event & Calendar RSVP
        ev_id = owner.post("/api/events", json={"space": sid, "channel": cid, "title": "田野汇报", "location": "204室"}).json["id"]
        rsvp = admin.post(f"/api/events/{ev_id}/rsvp", json={"status": "going"}).json
        self.assertEqual(rsvp["going_count"], 2)
        self.assertFalse(any(e["id"] == ev_id for e in outsider.get("/api/events").json["items"]))

    def test_notifications_search_profile_meetings_and_teams_import(self):
        import io
        from storage import _make_sample_png
        u1, u2, outsider = [self.account(n) for n in ("prof20", "stu21", "out22")]
        sid = u1.post("/api/spaces", json={"name": "内部研讨库", "description": "保密"}).json["id"]
        inv = u1.get(f"/api/spaces/{sid}").json["space"]["invite"]
        cid = u1.get(f"/api/spaces/{sid}").json["channels"][0]["id"]
        u2.post("/api/join", json={"code": inv})

        # @mention notification + read state
        u1.post(f"/api/channels/{cid}/posts", json={"kind": "post", "title": "保密课题暗号X99", "body": "请 @stu21 查收资料"})
        notifs = u2.get("/api/notifications").json
        self.assertGreaterEqual(notifs["unread_count"], 1)
        self.assertTrue(any("提及了你" in n["title"] for n in notifs["items"]))
        self.assertEqual(u2.post("/api/notifications/read", json={"all": True}).json["unread_count"], 0)

        # Full-text search respects private community isolation
        self.assertEqual(len(u2.get("/api/search?q=暗号X99").json["posts"]), 1)
        self.assertEqual(len(outsider.get("/api/search?q=暗号X99").json["posts"]), 0)

        # Account profile, avatar upload, password change & chat quote/pin/upload
        self.assertEqual(u1.post("/api/account/profile", json={"name": "陈教授", "presence": "busy", "bio": "办公中"}).json["user"]["presence"], "busy")
        png = _make_sample_png(64, 64, (100, 120, 220), (80, 100, 200), (255, 255, 255))
        av = u1.post("/api/account/avatar", data={"file": (io.BytesIO(png), "me.png")}, content_type="multipart/form-data").json
        with u2.get(av["avatar"]) as av_resp:
            self.assertEqual(av_resp.status_code, 200)
        self.assertEqual(u1.post("/api/account/password", json={"current_password": "local-example-42", "new_password": "updated-password-99"}).status_code, 200)

        rid = u1.post("/api/rooms", json={"handles": ["stu21"]}).json["id"]
        self.assertTrue(u1.post(f"/api/rooms/{rid}/pin", json={}).json["pinned"])
        first_msg = u1.post(f"/api/rooms/{rid}/messages", json={"body": "原始消息"}).json["id"]
        quoted = u2.post(f"/api/rooms/{rid}/messages", json={"body": "收到引用", "reply_to": first_msg}).json["item"]
        self.assertEqual(quoted["quote"]["body"], "原始消息")
        up_chat = u1.post(f"/api/rooms/{rid}/upload", data={"files": (io.BytesIO(png), "slide.png")}, content_type="multipart/form-data")
        self.assertEqual(up_chat.status_code, 200)

        # WebRTC meeting room + signaling exchange
        meet_code = u1.post("/api/meetings", json={"title": "临时讨论"}).json["meeting"]["code"]
        u1.post(f"/api/meetings/{meet_code}/sync", json={"peer_id": "peer-a", "signals": [{"to": "peer-b", "kind": "offer", "payload": {"sdp": "v=0"}}], "chat": "已入会"})
        sync_b = u2.post(f"/api/meetings/{meet_code}/sync", json={"peer_id": "peer-b"}).json
        self.assertEqual(len(sync_b["signals"]), 1)
        self.assertEqual(sync_b["messages"][0]["body"], "已入会")

        # Microsoft Teams .tar archive preview + idempotent import
        sample_tar = u1.get("/api/import/sample-teams.tar").data
        prev = u1.post("/api/import/teams/preview", data={"file": (io.BytesIO(sample_tar), "export.tar")}, content_type="multipart/form-data").json["report"]
        self.assertGreaterEqual(prev["new_messages"], 3)
        imp1 = u1.post("/api/import/teams/execute", data={"file": (io.BytesIO(sample_tar), "export.tar"), "space_name": "MeSo 历史库"}, content_type="multipart/form-data").json["result"]
        self.assertGreaterEqual(imp1["imported_posts"], 3)
        self.assertGreaterEqual(imp1["imported_media"], 1)
        # Re-importing the same archive must skip 100% of duplicate messages idempotently
        imp2 = u1.post("/api/import/teams/execute", data={"file": (io.BytesIO(sample_tar), "export.tar"), "target_sid": str(imp1["space_id"])}, content_type="multipart/form-data").json["result"]
        self.assertEqual(imp2["imported_posts"], 0)
        self.assertGreaterEqual(imp2["skipped_duplicates"], 3)

    def test_teams_rich_html_and_channel_icons(self):
        from teams_importer import clean_teams_html

        raw_html = (
            '<h2>Phonological comparison</h2>'
            '<p>See <a href="https://nam12.safelinks.protection.outlook.com/?url=https%3A%2F%2Fdoi.org%2F10.1000%2Ftest&amp;data=05">https://doi.org/10.100…</a> '
            '<span type="(1f9d0_facewithmonocle)"><img itemtype="http://schema.skype.com/Emoji" itemid="1f9d0_facewithmonocle"></span></p>'
            '<table><thead><tr><th><p>Number</p></th><th><p>Form</p></th></tr></thead>'
            '<tbody><tr><td><p>1</p></td><td><p>支 zi1 | isa</p></td></tr></tbody></table>'
            '<pre><code>x &lt;- lm(y ~ z)</code></pre>'
        )
        cleaned = clean_teams_html(raw_html)
        self.assertIn("## Phonological comparison", cleaned)
        self.assertIn("https://doi.org/10.1000/test", cleaned)
        self.assertNotIn("safelinks", cleaned)
        self.assertIn("🧐", cleaned)
        self.assertIn("| Number | Form |", cleaned)
        self.assertIn(r"| 1 | 支 zi1 \| isa |", cleaned)
        self.assertIn("```\nx <- lm(y ~ z)\n```", cleaned)

        owner = self.account("iconowner")
        sid = owner.post("/api/spaces", json={"name": "图标测试社", "public": True}).json["id"]
        ch = owner.post(f"/api/spaces/{sid}/channels", json={"name": "学术灌水", "icon": "🧐"}).json
        cid = ch["id"]
        sp_detail = owner.get(f"/api/spaces/{sid}").json
        found = next(c for c in sp_detail["channels"] if c["id"] == cid)
        self.assertEqual(found["icon"], "🧐")
        owner.post(f"/api/channels/{cid}/manage", json={"action": "rename", "name": "Water Closet", "icon": "💦"})
        sp_detail2 = owner.get(f"/api/spaces/{sid}").json
        found2 = next(c for c in sp_detail2["channels"] if c["id"] == cid)
        self.assertEqual(found2["name"], "Water Closet")
        self.assertEqual(found2["icon"], "💦")

        # Default preset cover selection + custom banner image upload
        preset_res = owner.post(f"/api/channels/{cid}/cover", json={"cover": "/static/covers/blossom.svg", "apply_space": True}).json
        self.assertEqual(preset_res["cover"], "/static/covers/blossom.svg")
        self.assertEqual(preset_res["space_cover"], "/static/covers/blossom.svg")

        from storage import _make_sample_png
        import io
        banner_png = _make_sample_png(600, 120, (244, 202, 219), (240, 193, 212), (185, 103, 190))
        up_res = owner.post(
            f"/api/channels/{cid}/cover/upload",
            data={"file": (io.BytesIO(banner_png), "banner.png"), "apply_space": "0"},
            content_type="multipart/form-data",
        ).json
        self.assertTrue(up_res["cover"].startswith("/api/files/"))
        with owner.get(up_res["cover"]) as raw_cov:
            self.assertEqual(raw_cov.status_code, 200)
            self.assertEqual(raw_cov.mimetype, "image/png")
        # Cover assets must not pollute the community Photos gallery
        photos_list = owner.get(f"/api/spaces/{sid}/media?kind=photo").json["items"]
        self.assertEqual(len(photos_list), 0)

    def test_space_add_discover_leave_hide_and_delete(self):
        creator, reader = self.account("spcreator"), self.account("spreader")
        created = creator.post(
            "/api/spaces",
            json={"name": "数字田野社", "description": "公开研讨", "public": True, "icon": "🌏", "first_channel": "研究广场"},
        ).json
        sid = created["id"]
        detail = creator.get(f"/api/spaces/{sid}").json
        self.assertEqual(detail["space"]["icon"], "🌏")
        self.assertEqual(detail["channels"][0]["name"], "研究广场")
        cid = detail["channels"][0]["id"]
        creator.post(f"/api/channels/{cid}/posts", json={"kind": "post", "title": "首帖", "body": "欢迎交流"})

        # Discover & join by space_id
        disc = reader.get("/api/spaces/discover").json["items"]
        self.assertTrue(any(x["id"] == sid for x in disc))
        reader.post("/api/join", json={"space_id": sid})
        self.assertTrue(any(x["id"] == sid and x["joined"] for x in reader.get("/api/home").json["spaces"]))

        # Leave & hide public space from sidebar
        leave_res = reader.post(f"/api/spaces/{sid}/leave", json={})
        self.assertEqual(leave_res.status_code, 200)
        self.assertFalse(any(x["id"] == sid for x in reader.get("/api/home").json["spaces"]))
        disc_after = next(x for x in reader.get("/api/spaces/discover").json["items"] if x["id"] == sid)
        self.assertTrue(bool(disc_after["hidden"]))

        # Restore via join
        reader.post("/api/join", json={"space_id": sid})
        self.assertTrue(any(x["id"] == sid for x in reader.get("/api/home").json["spaces"]))

        # Non-owner cannot delete; owner deletes cleanly with cascade
        self.assertEqual(reader.post(f"/api/spaces/{sid}/delete", json={}).status_code, 403)
        self.assertEqual(creator.post(f"/api/spaces/{sid}/leave", json={}).status_code, 400)
        del_res = creator.post(f"/api/spaces/{sid}/delete", json={})
        self.assertEqual(del_res.status_code, 200)
        self.assertEqual(creator.get(f"/api/spaces/{sid}").status_code, 404)

    def test_invite_portal_and_atomic_join_register(self):
        owner = self.account("meso_owner")
        sid = owner.post("/api/spaces", json={"name": "MeSo SoSci @ SYSU", "description": "Medical Sociology", "public": False}).json["id"]
        owner.post(f"/api/spaces/{sid}/channels", json={"name": "学术灌水/Lounge", "icon": "🧐"})
        owner.post(f"/api/spaces/{sid}/channels", json={"name": "Water Closet", "icon": "💦"})
        inv = owner.get(f"/api/spaces/{sid}").json["space"]["invite"]

        visitor = self.app.test_client()
        home_guest = visitor.get("/api/home").json
        self.assertEqual(home_guest["invite_portal"]["title"], "MeSo SoSci @ SYSU")

        # Invalid invite code must not consume the handle
        bad = visitor.post("/api/auth/join-register", json={"code": "wrong-code", "name": "New Member", "handle": "newcolleague", "password": "secure-password-88"})
        self.assertEqual(bad.status_code, 404)

        # Valid invite code registers, logs in, joins all channels of MeSo SoSci @ SYSU, and sets it as primary space
        ok = visitor.post("/api/auth/join-register", json={"code": inv, "name": "New Member", "handle": "newcolleague", "password": "secure-password-88"})
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok.json["sid"], sid)

        boot = visitor.get("/api/bootstrap?mode=space").json
        self.assertEqual(boot["sid"], sid)
        self.assertEqual(len(boot["detail"]["channels"]), 3)
        self.assertEqual([x["id"] for x in boot["home"]["spaces"]], [sid])




