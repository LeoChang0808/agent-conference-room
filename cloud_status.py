"""Read-only synthetic-room dashboard. No identifiers, credentials, audit or raw export."""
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
MAX_EXPORT = 1024 * 1024
ROOM_ID = "synthetic-v1"
def valid_room(value):
    return isinstance(value,str) and (value==ROOM_ID or bool(re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",value)))


def _read_private(path, limit, *, allow_shared_read=False):
    # Reject links and shared files. Nonblocking open avoids hanging on a FIFO.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as fp:
        details = os.fstat(fp.fileno())
        allowed_modes = (0o600, 0o640, 0o644) if allow_shared_read else (0o600,)
        if not stat.S_ISREG(details.st_mode) or stat.S_IMODE(details.st_mode) not in allowed_modes or details.st_uid != os.getuid():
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
    if not match or match.group(1).startswith("tri-room-prod-"):
        raise ValueError("Invalid Test MCP URL")
    return "https://" + match.group(1)


def _read_secret(path):
    secret = _read_private(path, 256).decode("ascii").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", secret):
        raise ValueError("Invalid local configuration")
    return secret


def sanitize(payload, now_ms=None, expected_id=ROOM_ID):
    """Strictly select aggregate progress and seat authorization state, nothing else."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    if not isinstance(payload, dict) or payload.get("id") != expected_id or not valid_room(expected_id):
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
    return {"source": "cloudflare", "available": True, "room": expected_id,
            "open": opened, "phase": phase, "counts": {p: counts[p] for p in PHASES},
            "total": sum(counts.values()), "seats": seat_states,
            "checked_at": datetime.fromtimestamp(now_ms / 1000, timezone.utc).isoformat()}


def sanitize_details(payload, now_ms=None, sensitive_values=(), expected_id=ROOM_ID):
    """Select only human-visible synthetic discussion text and timestamps.
    Counts and phase are derived from the very same export snapshot; no raw data returned.
    """
    if not isinstance(payload, dict) or payload.get("id") != expected_id or not valid_room(expected_id):
        raise ValueError("Unexpected room")
    raw_rounds = payload.get("rounds")
    topic, context = payload.get("topic"), payload.get("context")
    if (not isinstance(topic, str) or not topic.startswith("[SYNTHETIC]") or len(topic)>200
            or not isinstance(context,str) or not context.strip() or len(context)>12000
            or not isinstance(raw_rounds,dict) or set(raw_rounds)!=set(PHASES)):
        raise ValueError("Unexpected synthetic content")
    grants=payload.get("grants")
    if not isinstance(grants,dict) or len(grants)>30:
        raise ValueError("Unexpected grant metadata")
    # Known identifiers are never copied into the returned result, even if quoted in a response.
    identifiers={s for s in sensitive_values if isinstance(s,str) and 0<len(s)<=256}
    for grant_id,grant in grants.items():
        if isinstance(grant_id,str) and 0<len(grant_id)<=256:
            identifiers.add(grant_id)
        if isinstance(grant,dict):
            for key in ("userId","grantId","session","sessionId","accessToken","refreshToken","token","secret"):
                value=grant.get(key)
                if isinstance(value,str) and 0<len(value)<=256:
                    identifiers.add(value)
    def redact(value):
        # Strip complete credential patterns before identifiers, so no token suffix is exposed.
        value=re.sub(r"(?i)\b(?:bearer\s+)[A-Za-z0-9._~+/:=\-]{16,}","Bearer [redacted]",value)
        value=re.sub(r"(?<![A-Za-z0-9])\d+:[A-Za-z0-9_-]{10,}:[A-Za-z0-9_-]{16,}(?![A-Za-z0-9])","[credential redacted]",value)
        for literal in sensitive_values:
            if isinstance(literal,str) and literal:
                value=value.replace(literal,"[redacted]")
        for identifier in sorted(identifiers,key=len,reverse=True):
            value=re.sub(r"(?<![A-Za-z0-9])"+re.escape(identifier)+r"(?![A-Za-z0-9])","[redacted]",value)
        value=re.sub(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b","[redacted]",value)
        value=re.sub(r"(?i)\b(?:access[_ -]?token|refresh[_ -]?token|operator[_ -]?secret|client[_ -]?secret|api[_ -]?key)\b[\"']?\s*[:=]\s*[\"']?[A-Za-z0-9._~+/:=\-]{8,}","[credential redacted]",value)
        value=re.sub(r"\b(?:sk-|xai-|gh[pousr]_)[A-Za-z0-9_-]{16,}","[credential redacted]",value)
        return value
    details={}
    for phase in PHASES:
        records=raw_rounds[phase]
        if not isinstance(records,dict) or any(seat not in SEATS for seat in records):
            raise ValueError("Unexpected round seats")
        details[phase]={}
        for seat,item in records.items():
            if not isinstance(item,dict) or item.get("seat")!=seat:
                raise ValueError("Unexpected seat record")
            body,at=item.get("text"),item.get("at")
            if not isinstance(body,str) or not body.strip() or len(body)>6000 or not isinstance(at,str) or len(at)>40:
                raise ValueError("Unexpected round content")
            parsed=datetime.fromisoformat(at.replace("Z","+00:00"))
            if parsed.tzinfo is None:
                raise ValueError("Missing timestamp offset")
            details[phase][seat]={"text":redact(body),"at":parsed.astimezone(timezone.utc).isoformat()}
    counts={p:len(details[p]) for p in PHASES}
    phase=payload.get("phase")
    if phase in PHASES:
        idx=PHASES.index(phase)
        if (any(counts[p]!=3 for p in PHASES[:idx]) or counts[phase]==3
                or any(counts[p]!=0 for p in PHASES[idx+1:])):
            raise ValueError("Inconsistent round progress")
    elif phase=="awaiting_human" and sum(counts.values())!=9:
        raise ValueError("Inconsistent final progress")
    elif phase=="closed" and (counts["review"] and counts["proposal"]!=3 or counts["revision"] and counts["review"]!=3):
        raise ValueError("Inconsistent closed-room progress")
    if "counts" in payload and payload["counts"]!=counts:
        raise ValueError("Inconsistent aggregate")
    snapshot=sanitize({"id":payload["id"],"phase":phase,"open":payload.get("open"),"counts":counts,"grants":grants},now_ms,expected_id)
    snapshot.update({"topic":redact(topic),"context":redact(context),"rounds":details})
    if expected_id!=ROOM_ID:
        tasks=payload.get("tasks")
        if not isinstance(tasks,dict) or set(tasks)!=set(SEATS) or any(not isinstance(t,str) or len(t)>1200 for t in tasks.values()):
            raise ValueError("Invalid task directions")
        snapshot["tasks"]={k:redact(tasks[k]) for k in SEATS}
    return snapshot


def _read_remote(action,path,runner,config_path):
    # Only internal fixed read actions may use the operator credential; never from HTTP input.
    if action not in ("status","export"):
        raise ValueError("Unsupported dashboard read")
    try:
        origin = _read_origin(config_path)
        secret = _read_secret(path)
    except (OSError, ValueError, UnicodeError):
        return {"source": "cloudflare", "available": False, "reason": "not_configured"}
    limit=MAX_RESPONSE if action=="status" else MAX_EXPORT
    config = ('url = "' + origin + '/operator"\n'
              'request = "POST"\n'
              'header = "Authorization: Bearer ' + secret + '"\n'
              'header = "Content-Type: application/json"\n'
              'data = "{\\"action\\":\\"' + action + '\\"}"\n')
    try:
        response = runner(["/usr/bin/curl", "--disable", "--config", "-", "--proto", "=https",
                           "--tlsv1.2", "--max-redirs", "0", "--connect-timeout", "5",
                           "--max-time", "12", "--max-filesize", str(limit), "--fail",
                           "--silent", "--show-error", "--write-out", "\n%{http_code}"],
                          input=config, text=True, capture_output=True, timeout=15,
                          env={"PATH": "/usr/bin:/bin"})
        body,sep,http_code=response.stdout.rpartition("\n")
        if response.returncode or not sep or http_code!="200" or len(body.encode("utf-8"))>limit:
            raise ValueError("Dashboard read failed")
        data=json.loads(body)
        return sanitize(data) if action=="status" else sanitize_details(data,sensitive_values=(secret,))
    except (OSError, subprocess.TimeoutExpired, ValueError, TypeError, UnicodeError, OverflowError):
        return {"source": "cloudflare", "available": False, "reason": "unavailable"}


def read_status(path=SECRET_PATH, runner=subprocess.run, config_path=CONFIG_PATH):
    return _read_remote("status",path,runner,config_path)


def read_details(path=SECRET_PATH, runner=subprocess.run, config_path=CONFIG_PATH):
    return _read_remote("export",path,runner,config_path)
