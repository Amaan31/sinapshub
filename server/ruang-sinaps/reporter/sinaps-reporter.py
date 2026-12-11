#!/usr/bin/env python3
"""Pelapor kapasitas mesin untuk Sinaps Hub (Gelombang F).

Dijalankan di VM Muse (atau mesin Linux lain). Tiap ~5 menit mengirim HANYA angka kapasitas:
jumlah inti CPU yang terlihat, kuota CPU cgroup (bila ada), load average, RAM total/terpakai/tersedia,
disk total/terpakai/sisa, dan jam laporan. Tidak membaca isi file, chat, nama proses, env, atau rahasia.

Hanya pustaka standar Python 3.8+. Perintah:
  setup --url URL     simpan alamat endpoint; token pelapor dibaca dari stdin (tidak masuk riwayat shell)
  print               tampilkan angka yang AKAN dikirim (tanpa mengirim)
  once                kirim satu laporan
  loop                kirim terus tiap --interval detik (bawaan 300)
  ensure              jalankan loop di latar kalau belum jalan (dipanggil jadwal/cron/@reboot)
  install             pasang: salin skrip, coba crontab (@reboot + tiap 15 menit 'ensure'), lalu ensure
  status              tampilkan apakah loop jalan + hasil kirim terakhir
  stop                hentikan loop
  uninstall           stop, hapus baris crontab, hapus token & konfigurasi
"""
import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

VERSION = "1.0.0"
DEFAULT_DIR = os.path.expanduser(os.environ.get("SINAPS_REPORTER_DIR", "~/workspace/sinaps-reporter"))
CRON_TAG = "# sinaps-reporter"
LOG_MAX = 64 * 1024


def paths(base):
    return {
        "dir": base,
        "config": os.path.join(base, "config.json"),
        "token": os.path.join(base, "token"),
        "pid": os.path.join(base, "reporter.pid"),
        "log": os.path.join(base, "reporter.log"),
        "last": os.path.join(base, "last.json"),
        "script": os.path.join(base, "sinaps-reporter.py"),
    }


def log(p, msg):
    line = "%s %s\n" % (datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), msg)
    try:
        if os.path.exists(p["log"]) and os.path.getsize(p["log"]) > LOG_MAX:
            os.replace(p["log"], p["log"] + ".1")
        with open(p["log"], "a", encoding="utf-8") as f:
            f.write(line)
    except OSError:
        pass


# ---------------------------------------------------------------- pengukuran (angka saja)

def _read(path):
    try:
        with open(path, "r", encoding="ascii", errors="replace") as f:
            return f.read().strip()
    except OSError:
        return None


def cpu_count():
    try:
        return len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        return os.cpu_count()


def cpu_quota():
    """Kuota CPU cgroup dalam satuan inti, atau None bila tanpa batas / tidak terbaca."""
    v2 = _read("/sys/fs/cgroup/cpu.max")
    if v2:
        parts = v2.split()
        if len(parts) == 2 and parts[0] != "max":
            try:
                q, per = int(parts[0]), int(parts[1])
                if q > 0 and per > 0:
                    return round(q / per, 2)
            except ValueError:
                return None
        return None
    q = _read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us") or _read("/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us")
    per = _read("/sys/fs/cgroup/cpu/cpu.cfs_period_us") or _read("/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us")
    try:
        if q and per and int(q) > 0 and int(per) > 0:
            return round(int(q) / int(per), 2)
    except ValueError:
        pass
    return None


def memory_kb():
    """(total, terpakai, tersedia) dalam kB. Kalau cgroup membatasi lebih kecil dari RAM fisik, pakai batas cgroup."""
    info = {}
    text = _read("/proc/meminfo") or ""
    for line in text.splitlines():
        name, _, rest = line.partition(":")
        fields = rest.split()
        if fields and fields[0].isdigit():
            info[name.strip()] = int(fields[0])
    total = info.get("MemTotal")
    avail = info.get("MemAvailable", info.get("MemFree"))
    limit = _read("/sys/fs/cgroup/memory.max") or _read("/sys/fs/cgroup/memory/memory.limit_in_bytes")
    current = _read("/sys/fs/cgroup/memory.current") or _read("/sys/fs/cgroup/memory/memory.usage_in_bytes")
    try:
        if limit and limit.isdigit() and current and current.isdigit() and total:
            lim_kb, cur_kb = int(limit) // 1024, int(current) // 1024
            if 0 < lim_kb < total:
                cur_kb = min(cur_kb, lim_kb)
                return lim_kb, cur_kb, lim_kb - cur_kb
    except ValueError:
        pass
    if total is None or avail is None:
        return None, None, None
    avail = min(avail, total)
    return total, total - avail, avail


def disk_kb(path):
    try:
        u = shutil.disk_usage(path)
    except OSError:
        return None, None, None
    return u.total // 1024, u.used // 1024, u.free // 1024


def collect(disk_path):
    try:
        l1, l5, l15 = os.getloadavg()
    except OSError:
        l1 = l5 = l15 = None
    mt, mu, ma = memory_kb()
    dt, du, da = disk_kb(disk_path)
    r = lambda v: None if v is None else round(v, 2)
    return {
        "reported_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
        "cpu_count": cpu_count(),
        "cpu_quota": cpu_quota(),
        "load1": r(l1), "load5": r(l5), "load15": r(l15),
        "mem_total_kb": mt, "mem_used_kb": mu, "mem_avail_kb": ma,
        "disk_total_kb": dt, "disk_used_kb": du, "disk_avail_kb": da,
    }


# ---------------------------------------------------------------- konfigurasi & kirim

def load_config(p):
    try:
        with open(p["config"], "r", encoding="utf-8") as f:
            cfg = json.load(f)
        with open(p["token"], "r", encoding="utf-8") as f:
            token = f.read().strip()
    except (OSError, ValueError):
        return None, None
    return cfg, token


def valid_url(url):
    if url.startswith("https://"):
        return True
    # http hanya untuk uji lokal di mesin yang sama
    return url.startswith("http://127.0.0.1:") or url.startswith("http://localhost:")


def send(url, token, report):
    """Kembalikan (status_http, kode_error_atau_None)."""
    data = json.dumps(report).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST", headers={
        "content-type": "application/json",
        "authorization": "Bearer " + token,
        "user-agent": "sinaps-reporter/" + VERSION,
    })
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            return res.status, None
    except urllib.error.HTTPError as e:
        try:
            code = json.loads(e.read().decode("utf-8", "replace")).get("error")
        except (ValueError, AttributeError):
            code = None
        return e.code, code
    except (urllib.error.URLError, OSError) as e:
        return 0, type(e).__name__


def write_last(p, status, code):
    try:
        with open(p["last"], "w", encoding="utf-8") as f:
            json.dump({"at": datetime.now(timezone.utc).isoformat(), "status": status, "error": code}, f)
    except OSError:
        pass


def once(p, args):
    cfg, token = load_config(p)
    if not cfg or not token:
        print("Belum disetel. Jalankan: setup --url <URL> lalu tempel token pelapor.", file=sys.stderr)
        return 2, None
    report = collect(cfg.get("disk_path") or os.path.expanduser("~"))
    status, code = send(cfg["url"], token, report)
    write_last(p, status, code)
    log(p, "kirim status=%s error=%s" % (status, code))
    return status, code


def loop(p, args):
    interval = max(60, int(args.interval))
    with open(p["pid"], "w") as f:
        f.write(str(os.getpid()))
    stop = {"now": False}
    signal.signal(signal.SIGTERM, lambda *_: stop.update(now=True))
    log(p, "loop mulai, interval %ss" % interval)
    while not stop["now"]:
        status, code = once(p, args)
        wait = interval
        if status == 2 and code is None:
            break
        if status == 401:
            log(p, "token pelapor ditolak/dicabut: berhenti. Buat token baru di app lalu setup ulang.")
            break
        if status == 429 and code == "brake":
            wait = max(interval, 1800)  # rem server aktif: jarangkan sampai reset
        elif status == 429:
            wait = max(interval, 60)
        elif status == 0:
            wait = min(interval * 2, 1800)
        for _ in range(int(wait)):
            if stop["now"]:
                break
            time.sleep(1)
    try:
        os.remove(p["pid"])
    except OSError:
        pass
    log(p, "loop berhenti")
    return 0


def running_pid(p):
    pid = _read(p["pid"])
    if not pid or not pid.isdigit():
        return None
    cmd = _read("/proc/%s/cmdline" % pid)
    if cmd and "sinaps-reporter" in cmd and "loop" in cmd:
        return int(pid)
    return None


def ensure(p, args):
    if running_pid(p):
        return 0
    cfg, token = load_config(p)
    if not cfg or not token:
        print("Belum disetel; tidak menjalankan loop.", file=sys.stderr)
        return 2
    script = p["script"] if os.path.exists(p["script"]) else os.path.abspath(__file__)
    env = dict(os.environ, SINAPS_REPORTER_DIR=p["dir"])
    with open(os.devnull, "rb") as dn_in, open(os.devnull, "ab") as dn_out:
        subprocess.Popen([sys.executable, script, "loop", "--interval", str(args.interval)],
                         stdin=dn_in, stdout=dn_out, stderr=dn_out, env=env, start_new_session=True, close_fds=True)
    print("Loop pelapor dijalankan di latar.")
    return 0


def stop(p, args):
    pid = running_pid(p)
    if pid:
        os.kill(pid, signal.SIGTERM)
        print("Loop dihentikan.")
    else:
        print("Loop tidak sedang jalan.")
    return 0


def crontab_lines():
    try:
        out = subprocess.run(["crontab", "-l"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.splitlines() if out.returncode == 0 else []


def set_crontab(lines):
    try:
        r = subprocess.run(["crontab", "-"], input="\n".join(lines) + "\n", text=True, capture_output=True, timeout=10)
        return r.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def install(p, args):
    os.makedirs(p["dir"], exist_ok=True)
    if os.path.abspath(__file__) != os.path.abspath(p["script"]):
        shutil.copyfile(os.path.abspath(__file__), p["script"])
    os.chmod(p["script"], 0o700)
    cmd = "SINAPS_REPORTER_DIR=%s %s %s ensure --interval %s" % (p["dir"], sys.executable, p["script"], args.interval)
    lines = crontab_lines()
    if lines is None:
        print("crontab tidak ada di mesin ini: pasang ulang otomatis harus lewat jadwal Muse (lihat panduan).")
    else:
        lines = [l for l in lines if CRON_TAG not in l]
        lines += ["@reboot %s %s" % (cmd, CRON_TAG), "*/15 * * * * %s %s" % (cmd, CRON_TAG)]
        print("crontab dipasang." if set_crontab(lines) else "Gagal menulis crontab: pakai jadwal Muse (lihat panduan).")
    return ensure(p, args)


def uninstall(p, args):
    stop(p, args)
    lines = crontab_lines()
    if lines:
        set_crontab([l for l in lines if CRON_TAG not in l])
    for k in ("token", "config", "pid", "last"):
        try:
            os.remove(p[k])
        except OSError:
            pass
    print("Pelapor dilepas. Token di mesin ini dihapus; cabut juga token pelapor di app.")
    return 0


def setup(p, args):
    if not valid_url(args.url):
        print("URL harus https:// (http hanya untuk uji di 127.0.0.1).", file=sys.stderr)
        return 2
    token = sys.stdin.readline().strip() if not sys.stdin.isatty() else input("Tempel token pelapor: ").strip()
    if len(token) < 16:
        print("Token terlalu pendek.", file=sys.stderr)
        return 2
    os.makedirs(p["dir"], exist_ok=True)
    os.chmod(p["dir"], 0o700)
    old = os.umask(0o077)
    try:
        with open(p["token"], "w", encoding="utf-8") as f:
            f.write(token + "\n")
        with open(p["config"], "w", encoding="utf-8") as f:
            json.dump({"url": args.url, "disk_path": os.path.expanduser("~")}, f)
    finally:
        os.umask(old)
    print("Tersimpan di %s (token: izin 600, tidak ditampilkan)." % p["dir"])
    return 0


def status_cmd(p, args):
    pid = running_pid(p)
    last = _read(p["last"]) or "belum pernah kirim"
    print("loop: %s" % ("jalan (pid %d)" % pid if pid else "tidak jalan"))
    print("terakhir: %s" % last)
    return 0


def main():
    ap = argparse.ArgumentParser(description="Pelapor kapasitas mesin Sinaps Hub (hanya angka CPU/RAM/disk).")
    ap.add_argument("command", choices=["setup", "print", "once", "loop", "ensure", "install", "status", "stop", "uninstall"])
    ap.add_argument("--url", default="")
    ap.add_argument("--interval", default="300")
    ap.add_argument("--dir", default=DEFAULT_DIR)
    args = ap.parse_args()
    p = paths(os.path.expanduser(args.dir))
    if args.command == "print":
        print(json.dumps(collect(os.path.expanduser("~")), indent=2))
        return 0
    if args.command == "once":
        status, code = once(p, args)
        print("status=%s error=%s" % (status, code))
        return 0 if status == 200 else 1
    return {"setup": setup, "loop": loop, "ensure": ensure, "install": install, "status": status_cmd,
            "stop": stop, "uninstall": uninstall}[args.command](p, args)


if __name__ == "__main__":
    sys.exit(main())
