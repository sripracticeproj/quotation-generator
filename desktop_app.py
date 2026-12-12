import argparse
import json
import os
import shutil
import sys
import threading
from flask import Flask, jsonify, request, send_from_directory
from werkzeug.serving import make_server


def get_bundle_dir() -> str:
    return getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))


def is_dir_writable(path: str) -> bool:
    try:
        os.makedirs(path, exist_ok=True)
        probe = os.path.join(path, ".write_test.tmp")
        with open(probe, "w", encoding="utf-8") as f:
            f.write("ok")
        os.remove(probe)
        return True
    except OSError:
        return False


def get_data_dir() -> str:
    if getattr(sys, "frozen", False):
        base_dir = os.path.dirname(os.path.abspath(sys.executable))
    else:
        base_dir = os.path.dirname(os.path.abspath(__file__))

    if is_dir_writable(base_dir):
        return base_dir

    fallback = os.path.join(
        os.environ.get("LOCALAPPDATA", os.path.expanduser("~")),
        "TruQuote",
    )
    os.makedirs(fallback, exist_ok=True)
    return fallback


BUNDLE_DIR = get_bundle_dir()
DATA_DIR = get_data_dir()
CONFIG_PATH = os.path.join(DATA_DIR, "master_config.json")
QUOTES_PATH = os.path.join(DATA_DIR, "quotations.json")
IO_LOCK = threading.Lock()


def write_json_atomic(path: str, payload) -> None:
    tmp_path = path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)
    os.replace(tmp_path, path)


def read_json(path: str, default):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def ensure_data_files() -> None:
    with IO_LOCK:
        if not os.path.exists(CONFIG_PATH):
            bundled_cfg = os.path.join(BUNDLE_DIR, "master_config.json")
            if os.path.exists(bundled_cfg):
                shutil.copy2(bundled_cfg, CONFIG_PATH)
            else:
                write_json_atomic(
                    CONFIG_PATH,
                    {
                        "company": {
                            "name": "TruCut Precision Tools Pvt Ltd.,",
                            "address": "DP-19, Sidco Industrial Estate, Katoor,Thirumullaivoyal,Chennai - 600 062. India.",
                            "contact": "Phone:7397723119,7397771855. Email: sales@trucut-tool.com",
                            "quotePrefix": "TPT/2026-27//",
                        },
                        "customers": [],
                        "items": [],
                        "rmRates": [],
                        "coatingRates": [],
                    },
                )
        if not os.path.exists(QUOTES_PATH):
            write_json_atomic(QUOTES_PATH, [])


def create_flask_app() -> Flask:
    app = Flask(__name__)

    @app.after_request
    def add_no_cache_headers(resp):
        resp.headers["Cache-Control"] = "no-store"
        return resp

    @app.route("/")
    def root():
        return send_from_directory(BUNDLE_DIR, "index.html")

    @app.route("/<path:filename>")
    def static_files(filename: str):
        if filename == "master_config.json":
            return send_from_directory(DATA_DIR, "master_config.json")
        if filename in ("index.html", "app.js", "logo.png", "logo.ico"):
            return send_from_directory(BUNDLE_DIR, filename)
        return ("Not found", 404)

    @app.route("/api/health", methods=["GET"])
    def api_health():
        return jsonify({"ok": True, "mode": "desktop", "dataDir": DATA_DIR})

    @app.route("/api/config", methods=["GET"])
    def api_get_config():
        with IO_LOCK:
            cfg = read_json(CONFIG_PATH, {})
        return jsonify(cfg)

    @app.route("/api/config", methods=["PUT"])
    def api_put_config():
        payload = request.get_json(force=True, silent=True)
        if not isinstance(payload, dict) or "items" not in payload or "rmRates" not in payload:
            return jsonify({"ok": False, "error": "Invalid config payload"}), 400
        with IO_LOCK:
            write_json_atomic(CONFIG_PATH, payload)
        return jsonify({"ok": True})

    @app.route("/api/quotations", methods=["GET"])
    def api_get_quotations():
        with IO_LOCK:
            quotes = read_json(QUOTES_PATH, [])
        return jsonify(quotes)

    @app.route("/api/quotations", methods=["PUT"])
    def api_put_quotation():
        quote = request.get_json(force=True, silent=True)
        if not isinstance(quote, dict) or not str(quote.get("quoteNo", "")).strip():
            return jsonify({"ok": False, "error": "quoteNo is required"}), 400

        norm_no = str(quote["quoteNo"]).strip().lower()
        quote["quoteNo"] = str(quote["quoteNo"]).strip()

        with IO_LOCK:
            quotes = read_json(QUOTES_PATH, [])
            idx = next(
                (i for i, q in enumerate(quotes) if str(q.get("quoteNo", "")).strip().lower() == norm_no),
                -1,
            )
            if idx >= 0:
                quotes[idx] = quote
            else:
                quotes.append(quote)
            write_json_atomic(QUOTES_PATH, quotes)
        return jsonify(quotes)

    @app.route("/api/quotations/import", methods=["POST"])
    def api_import_quotations():
        incoming = request.get_json(force=True, silent=True)
        if not isinstance(incoming, list):
            return jsonify({"ok": False, "error": "Expected list"}), 400

        imported = 0
        with IO_LOCK:
            quotes = read_json(QUOTES_PATH, [])
            existing = {str(q.get("quoteNo", "")).strip().lower() for q in quotes}
            for item in incoming:
                if not isinstance(item, dict):
                    continue
                q_no = str(item.get("quoteNo", "")).strip()
                if q_no and q_no.lower() not in existing:
                    item["quoteNo"] = q_no
                    quotes.append(item)
                    existing.add(q_no.lower())
                    imported += 1
            if imported > 0:
                write_json_atomic(QUOTES_PATH, quotes)
        return jsonify({"ok": True, "imported": imported})

    @app.route("/api/quotations", methods=["DELETE"])
    def api_delete_quotation():
        quote_no = request.args.get("quoteNo", "").strip().lower()
        if not quote_no:
            return jsonify({"ok": False, "error": "quoteNo query param is required"}), 400
        with IO_LOCK:
            quotes = read_json(QUOTES_PATH, [])
            quotes = [q for q in quotes if str(q.get("quoteNo", "")).strip().lower() != quote_no]
            write_json_atomic(QUOTES_PATH, quotes)
        return jsonify(quotes)

    return app


class DesktopApi:
    def __init__(self) -> None:
        self.window = None

    def save_file(self, default_name: str, content: str, file_type_label: str = "All Files (*.*)") -> dict:
        if not self.window:
            return {"ok": False, "error": "Window not ready"}
        import webview

        docs_dir = os.path.join(os.path.expanduser("~"), "Documents")
        start_dir = docs_dir if os.path.isdir(docs_dir) else DATA_DIR
        try:
            result = self.window.create_file_dialog(
                webview.FileDialog.SAVE,
                directory=start_dir,
                save_filename=default_name,
                file_types=(file_type_label, "All Files (*.*)"),
            )
            if not result:
                return {"ok": False, "cancelled": True}
            target_path = result[0] if isinstance(result, (list, tuple)) else str(result)
            with open(target_path, "w", encoding="utf-8", newline="") as f:
                f.write(content)
            return {"ok": True, "path": target_path}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def open_file(self, file_type_label: str = "JSON Files (*.json)") -> dict:
        if not self.window:
            return {"ok": False, "error": "Window not ready"}
        import webview

        docs_dir = os.path.join(os.path.expanduser("~"), "Documents")
        start_dir = docs_dir if os.path.isdir(docs_dir) else DATA_DIR
        try:
            result = self.window.create_file_dialog(
                webview.FileDialog.OPEN,
                directory=start_dir,
                allow_multiple=False,
                file_types=(file_type_label, "All Files (*.*)"),
            )
            if not result:
                return {"ok": False, "cancelled": True}
            target_path = result[0] if isinstance(result, (list, tuple)) else str(result)
            with open(target_path, "r", encoding="utf-8") as f:
                content = f.read()
            return {"ok": True, "path": target_path, "name": os.path.basename(target_path), "content": content}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}


def main() -> None:
    parser = argparse.ArgumentParser(description="TruQuote Desktop Application")
    parser.add_argument("--server-only", action="store_true", help="Run local server without GUI window")
    parser.add_argument("--port", type=int, default=0, help="Port to bind (0 = automatic free port)")
    args = parser.parse_args()

    ensure_data_files()
    flask_app = create_flask_app()
    server = make_server("127.0.0.1", args.port, flask_app, threaded=True)
    port = server.server_port

    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    url = f"http://127.0.0.1:{port}/index.html"
    if args.server_only:
        print(f"READY {url}", flush=True)
        try:
            server_thread.join()
        except KeyboardInterrupt:
            pass
        finally:
            server.shutdown()
        return

    import webview

    icon_path = os.path.join(BUNDLE_DIR, "logo.ico")
    if not os.path.exists(icon_path):
        icon_path = os.path.join(BUNDLE_DIR, "logo.png")
    if not os.path.exists(icon_path):
        icon_path = None

    webview_storage = os.path.join(DATA_DIR, ".webview_cache")
    os.makedirs(webview_storage, exist_ok=True)

    api = DesktopApi()
    window = webview.create_window(
        "TruQuote",
        url,
        js_api=api,
        width=1380,
        height=860,
        min_size=(1024, 680),
        text_select=True,
        zoomable=True,
        confirm_close=False,
    )
    api.window = window
    try:
        webview.start(
            gui="edgechromium",
            private_mode=False,
            storage_path=webview_storage,
            icon=icon_path,
        )
    finally:
        server.shutdown()


if __name__ == "__main__":
    main()
