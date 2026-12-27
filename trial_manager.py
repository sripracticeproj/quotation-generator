import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import hashlib
import json
import math
import os
import platform
import sys
import threading
import time
from typing import Callable, Optional
import uuid

from cryptography.fernet import Fernet, InvalidToken
import requests

APP_ID = "TruQuote-Trial-v1"
DEFAULT_TRIAL_DAYS = 21
# Minimum plausible UTC timestamp (2026-01-01 00:00:00 UTC) to reject malformed dates
MIN_VALID_UTC_TIMESTAMP = 1767225600
# Allow minor clock skew across Google anycast edge nodes (5 minutes)
MAX_BACKWARD_SKEW_SECONDS = 300

# Embedded application secret mixed with machine fingerprint
_APP_SECRET = b"TruCut::TruQuote::TrialProtection::2026::9f8a2c4e1b7d"
_KEY_SALT = b"TruQuote-Fernet-Salt-v1"

GOOGLE_TIME_ENDPOINTS = (
    ("https://www.google.com/generate_204", (200, 204)),
    ("https://clients3.google.com/generate_204", (200, 204)),
    ("https://www.googleapis.com/discovery/v1/apis?fields=kind", (200,)),
)

REGISTRY_SUBKEY = r"Software\TruQuote"
REGISTRY_VALUE_NAME = "TrialState"


class TrialError(Exception):
    """Base error raised when trial verification blocks execution."""

    def __init__(self, title: str, message: str) -> None:
        super().__init__(message)
        self.title = title
        self.message = message


class NetworkRequiredError(TrialError):
    """Raised when Google time API cannot be reached."""


class TrialExpiredError(TrialError):
    """Raised when the trial window has elapsed."""


class TrialTamperedError(TrialError):
    """Raised when persisted trial records are corrupted or rolled back."""


@dataclass(frozen=True)
class TrialStatus:
    trial_days: int
    first_seen_utc: int
    last_seen_utc: int
    now_utc: int
    expires_utc: int
    remaining_seconds: int
    days_remaining: int
    hours_remaining: int

    def to_api_dict(self) -> dict:
        return {
            "enabled": True,
            "trialDays": self.trial_days,
            "firstSeenUtc": self.first_seen_utc,
            "lastSeenUtc": self.last_seen_utc,
            "nowUtc": self.now_utc,
            "expiresAtUtc": self.expires_utc,
            "remainingSeconds": self.remaining_seconds,
            "daysRemaining": self.days_remaining,
            "hoursRemaining": self.hours_remaining,
        }


def show_native_error(title: str, message: str) -> None:
    """Display an error dialog visible even in --windowed PyInstaller builds."""
    print(f"[{title}] {message}", file=sys.stderr, flush=True)
    if sys.platform == "win32":
        try:
            import ctypes

            # MB_OK (0x0) | MB_ICONERROR (0x10) | MB_SETFOREGROUND (0x10000) | MB_TOPMOST (0x40000)
            flags = 0x00000010 | 0x00010000 | 0x00040000
            ctypes.windll.user32.MessageBoxW(0, message, title, flags)
            return
        except Exception:
            pass


def _parse_http_date_header(date_value: str) -> int:
    """Parse an HTTP Date header into a UTC Unix timestamp."""
    if not date_value or not date_value.strip():
        raise ValueError("Missing Date header")
    dt = parsedate_to_datetime(date_value.strip())
    if dt is None:
        raise ValueError(f"Unparseable Date header: {date_value!r}")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    ts = int(dt.astimezone(timezone.utc).timestamp())
    if ts < MIN_VALID_UTC_TIMESTAMP:
        raise ValueError(f"Implausible server timestamp: {ts}")
    return ts


def fetch_google_utc_timestamp(timeout: float = 3.5) -> int:
    """Fetch authoritative UTC timestamp from Google HTTPS endpoints.

    Queries Google endpoints concurrently with TLS certificate verification
    (verify=True), no-cache headers, and redirect rejection so local clock
    changes or simple network interception cannot spoof the time without
    blocking startup when one endpoint is unreachable.
    """
    headers = {
        "Cache-Control": "no-cache, no-store, max-age=0",
        "Pragma": "no-cache",
        "User-Agent": "TruQuote-LicenseCheck/1.0",
    }
    req_timeout = (min(2.5, timeout), timeout) if isinstance(timeout, (int, float)) else timeout

    def _query_one(url: str, expected_statuses: tuple[int, ...]) -> int:
        with requests.Session() as session:
            resp = session.get(
                url,
                headers=headers,
                timeout=req_timeout,
                allow_redirects=False,
                stream=True,
                verify=True,
            )
            try:
                if resp.status_code not in expected_statuses:
                    raise ValueError(f"Unexpected HTTP {resp.status_code} from {url}")
                date_header = resp.headers.get("Date", "")
                return _parse_http_date_header(date_header)
            finally:
                resp.close()

    last_err: Optional[Exception] = None
    executor = ThreadPoolExecutor(max_workers=len(GOOGLE_TIME_ENDPOINTS))
    try:
        futures = [
            executor.submit(_query_one, url, expected_statuses)
            for url, expected_statuses in GOOGLE_TIME_ENDPOINTS
        ]
        for fut in as_completed(futures):
            try:
                return fut.result()
            except Exception as exc:
                last_err = exc
    finally:
        executor.shutdown(wait=False, cancel_futures=True)

    raise NetworkRequiredError(
        "TruQuote Trial - Internet Connection Required",
        "Unable to verify trial license.\n\n"
        "Please connect to the internet and try again.\n"
        "TruQuote Trial requires an active internet connection to verify the current date and time.",
    ) from last_err


def _get_machine_fingerprint() -> bytes:
    """Build a stable machine-bound identifier so trial tokens cannot be copied between PCs."""
    parts: list[str] = []
    if sys.platform == "win32":
        try:
            import winreg

            with winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE,
                r"SOFTWARE\Microsoft\Cryptography",
                0,
                winreg.KEY_READ | winreg.KEY_WOW64_64KEY,
            ) as key:
                guid, _ = winreg.QueryValueEx(key, "MachineGuid")
                if guid:
                    parts.append(str(guid).strip())
        except Exception:
            pass

    if not parts:
        parts.append(str(uuid.getnode()))
        parts.append(platform.node() or "unknown-node")

    parts.append(os.environ.get("COMPUTERNAME", ""))
    return "|".join(parts).encode("utf-8")


def _build_fernet(machine_fingerprint: Optional[bytes] = None) -> Fernet:
    fp = machine_fingerprint if machine_fingerprint is not None else _get_machine_fingerprint()
    raw_key = hashlib.pbkdf2_hmac(
        "sha256",
        _APP_SECRET + b"::" + fp,
        _KEY_SALT,
        100_000,
        dklen=32,
    )
    return Fernet(base64.urlsafe_b64encode(raw_key))


def _encrypt_state(payload: dict, fernet: Fernet) -> str:
    serialized = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return fernet.encrypt(serialized).decode("ascii")


def _decrypt_state(token: str, fernet: Fernet) -> dict:
    raw = fernet.decrypt(token.strip().encode("ascii"))
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Invalid payload type")
    if data.get("version") != 1 or data.get("app_id") != APP_ID:
        raise ValueError("Invalid payload metadata")
    first_seen = data.get("first_seen_utc")
    last_seen = data.get("last_seen_utc")
    trial_days = data.get("trial_days")
    if (
        not isinstance(first_seen, int)
        or not isinstance(last_seen, int)
        or not isinstance(trial_days, int)
        or first_seen < MIN_VALID_UTC_TIMESTAMP
        or last_seen < first_seen
        or trial_days <= 0
    ):
        raise ValueError("Invalid payload timestamps")
    return data


def _default_file_store_paths() -> list[str]:
    candidates: list[str] = []
    local_app = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    roaming_app = os.environ.get("APPDATA") or os.path.expanduser("~")

    raw_paths = [
        os.path.join(local_app, "TruQuote", ".tq_trial.dat"),
        os.path.join(roaming_app, "TruQuote", ".tq_state.dat"),
    ]
    seen: set[str] = set()
    for p in raw_paths:
        norm = os.path.abspath(p)
        if norm not in seen:
            seen.add(norm)
            candidates.append(norm)
    return candidates


def _set_windows_file_hidden(path: str, hidden: bool) -> None:
    if sys.platform != "win32":
        return
    try:
        import ctypes

        FILE_ATTRIBUTE_HIDDEN = 0x02
        FILE_ATTRIBUTE_NORMAL = 0x80
        attrs = ctypes.windll.kernel32.GetFileAttributesW(path)
        if attrs == -1:
            return
        if hidden:
            ctypes.windll.kernel32.SetFileAttributesW(path, attrs | FILE_ATTRIBUTE_HIDDEN)
        else:
            new_attrs = (attrs & ~FILE_ATTRIBUTE_HIDDEN) or FILE_ATTRIBUTE_NORMAL
            ctypes.windll.kernel32.SetFileAttributesW(path, new_attrs)
    except Exception:
        pass


def _read_file_token(path: str) -> Optional[str]:
    if not os.path.exists(path):
        return None
    with open(path, "r", encoding="utf-8") as f:
        content = f.read().strip()
    return content if content else None


def _write_file_token(path: str, token: str) -> None:
    parent = os.path.dirname(path)
    os.makedirs(parent, exist_ok=True)
    tmp_path = path + ".tmp"
    if os.path.exists(path):
        _set_windows_file_hidden(path, False)
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(token)
    os.replace(tmp_path, path)
    _set_windows_file_hidden(path, True)


def _read_registry_token(subkey: str = REGISTRY_SUBKEY, value_name: str = REGISTRY_VALUE_NAME) -> Optional[str]:
    if sys.platform != "win32":
        return None
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, subkey, 0, winreg.KEY_READ) as key:
            val, _ = winreg.QueryValueEx(key, value_name)
            text = str(val).strip()
            return text if text else None
    except FileNotFoundError:
        return None
    except OSError:
        return None


def _write_registry_token(token: str, subkey: str = REGISTRY_SUBKEY, value_name: str = REGISTRY_VALUE_NAME) -> None:
    if sys.platform != "win32":
        return
    try:
        import winreg

        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, subkey, 0, winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, value_name, 0, winreg.REG_SZ, token)
    except OSError:
        pass


def _format_utc_date(ts: int) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%d %b %Y")


def verify_trial_access(
    trial_days: int = DEFAULT_TRIAL_DAYS,
    *,
    time_fetcher: Optional[Callable[[], int]] = None,
    file_store_paths: Optional[list[str]] = None,
    use_registry: bool = True,
    machine_fingerprint: Optional[bytes] = None,
) -> TrialStatus:
    """Verify internet connectivity, trusted Google UTC time, and trial window.

    Raises TrialError subclasses if offline, tampered, or expired.
    """
    fetcher = time_fetcher or fetch_google_utc_timestamp
    now_utc = fetcher()

    fernet = _build_fernet(machine_fingerprint)
    paths = file_store_paths if file_store_paths is not None else _default_file_store_paths()

    raw_tokens: list[str] = []
    for path in paths:
        try:
            tok = _read_file_token(path)
            if tok is not None:
                raw_tokens.append(tok)
        except PermissionError:
            # Transient AV lock or restricted directory; rely on remaining stores.
            continue
        except OSError:
            # Treat unreadable/corrupted file as tampered token candidate
            raw_tokens.append("__CORRUPT__")

    if use_registry:
        reg_tok = _read_registry_token()
        if reg_tok is not None:
            raw_tokens.append(reg_tok)

    valid_records: list[dict] = []
    corrupt_count = 0
    for tok in raw_tokens:
        try:
            valid_records.append(_decrypt_state(tok, fernet))
        except (InvalidToken, ValueError, json.JSONDecodeError):
            corrupt_count += 1

    if not valid_records and corrupt_count > 0:
        raise TrialTamperedError(
            "TruQuote Trial - License Error",
            "Trial license data is corrupted or invalid for this device.\n\n"
            "Please contact TruCut Precision Tools for assistance.",
        )

    if not valid_records:
        first_seen_utc = now_utc
        last_seen_utc = now_utc
        effective_days = trial_days
    else:
        first_seen_utc = min(r["first_seen_utc"] for r in valid_records)
        last_seen_utc = max(r["last_seen_utc"] for r in valid_records)
        effective_days = min(trial_days, min(r["trial_days"] for r in valid_records))

        if now_utc < last_seen_utc - MAX_BACKWARD_SKEW_SECONDS:
            raise TrialTamperedError(
                "TruQuote Trial - Time Verification Error",
                "Verified server time is earlier than your previously recorded session.\n\n"
                "Please ensure your network connection is accurate and try again.",
            )
        last_seen_utc = max(last_seen_utc, now_utc)

    expires_utc = first_seen_utc + (effective_days * 86400)
    remaining_seconds = max(0, expires_utc - now_utc)

    updated_payload = {
        "version": 1,
        "app_id": APP_ID,
        "first_seen_utc": first_seen_utc,
        "last_seen_utc": last_seen_utc,
        "trial_days": effective_days,
    }
    encoded_token = _encrypt_state(updated_payload, fernet)

    for path in paths:
        try:
            _write_file_token(path, encoded_token)
        except OSError:
            pass
    if use_registry:
        _write_registry_token(encoded_token)

    if now_utc >= expires_utc:
        raise TrialExpiredError(
            "TruQuote Trial Expired",
            f"Your {effective_days}-day TruQuote trial has expired.\n\n"
            f"Trial started: {_format_utc_date(first_seen_utc)}\n"
            f"Trial ended:   {_format_utc_date(expires_utc)}\n\n"
            "Please contact TruCut Precision Tools Pvt Ltd to obtain the full licensed version.",
        )

    days_remaining = max(1, math.ceil(remaining_seconds / 86400))
    hours_remaining = max(1, math.ceil(remaining_seconds / 3600))

    return TrialStatus(
        trial_days=effective_days,
        first_seen_utc=first_seen_utc,
        last_seen_utc=last_seen_utc,
        now_utc=now_utc,
        expires_utc=expires_utc,
        remaining_seconds=remaining_seconds,
        days_remaining=days_remaining,
        hours_remaining=hours_remaining,
    )


def start_trial_watchdog(
    trial_days: int,
    on_failure: Callable[[TrialError], None],
    *,
    interval_seconds: int = 1800,
    max_offline_failures: int = 2,
    stop_event: Optional[threading.Event] = None,
) -> threading.Thread:
    """Periodically re-verify Google time and expiry while the desktop app stays open."""
    event = stop_event or threading.Event()

    def _watch() -> None:
        consecutive_offline = 0
        while not event.wait(interval_seconds):
            try:
                verify_trial_access(trial_days=trial_days)
                consecutive_offline = 0
            except NetworkRequiredError as exc:
                consecutive_offline += 1
                if consecutive_offline >= max_offline_failures:
                    on_failure(exc)
                    return
            except TrialError as exc:
                on_failure(exc)
                return

    thread = threading.Thread(target=_watch, name="TruQuoteTrialWatchdog", daemon=True)
    thread.start()
    return thread
