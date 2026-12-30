"""Read-only Cloudflare synthetic-room metadata; never returns credentials, IDs or text."""
import json
import os
import re
import stat
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

CONFIG_DIR = Path(__file__).resolve().parent / "cloudflare-room"
CONFIG_PATH = CONFIG_DIR / ".env.cloud-status.local"
SECRET_PATH = CONFIG_DIR / ".env.operator.local"
# Only canonical Cloudflare-hosted worker URLs; no userinfo, aliases, ports, queries,
# fragments, escape sequences, path normalization or caller-supplied destination.
_DNS_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_MCP_URL = re.compile(r"https://(" + _DNS_LABEL + r"\." + _DNS_LABEL + r"\.workers\.dev)/mcp")
SEATS = ("dot", "claude", "grok")
PHASES = ("proposal", "review", "revision")
TTL_MS = 12 * 60 * 60 * 1000
MAX_RESPONSE = 65536


def _read_private(path, limit):
    # Reject links and shared files. Nonblocking open avoids hanging on a FIFO.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as fp:
        details = os.fstat(fp.fileno())
        if not stat.S_ISREG(details.st_mode) or stat.S_IMODE(details.st_mode) != 0o600 or details.st_uid != os.getuid():
            raise ValueError("Unsafe local configuration")
        raw = fp.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("Oversized local configuration")
    return raw


def _read_origin(path):
    # An owner-created local file explicitly opts in to this exact trusted MCP URL.
    # Never derive from a web request, environment, DNS response, or redirect.
    cfg = json.loads(_read_private(path, 1024).decode("ascii"))
    if not isinstance(cfg, dict) or set(cfg) != {"enabled", "mcp_url"} or cfg["enabled"] is not True:
        raise ValueError("Missing explicit opt-in")
    if not isinstance(cfg["mcp_url"], str):
        raise ValueError("Invalid MCP URL")
    match = _MCP_URL.fullmatch(cfg["mcp_url"])
    if not match:
        raise ValueError("Invalid MCP URL")
    return "https://" + match.group(1)


def _read_secret(path):
    secret = _read_private(path, 256).decode("ascii").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", secret):
        raise ValueError("Invalid local configuration")
    return secret


def sanitize(payload, now_ms=None):
    """Strictly select aggregate progress and seat authorization state, nothing else."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    if not isinstance(payload, dict) or payload.get("id") != "synthetic-v1":
        raise ValueError("Unexpected room")
    phase, opened, counts, grants = (payload.get(k) for k in ("phase", "open", "counts", "grants"))
    if phase not in (*PHASES, "awaiting_human", "closed") or type(opened) is not bool:
        raise ValueError("Unexpected phase")
    if not isinstance(counts, dict) or set(counts) != set(PHASES) or any(type(v) is not int or not 0 <= v <= 3 for v in counts.values()):
        raise ValueError("Unexpected counts")
    if not isinstance(grants, dict) or len(grants) > 30:
        raise ValueError("Unexpected grant metadata")
    seat_states = dict.fromkeys(SEATS, "not_requested")
    priority = {"not_requested": 0, "revoked": 1, "expired": 2, "pending": 3, "approved": 4}
    for grant in grants.values():
        if not isinstance(grant, dict):
            raise ValueError("Unexpected grant")
        seat, status, approved = (grant.get(k) for k in ("seat", "status", "approvedAt"))
        if seat not in SEATS or status not in ("pending", "approved", "revoked") or type(approved) is not int:
            raise ValueError("Unexpected grant metadata")
        if status != "revoked" and not 0 <= now_ms - approved < TTL_MS:
            status = "expired"
        if priority[status] > priority[seat_states[seat]]:
            seat_states[seat] = status
    if not opened:
        seat_states = dict.fromkeys(SEATS, "closed")
    return {"source": "cloudflare", "available": True, "room": "synthetic-v1",
            "open": opened, "phase": phase, "counts": {p: counts[p] for p in PHASES},
            "total": sum(counts.values()), "seats": seat_states,
            "checked_at": datetime.fromtimestamp(now_ms / 1000, timezone.utc).isoformat()}


def read_status(path=SECRET_PATH, runner=subprocess.run, config_path=CONFIG_PATH):
    try:
        origin = _read_origin(config_path)
        secret = _read_secret(path)
    except (OSError, ValueError, UnicodeError):
        return {"source": "cloudflare", "available": False, "reason": "not_configured"}
    # The bearer is supplied only via stdin to curl; no argv, environment, redirects or raw logs.
    # --disable must be first to ignore local .curlrc. Only this fixed endpoint/action is permitted.
    config = ('url = "' + origin + '/operator"\n'
              'request = "POST"\n'
              'header = "Authorization: Bearer ' + secret + '"\n'
              'header = "Content-Type: application/json"\n'
              'data = "{\\"action\\":\\"status\\"}"\n')
    try:
        response = runner(["/usr/bin/curl", "--disable", "--config", "-", "--proto", "=https",
                           "--tlsv1.2", "--max-redirs", "0", "--connect-timeout", "5",
                           "--max-time", "12", "--max-filesize", str(MAX_RESPONSE), "--fail",
                           "--silent", "--show-error"],
                          input=config, text=True, capture_output=True, timeout=15,
                          env={"PATH": "/usr/bin:/bin"})
        if response.returncode or len(response.stdout) > MAX_RESPONSE:
            raise ValueError("Status request failed")
        return sanitize(json.loads(response.stdout))
    except (OSError, subprocess.TimeoutExpired, ValueError, TypeError, UnicodeError):
        return {"source": "cloudflare", "available": False, "reason": "unavailable"}
