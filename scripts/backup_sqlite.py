"""Save an integrity-checked online backup, including committed WAL changes."""
from datetime import datetime, timezone
from pathlib import Path
import os
import sqlite3

ROOT = Path(__file__).resolve().parents[1]

def backup():
    source = Path(os.environ.get("YANGTEAMS_DB", ROOT / "data/community.sqlite3")).resolve()
    folder = ROOT / "backups"
    folder.mkdir(exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    target = folder / f"yangteams-{stamp}.sqlite3"
    with sqlite3.connect(source.as_uri() + "?mode=ro", uri=True) as original, sqlite3.connect(target) as copy:
        original.backup(copy)
        if copy.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or copy.execute("PRAGMA foreign_key_check").fetchone():
            raise RuntimeError("Backup failed integrity checks")
    return target

if __name__ == "__main__":
    print(backup())
