import base64
import binascii
from contextlib import closing, contextmanager
import sqlite3


MAX_IMAGES = 5
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_REQUEST_BYTES = 36 * 1024 * 1024


class NoteConflict(ValueError):
    pass


def image_type(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    raise ValueError("請上傳 PNG、JPEG、GIF 或 WebP 圖片。")


def positive_id(value):
    return type(value) is int and 0 < value < 2**63


class Notes:
    def __init__(self, database, project):
        self.database = database
        self.project = project
        self.project_key = str(project.root)
        database.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS notes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, file TEXT NOT NULL,
                    node TEXT NOT NULL, text TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
                );
                CREATE INDEX IF NOT EXISTS note_anchor ON notes(project, file, node);
                CREATE TABLE IF NOT EXISTS images (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, note INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
                    position INTEGER NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, content BLOB NOT NULL
                );
                CREATE INDEX IF NOT EXISTS image_note ON images(note);
            """)

    @contextmanager
    def connect(self):
        with closing(sqlite3.connect(self.database)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys = ON")
            yield db

    def validate_file(self, file):
        if not isinstance(file, str) or file not in self.project.readable:
            raise ValueError("找不到筆記所屬的檔案。")

    def anchor(self, file, node):
        self.validate_file(file)
        if not isinstance(node, str) or len(node) > 300:
            raise ValueError("找不到筆記所屬的節點。")
        kind, _, key = node.partition(":")
        if kind == "tcl" and file in self.project.sources and key.isascii() and key.isdecimal() and len(key) < 12:
            if int(key) < len(self.project.read(file)):
                return self.project_key, file, node
        elif kind == "target" and any(flow["file"] == file and key in flow["targets"] for flow in self.project.flows.values()):
            return self.project_key, file, node
        raise ValueError("找不到筆記所屬的節點。")

    def counts(self, file):
        self.validate_file(file)
        with self.connect() as db:
            rows = db.execute("SELECT node, COUNT(*) FROM notes WHERE project = ? AND file = ? GROUP BY node",
                              (self.project_key, file))
            return dict(rows.fetchall())

    def list(self, file, node):
        with self.connect() as db:
            return self.list_for(db, self.anchor(file, node))

    def list_project(self):
        with self.connect() as db:
            rows = db.execute("""
                SELECT notes.id, file, node, substr(text, 1, 500) AS preview, length(text) > 500 AS shortened,
                    (SELECT COUNT(*) FROM images WHERE note = notes.id) AS image_count,
                    (SELECT id FROM images WHERE note = notes.id ORDER BY position LIMIT 1) AS preview_image
                FROM notes WHERE project = ? ORDER BY file, id
            """, (self.project_key,))
            return [dict(row, line=self.anchor_line(row["file"], row["node"])) for row in rows]

    def anchor_line(self, file, node):
        try:
            self.anchor(file, node)
        except ValueError:
            return None
        kind, _, key = node.partition(":")
        if kind == "tcl":
            return self.project.read(file).count("\n", 0, int(key)) + 1
        return next(flow["targets"][key]["line"] for flow in self.project.flows.values()
                    if flow["file"] == file and key in flow["targets"])

    def list_for(self, db, anchor):
        rows = db.execute("SELECT id, text, revision FROM notes WHERE project = ? AND file = ? AND node = ? ORDER BY id", anchor)
        return [dict(row, images=[dict(pic) for pic in db.execute(
            "SELECT id, name FROM images WHERE note = ? ORDER BY position", (row["id"],))]) for row in rows]

    def image(self, image_id):
        with self.connect() as db:
            return db.execute("""
                SELECT images.type, images.content FROM images JOIN notes ON images.note = notes.id
                WHERE images.id = ? AND notes.project = ?
            """, (image_id, self.project_key)).fetchone()

    def decode_images(self, items):
        if not isinstance(items, list) or len(items) > MAX_IMAGES:
            raise ValueError("每則筆記最多附上 5 張圖片。")
        result = []
        for item in items:
            if not isinstance(item, dict):
                raise ValueError("圖片格式不正確。")
            if positive_id(item.get("id")):
                result.append(item["id"])
                continue
            name, raw = item.get("name"), item.get("data")
            if not isinstance(name, str) or not name.strip() or len(name) > 255 or not isinstance(raw, str):
                raise ValueError("圖片格式不正確。")
            if len(raw) > (MAX_IMAGE_BYTES + 2) // 3 * 4:
                raise ValueError("單張圖片最多 5 MB。")
            try:
                data = base64.b64decode(raw, validate=True)
            except (ValueError, binascii.Error) as error:
                raise ValueError("圖片格式不正確。") from error
            if len(data) > MAX_IMAGE_BYTES:
                raise ValueError("單張圖片最多 5 MB。")
            result.append((name, image_type(data), data))
        return result

    def modify(self, payload, *, delete=False):
        if not isinstance(payload, dict):
            raise ValueError("筆記格式不正確。")
        anchor = self.anchor(payload.get("file"), payload.get("node"))
        note_id = payload.get("id")
        revision = payload.get("revision")
        if (delete or note_id is not None) and (not positive_id(note_id) or not positive_id(revision)):
            raise ValueError("筆記格式不正確。")
        if not delete:
            text = payload.get("text")
            if not isinstance(text, str) or len(text) > 10000:
                raise ValueError("筆記文字最多 10,000 字元。")
            items = self.decode_images(payload.get("images", []))
            if not text.strip() and not items:
                raise ValueError("請輸入文字或附上圖片。")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if note_id is not None and not db.execute(
                "SELECT 1 FROM notes WHERE id = ? AND revision = ? AND project = ? AND file = ? AND node = ?",
                (note_id, revision, *anchor),
            ).fetchone():
                raise NoteConflict("筆記已被更新或刪除。請關閉筆記視窗再開啟以載入最新內容。")
            if delete:
                db.execute("DELETE FROM notes WHERE id = ?", (note_id,))
            else:
                if note_id is None:
                    note_id = db.execute("INSERT INTO notes (project, file, node, text) VALUES (?, ?, ?, ?)",
                                         (*anchor, text)).lastrowid
                else:
                    db.execute("UPDATE notes SET text = ?, revision = revision + 1 WHERE id = ?", (text, note_id))
                self.save_images(db, note_id, items)
            return self.list_for(db, anchor)

    def save_images(self, db, note_id, items):
        previous = {row[0] for row in db.execute("SELECT id FROM images WHERE note = ?", (note_id,))}
        retained = [item for item in items if isinstance(item, int)]
        if len(retained) != len(set(retained)) or not previous.issuperset(retained):
            raise ValueError("找不到這則筆記的圖片。")
        db.executemany("DELETE FROM images WHERE id = ?", ((image_id,) for image_id in previous.difference(retained)))
        for position, item in enumerate(items):
            if isinstance(item, int):
                db.execute("UPDATE images SET position = ? WHERE id = ?", (position, item))
            else:
                db.execute("INSERT INTO images (note, position, name, type, content) VALUES (?, ?, ?, ?, ?)",
                           (note_id, position, *item))
