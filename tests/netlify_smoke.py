"""Exercise the live HTTPS app with fresh private test data. Requires requests."""
import argparse
import secrets
import uuid
from pathlib import Path
import requests


def run(base):
    base = base.rstrip("/")
    assert base.startswith("https://") and "@" not in base
    prefix = "qa_" + uuid.uuid4().hex[:16]
    output = Path(__file__).resolve().parents[1] / "test-results"
    output.mkdir(exist_ok=True)
    (output / "netlify-smoke-run.txt").write_text(prefix, encoding="utf-8")
    accounts = [prefix + "_" + letter for letter in "abc"]
    clients = [requests.Session() for _ in accounts]
    guest = requests.Session()
    password = secrets.token_urlsafe(24)

    def call(client, path, data=None, status=200):
        url = base + "/api/" + path
        response = client.get(url, timeout=30) if data is None else client.post(url, json=data, timeout=30)
        assert response.status_code == status, (path, response.status_code, response.text[:160])
        assert "no-store" in response.headers.get("Cache-Control", "")
        return response.json()

    assert call(guest, "home")["user"] is None
    for client, name in zip(clients, accounts):
        call(client, "auth/register", {"handle":name, "name":name, "password":password})
        assert call(client, "home")["user"]["handle"] == name
    a,b,c = clients
    space = call(a, "spaces", {"name":prefix})["id"]
    detail = call(a, f"spaces/{space}")
    call(b, "join", {"code":detail["space"]["invite"]})
    call(c, f"spaces/{space}", status=404)
    channel = call(a, f"spaces/{space}/channels", {"name":"QA"})["id"]
    post = call(b, f"channels/{channel}/posts", {"kind":"announcement","title":"Private check","body":"Test 公告"})["id"]
    call(a, f"posts/{post}/replies", {"body":"收到"})
    call(b, f"posts/{post}/like", {"liked":True})
    assert call(a,f"channels/{channel}/posts")["items"][0]["likes"] == 1
    assert call(b,f"posts/{post}/replies")["items"][0]["body"] == "收到"
    room = call(a,"rooms",{"handles":[accounts[1]]})["id"]
    assert call(b,"rooms",{"handles":[accounts[0]]})["id"] == room
    call(a,f"rooms/{room}/messages",{"body":"private roundtrip"})
    assert call(b,f"rooms/{room}/messages")["items"][-1]["body"] == "private roundtrip"
    call(c,f"rooms/{room}/messages",status=404)
    group=call(b,"rooms",{"handles":[accounts[0],accounts[2]],"name":prefix})["id"]
    call(c,f"rooms/{group}/messages",{"body":"group roundtrip"})
    call(a,"auth/logout",{})
    call(a,f"rooms/{group}/messages",status=401)
    call(a,"auth/login",{"handle":accounts[0],"password":password})
    assert call(a,f"rooms/{group}/messages")["items"][-1]["body"] == "group roundtrip"
    print("PASS: register, private community, invite, announcement, reply, like, DM, group, access isolation, logout and persisted history")
    print("Private QA batch:", prefix)

if __name__ == "__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("base")
    run(parser.parse_args().base)
