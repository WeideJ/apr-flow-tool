import argparse
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from os import getpid
from pathlib import Path
import re
import sqlite3
from threading import Lock, Timer
from urllib.parse import parse_qs, urlsplit
import webbrowser

from project import Project
from notes import MAX_REQUEST_BYTES, NoteConflict, Notes
from impact import compare


HERE = Path(__file__).resolve().parent
INSTANCE = sha256(str(HERE).lower().encode("utf-8")).hexdigest()
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/main.js": ("main.js", "text/javascript; charset=utf-8"),
    "/chart.js": ("chart.js", "text/javascript; charset=utf-8"),
    "/notes.js": ("notes.js", "text/javascript; charset=utf-8"),
    "/impact.js": ("impact.js", "text/javascript; charset=utf-8"),
}


def handler_for(project, notes):
    current = project, notes
    reload_lock = Lock()

    class Handler(BaseHTTPRequestHandler):
        def send_content(self, data, content_type, status=200):
            try:
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(data)
            except ConnectionError:
                # Reloading or closing the page can cancel an in-flight analysis request.
                pass

        def send_json(self, value, status=200):
            data = json.dumps(value, ensure_ascii=False).encode("utf-8")
            self.send_content(data, "application/json; charset=utf-8", status)

        def do_GET(self):
            url = urlsplit(self.path)
            path = url.path
            if path in STATIC:
                file, content_type = STATIC[path]
                self.send_content((HERE / "web" / file).read_bytes(), content_type)
            elif path == "/api/project":
                self.send_json(current[0].overview())
            elif path == "/api/health":
                self.send_json({"service": "apr-flow-explorer", "instance": INSTANCE, "pid": getpid()})
            elif path == "/api/notes" or path.startswith("/api/notes/"):
                self.read_notes(url, current[1])
            else:
                self.send_json({"error": "找不到頁面。"}, 404)

        def read_notes(self, url, notes):
            if not self.local_request("請從本機工具開啟筆記。"):
                return
            query = parse_qs(url.query)
            file = query.get("file", [None])[0]
            try:
                if url.path == "/api/notes":
                    self.send_json({"notes": notes.list(file, query.get("node", [None])[0])})
                    return
                if url.path == "/api/notes/project":
                    self.send_json({"notes": notes.list_project()})
                    return
                if url.path == "/api/notes/markers":
                    self.send_json({"counts": notes.counts(file)})
                    return
                match = re.fullmatch(r"/api/notes/image/([0-9]{1,18})", url.path)
                image = notes.image(int(match[1])) if match else None
                if image:
                    self.send_content(image["content"], image["type"])
                else:
                    self.send_json({"error": "找不到圖片。"}, 404)
            except ValueError as error:
                self.send_json({"error": str(error)}, 400)
            except sqlite3.Error:
                self.send_json({"error": "無法讀取本機筆記資料庫。"}, 500)

        def local_request(self, error):
            port = self.server.server_port
            hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
            origin = self.headers.get("Origin")
            if self.headers.get("Host") not in hosts or (origin and origin not in {f"http://{host}" for host in hosts}):
                self.send_json({"error": error}, 403)
                return False
            return True

        def read_json(self, limit):
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= limit:
                raise ValueError("要求內容過大或沒有內容。")
            return json.loads(self.rfile.read(length))

        def write_notes(self, notes, *, delete=False):
            if not self.local_request("請從本機工具開啟筆記。"):
                return
            if self.headers.get_content_type() != "application/json":
                self.send_json({"error": "請傳送 JSON。"}, 415)
                return
            try:
                data = notes.modify(self.read_json(MAX_REQUEST_BYTES), delete=delete)
                self.send_json({"notes": data})
            except NoteConflict as error:
                self.send_json({"error": str(error)}, 409)
            except ValueError as error:
                self.send_json({"error": str(error)}, 400)
            except sqlite3.Error:
                self.send_json({"error": "無法儲存本機筆記。"}, 500)

        def do_DELETE(self):
            if urlsplit(self.path).path == "/api/notes":
                self.write_notes(current[1], delete=True)
            else:
                self.send_json({"error": "找不到頁面。"}, 404)

        def reload_project(self):
            nonlocal current
            if not self.local_request("請從本機工具重新載入專案。"):
                return
            try:
                with reload_lock:
                    previous, notes = current
                    project = Project(previous.root)
                    current = project, Notes(notes.database, project)
            except (ValueError, OSError, sqlite3.Error) as error:
                self.send_json({"error": str(error)}, 400)
                return
            self.send_json(project.overview())

        def do_POST(self):
            path = urlsplit(self.path).path
            if path == "/api/project/reload":
                self.reload_project()
                return
            project, notes = current
            if path == "/api/notes":
                self.write_notes(notes)
                return
            if path not in {"/api/inspect", "/api/settings/trace", "/api/settings/impact"}:
                self.send_json({"error": "找不到頁面。"}, 404)
                return
            if self.headers.get_content_type() != "application/json":
                self.send_json({"error": "請傳送 JSON。"}, 415)
                return
            try:
                request = self.read_json(128_000)
                if path == "/api/settings/impact":
                    if not isinstance(request, dict):
                        raise ValueError("要求格式不正確。")
                    self.send_json(compare(project, request.get("overrides", {}),
                                           mode=request.get("mode", "all"), setting=request.get("setting")))
                    return
                if path == "/api/settings/trace":
                    if not isinstance(request, dict) or not isinstance(request.get("flow"), str):
                        raise ValueError("要求格式不正確。")
                    self.send_json(project.trace_settings(request["flow"], request.get("overrides", {})))
                    return
                keys = ("flow", "entry", "file")
                if not isinstance(request, dict) or any(not isinstance(request.get(key, ""), str) for key in keys):
                    raise ValueError("要求格式不正確。")
                data = project.inspect(request.get("flow", ""), request.get("entry", ""),
                                       request.get("file", ""), request.get("overrides", {}))
                self.send_json(data)
            except (ValueError, OSError) as error:
                self.send_json({"error": str(error)}, 400)

    return Handler


def main():
    parser = argparse.ArgumentParser(description="APR Flow Explorer")
    parser.add_argument("--project", type=Path, default=HERE.parent / "ARC_icc2", help="ICC2 設計目錄")
    parser.add_argument("--port", type=int, default=18765)
    parser.add_argument("--open", action="store_true", help="啟動時開啟瀏覽器")
    args = parser.parse_args()
    project = Project(args.project)
    try:
        notes = Notes(HERE / "data" / "notes.sqlite3", project)
        server = ThreadingHTTPServer(("127.0.0.1", args.port), handler_for(project, notes))
    except PermissionError:
        parser.exit(1, f"無法使用 TCP port {args.port}。請用 --port 指定另一個連接埠。\n")
    except (OSError, sqlite3.Error) as error:
        parser.exit(1, f"無法啟動本機服務：{error}\n")
    with server:
        url = f"http://127.0.0.1:{server.server_port}"
        print(f"APR Flow Explorer · {project.root.name} · {url}", flush=True)
        if args.open:
            Timer(0.2, webbrowser.open, args=(url,)).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
