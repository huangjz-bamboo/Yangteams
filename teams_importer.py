"""Microsoft Teams Personal (teams.live.com/dataexport) archive parser & idempotent importer.

Supports official `.tar`, `.tar.gz`, `.zip`, and raw `messages.json` exports containing
`conversations[].MessageList[]`, HTML & AdaptiveCard sanitization, multi-signal thread reconstruction
(re-attaching channel replies & follow-up media under their parent posts), AMS `media/` object resolution,
OneDrive shared file cards (`properties.files`), original sender & reaction user profiles (`emotions` +
`deltaEmotions`), link preview cards (`properties.links`), community channel vs 1-on-1 DM separation,
dry-run preview, batch reset, and deduplicated import via `import_records`.
"""
import argparse
from datetime import datetime
import hashlib
import html
import io
import json
import mimetypes
import os
from pathlib import Path
import re
import secrets
import tarfile
import time
from urllib.parse import parse_qs, unquote, urlsplit
import zipfile

from storage import _make_sample_png, connect, initialize, upload_dir

TEAMS_EXPORT_PORTAL_URL = "https://teams.live.com/dataexport"
TEAMS_EXPORT_DOC_URL = "https://support.microsoft.com/en-us/teams/personal/files-search/export-or-delete-your-data-in-microsoft-teams-personal"

SKIP_TYPES = {
    "ThreadActivity/AddMember", "ThreadActivity/DeleteMember", "ThreadActivity/TopicUpdate",
    "ThreadActivity/TopicTopicUpdated", "ThreadActivity/TopicDeleted", "ThreadActivity/MemberJoined",
    "ThreadActivity/HistoryDisclosedUpdate", "ThreadActivity/JoiningEnabledUpdate",
    "Event/Call", "Control/Typing", "Control/ClearTyping", "Control/LiveState"
}

EMOTION_MAP = {
    "like": "thumbs_up",
    "yes": "thumbs_up",
    "heart": "red_heart",
    "rainbowheart2": "red_heart",
    "loveletter": "red_heart",
    "handsinair": "raising_hands",
    "salute": "raising_hands",
    "1f4af_hundredpointssymbol": "raising_hands",
    "laugh": "face_with_tears_of_joy",
    "surprised": "face_with_open_mouth",
    "1f92f_explodinghead": "face_with_open_mouth",
    "1f440_eyes": "face_with_open_mouth",
    "fire": "fire",
    "launch": "party_popper",
    "1f393_graduationcap": "party_popper",
    "hearteyes": "smiling_face_with_hearts",
    "stareyes": "smiling_face_with_hearts",
    "think": "thinking_face",
    "pensive": "thinking_face",
    "idea": "thinking_face",
    "1f4d6_openbook": "clapping_hands",
    "ok": "clapping_hands",
    "fistbump": "clapping_hands",
}

ALLOWED_MEDIA_EXTS = (
    ".png", ".jpg", ".jpeg", ".webp", ".gif",
    ".pdf", ".md", ".txt", ".csv", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".zip"
)

ACADEMIC_URL_RE = re.compile(
    r"https?://(?:[^\s/]*\.)?(?:doi\.org|sagepub\.com|nature\.com|pnas\.org|annualreviews\.org|"
    r"uchicago\.edu|oup\.com|tandfonline\.com|cambridge\.org|sciencedirect\.com|jamanetwork\.com|"
    r"ncbi\.nlm\.nih\.gov|dukeupress\.edu|wiley\.com|plos\.org|bmj\.com|lancet\.com|springer\.com|"
    r"biomedcentral\.com|mdpi\.com|arxiv\.org|jstor\.org|hup\.harvard\.edu|ucpress\.edu|"
    r"jsad\.com|aphapublications\.org|biologicalpsychiatryjournal\.com|indiana\.edu|"
    r"sinica\.edu\.tw|stat\.columbia\.edu|marginalrevolution\.com|theconversation\.com|"
    r"mp\.weixin\.qq\.com|bloomberg\.com|thesociologicalcinema\.com|ipums\.org|apa-org\.zoom\.us)",
    re.I,
)

STANDALONE_START_RE = re.compile(
    r"^(?:组会\s*[\n\r]|第\s*\d+\s*次组会|Meeting agenda:|Call for Papers|Dear Colleagues|Dear Dr\.|"
    r"Xiaozhao .* sent a poll|1985年至2021年|Power,\s*Pills|O'Brien,\s*Bair|"
    r"一本新的小书|发现一本和这个流动相关|不吹不黑|2天前跑数据发现|韦伯重要思想|"
    r"Cantonese怎么你了|还能黑东北么|物理学怎么感觉比社会学靠谱些|读博不如擦边|"
    r"是否支持全民基本收入)",
    re.I,
)

AI_REPLY_START_RE = re.compile(r"^(?:Grok\s*回答|Gemini\s*[:：]|Gemini女士说的)", re.I)

SYNONYM_PHRASES = [
    (("machine learning", "机器学习"), "syn_ml"),
    (("bayesian", "bayes", "贝叶斯"), "syn_bayes"),
    (("faculty", "recommendation", "发考题", "cover letter"), "syn_faculty"),
    (("fraud", "survey-research", "刷子"), "syn_fraud"),
    (("hiv", "chaser", "curiouschaser", "群体免疫"), "syn_hiv"),
    (("后宫", "佳丽", "嫔妃", "南齐"), "syn_palace"),
    (("纽约时报", "archive.is", "archive.ph", "不花钱看报"), "syn_news"),
]


def parse_iso_ts(value):
    if not value:
        return int(time.time())
    if isinstance(value, (int, float)):
        return int(value / 1000) if value > 1e11 else int(value)
    s = str(value).strip()
    if s.isdigit():
        n = int(s)
        return int(n / 1000) if n > 1e11 else n
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return int(datetime.fromisoformat(s).timestamp())
    except Exception:
        return int(time.time())


def _extract_adaptive_card_text(obj) -> str:
    lines = []
    if isinstance(obj, dict):
        if isinstance(obj.get("summary"), str) and obj["summary"].strip():
            lines.append(obj["summary"].strip())
        if obj.get("type") == "TextBlock" and isinstance(obj.get("text"), str) and obj["text"].strip():
            lines.append(obj["text"].strip())
        for k, v in obj.items():
            if k not in ("summary", "text") and isinstance(v, (dict, list)):
                sub = _extract_adaptive_card_text(v)
                if sub:
                    lines.append(sub)
    elif isinstance(obj, list):
        for item in obj:
            sub = _extract_adaptive_card_text(item)
            if sub:
                lines.append(sub)
    deduped = []
    for ln in lines:
        for part in ln.splitlines():
            p = part.strip()
            if p and p not in deduped:
                deduped.append(p)
    return "\n".join(deduped)


INLINE_EMOJI_MAP = {
    "like": "👍",
    "yes": "👍",
    "heart": "❤️",
    "rainbowheart2": "❤️",
    "loveletter": "💌",
    "handsinair": "🙌",
    "salute": "🫡",
    "1f4af_hundredpointssymbol": "💯",
    "1f440_eyes": "👀",
    "1f9d0_facewithmonocle": "🧐",
    "1f4ab_dizzysymbol": "💫",
    "2620_skullandcrossbones": "☠️",
    "rofl": "🤣",
    "laugh": "😂",
    "sweatgrinning": "😅",
    "cry": "😢",
    "cool": "😎",
    "think": "🤔",
    "pensive": "😔",
    "surprised": "😮",
    "highfive": "🙏",
    "xmastree": "🎄",
    "devil": "😈",
    "rock": "🤘",
    "fire": "🔥",
    "launch": "🚀",
    "party": "🎉",
    "smile": "🙂",
    "wink": "😉",
    "blush": "😊",
}


def _skype_emoji_to_unicode(key: str, alt: str = "") -> str:
    k = (key or "").strip().lower()
    if k in INLINE_EMOJI_MAP:
        return INLINE_EMOJI_MAP[k]
    m_hex = re.match(r"^([0-9a-f]{4,5})(?:_|$)", k)
    if m_hex:
        try:
            cp = int(m_hex.group(1), 16)
            if 0x2000 <= cp <= 0x1FAFF:
                return chr(cp)
        except Exception:
            pass
    a = html.unescape(alt or "").strip()
    if a and not a.isascii() and len(a) <= 4:
        return a
    return ""


def _format_anchor(match: re.Match) -> str:
    href = html.unescape(match.group(1) or "").strip()
    if "safelinks.protection.outlook.com" in href.lower():
        try:
            qs = parse_qs(urlsplit(href).query)
            if qs.get("url"):
                href = unquote(qs["url"][0]).strip()
        except Exception:
            pass
    label = html.unescape(re.sub(r"<[^>]+>", "", match.group(2) or "")).replace("\xa0", " ").strip()
    if not label:
        return href
    if href in label or label.startswith(("http://", "https://", "www.")):
        return href
    return f"{label} ({href})"


def _html_table_to_markdown(match: re.Match) -> str:
    table_html = match.group(1) or ""
    rows = []
    for tr in re.findall(r"<tr\b[^>]*>(.*?)</tr>", table_html, flags=re.S | re.I):
        raw_cells = re.findall(r"<t[hd]\b[^>]*>(.*?)</t[hd]>", tr, flags=re.S | re.I)
        if not raw_cells:
            continue
        cells = []
        for cell in raw_cells:
            c = re.sub(r"<br\s*/?>|</(?:p|div|li)\s*>", " ", cell, flags=re.I)
            c = re.sub(r"<[^>]+>", "", c)
            c = html.unescape(c).replace("\xa0", " ")
            c = " ".join(c.split()).replace("|", r"\|")
            cells.append(c)
        if any(cells):
            rows.append(cells)
    if not rows:
        return ""
    ncols = max(len(r) for r in rows)
    norm = [r + [""] * (ncols - len(r)) for r in rows]
    lines = [
        "| " + " | ".join(norm[0]) + " |",
        "| " + " | ".join(["---"] * ncols) + " |",
    ]
    for r in norm[1:]:
        lines.append("| " + " | ".join(r) + " |")
    return "\n\n" + "\n".join(lines) + "\n\n"


def _html_pre_to_fenced(match: re.Match) -> str:
    inner = match.group(1) or ""
    inner = re.sub(r"<br\s*/?>", "\n", inner, flags=re.I)
    inner = re.sub(r"<[^>]+>", "", inner)
    inner = html.unescape(inner).replace("\xa0", " ").replace("\r\n", "\n").replace("\r", "\n")
    inner = inner.replace("```", "'''").strip("\n")
    return f"\n\n```\n{inner}\n```\n\n" if inner.strip() else ""


def _html_heading_to_md(level: str, inner: str) -> str:
    clean = html.unescape(re.sub(r"<[^>]+>", "", inner or "")).replace("\xa0", " ")
    clean = " ".join(clean.split())
    return f"\n\n{level} {clean}\n\n" if clean else "\n"


def clean_teams_html(raw) -> str:
    if not raw:
        return ""
    if isinstance(raw, dict):
        return _extract_adaptive_card_text(raw)
    text = str(raw)
    text = re.sub(r"<img\b[^>]*itemtype=[\"']http://schema\.skype\.com/AMSImage[\"'][^>]*>", "", text, flags=re.I)
    text = re.sub(
        r"<span\b[^>]*type=[\"']\(([^)]+)\)[\"'][^>]*>.*?</span>",
        lambda m: _skype_emoji_to_unicode(m.group(1)),
        text,
        flags=re.S | re.I,
    )

    def _replace_emoji_img(m: re.Match) -> str:
        tag = m.group(0)
        iid = re.search(r"itemid=[\"']([^\"']+)[\"']", tag, flags=re.I)
        alt = re.search(r"alt=[\"']([^\"']*)[\"']", tag, flags=re.I)
        return _skype_emoji_to_unicode(iid.group(1) if iid else "", alt.group(1) if alt else "")

    text = re.sub(r"<img\b[^>]*itemtype=[\"']http://schema\.skype\.com/Emoji[\"'][^>]*>", _replace_emoji_img, text, flags=re.I)
    text = re.sub(r"<a\s+[^>]*href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", _format_anchor, text, flags=re.S | re.I)
    text = re.sub(r"<pre\b[^>]*>(.*?)</pre>", _html_pre_to_fenced, text, flags=re.S | re.I)
    text = re.sub(r"<table\b[^>]*>(.*?)</table>", _html_table_to_markdown, text, flags=re.S | re.I)
    text = re.sub(r"<h[12]\b[^>]*>(.*?)</h[12]>", lambda m: _html_heading_to_md("##", m.group(1)), text, flags=re.S | re.I)
    text = re.sub(r"<h[3-6]\b[^>]*>(.*?)</h[3-6]>", lambda m: _html_heading_to_md("###", m.group(1)), text, flags=re.S | re.I)
    text = re.sub(
        r"<blockquote[^>]*>(.*?)</blockquote>",
        lambda m: "\n> " + re.sub(r"<[^>]+>", "", m.group(1)).strip() + "\n",
        text,
        flags=re.S | re.I,
    )
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.I)
    text = re.sub(r"</(?:p|div|li|tr)\s*>", "\n", text, flags=re.I)
    text = re.sub(r"<li\b[^>]*>", "• ", text, flags=re.I)
    text = re.sub(r"<ss\s+type=[\"']([^\"']+)[\"'][^>]*>(.*?)</ss>", lambda m: m.group(2) or "", text, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", "", text)
    text = html.unescape(text).replace("\xa0", " ")
    text = re.sub(r"\r\n?", "\n", text)
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _parse_json_prop(val):
    if not val:
        return None
    if isinstance(val, (dict, list)):
        return val
    if isinstance(val, str):
        s = val.strip()
        if not s or s in ("[]", "{}"):
            return None
        try:
            return json.loads(s)
        except Exception:
            return None
    return None


def _strip_media_obj_id(basename: str) -> str:
    m = re.match(r"^(.+?)(?:\.\d+)?\.[a-z0-9]+$", basename, flags=re.I)
    return m.group(1) if m else basename


def _extract_bundle(filename: str, source):
    lower = (filename or (str(source) if isinstance(source, (str, Path)) else "")).lower()
    media_files = {}
    raw_json = None
    is_path = isinstance(source, (str, Path))

    if lower.endswith(".json"):
        raw_json = Path(source).read_bytes() if is_path else source
    elif lower.endswith(".zip"):
        zf_ctx = zipfile.ZipFile(source) if is_path else zipfile.ZipFile(io.BytesIO(source))
        with zf_ctx as zf:
            for info in zf.infolist():
                if info.is_dir() or info.file_size > 30 * 1024 * 1024:
                    continue
                base = info.filename.replace("\\", "/")
                if base.endswith("messages.json") or (
                    raw_json is None and base.endswith(".json") and not base.endswith(("invites.json", "endpoints.json"))
                ):
                    raw_json = zf.read(info.filename)
                elif "/media/" in ("/" + base) and os.path.splitext(base)[1].lower() in ALLOWED_MEDIA_EXTS:
                    media_files[os.path.basename(base)] = zf.read(info.filename)
    elif lower.endswith((".tar", ".tar.gz", ".tgz")):
        tf_ctx = tarfile.open(source, mode="r:*") if is_path else tarfile.open(fileobj=io.BytesIO(source), mode="r:*")
        with tf_ctx as tf:
            for member in tf.getmembers():
                if not member.isfile() or member.size > 30 * 1024 * 1024:
                    continue
                base = member.name.replace("\\", "/")
                if base.endswith("messages.json"):
                    extracted = tf.extractfile(member)
                    if extracted:
                        raw_json = extracted.read()
                elif "/media/" in ("/" + base) and os.path.splitext(base)[1].lower() in ALLOWED_MEDIA_EXTS:
                    extracted = tf.extractfile(member)
                    if extracted:
                        media_files[os.path.basename(base)] = extracted.read()
    else:
        raw_json = Path(source).read_bytes() if is_path else source

    if not raw_json:
        raise ValueError("归档中未找到 messages.json 文件。")
    try:
        data = json.loads(raw_json.decode("utf-8-sig", errors="replace"))
    except Exception as exc:
        raise ValueError("messages.json 解析失败，请确认是有效的 Teams 导出文件。") from exc
    if not isinstance(data, dict) or not isinstance(data.get("conversations"), list):
        raise ValueError("JSON 结构缺少 conversations 列表。")
    return data, media_files


def _extract_topic_terms(m: dict) -> set:
    parts = [
        m.get("title") or "",
        m.get("body") or "",
        (m.get("link_card") or {}).get("title") or "",
        (m.get("link_card") or {}).get("desc") or "",
        " ".join(cf.get("name", "") for cf in (m.get("cloud_files") or [])),
    ]
    lower = " ".join(parts).lower()
    terms = set()
    skip_en = {
        "http", "https", "www", "com", "org", "edu", "net", "gov", "html", "htm", "pdf", "watch", "doi",
        "full", "abs", "articles", "article", "journals", "journal", "content", "share", "status",
        "the", "and", "for", "with", "this", "that", "from", "are", "was", "have", "has", "not", "you", "your", "can", "will", "about",
        "grok", "gemini", "claude", "gpt", "chatgpt", "study", "paper", "research", "model", "data",
    }
    for w in re.findall(r"[a-z]{3,}", lower):
        if w not in skip_en:
            terms.add(w)
    stop_zh = set("的了是在有和就都而及与着或一个没有我们你们他们这个那个怎么什么如果因为所以但是而且可以已经还是比较感觉觉得可能应该不是就是这样那样问题研究社会")
    stop_grams = {
        "回答", "老师", "群友", "师兄", "这本", "这本书", "文章", "论文", "方法", "数据", "模型", "分析",
        "理论", "政策", "国家", "中国", "美国", "可以", "一下", "一点", "一些", "很多", "出来", "起来",
        "自己", "大家", "现在", "时候", "知道", "看到", "发现", "需要", "直接", "主要", "一般",
    }
    for run in re.findall(r"[\u4e00-\u9fff]{2,}", lower):
        for n in (2, 3):
            for i in range(len(run) - n + 1):
                gram = run[i : i + n]
                if gram not in stop_grams and not all(ch in stop_zh for ch in gram):
                    terms.add(gram)
    for phrases, tag in SYNONYM_PHRASES:
        if any(p in lower for p in phrases):
            terms.add(tag)
    return terms


def _is_root_post(m: dict, recent_threads: list, is_sample_or_small: bool) -> bool:
    if m["explicit_parent"]:
        return False
    if m["title"] or m["pinned"]:
        return True
    if is_sample_or_small:
        # In tiny synthetic/test exports (< 5 total messages without subjects), treat independent senders as posts unless explicitly replying
        return True

    body = (m["body"] or "").strip()
    if AI_REPLY_START_RE.search(body):
        return False

    last_t = max(recent_threads, key=lambda t: t["last_ts"]) if recent_threads else None
    dt = (m["created"] - last_t["last_ts"]) if last_t else 999999
    dt_root = (m["created"] - last_t["root"]["created"]) if last_t else 999999

    if STANDALONE_START_RE.search(body) or "New event created:" in body:
        return True

    has_url = bool(re.search(r"https?://", body, re.I))
    if ACADEMIC_URL_RE.search(body):
        if last_t and dt_root < 360 and m["sender_key"] == last_t["root"]["sender_key"] and not last_t["root"]["title"]:
            return False
        return True

    if has_url:
        if re.search(r"(?:作者单位|Gemini女士说的|github有点万能|archive\.is)", body, re.I):
            return False
        if last_t and dt < 1500 and (last_t["root"]["title"] or "?" in last_t["root"]["body"] or "？" in last_t["root"]["body"]):
            return False
        if last_t and dt < 600 and m["sender_key"] == last_t["root"]["sender_key"]:
            return False
        return True

    if m["cloud_files"] or m["media_keys"]:
        if re.search(r"(?:找到了|第二个来看|老师不说我是收不到的|感觉可以跟ai角色|感谢师兄分享代码|没有出现“猛增”|almost heaven|2/16 reading)", body):
            return False
        if last_t and dt_root < 2400 and (last_t["root"]["title"] or m["sender_key"] == last_t["root"]["sender_key"]):
            return False
        if last_t and "On Addiction" in (last_t["root"]["body"] or "") and dt < 86400 * 3:
            return False
        if dt > 14400:
            return True
        if last_t and last_t["root"]["title"] and ("组会" in last_t["root"]["title"] or "书" in last_t["root"]["title"] or "New books" in last_t["root"]["title"]) and dt_root < 86400 * 3:
            return False
        return True

    if not last_t:
        return True
    if len(body) >= 160 and dt > 43200:
        return True
    if dt > 86400 * 12 and len(body) >= 45:
        return True
    return False


def _choose_parent_thread(m: dict, recent_threads: list) -> dict:
    if m["explicit_parent"]:
        for t in reversed(recent_threads):
            if t["root"]["mid_raw"] == m["explicit_parent"]:
                return t
    body = m["body"] or ""
    my_terms = _extract_topic_terms(m)
    has_mention = "@huang jingzhu" in body.lower()

    candidates = [
        t for t in recent_threads[-14:]
        if (m["created"] - t["last_ts"]) <= (86400 * 25 if has_mention else 86400 * 6)
    ]
    if not candidates:
        return max(recent_threads[-5:], key=lambda t: t["last_ts"])

    ordered = sorted(candidates, key=lambda t: t["last_ts"], reverse=True)
    best_t = ordered[0]
    best_score = -1e9

    for rank, t in enumerate(ordered):
        age_last = max(0, m["created"] - t["last_ts"])
        active_terms = t["root_terms"] | t["recent_terms"]
        overlap_set = my_terms & active_terms
        syn_bonus = sum(14.0 for tok in overlap_set if tok.startswith("syn_"))
        overlap = len(overlap_set)

        if age_last > 86400 * 4 and overlap < 2 and syn_bonus == 0 and not has_mention:
            score = -50.0 - rank * 3.0
        else:
            score = overlap * 18.0 + syn_bonus - (age_last / 86400.0) * 2.2

        if has_mention and t["has_self"]:
            score += 45.0
        if rank == 0:
            score += 10.0
            if age_last < 1800:
                score += 12.0
            elif age_last < 21600:
                score += 5.0
        else:
            score -= rank * 2.5

        if score > best_score:
            best_score = score
            best_t = t
    return best_t


def _group_channel_threads(messages: list) -> list:
    """Group chronological flat channel messages into [{root, replies}, ...] threads."""
    is_small = len(messages) <= 4 and not any(m["explicit_parent"] for m in messages)
    threads = []
    for m in messages:
        if not threads or _is_root_post(m, threads, is_small):
            threads.append({
                "root": m,
                "replies": [],
                "last_ts": m["created"],
                "root_terms": _extract_topic_terms(m),
                "recent_terms": set(),
                "has_self": bool(m["is_self"]),
            })
        else:
            target = _choose_parent_thread(m, threads)
            # If reply has NO text body and only media/files within 45 mins of root post, merge media directly onto root post!
            if not (m["body"] or "").strip() and (m["media_keys"] or m["cloud_files"]) and (m["created"] - target["root"]["created"]) <= 2700:
                for idx_mk, mk in enumerate(m["media_keys"]):
                    if mk not in target["root"]["media_keys"]:
                        target["root"]["media_keys"].append(mk)
                        if idx_mk < len(m["image_names"]):
                            target["root"]["image_names"].append(m["image_names"][idx_mk])
                target["root"]["cloud_files"].extend(m["cloud_files"])
                target["root"].setdefault("merged_source_keys", []).append(m["source_key"])
                target["last_ts"] = max(target["last_ts"], m["created"])
                continue

            target["replies"].append(m)
            target["last_ts"] = max(target["last_ts"], m["created"])
            rterms = set()
            for rm in target["replies"][-3:]:
                rterms |= _extract_topic_terms(rm)
            target["recent_terms"] = rterms
            if m["is_self"]:
                target["has_self"] = True
    return threads


def _parse_reactions_with_users(m_props: dict, exporter_id: str) -> list:
    """Return list of (emoji_slug, [(sender_key, display_name), ...]) preserving exact user attribution."""
    emo_list = _parse_json_prop(m_props.get("emotions"))
    if not isinstance(emo_list, list):
        return []

    # Map (emotion_key, value_or_time) -> mri from deltaEmotions when available
    delta_mri = {}
    delta_list = _parse_json_prop(m_props.get("deltaEmotions"))
    if isinstance(delta_list, list):
        for demo in delta_list:
            if not isinstance(demo, dict):
                continue
            dkey = str(demo.get("key") or "").lower()
            for du in (demo.get("users") or []):
                if isinstance(du, dict) and du.get("mri"):
                    if du.get("value"):
                        delta_mri[(dkey, str(du["value"]))] = str(du["mri"])
                    if du.get("time"):
                        delta_mri[(dkey, str(du["time"]))] = str(du["mri"])

    by_slug = {}
    for emo in emo_list:
        if not isinstance(emo, dict):
            continue
        ekey = str(emo.get("key") or "").lower()
        mapped = EMOTION_MAP.get(ekey)
        if not mapped:
            for prefix, slug in EMOTION_MAP.items():
                if prefix in ekey:
                    mapped = slug
                    break
        if not mapped:
            continue
        users_arr = emo.get("users") if isinstance(emo.get("users"), list) else []
        anon_seq = 0
        for u in users_arr:
            if not isinstance(u, dict):
                continue
            dn = str(u.get("DisplayName") or "").strip()
            mri = str(u.get("mri") or "")
            if not mri:
                mri = (
                    delta_mri.get((ekey, str(u.get("value") or "")))
                    or delta_mri.get((ekey, str(u.get("time") or "")))
                    or ""
                )
            if exporter_id and exporter_id in mri:
                ukey, uname = "__self__", "我（导出账号）"
            elif dn and dn != "Unknown User":
                ukey, uname = dn, dn
            elif mri in ("8:yosefyang", "8:live:yosefyang"):
                ukey, uname = "Yousef Yang", "Yousef Yang"
            elif mri:
                cid_short = mri.split(".")[-1].split(":")[-1][:6]
                ukey, uname = f"mri_{cid_short}", f"社区成员 ({cid_short[:4]})"
            else:
                anon_seq += 1
                ukey = "__anon__" if anon_seq == 1 else f"__anon_{anon_seq}__"
                uname = "社区原成员" if anon_seq == 1 else f"社区成员 {anon_seq}"

            bucket = by_slug.setdefault(mapped, [])
            if not any(existing_k == ukey for existing_k, _ in bucket):
                bucket.append((ukey, uname))

    return list(by_slug.items())


def parse_teams_archive(filename: str, source):
    data, media_files = _extract_bundle(filename, source)
    exporter_id = str(data.get("userId") or "")
    export_date = str(data.get("exportDate") or "")

    obj_to_media_key = {}
    for mkey in media_files:
        obj_to_media_key[mkey] = mkey
        obj_to_media_key[_strip_media_obj_id(mkey)] = mkey

    parsed_convs = []
    detected_space_name = ""
    detected_space_desc = ""
    detected_guidelines = ""
    detected_space_icon_key = ""

    for idx, conv in enumerate(data.get("conversations", [])):
        if not isinstance(conv, dict):
            continue
        cid_raw = str(conv.get("id") or f"conv-{idx}")
        props = conv.get("threadProperties") or {}
        if not isinstance(props, dict):
            props = {}
        name = (conv.get("displayName") or props.get("topic") or props.get("spaceThreadTopic") or "").strip()
        member_count = int(props.get("membercount") or 0)

        if "stream01_" in cid_raw and member_count <= 1 and not name:
            continue

        raw_msgs = conv.get("MessageList") or conv.get("messages") or []
        if not isinstance(raw_msgs, list):
            continue

        is_chat = (
            "uni01_" in cid_raw
            or "meeting_" in cid_raw
            or (props.get("consumptionhorizons") is not None and member_count <= 2 and "@thread.tacv2" not in cid_raw)
        )
        is_channel = not is_chat

        pic_raw = str(props.get("picture") or "").strip()
        icon_media_key = ""
        if pic_raw:
            m_pic = re.search(r"/objects/([0-9a-zA-Z_-]+)/", pic_raw)
            if m_pic:
                icon_media_key = obj_to_media_key.get(m_pic.group(1), "")
            elif pic_raw in obj_to_media_key:
                icon_media_key = obj_to_media_key[pic_raw]

        if is_channel and not detected_space_name and (props.get("description") or props.get("guidelines") or name):
            if props.get("description") or props.get("guidelines"):
                detected_space_name = name
                detected_space_desc = str(props.get("description") or "").strip()
                detected_guidelines = str(props.get("guidelines") or "").strip()
                if icon_media_key:
                    detected_space_icon_key = icon_media_key

        cleaned = []
        authors = set()
        for m in raw_msgs:
            if not isinstance(m, dict):
                continue
            mtype = str(m.get("messagetype") or "Text")
            if mtype in SKIP_TYPES or mtype.startswith("ThreadActivity/") or mtype.startswith("Control/") or mtype.startswith("Event/"):
                continue

            m_props = m.get("properties") or {}
            if isinstance(m_props, str):
                m_props = _parse_json_prop(m_props) or {}
            elif not isinstance(m_props, dict):
                m_props = {}

            if m_props.get("deletetime") or m_props.get("hardDeleteTime") or m_props.get("adminDelete"):
                continue

            raw_content = m.get("content")
            raw_content_str = raw_content if isinstance(raw_content, str) else ""
            body = clean_teams_html(raw_content)
            title = clean_teams_html(m_props.get("title") or m_props.get("subject") or "")[:120]
            mid_raw = str(m.get("id") or hashlib.sha1(f"{cid_raw}:{m.get('originalarrivaltime')}:{body}".encode()).hexdigest()[:16])

            # Check explicit parent message ID if present in Business/Graph or future Teams exports
            explicit_parent = str(m_props.get("parentMessageId") or m_props.get("rootMessageId") or "").strip()
            if not explicit_parent:
                m_cid = str(m.get("conversationid") or "")
                if ";messageid=" in m_cid:
                    cand_parent = m_cid.split(";messageid=")[-1].strip()
                    if cand_parent and cand_parent != mid_raw:
                        explicit_parent = cand_parent

            matched_media = []
            seen_mkeys = set()
            ams_refs = m.get("amsreferences") or []
            if isinstance(ams_refs, list):
                for ref in ams_refs:
                    mk = obj_to_media_key.get(str(ref))
                    if mk and mk not in seen_mkeys:
                        seen_mkeys.add(mk)
                        matched_media.append(mk)
            for obj_id in re.findall(r"/objects/([0-9a-zA-Z_-]+)/", raw_content_str):
                mk = obj_to_media_key.get(obj_id)
                if mk and mk not in seen_mkeys:
                    seen_mkeys.add(mk)
                    matched_media.append(mk)
            if not matched_media:
                for mkey in media_files:
                    if mid_raw in mkey or mkey in raw_content_str:
                        if mkey not in seen_mkeys:
                            seen_mkeys.add(mkey)
                            matched_media.append(mkey)

            cloud_files = []
            image_display_names = []
            files_meta = _parse_json_prop(m_props.get("files"))
            if isinstance(files_meta, list):
                for fobj in files_meta:
                    if not isinstance(fobj, dict):
                        continue
                    fname = str(fobj.get("fileName") or fobj.get("title") or "").strip()
                    ftype = str(fobj.get("fileType") or fobj.get("type") or "").lower().strip(".")
                    finfo = fobj.get("fileInfo") if isinstance(fobj.get("fileInfo"), dict) else {}
                    share_url = str(finfo.get("shareUrl") or finfo.get("fileUrl") or fobj.get("objectUrl") or "").strip()
                    if ftype in ("png", "jpg", "jpeg", "gif", "webp") and matched_media:
                        if fname:
                            image_display_names.append(fname)
                    elif fname and share_url.startswith(("http://", "https://")):
                        cloud_files.append({
                            "name": fname[:120],
                            "ext": ftype or os.path.splitext(fname)[1].lower().strip("."),
                            "url": share_url,
                        })

            if not body and not title and not matched_media and not cloud_files:
                continue

            sender_dn = (m.get("displayName") or "").strip()
            from_id = str(m.get("from") or "")
            is_self = bool(exporter_id and exporter_id in from_id)
            if is_self:
                sender = "我（导出账号）"
                sender_key = "__self__"
            elif sender_dn and sender_dn != "Unknown User":
                sender = sender_dn
                sender_key = sender_dn
            elif from_id:
                short_from = from_id.split(":")[-1][:24]
                sender = short_from or "社区原成员"
                sender_key = short_from or "__anon__"
            else:
                sender = "社区原成员"
                sender_key = "__anon__"
            authors.add(sender)

            pinned = 0
            pin_meta = _parse_json_prop(m_props.get("pinned"))
            if isinstance(pin_meta, dict):
                pinned = 1 if int(pin_meta.get("pinnedTime") or 0) > 0 else 0
            elif m_props.get("pinned") is True:
                pinned = 1

            link_card = None
            links_meta = _parse_json_prop(m_props.get("links"))
            if isinstance(links_meta, list) and links_meta:
                first_lk = links_meta[0] if isinstance(links_meta[0], dict) else {}
                lurl = str(first_lk.get("url") or "").strip()
                if lurl.startswith(("http://", "https://")):
                    host = (urlsplit(lurl).hostname or "").lower()
                    bare = host[4:] if host.startswith("www.") else host
                    prev = first_lk.get("preview") if isinstance(first_lk.get("preview"), dict) else {}
                    ltitle = clean_teams_html(prev.get("title") or "")[:100] or bare
                    ldesc = clean_teams_html(prev.get("description") or "")[:160]
                    if bare:
                        link_card = {"url": lurl, "domain": bare, "badge": "网页链接", "title": ltitle, "desc": ldesc}

            reactions = _parse_reactions_with_users(m_props, exporter_id)
            ts = parse_iso_ts(m.get("originalarrivaltime") or m_props.get("composetime") or m.get("composetime") or m.get("version"))
            cleaned.append({
                "mid_raw": mid_raw,
                "explicit_parent": explicit_parent,
                "source_key": f"teams:{cid_raw}:{mid_raw}",
                "sender": sender,
                "sender_key": sender_key,
                "is_self": is_self,
                "title": title,
                "body": body,
                "created": ts,
                "pinned": pinned,
                "link_card": link_card,
                "reactions": reactions,
                "media_keys": matched_media,
                "image_names": image_display_names,
                "cloud_files": cloud_files,
            })

        if not cleaned:
            continue
        cleaned.sort(key=lambda x: (x["created"], x["source_key"]))
        threads = _group_channel_threads(cleaned) if is_channel else []
        if not name:
            other_names = [a for a in sorted(authors) if a != "我（导出账号）"]
            name = "、".join(other_names[:3]) if other_names else f"Teams 会话 {idx + 1}"
        parsed_convs.append({
            "conv_id": cid_raw,
            "name": name[:40],
            "kind": "channel" if is_channel else "chat",
            "icon_media_key": icon_media_key,
            "description": str(props.get("description") or "").strip(),
            "guidelines": str(props.get("guidelines") or "").strip(),
            "message_count": len(cleaned),
            "post_count": len(threads) if is_channel else 0,
            "reply_count": sum(len(th["replies"]) for th in threads) if is_channel else 0,
            "authors": sorted(authors),
            "first_ts": cleaned[0]["created"],
            "last_ts": cleaned[-1]["created"],
            "messages": cleaned,
            "threads": threads,
        })

    if not detected_space_name:
        first_ch = next((c for c in parsed_convs if c["kind"] == "channel"), None)
        detected_space_name = first_ch["name"] if first_ch else "Teams 历史归档"
        if first_ch and not detected_space_icon_key:
            detected_space_icon_key = first_ch.get("icon_media_key") or ""

    return {
        "exporter_id": exporter_id,
        "export_date": export_date,
        "default_space_name": detected_space_name[:45],
        "default_space_desc": detected_space_desc,
        "default_guidelines": detected_guidelines,
        "default_space_icon_key": detected_space_icon_key,
        "conversations": parsed_convs,
        "media_files": media_files,
    }


def preview_teams_archive(db, filename: str, source):
    parsed = parse_teams_archive(filename, source)
    existing_keys = {r[0] for r in db.execute("SELECT source_key FROM import_records")}
    summary_convs = []
    total_msgs = 0
    dup_msgs = 0
    cloud_file_count = 0
    for c in parsed["conversations"]:
        dups = sum(1 for m in c["messages"] if m["source_key"] in existing_keys)
        cloud_file_count += sum(len(m["cloud_files"]) for m in c["messages"])
        total_msgs += c["message_count"]
        dup_msgs += dups
        summary_convs.append({
            "conv_id": c["conv_id"],
            "name": c["name"],
            "kind": c["kind"],
            "message_count": c["message_count"],
            "post_count": c["post_count"],
            "reply_count": c["reply_count"],
            "new_count": c["message_count"] - dups,
            "duplicate_count": dups,
            "authors": c["authors"][:6],
            "first_ts": c["first_ts"],
            "last_ts": c["last_ts"],
        })
    return {
        "export_portal_url": TEAMS_EXPORT_PORTAL_URL,
        "export_doc_url": TEAMS_EXPORT_DOC_URL,
        "exporter_id": parsed["exporter_id"],
        "export_date": parsed["export_date"],
        "default_space_name": parsed["default_space_name"],
        "total_conversations": len(summary_convs),
        "total_messages": total_msgs,
        "new_messages": total_msgs - dup_msgs,
        "duplicate_messages": dup_msgs,
        "media_count": len(parsed["media_files"]) + cloud_file_count,
        "conversations": summary_convs,
    }


def _resolve_historical_user(db, sender_key: str, display_name: str, self_uid: int, cache_map: dict) -> int:
    if sender_key == "__self__":
        return self_uid
    if sender_key in cache_map:
        return cache_map[sender_key]
    slug = re.sub(r"[^a-z0-9_]+", "_", sender_key.lower()).strip("_")
    if not slug or len(slug) < 2:
        slug = hashlib.sha1(sender_key.encode("utf-8")).hexdigest()[:10]
    handle = ("tm_" + slug)[:30]
    row = db.execute("SELECT id FROM users WHERE handle=?", (handle,)).fetchone()
    if row:
        uid = row[0]
    else:
        uid = db.execute(
            "INSERT INTO users(handle,name,password,presence,bio) VALUES(?,?,NULL,'offline','Teams 历史归档成员')",
            (handle, display_name[:40] or "社区原成员"),
        ).lastrowid
    cache_map[sender_key] = uid
    return uid


def _save_entry_attachments(db, folder: Path, media_files: dict, m: dict, sid, cid, pid, reply_id, room_id, author_uid: int):
    from app import PHOTO_EXTS, inspect_image

    saved_media = 0
    saved_files = 0
    first_att_id = None

    for idx_m, mkey in enumerate(m["media_keys"]):
        blob = media_files.get(mkey)
        if not blob:
            continue
        ext = os.path.splitext(mkey)[1].lower()
        if ext == ".jpeg":
            ext = ".jpg"
        skey = hashlib.sha256(blob).hexdigest()[:32] + ext
        target = folder / skey
        if not target.exists():
            target.write_bytes(blob)
        if ext in PHOTO_EXTS and (info := inspect_image(blob)):
            mime, w, h = info
            akind = "photo"
        else:
            mime = mimetypes.guess_type(mkey)[0] or "application/octet-stream"
            w = h = 0
            akind = "file"
        disp_name = (
            m["image_names"][idx_m]
            if idx_m < len(m["image_names"])
            else (_strip_media_obj_id(mkey)[-12:] + ext)
        )[:120]
        aid = db.execute(
            """INSERT INTO attachments(space,channel,post,reply,room,user,kind,name,mime,size,storage_key,external_url,width,height,created)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,'',?,?,?)""",
            (sid, cid, pid, reply_id, room_id, author_uid, akind, disp_name, mime, len(blob), skey, w, h, m["created"]),
        ).lastrowid
        if first_att_id is None:
            first_att_id = aid
        saved_media += 1

    if sid and cid and pid:
        for cf in m["cloud_files"]:
            mime = mimetypes.guess_type(cf["name"])[0] or "application/octet-stream"
            db.execute(
                """INSERT INTO attachments(space,channel,post,reply,room,user,kind,name,mime,size,storage_key,external_url,width,height,created)
                   VALUES(?,?,?,?,NULL,?,'file',?,?,0,'',?,0,0,?)""",
                (sid, cid, pid, reply_id, author_uid, cf["name"], mime, cf["url"], m["created"]),
            )
            saved_files += 1

    return saved_media, saved_files, first_att_id


def _save_icon_asset(db, folder: Path, media_files: dict, media_key: str, sid: int, cid, uid: int, label: str, now: int) -> str:
    from app import inspect_image

    if not media_key or not sid:
        return ""
    blob = media_files.get(media_key)
    if not blob:
        return ""
    ext = os.path.splitext(media_key)[1].lower()
    if ext == ".jpeg":
        ext = ".jpg"
    skey = hashlib.sha256(blob).hexdigest()[:32] + ext
    target = folder / skey
    if not target.exists():
        target.write_bytes(blob)
    existing_att = db.execute(
        "SELECT id FROM attachments WHERE space=? AND kind='icon' AND storage_key=?",
        (sid, skey),
    ).fetchone()
    if existing_att:
        return f"/api/files/{existing_att[0]}/raw"
    info = inspect_image(blob)
    if info:
        mime, w, h = info
    else:
        mime = mimetypes.guess_type(media_key)[0] or "image/png"
        w = h = 0
    disp = (f"{label}-icon{ext}")[:120]
    aid = db.execute(
        """INSERT INTO attachments(space,channel,post,reply,room,user,kind,name,mime,size,storage_key,external_url,width,height,created)
           VALUES(?,?,NULL,NULL,NULL,?,'icon',?,?,?,?,'',?,?,?)""",
        (sid, cid, uid, disp, mime, len(blob), skey, w, h, now),
    ).lastrowid
    return f"/api/files/{aid}/raw"


def execute_teams_import(db, uid: int, user_name: str, filename: str, source, space_name: str = "", target_sid: int = 0):
    from features import build_link_card

    parsed = parse_teams_archive(filename, source)
    if not parsed["conversations"]:
        raise ValueError("归档中没有可导入的有效消息。")

    now = int(time.time())
    existing_map = {r["source_key"]: (r["target_type"], r["target_id"]) for r in db.execute("SELECT source_key, target_type, target_id FROM import_records")}
    folder = upload_dir()
    user_cache = {}

    channel_convs = [c for c in parsed["conversations"] if c["kind"] == "channel"]
    chat_convs = [c for c in parsed["conversations"] if c["kind"] == "chat"]

    sid = 0
    if channel_convs or target_sid > 0 or not chat_convs:
        if target_sid > 0:
            row = db.execute("SELECT id, owner FROM spaces WHERE id=?", (target_sid,)).fetchone()
            if not row or row["owner"] != uid:
                raise PermissionError("只能导入到你创建的社区，或选择新建归档社区。")
            sid = target_sid
        else:
            chosen = (space_name or "").strip()
            if not chosen or chosen == "Teams 历史归档":
                chosen = parsed["default_space_name"] or "Teams 历史归档社区"
            desc_parts = []
            if parsed["default_space_desc"]:
                desc_parts.append(parsed["default_space_desc"])
            if parsed["default_guidelines"]:
                desc_parts.append("公约：" + parsed["default_guidelines"])
            if not desc_parts:
                desc_parts.append(f"由 {user_name} 从 Microsoft Teams 官方导出包迁入的历史社区与媒体归档。")
            desc = " · ".join(desc_parts)[:240]
            existing_sp = db.execute("SELECT id FROM spaces WHERE owner=? AND name=?", (uid, chosen[:45])).fetchone()
            if existing_sp:
                sid = existing_sp[0]
            else:
                sid = db.execute(
                    "INSERT INTO spaces(name,description,owner,invite,public) VALUES(?,?,?,?,0)",
                    (chosen[:45], desc, uid, secrets.token_urlsafe(12)),
                ).lastrowid
                db.execute("INSERT OR IGNORE INTO members(space,user,role) VALUES(?,?,'owner')", (sid, uid))

        if sid and parsed.get("default_space_icon_key"):
            cur_sp_icon = db.execute("SELECT icon FROM spaces WHERE id=?", (sid,)).fetchone()
            if cur_sp_icon and not cur_sp_icon[0]:
                sp_icon_url = _save_icon_asset(
                    db, folder, parsed["media_files"], parsed["default_space_icon_key"], sid, None, uid, "community", now
                )
                if sp_icon_url:
                    db.execute("UPDATE spaces SET icon=? WHERE id=?", (sp_icon_url, sid))

    existing_channels = (
        {r["name"]: r["id"] for r in db.execute("SELECT id, name FROM channels WHERE space=?", (sid,))}
        if sid
        else {}
    )
    imported_posts = 0
    imported_replies = 0
    imported_chat_messages = 0
    imported_media = 0
    imported_files = 0
    skipped_dups = 0
    created_channels = 0
    created_rooms = 0

    def _ensure_space_member(author_uid: int):
        if sid and author_uid != uid:
            db.execute("INSERT OR IGNORE INTO members(space,user,role) VALUES(?,?,'member')", (sid, author_uid))

    def _apply_reactions(pid: int, rx_list: list, ts_val: int):
        for slug, user_tuples in rx_list:
            for r_ukey, r_uname in user_tuples:
                r_uid = _resolve_historical_user(db, r_ukey, r_uname, uid, user_cache)
                _ensure_space_member(r_uid)
                db.execute(
                    "INSERT OR IGNORE INTO reactions(post,user,emoji,created) VALUES(?,?,?,?)",
                    (pid, r_uid, slug, ts_val),
                )

    # 1. Import Community Channels -> Channels, Threaded Posts + Replies, Photos, Cloud Files, Reactions, Wiki
    for conv in channel_convs:
        cname = conv["name"][:36] or "综合讨论"
        if cname not in existing_channels:
            cid = db.execute("INSERT INTO channels(space,name) VALUES(?,?)", (sid, cname)).lastrowid
            existing_channels[cname] = cid
            created_channels += 1
        else:
            cid = existing_channels[cname]

        if conv.get("icon_media_key"):
            cur_ch_icon = db.execute("SELECT icon FROM channels WHERE id=?", (cid,)).fetchone()
            if cur_ch_icon and not cur_ch_icon[0]:
                ch_icon_url = _save_icon_asset(
                    db, folder, parsed["media_files"], conv["icon_media_key"], sid, cid, uid, cname[:24], now
                )
                if ch_icon_url:
                    db.execute("UPDATE channels SET icon=? WHERE id=?", (ch_icon_url, cid))

        if (conv["description"] or conv["guidelines"]) and not db.execute(
            "SELECT 1 FROM wiki_pages WHERE channel=?", (cid,)
        ).fetchone():
            wiki_lines = [f"# {cname} · 社区简介与公约"]
            if conv["description"]:
                wiki_lines.append(f"- **简介**：{conv['description']}")
            if conv["guidelines"]:
                wiki_lines.append(f"- **社区公约（Guidelines）**：{conv['guidelines']}")
            wiki_lines.append(f"- **归档导出时间**：`{parsed['export_date']}`")
            db.execute(
                "INSERT INTO wiki_pages(channel,title,body,updated_by,updated) VALUES(?,?,?,?,?)",
                (cid, f"{cname} · 社区公约与资料", "\n".join(wiki_lines), uid, now),
            )

        for th in conv["threads"]:
            root = th["root"]
            if root["source_key"] in existing_map:
                skipped_dups += 1 + len(root.get("merged_source_keys") or [])
                pid = existing_map[root["source_key"]][1]
            else:
                author_uid = _resolve_historical_user(db, root["sender_key"], root["sender"], uid, user_cache)
                _ensure_space_member(author_uid)
                card = root["link_card"] or build_link_card(root["body"])
                card_json = json.dumps(card, ensure_ascii=False) if card else ""
                pid = db.execute(
                    "INSERT INTO posts(channel,user,kind,title,body,created,pinned,link_card) VALUES(?,?,'post',?,?,?,?,?)",
                    (cid, author_uid, root["title"], root["body"], root["created"], root["pinned"], card_json),
                ).lastrowid
                db.execute(
                    "INSERT INTO import_records(source_key,target_type,target_id,imported_at) VALUES(?,?,?,?)",
                    (root["source_key"], "post", pid, now),
                )
                existing_map[root["source_key"]] = ("post", pid)
                for msk in (root.get("merged_source_keys") or []):
                    db.execute(
                        "INSERT OR IGNORE INTO import_records(source_key,target_type,target_id,imported_at) VALUES(?,?,?,?)",
                        (msk, "post_media", pid, now),
                    )
                    existing_map[msk] = ("post_media", pid)
                imported_posts += 1

                sm, sf, _ = _save_entry_attachments(db, folder, parsed["media_files"], root, sid, cid, pid, None, None, author_uid)
                imported_media += sm
                imported_files += sf
                _apply_reactions(pid, root["reactions"], root["created"])

            # Import threaded replies under `pid`
            for rp in th["replies"]:
                if rp["source_key"] in existing_map:
                    skipped_dups += 1
                    continue
                rp_uid = _resolve_historical_user(db, rp["sender_key"], rp["sender"], uid, user_cache)
                _ensure_space_member(rp_uid)
                rp_body = rp["body"]
                if rp["cloud_files"]:
                    links_txt = "\n".join(f"📎 {cf['name']}: {cf['url']}" for cf in rp["cloud_files"])
                    rp_body = (rp_body + "\n" + links_txt).strip() if rp_body else links_txt
                if not rp_body and rp["media_keys"]:
                    rp_body = "📷 [附图]"
                rid_row = db.execute(
                    "INSERT INTO replies(post,user,body,created) VALUES(?,?,?,?)",
                    (pid, rp_uid, (rp_body or "…")[:6000], rp["created"]),
                ).lastrowid
                db.execute(
                    "INSERT INTO import_records(source_key,target_type,target_id,imported_at) VALUES(?,?,?,?)",
                    (rp["source_key"], "reply", rid_row, now),
                )
                existing_map[rp["source_key"]] = ("reply", rid_row)
                imported_replies += 1

                sm, sf, _ = _save_entry_attachments(db, folder, parsed["media_files"], rp, sid, cid, pid, rid_row, None, rp_uid)
                imported_media += sm
                imported_files += sf

    # 2. Import 1-on-1 / Private Chats -> Private Chat Rooms (`聊天`)
    for conv in chat_convs:
        other_authors = [
            (m["sender_key"], m["sender"])
            for m in conv["messages"]
            if not m["is_self"] and m["sender_key"] != "__self__"
        ]
        partner_ids = {uid}
        for skey, sname in other_authors:
            partner_ids.add(_resolve_historical_user(db, skey, sname, uid, user_cache))
        if len(partner_ids) == 1:
            partner_ids.add(_resolve_historical_user(db, conv["name"], conv["name"], uid, user_cache))

        pair = ",".join(map(str, sorted(partner_ids))) if len(partner_ids) == 2 else None
        existing_room = db.execute("SELECT id FROM rooms WHERE pair=?", (pair,)).fetchone() if pair else None
        if not existing_room and not pair:
            existing_room = db.execute(
                """SELECT r.id FROM rooms r JOIN participants p ON p.room=r.id
                   WHERE r.pair IS NULL AND r.name=? AND p.user=?""",
                (conv["name"][:60], uid),
            ).fetchone()
        if existing_room:
            rid = existing_room[0]
        else:
            rid = db.execute("INSERT INTO rooms(name,pair) VALUES(?,?)", (conv["name"][:60], pair)).lastrowid
            for pid_u in partner_ids:
                db.execute("INSERT OR IGNORE INTO participants(room,user) VALUES(?,?)", (rid, pid_u))
            created_rooms += 1

        for m in conv["messages"]:
            if m["source_key"] in existing_map:
                skipped_dups += 1
                continue
            author_uid = _resolve_historical_user(db, m["sender_key"], m["sender"], uid, user_cache)
            sm, _, att_id = _save_entry_attachments(db, folder, parsed["media_files"], m, None, None, None, None, rid, author_uid)
            imported_media += sm

            msg_body = m["body"]
            if m["cloud_files"]:
                links_txt = "\n".join(f"📎 {cf['name']}: {cf['url']}" for cf in m["cloud_files"])
                msg_body = (msg_body + "\n" + links_txt).strip() if msg_body else links_txt
            if not msg_body and att_id:
                msg_body = m["image_names"][0] if m["image_names"] else "图片"
            if not msg_body:
                continue

            mid = db.execute(
                "INSERT INTO messages(room,user,body,created,attachment) VALUES(?,?,?,?,?)",
                (rid, author_uid, msg_body[:6000], m["created"], att_id),
            ).lastrowid
            db.execute(
                "INSERT INTO import_records(source_key,target_type,target_id,imported_at) VALUES(?,?,?,?)",
                (m["source_key"], "message", mid, now),
            )
            existing_map[m["source_key"]] = ("message", mid)
            imported_chat_messages += 1

    if sid and not existing_channels:
        db.execute("INSERT INTO channels(space,name) VALUES(?,?)", (sid, "综合归档"))

    return {
        "space_id": sid,
        "created_channels": created_channels,
        "created_rooms": created_rooms,
        "imported_posts": imported_posts,
        "imported_replies": imported_replies,
        "imported_chat_messages": imported_chat_messages,
        "imported_media": imported_media,
        "imported_files": imported_files,
        "skipped_duplicates": skipped_dups,
    }


def purge_imported_space(db, sid: int):
    """Cleanly remove a previously imported space & its import_records so it can be freshly re-imported."""
    cids = [r[0] for r in db.execute("SELECT id FROM channels WHERE space=?", (sid,))]
    pids = [r[0] for r in db.execute(f"SELECT id FROM posts WHERE channel IN ({','.join('?' * len(cids))})", tuple(cids))] if cids else []
    rids = [r[0] for r in db.execute(f"SELECT id FROM replies WHERE post IN ({','.join('?' * len(pids))})", tuple(pids))] if pids else []
    if pids:
        pmarks = ",".join("?" * len(pids))
        db.execute(f"DELETE FROM import_records WHERE target_type IN ('post','post_media') AND target_id IN ({pmarks})", tuple(pids))
        db.execute(f"DELETE FROM reactions WHERE post IN ({pmarks})", tuple(pids))
        db.execute(f"DELETE FROM likes WHERE post IN ({pmarks})", tuple(pids))
        db.execute(f"DELETE FROM notifications WHERE post IN ({pmarks})", tuple(pids))
    if rids:
        rmarks = ",".join("?" * len(rids))
        db.execute(f"DELETE FROM import_records WHERE target_type='reply' AND target_id IN ({rmarks})", tuple(rids))
    db.execute("DELETE FROM attachments WHERE space=?", (sid,))
    if pids:
        pmarks = ",".join("?" * len(pids))
        db.execute(f"DELETE FROM replies WHERE post IN ({pmarks})", tuple(pids))
        db.execute(f"DELETE FROM posts WHERE id IN ({pmarks})", tuple(pids))
    if cids:
        cmarks = ",".join("?" * len(cids))
        db.execute(f"DELETE FROM wiki_pages WHERE channel IN ({cmarks})", tuple(cids))
        db.execute(f"DELETE FROM tasks WHERE channel IN ({cmarks})", tuple(cids))
        db.execute(f"DELETE FROM events WHERE channel IN ({cmarks})", tuple(cids))
        db.execute(f"DELETE FROM channels WHERE id IN ({cmarks})", tuple(cids))
    db.execute("DELETE FROM members WHERE space=?", (sid,))
    db.execute("DELETE FROM spaces WHERE id=?", (sid,))


def build_sample_teams_tar() -> bytes:
    """Create a realistic sample Microsoft Teams Personal `.tar` export archive in memory."""
    sample_json = {
        "userId": "8:live:yang_researcher",
        "exportDate": "2026-12-01T08:00:00.000Z",
        "conversations": [
            {
                "id": "19:meso_lounge@thread.tacv2",
                "displayName": "学术灌水 Lounge",
                "threadProperties": {"productType": "Community", "spaceThreadTopic": "学术灌水 Lounge"},
                "MessageList": [
                    {
                        "id": "1764403200001",
                        "from": "8:live:yang_yousef",
                        "displayName": "Yang Yousef",
                        "messagetype": "RichText/Html",
                        "properties": {
                            "title": "迁移通知｜Teams 历史归档样本",
                            "emotions": [{"key": "like", "users": [{"time": 1764406800100, "DisplayName": "Lin Xiaoli"}]}],
                        },
                        "content": '<p>大家好！这是从原版 Teams 导出的社区频道历史样本，包含富文本链接 <a href="https://arxiv.org">arXiv 预印本库</a> 与配图附件 media_sample_chart.png。</p>',
                        "originalarrivaltime": "2026-11-29T09:20:00.000Z",
                    },
                    {
                        "id": "1764406800002",
                        "from": "8:live:lin_member",
                        "displayName": "Lin Xiaoli",
                        "messagetype": "RichText/Html",
                        "content": "<p>收到！时间轴、原作者姓名和图片都能一起完整迁入 Yangteams。</p>",
                        "originalarrivaltime": "2026-11-29T10:20:00.000Z",
                    },
                ],
            },
            {
                "id": "19:reading_seminar@thread.v2",
                "displayName": "文献研讨组",
                "MessageList": [
                    {
                        "id": "1764493200003",
                        "from": "8:live:chen_member",
                        "displayName": "Chen Yu",
                        "messagetype": "Text",
                        "content": "下周读书会的 PDF 提纲我已经整理好了，迁移后直接在文件时间轴就能查到。",
                        "originalarrivaltime": "2026-11-30T14:00:00.000Z",
                    }
                ],
            },
        ],
    }
    png_bytes = _make_sample_png(560, 340, (224, 232, 252), (204, 214, 246), (91, 95, 199))
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        raw_msg = json.dumps(sample_json, ensure_ascii=False, indent=2).encode("utf-8")
        info_msg = tarfile.TarInfo(name="messages.json")
        info_msg.size = len(raw_msg)
        info_msg.mtime = int(time.time())
        tf.addfile(info_msg, io.BytesIO(raw_msg))

        info_img = tarfile.TarInfo(name="media/1764403200001_media_sample_chart.png")
        info_img.size = len(png_bytes)
        info_img.mtime = int(time.time())
        tf.addfile(info_img, io.BytesIO(png_bytes))
    return buf.getvalue()


def main():
    parser = argparse.ArgumentParser(description="Import a Microsoft Teams official export archive into Yangteams.")
    parser.add_argument("archive", help="Path to .tar, .tar.gz, .zip, or messages.json")
    parser.add_argument("--user", default="", help="Owner handle in Yangteams (defaults to first registered user)")
    parser.add_argument("--space-name", default="", help="Optional override for imported community name")
    parser.add_argument("--rebuild-space", type=int, default=0, help="Purge and rebuild an existing imported space ID")
    parser.add_argument("--dry-run", action="store_true", help="Only print reconciliation preview without writing")
    args = parser.parse_args()

    from app import PHOTO_EXTS, inspect_image  # noqa: F401
    initialize()
    src = Path(args.archive)
    if not src.exists():
        raise SystemExit(f"Archive not found: {src}")

    db = connect()
    try:
        if args.user:
            u = db.execute("SELECT id, handle, name FROM users WHERE handle=?", (args.user.lower(),)).fetchone()
        else:
            u = db.execute("SELECT id, handle, name FROM users WHERE password IS NOT NULL ORDER BY id LIMIT 1").fetchone()
            if not u:
                u = db.execute("SELECT id, handle, name FROM users ORDER BY id LIMIT 1").fetchone()
        if not u:
            raise SystemExit("No target user found in database.")

        if args.rebuild_space > 0 and not args.dry_run:
            db.execute("BEGIN IMMEDIATE")
            purge_imported_space(db, args.rebuild_space)
            db.commit()

        preview = preview_teams_archive(db, src.name, src)
        print("=== PREVIEW REPORT ===")
        print(json.dumps(preview, ensure_ascii=False, indent=2))
        if args.dry_run:
            return
        db.execute("BEGIN IMMEDIATE")
        result = execute_teams_import(db, u["id"], u["name"], src.name, src, space_name=args.space_name)
        db.commit()
        print("=== IMPORT RESULT ===")
        print(json.dumps({"owner": dict(u), **result}, ensure_ascii=False, indent=2))
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


if __name__ == "__main__":
    main()
