#!/usr/bin/env python3
"""Background poller for the ai-rig temps endpoint.

Polls http://<host>:<port>/temps every INTERVAL seconds in its OWN
process (so a slow/dead rig can never block the GNOME Shell main loop)
and writes the latest result to a local cache file. The GNOME Shell
extension reads that file each tick.

It also keeps a bounded rolling history (last N samples) in a second file
so the extension can draw time-series charts. History survives extension
reload/relog because it lives in this separate process.

On failure the files are left untouched, so the extension keeps showing
the last good value until it goes stale.
"""
import json
import os
import time
import urllib.request

HOST = os.environ.get("AI_RIG_HOST", "192.168.0.74")
PORT = int(os.environ.get("AI_RIG_PORT", "8788"))
INTERVAL = float(os.environ.get("AI_RIG_INTERVAL", "2.0"))
TIMEOUT = float(os.environ.get("AI_RIG_TIMEOUT", "2.0"))
OUT = os.path.expanduser(
    os.environ.get("AI_RIG_TEMPS_OUT", "~/.cache/ai-rigtemps/data.json")
)
HIST = os.path.expanduser(
    os.environ.get("AI_RIG_HISTORY_OUT", "~/.cache/ai-rigtemps/history.json")
)
# number of samples to keep for charts (INTERVAL seconds apart)
HIST_MAX = int(os.environ.get("AI_RIG_HISTORY_MAX", "300"))

# in-memory rolling history (oldest -> newest), loaded once at start
_history = []


def _load_history():
    global _history
    try:
        with open(HIST) as f:
            data = json.load(f)
        if isinstance(data, list):
            _history = data[-HIST_MAX:]
    except Exception:
        _history = []


def _compact(data):
    """Reduce a full snapshot to the fields the charts need."""
    temps = {}
    for t in data.get("temps", []):
        try:
            temps[t["label"]] = float(t["value"])
        except (KeyError, TypeError, ValueError):
            pass
    fans = {}
    for f in data.get("fans", []):
        try:
            fans[f["label"]] = float(f["value"])
        except (KeyError, TypeError, ValueError):
            pass
    return {
        "t": data.get("ts"),
        "temps": temps,
        "fans": fans,
        "cpu": data.get("cpu_percent"),
        "gpu": data.get("gpu_percent"),
        "ram": data.get("ram_used_gib"),
        "ramT": data.get("ram_total_gib"),
        "vram": data.get("vram_used_gib"),
        "vramT": data.get("vram_total_gib"),
    }


def _write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f)
    os.replace(tmp, path)  # atomic swap


def poll():
    url = "http://%s:%d/temps" % (HOST, PORT)
    try:
        with urllib.request.urlopen(url, timeout=TIMEOUT) as resp:
            data = json.loads(resp.read().decode())
        data["ts"] = time.time()
        _write_json(OUT, data)

        # append to rolling history (bounded)
        _history.append(_compact(data))
        if len(_history) > HIST_MAX:
            del _history[: len(_history) - HIST_MAX]
        _write_json(HIST, _history)
    except Exception:
        # keep the last good files; the extension will mark them stale
        pass


def main():
    _load_history()
    while True:
        poll()
        time.sleep(INTERVAL)


if __name__ == "__main__":
    main()