import argparse
import json
import os
import shutil
import sys
import tempfile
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


def get_webview_storage_dir(trial_enabled: bool = False) -> str:
    """Keep WebView2 UserDataFolder out of OneDrive-synced or shared EXE folders."""
    folder_name = "webview_cache_trial" if trial_enabled else "webview_cache"
    candidates = []
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        candidates.append(os.path.join(local_app, "TruQuote", folder_name))
    candidates.append(os.path.join(DATA_DIR, f".{folder_name}"))
    for path in candidates:
        if is_dir_writable(path):
            return path
    fallback = os.path.join(tempfile.gettempdir(), "TruQuote", folder_name)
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


def create_flask_app(trial_status=None) -> Flask:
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
        payload = {"ok": True, "mode": "desktop", "dataDir": DATA_DIR}
        if trial_status is not None:
            payload["trial"] = trial_status.to_api_dict()
        return jsonify(payload)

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
        self._window = None

    def toggle_fullscreen(self) -> dict:
        if not self._window:
            return {"ok": False, "error": "Window not ready"}
        try:
            self._window.toggle_fullscreen()
            return {"ok": True}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def save_file(self, default_name: str, content: str, file_type_label: str = "All Files (*.*)") -> dict:
        if not self._window:
            return {"ok": False, "error": "Window not ready"}
        import webview

        docs_dir = os.path.join(os.path.expanduser("~"), "Documents")
        start_dir = docs_dir if os.path.isdir(docs_dir) else DATA_DIR
        try:
            result = self._window.create_file_dialog(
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
        if not self._window:
            return {"ok": False, "error": "Window not ready"}
        import webview

        docs_dir = os.path.join(os.path.expanduser("~"), "Documents")
        start_dir = docs_dir if os.path.isdir(docs_dir) else DATA_DIR
        try:
            result = self._window.create_file_dialog(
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


def main(trial_enabled: bool = False, trial_days: int | None = None) -> None:
    parser = argparse.ArgumentParser(description="TruQuote Desktop Application")
    parser.add_argument("--server-only", action="store_true", help="Run local server without GUI window")
    parser.add_argument("--port", type=int, default=0, help="Port to bind (0 = automatic free port)")
    args = parser.parse_args()

    trial_status = None
    effective_trial_days = trial_days
    if trial_enabled:
        from trial_manager import DEFAULT_TRIAL_DAYS, TrialError, show_native_error, verify_trial_access

        if effective_trial_days is None:
            effective_trial_days = DEFAULT_TRIAL_DAYS
        try:
            trial_status = verify_trial_access(trial_days=effective_trial_days)
        except TrialError as exc:
            show_native_error(exc.title, exc.message)
            sys.exit(1)
        except Exception as exc:
            show_native_error(
                "TruQuote Trial - Verification Error",
                f"Unable to verify trial license.\n\nPlease connect to the internet and try again.\n({exc})",
            )
            sys.exit(1)

    ensure_data_files()
    flask_app = create_flask_app(trial_status=trial_status)
    server = make_server("127.0.0.1", args.port, flask_app, threaded=True)
    port = server.server_port

    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    watchdog_stop = threading.Event()

    url = f"http://127.0.0.1:{port}/index.html"
    if args.server_only:
        print(f"READY {url}", flush=True)
        try:
            server_thread.join()
        except KeyboardInterrupt:
            pass
        finally:
            watchdog_stop.set()
            server.shutdown()
        return

    import webview

    icon_path = os.path.join(BUNDLE_DIR, "logo.ico")
    if not os.path.exists(icon_path):
        icon_path = os.path.join(BUNDLE_DIR, "logo.png")
    if not os.path.exists(icon_path):
        icon_path = None

    webview_storage = get_webview_storage_dir(trial_enabled=trial_enabled)

    # Set DPI awareness before reading screen bounds so restored window size fits any resolution.
    if sys.platform == "win32":
        try:
            import ctypes

            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass

    init_width, init_height = 1160, 700
    try:
        screens = webview.screens
        if screens:
            scr = screens[0]
            init_width = min(1280, max(760, int(scr.width * 0.88)))
            init_height = min(780, max(540, int(scr.height * 0.88)))
    except Exception:
        pass

    window_title = "TruQuote"
    if trial_status is not None:
        day_label = "day" if trial_status.days_remaining == 1 else "days"
        window_title = f"TruQuote (Trial - {trial_status.days_remaining} {day_label} remaining)"

    api = DesktopApi()
    window = webview.create_window(
        window_title,
        url,
        js_api=api,
        width=init_width,
        height=init_height,
        min_size=(640, 480),
        maximized=True,
        resizable=True,
        text_select=True,
        zoomable=True,
        confirm_close=False,
    )
    api._window = window

    if trial_enabled:
        from trial_manager import show_native_error, start_trial_watchdog

        def _on_watchdog_failure(exc) -> None:
            try:
                window.destroy()
            except Exception:
                pass
            try:
                server.shutdown()
            except Exception:
                pass
            show_native_error(exc.title, exc.message)
            os._exit(1)

        start_trial_watchdog(
            trial_days=effective_trial_days,
            on_failure=_on_watchdog_failure,
            stop_event=watchdog_stop,
        )

    try:
        webview.start(
            gui="edgechromium",
            private_mode=False,
            storage_path=webview_storage,
            icon=icon_path,
        )
    finally:
        watchdog_stop.set()
        server.shutdown()


if __name__ == "__main__":
    main()
