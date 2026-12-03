"""Build offline Fluent 3D sprite sheets and a pinned animation index from official Git checkouts."""
import argparse
import hashlib
import json
import re
import shutil
import subprocess
from pathlib import Path

from PIL import Image

TONES = ["Default", "Light", "Medium-Light", "Medium", "Medium-Dark", "Dark"]
OUTPUT = Path(__file__).resolve().parents[1] / "static" / "emoji"
SIDE = 8
CELL = 64


def files(repo, kind):
    listing = subprocess.check_output(["git", "-C", str(repo), "ls-tree", "-rz", "--name-only", "HEAD"])
    result = {}
    for path in listing.decode().split("\0"):
        parts = path.split("/")
        if len(parts) in (4, 5) and parts[-2].lower() == kind and path.lower().endswith(".png"):
            result[(parts[1], parts[2] if len(parts) == 5 else "Default")] = path
    return result


def build(static, animated):
    stills, motion = files(static, "3d"), files(animated, "animated")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    catalog, ids, sheets = [], set(), []
    for name, tone in sorted(stills.keys() | motion.keys()):
        key = name, tone
        repo = static if key in stills else animated
        meta = json.loads((repo / "assets" / name / "metadata.json").read_text(encoding="utf-8-sig"))
        skin = TONES.index(tone)
        codes = meta.get("unicodeSkintones", [])
        glyph = meta["glyph"]
        if skin and len(codes) == len(TONES):
            glyph = "".join(chr(int(c, 16)) for c in codes[skin].split())
        slug = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")
        ident = slug if not skin else slug + "_" + tone.lower().replace("-", "_")
        if ident in ids:
            ident += "_" + hashlib.sha256(name.encode()).hexdigest()[:8]
        ids.add(ident)
        index = None
        if key in stills:
            index = len(sheets)
            sheets.append(static / stills[key])
        catalog.append([ident, name, meta.get("group", "Other"), skin, glyph, index, motion.get(key)])
    styles = []
    for start in range(0, len(sheets), SIDE ** 2):
        atlas = Image.new("RGBA", (SIDE * CELL, SIDE * CELL))
        for offset, path in enumerate(sheets[start:start + SIDE ** 2]):
            with Image.open(path) as original:
                icon = original.convert("RGBA")
                icon.thumbnail((CELL, CELL), Image.Resampling.LANCZOS)
                x, y = offset % SIDE, offset // SIDE
                atlas.paste(icon, (x * CELL + (CELL-icon.width)//2, y * CELL + (CELL-icon.height)//2))
        atlas.save(OUTPUT / f"sheet-{start//64}.webp", lossless=True)
        styles.append(f".emoji-sheet-{start//64}{{background-image:url(sheet-{start//64}.webp)}}")
    for i in range(64):
        styles.append(f".emoji-cell-{i}{{background-position:{100*(i%8)/7:.7f}% {100*(i//8)/7:.7f}%}}")
    (OUTPUT / "sprites.css").write_text("\n".join(styles), encoding="utf8")
    sha = subprocess.check_output(["git", "-C", str(animated), "rev-parse", "HEAD"], text=True).strip()
    (OUTPUT / "catalog.js").write_text(
        "export const revision=" + json.dumps(sha) + ";\nexport const rows=" +
        json.dumps(catalog, ensure_ascii=False, separators=(",", ":")) + ";\n", encoding="utf8")
    for title, repo in [("static", static), ("animated", animated)]:
        shutil.copyfile(repo / "LICENSE", OUTPUT / f"LICENSE-{title}.txt")
    print(f"{len(stills)} static variants, {len(motion)} animations, {len(catalog)} combined entries")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("static", type=Path)
    parser.add_argument("animated", type=Path)
    args = parser.parse_args()
    build(args.static, args.animated)
