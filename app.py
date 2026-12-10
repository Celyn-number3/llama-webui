#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""E:\\llm 本地模型 Web 控制台
- 网页上启动/停止 llama-server
- 网页内直接对话（SSE 流式，含 reasoning_content 折叠）
仅依赖 Python 标准库。
"""
import base64
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ROOT = os.path.dirname(os.path.abspath(__file__))
LLM = os.path.dirname(ROOT)
# 数据目录（会话/沙箱/设置）。测试时可用 LLM_DATA_DIR 指到别处，避免动真实数据
DATA_DIR = os.environ.get("LLM_DATA_DIR") or os.path.join(ROOT, "data")
BIN = os.path.join(LLM, "llama-b9190-bin-win-cuda-12.4-x64")


def find_server_exe():
    """llama-server 的位置：环境变量 > 仓库同级目录 > PATH。"""
    env = os.environ.get("LLAMA_SERVER")
    if env and os.path.isfile(env):
        return env
    cand = os.path.join(BIN, "llama-server.exe")
    if os.path.isfile(cand):
        return cand
    for name in ("llama-server.exe", "llama-server"):
        p = shutil.which(name)
        if p:
            return p
    return cand


EXE = find_server_exe()

HOST = "127.0.0.1"
PORT = int(os.environ.get("LLM_PORT", "8888"))
API_KEY = os.environ.get("LLM_API_KEY", "123456")
WEB_HOST = "127.0.0.1"
WEB_PORT = int(os.environ.get("LLM_WEB_PORT", "8890"))
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

MTP_EXTRA = ["--spec-type", "draft-mtp", "--spec-draft-n-max", "4", "--spec-draft-n-min", "1"]

BUILTIN_MODELS = [
    {
        "id": "dsv4pro",
        "label": "DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic · Q6_K",
        "model": os.path.join(LLM, "DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic",
                              "DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic.Q6_K.gguf"),
        "mmproj": os.path.join(LLM, "DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic",
                               "DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic.mmproj-bf16.gguf"),
        "ctx": 131072,
        "extra": MTP_EXTRA,
    },
    {
        "id": "qwythos",
        "label": "Qwythos-9B-Claude-Mythos-5-1M-MTP · BF16",
        "model": os.path.join(LLM, "Qwythos-9B-Claude-Mythos-5-1M-MTP-BF16.gguf"),
        "mmproj": os.path.join(LLM, "mmproj-Qwythos-9B-Claude-Mythos-5-1M-F16.gguf"),
        "ctx": 131072,
        "extra": MTP_EXTRA,
    },
    {
        "id": "qwen36-27b-q5",
        "label": "Qwen3.6-27B · Q5_K_S",
        "model": os.path.join(LLM, "Qwen3.6-27B-Q5_K_S.gguf"),
        "mmproj": os.path.join(LLM, "mmproj-F32.gguf"),
        "ctx": 65536,
        "extra": [],
    },
    {
        "id": "qwen36-27b-q4",
        "label": "Qwen3.6-27B · Q4_K_S",
        "model": os.path.join(LLM, "Qwen3.6-27B-Q4_K_S.gguf"),
        "mmproj": os.path.join(LLM, "mmproj-F32.gguf"),
        "ctx": 65536,
        "extra": [],
    },
]

# ---------------- 模型清单（models.json 可覆盖） ----------------
MODELS_FILE = os.path.join(ROOT, "models.json")


def load_models():
    """读取 models.json；不存在或格式不对就返回 None，回退到内置列表。

    路径可以是绝对路径，也可以相对 app.py 的上一级目录（放 GGUF 的地方）。
    """
    if not os.path.isfile(MODELS_FILE):
        return None
    try:
        with open(MODELS_FILE, "r", encoding="utf-8") as f:
            raw = json.load(f)
        if isinstance(raw, dict):
            raw = raw.get("models") or []
        out = []
        for m in raw:
            if not isinstance(m, dict) or not m.get("id") or not m.get("model"):
                continue
            mp = m.get("model")
            if not os.path.isabs(mp):
                mp = os.path.join(LLM, mp)
            mm = m.get("mmproj")
            if mm and not os.path.isabs(mm):
                mm = os.path.join(LLM, mm)
            try:
                ctx = int(m.get("ctx") or 8192)
            except (TypeError, ValueError):
                ctx = 8192
            out.append({
                "id": str(m["id"]),
                "label": str(m.get("label") or m["id"]),
                "model": mp,
                "mmproj": mm or "",
                "ctx": max(2048, min(ctx, 1048576)),
                "extra": [str(x) for x in (m.get("extra") or [])],
            })
        return out or None
    except Exception as e:
        print("[warn] models.json 读取失败，用内置列表: %s" % e, flush=True)
        return None


MODELS = load_models() or BUILTIN_MODELS

STATE = {"proc": None, "model": None, "ctx": None, "log": [], "session": 0, "started_at": 0}
LOCK = threading.Lock()
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def find_model(mid):
    for m in MODELS:
        if m["id"] == mid:
            return m
    return None


def port_open(port, timeout=0.25):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        return s.connect_ex((HOST, port)) == 0


def port_pid(port):
    """查出监听某个端口的 PID（Windows）"""
    if os.name != "nt":
        return None
    try:
        out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True,
                             creationflags=CREATE_NO_WINDOW).stdout.decode("gbk", "replace")
    except Exception:
        return None
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 5 and parts[0] == "TCP" and parts[3] == "LISTENING" \
                and parts[1].endswith(":%d" % port):
            try:
                return int(parts[4])
            except ValueError:
                return None
    return None


def kill_pid_tree(pid):
    if not pid:
        return False
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                           capture_output=True, creationflags=CREATE_NO_WINDOW)
        else:
            os.kill(pid, 9)
        return True
    except Exception:
        return False


def clear_stale_server():
    """8888 被别的进程占着就清掉——多开控制台时会出现孤儿 llama-server，白占显存"""
    pid = port_pid(PORT)
    if not pid:
        return None
    print("[warn] port %d held by PID %d, killing it before start" % (PORT, pid), flush=True)
    kill_pid_tree(pid)
    for _ in range(25):
        if not port_open(PORT):
            break
        time.sleep(0.2)
    return pid


def health_ok():
    """llama-server 的 /health：模型加载完成才返回 200"""
    if not port_open(PORT):
        return False
    try:
        with OPENER.open("http://%s:%d/health" % (HOST, PORT), timeout=1.5) as r:
            return r.status == 200
    except urllib.error.HTTPError as e:
        return e.code == 200
    except Exception:
        return False


def _pump(proc, session):
    """把 llama-server 输出逐行塞进环形日志"""
    try:
        for raw in proc.stdout:
            line = ANSI.sub("", raw.decode("utf-8", "replace")).rstrip()
            with LOCK:
                if STATE["session"] != session:
                    return
                STATE["log"].append(line)
                if len(STATE["log"]) > 3000:
                    del STATE["log"][:1500]
    except Exception:
        pass


def stop_model():
    with LOCK:
        proc = STATE["proc"]
        STATE["proc"] = None
        STATE["model"] = None
        STATE["ctx"] = None
    if proc and proc.poll() is None:
        try:
            if os.name == "nt":
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                               capture_output=True, creationflags=CREATE_NO_WINDOW)
            else:
                proc.terminate()
            proc.wait(timeout=10)
        except Exception:
            pass
    # 等端口真正释放
    for _ in range(30):
        if not port_open(PORT):
            break
        time.sleep(0.2)


def start_model(mid, ctx):
    m = find_model(mid)
    if not m:
        raise RuntimeError("未知模型: %s" % mid)
    if not os.path.exists(m["model"]):
        raise RuntimeError("模型文件不存在: %s" % m["model"])
    if not os.path.exists(EXE):
        raise RuntimeError("找不到 llama-server.exe: %s" % EXE)

    stop_model()
    clear_stale_server()   # 清掉别的实例留下的 llama-server，避免抢显存

    ctx = max(2048, min(int(ctx), 262144))
    args = [EXE, "--model", m["model"]]
    if m.get("mmproj") and os.path.exists(m["mmproj"]):
        args += ["--mmproj", m["mmproj"], "--image-min-tokens", "1024"]
    args += [
        "--alias", m["id"],
        "--host", HOST,
        "--port", str(PORT),
        "--ctx-size", str(ctx),
        "--n-predict", "8192",
        "--n-gpu-layers", "all",
        "--threads", "8",
        "--split-mode", "none",
        "--batch-size", "256",
        "--ubatch-size", "256",
        "--parallel", "1",
        "--cache-ram", "2048",
        "--cache-type-k", "q8_0",
        "--cache-type-v", "q8_0",
        "--flash-attn", "on",
        "--jinja",
        "--api-key", API_KEY,
        "--cont-batching",
        "--timeout", "600",
        "--no-warmup",
        "--no-repack",
    ] + m.get("extra", [])

    proc = subprocess.Popen(args, cwd=BIN, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, creationflags=CREATE_NO_WINDOW)
    with LOCK:
        STATE["proc"] = proc
        STATE["model"] = mid
        STATE["ctx"] = ctx
        STATE["log"] = []
        STATE["session"] += 1
        STATE["started_at"] = time.time()
        session = STATE["session"]
    threading.Thread(target=_pump, args=(proc, session), daemon=True).start()
    return m["label"]


def status_payload(since=0):
    with LOCK:
        proc = STATE["proc"]
        log = STATE["log"]
        session = STATE["session"]
        model = STATE["model"]
        ctx = STATE["ctx"]
        started_at = STATE["started_at"]
        since = max(0, min(int(since), len(log)))
        new_log = log[since:]
        total = len(log)
    running = bool(proc and proc.poll() is None)
    return {
        "running": running,
        "ready": running and health_ok(),
        "model": model,
        "ctx": ctx,
        "session": session,
        "started_at": started_at,
        "log": new_log,
        "next": total,
        "endpoint": "http://%s:%d/v1" % (HOST, PORT),
        "api_key": API_KEY,
    }


# ---------------- 会话持久化 ----------------
SESS_DIR = os.path.join(DATA_DIR, "sessions")
SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _sess_path(sid):
    if not sid or not SAFE_ID.match(sid):
        return None
    return os.path.join(SESS_DIR, sid + ".json")


def list_sessions():
    out = []
    if not os.path.isdir(SESS_DIR):
        return out
    for fn in os.listdir(SESS_DIR):
        if not fn.endswith(".json"):
            continue
        try:
            with open(os.path.join(SESS_DIR, fn), "r", encoding="utf-8") as f:
                d = json.load(f)
        except Exception:
            continue
        out.append({
            "id": d.get("id") or fn[:-5],
            "title": d.get("title") or "未命名对话",
            "updated": int(d.get("updated") or 0),
            "count": len(d.get("messages") or []),
        })
    out.sort(key=lambda x: x["updated"], reverse=True)
    return out


def read_session(sid):
    p = _sess_path(sid)
    if not p or not os.path.exists(p):
        return None
    try:
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def write_session(sid, payload):
    p = _sess_path(sid)
    if not p:
        raise ValueError("非法会话 id")
    os.makedirs(SESS_DIR, exist_ok=True)
    old = {}
    if os.path.exists(p):
        try:
            with open(p, "r", encoding="utf-8") as f:
                old = json.load(f)
        except Exception:
            old = {}
    data = {
        "id": sid,
        "title": (payload.get("title") or old.get("title") or "未命名对话")[:80],
        "created": payload.get("created") or old.get("created") or int(time.time()),
        "updated": int(time.time()),
        "system_prompt": payload.get("system_prompt", old.get("system_prompt", "")),
        "messages": payload.get("messages") or [],
    }
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, p)
    return data


def delete_session(sid):
    p = _sess_path(sid)
    if p and os.path.exists(p):
        try:
            os.remove(p)
            return True
        except OSError:
            return False
    return False


# ---------------- 前端静态资源 ----------------
DIST = os.path.join(ROOT, "dist")


def static_root():
    """优先用 vite build 出来的 dist；没有就退回源码目录"""
    if os.path.isfile(os.path.join(DIST, "index.html")):
        return DIST
    return ROOT


def frontend_version():
    """从 dist/index.html 里读出带指纹的资源名，作为前端版本号"""
    idx = os.path.join(DIST, "index.html")
    if not os.path.isfile(idx):
        return {"mode": "dev", "hash": "", "built_at": 0, "files": []}
    try:
        with open(idx, "r", encoding="utf-8") as f:
            html = f.read()
        files = sorted(set(re.findall(r'/assets/([\w.\-]+)', html)))
        h = ""
        for fn in files:
            m = re.match(r'index-([A-Za-z0-9_-]{6,})\.js$', fn)
            if m:
                h = m.group(1)
                break
        return {"mode": "dist", "hash": h,
                "built_at": int(os.path.getmtime(idx)), "files": files}
    except Exception:
        return {"mode": "dist", "hash": "", "built_at": 0, "files": []}


# ---------------- 路径信息（设置面板里展示） ----------------
def paths_payload():
    return {
        "server": EXE,
        "server_exists": os.path.isfile(EXE),
        "models_dir": LLM,
        "models_json": MODELS_FILE,
        "models_json_exists": os.path.isfile(MODELS_FILE),
        "data_dir": DATA_DIR,
        "model_count": len(MODELS),
    }


def open_dir(target):
    """在资源管理器里打开某个目录，返回打开的路径。"""
    table = {
        "models": LLM,
        "server": os.path.dirname(EXE) or LLM,
        "data": DATA_DIR,
    }
    path = table.get(target)
    if not path:
        return None
    try:
        os.makedirs(path, exist_ok=True)
    except OSError:
        pass
    try:
        if os.name == "nt":
            subprocess.Popen(["explorer", path])
        else:
            subprocess.Popen(["xdg-open", path])
    except Exception:
        pass
    return path


# ---------------- 全局设置 ----------------
SETTINGS_PATH = os.path.join(DATA_DIR, "settings.json")
# 单次生成的硬顶，等于模型能承载的最大上下文
MAX_OUT = 131072
DEFAULT_SETTINGS = {
    "system_prompt": "",
    "enabled": True,
    # 单次回答的 token 上限（含思考过程）。0 = 不限；旧版本写死 4096，长思考模型会被截断成空回答。
    "max_tokens": 16384,
    # 思考预算：-1 不限制；0 不思考；N 思考满 N 个 token 后强制收尾进入正文
    "reasoning_budget": -1,
}


def _norm_settings(out):
    try:
        mt = int(out.get("max_tokens"))
    except (TypeError, ValueError):
        mt = 16384
    # 0 = 不限（一直生成到 EOS 或上下文用尽）；其余夹在 256 ~ 上下文上限之间
    out["max_tokens"] = 0 if mt <= 0 else max(256, min(mt, MAX_OUT))
    try:
        rb = int(out.get("reasoning_budget"))
    except (TypeError, ValueError):
        rb = -1
    out["reasoning_budget"] = max(-1, min(rb, 32768))
    out["enabled"] = out.get("enabled") is not False
    out["system_prompt"] = out.get("system_prompt") or ""
    return out


def read_settings():
    d = {}
    try:
        with open(SETTINGS_PATH, "r", encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        d = {}
    out = dict(DEFAULT_SETTINGS)
    if isinstance(d, dict):
        for k in DEFAULT_SETTINGS:
            if k in d:
                out[k] = d[k]
    return _norm_settings(out)


def write_settings(patch):
    cur = read_settings()
    if isinstance(patch, dict):
        for k in DEFAULT_SETTINGS:
            if k in patch:
                cur[k] = patch[k]
    cur = _norm_settings(cur)
    os.makedirs(os.path.dirname(SETTINGS_PATH), exist_ok=True)
    tmp = SETTINGS_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cur, f, ensure_ascii=False, indent=1)
    os.replace(tmp, SETTINGS_PATH)
    return cur


# ---------------- 沙箱（每个对话一个独立目录） ----------------
SB_ROOT = os.path.join(DATA_DIR, "sandboxes")
SB_MAX_FILE = 16 * 1024 * 1024        # 单文件上限 16MB
SB_MAX_TOTAL = 300 * 1024 * 1024      # 单沙箱上限 300MB
SB_SKIP = {"__pycache__", ".git", "node_modules", ".venv"}

TEXT_EXT = {
    ".txt", ".md", ".markdown", ".py", ".js", ".mjs", ".ts", ".jsx", ".tsx",
    ".html", ".htm", ".css", ".scss", ".json", ".yaml", ".yml", ".toml", ".ini",
    ".cfg", ".conf", ".csv", ".tsv", ".xml", ".sql", ".sh", ".bat", ".ps1",
    ".c", ".h", ".cpp", ".hpp", ".java", ".go", ".rs", ".rb", ".php", ".lua",
    ".log", ".tex", ".r", ".m", ".swift", ".kt", ".vue", ".svelte", ".env",
}
IMG_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico"}

MIME = {
    ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon",
    ".bmp": "image/bmp", ".pdf": "application/pdf",
}


def sb_root(sid):
    if not sid or not SAFE_ID.match(sid):
        return None
    return os.path.normpath(os.path.join(SB_ROOT, sid))


def sb_safe(sid, rel):
    """把相对路径解析到沙箱内，越界返回 None"""
    base = sb_root(sid)
    if not base:
        return None
    rel = (rel or "").replace("\\", "/").strip()
    rel = rel.lstrip("/")
    if not rel or "\x00" in rel:
        return base if rel == "" else None
    p = os.path.normpath(os.path.join(base, rel))
    if p != base and not p.startswith(base + os.sep):
        return None
    return p


def sb_rel(sid, path):
    base = sb_root(sid)
    if not base:
        return ""
    return os.path.relpath(path, base).replace("\\", "/")


def sb_list(sid):
    base = sb_root(sid)
    if not base:
        return None
    files, dirs = [], []
    if os.path.isdir(base):
        for cur, subdirs, names in os.walk(base):
            subdirs[:] = [d for d in subdirs if d not in SB_SKIP and not d.startswith(".")]
            for d in subdirs:
                dirs.append(sb_rel(sid, os.path.join(cur, d)))
            for fn in names:
                if fn.startswith("."):
                    continue
                full = os.path.join(cur, fn)
                try:
                    st = os.stat(full)
                except OSError:
                    continue
                ext = os.path.splitext(fn)[1].lower()
                files.append({
                    "path": sb_rel(sid, full),
                    "size": st.st_size,
                    "mtime": int(st.st_mtime),
                    "kind": "image" if ext in IMG_EXT else ("text" if ext in TEXT_EXT else "other"),
                })
    files.sort(key=lambda x: x["path"])
    dirs.sort()
    return {
        "root": base,
        "exists": os.path.isdir(base),
        "files": files,
        "dirs": dirs,
        "total": sum(f["size"] for f in files),
        "max_file": SB_MAX_FILE,
        "max_total": SB_MAX_TOTAL,
        "runnable": [e for e in RUN_EXT if sb_runner(e)],
    }


def sb_write(sid, rel, data):
    p = sb_safe(sid, rel)
    if not p or p == sb_root(sid):
        raise ValueError("非法路径")
    if len(data) > SB_MAX_FILE:
        raise ValueError("单个文件超过 %d MB" % (SB_MAX_FILE // 1024 // 1024))
    cur = sb_list(sid) or {"total": 0}
    if cur["total"] + len(data) > SB_MAX_TOTAL:
        raise ValueError("沙箱总容量超过 %d MB" % (SB_MAX_TOTAL // 1024 // 1024))
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(data)
    return sb_rel(sid, p)


def sb_delete(sid, rel):
    p = sb_safe(sid, rel)
    base = sb_root(sid)
    if not p or p == base:
        raise ValueError("非法路径")
    if os.path.isdir(p):
        import shutil
        shutil.rmtree(p, ignore_errors=True)
        return True
    if os.path.isfile(p):
        os.remove(p)
        return True
    return False


def sb_purge(sid):
    base = sb_root(sid)
    if base and os.path.isdir(base):
        import shutil as _sh
        _sh.rmtree(base, ignore_errors=True)


# ---------------- 沙箱内执行代码（注意：不是进程级隔离） ----------------
RUN_TIMEOUT = 30
RUN_MAX_OUT = 200_000
RUN_EXT = (".py", ".js", ".mjs")


def _python_bin():
    v = os.environ.get("PYTHON_BIN")
    if v and os.path.exists(v):
        return v
    for c in (r"E:\anaconda3\python.exe", sys.executable):
        if c and os.path.exists(c):
            return c
    return sys.executable


def _node_bin():
    v = os.environ.get("NODE_BIN")
    if v and os.path.exists(v):
        return v
    for c in (r"E:\nodejs\node.exe", shutil.which("node")):
        if c and os.path.exists(c):
            return c
    return None


def sb_runner(ext):
    if ext == ".py":
        return [_python_bin(), "-u"]
    if ext in (".js", ".mjs"):
        n = _node_bin()
        return [n] if n else None
    return None


def _smart_decode(b):
    if not b:
        return ""
    for enc in ("utf-8", "gbk"):
        try:
            return b.decode(enc)
        except UnicodeDecodeError:
            continue
    return b.decode("utf-8", "replace")


def sb_run(sid, rel, timeout=None):
    p = sb_safe(sid, rel)
    if not p or not os.path.isfile(p):
        raise ValueError("文件不存在")
    ext = os.path.splitext(p)[1].lower()
    cmd = sb_runner(ext)
    if not cmd:
        raise ValueError("不支持直接运行 %s 文件" % (ext or "该类型"))
    try:
        timeout = max(3, min(int(timeout or RUN_TIMEOUT), 120))
    except (TypeError, ValueError):
        timeout = RUN_TIMEOUT

    cwd = os.path.dirname(p) or sb_root(sid)
    t0 = time.time()
    timed_out = False
    try:
        cp = subprocess.run(cmd + [os.path.basename(p)], cwd=cwd,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, timeout=timeout,
                            creationflags=CREATE_NO_WINDOW)
        out = cp.stdout or b""
        code = cp.returncode
    except subprocess.TimeoutExpired as e:
        out = e.stdout or b""
        code = -1
        timed_out = True

    txt = _smart_decode(out)
    truncated = len(txt) > RUN_MAX_OUT
    if truncated:
        txt = txt[:RUN_MAX_OUT] + "\n…（输出过长，已截断）"
    return {
        "ok": (code == 0 and not timed_out),
        "code": code,
        "timed_out": timed_out,
        "seconds": round(time.time() - t0, 2),
        "output": txt,
        "truncated": truncated,
        "cmd": os.path.basename(cmd[0]) + " " + os.path.basename(p),
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "LLMWebUI/1.0"

    def log_message(self, fmt, *args):
        pass

    # ---------- 工具 ----------
    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0:
            return {}
        return json.loads(self.rfile.read(n).decode("utf-8"))

    # ---------- 路由 ----------
    def _send_file(self, rel, ctype):
        base = static_root()
        path = os.path.normpath(os.path.join(base, rel))
        if path != base and not path.startswith(base + os.sep):
            self._json({"error": "forbidden"}, 403)
            return
        try:
            with open(path, "rb") as f:
                data = f.read()
            st = os.stat(path)
        except OSError:
            self._json({"error": "%s 缺失" % rel}, 404)
            return

        rel_url = rel.replace("\\", "/")
        hashed = rel_url.startswith("assets/")
        # 文件名里带内容指纹的，用 ETag；没指纹的走协商缓存
        etag = '"%x-%x"' % (len(data), int(st.st_mtime))
        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control",
                             "public, max-age=31536000, immutable" if hashed else "no-cache")
            self.end_headers()
            return

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("ETag", etag)
        if hashed:
            # 内容变了文件名就变，可以放心长期缓存
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        else:
            # index.html 这类没有指纹的，每次都要回源校验，但命中就 304
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def _send_nobuild(self):
        html = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>前端还没构建</title>
<style>
body{margin:0;height:100vh;display:grid;place-items:center;background:#0e1116;
  color:#e7ebf2;font:14px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif}
.card{max-width:620px;padding:30px 34px;background:#151a21;border:1px solid #262d38;border-radius:14px}
h1{margin:0 0 6px;font-size:19px;color:#ffb454}
p{margin:8px 0;color:#a9b5c9}
code{background:#0b0e13;border:1px solid #262d38;border-radius:5px;padding:1px 6px;color:#9fb4dd}
pre{background:#0b0e13;border:1px solid #262d38;border-radius:9px;padding:12px 14px;
  overflow:auto;font-size:12.5px;color:#c3cddd}
.hint{margin-top:16px;font-size:12.5px;color:#68738a}
</style></head><body>
<div class="card">
  <h1>前端还没构建</h1>
  <p>这个服务只负责 API 和静态托管，页面需要先用 Vite 构建一次。</p>
  <pre>cd E:\\llm\\webui
npm install      （首次）
npm run build</pre>
  <p>构建完刷新本页即可。或者直接双击 <code>启动控制台.bat</code>，它会自动检测并构建。</p>
  <p class="hint">开发前端时用 <code>开发模式.bat</code>，访问 5173 有热更新，不需要构建。</p>
</div>
</body></html>"""
        data = html.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _send_abs(self, path, download=False):
        ext = os.path.splitext(path)[1].lower()
        ctype = MIME.get(ext)
        if not ctype:
            ctype = "text/plain; charset=utf-8" if ext in TEXT_EXT else "application/octet-stream"
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            self._json({"error": "读取失败"}, 500)
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if download:
            fn = os.path.basename(path)
            self.send_header("Content-Disposition",
                             "attachment; filename*=UTF-8''%s" % urllib.parse.quote(fn))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        u = urlparse(self.path)
        if u.path in ("/", "/index.html"):
            # 没有 dist 时，源码里的 index.html 是 Vite 入口，浏览器直接打开会白屏
            # （裸模块名 import 'markdown-it' 解析不了），所以给一个明确的提示页
            if static_root() == ROOT:
                self._send_nobuild()
                return
            self._send_file("index.html", "text/html; charset=utf-8")
            return

        if u.path == "/api/models":
            self._json([{
                "id": m["id"], "label": m["label"], "ctx": m["ctx"],
                "exists": os.path.exists(m["model"]),
                "size_gb": round(os.path.getsize(m["model"]) / 1e9, 2) if os.path.exists(m["model"]) else 0,
            } for m in MODELS])
            return

        if u.path == "/api/status":
            q = parse_qs(u.query)
            since = q.get("since", ["0"])[0]
            self._json(status_payload(since))
            return

        if u.path == "/api/sessions":
            self._json(list_sessions())
            return

        if u.path == "/api/settings":
            self._json(read_settings())
            return

        if u.path == "/api/version":
            self._json(frontend_version())
            return

        if u.path == "/api/paths":
            self._json(paths_payload())
            return

        if u.path.startswith("/api/sandbox/"):
            rest = u.path[len("/api/sandbox/"):]
            q = parse_qs(u.query)
            if rest.endswith("/raw"):
                sid = rest[:-4]
                p = sb_safe(sid, q.get("path", [""])[0])
                if not p or not os.path.isfile(p):
                    self._json({"error": "文件不存在"}, 404)
                    return
                self._send_abs(p, download=("download" in q))
                return
            info = sb_list(rest)
            if info is None:
                self._json({"error": "非法会话 id"}, 400)
                return
            self._json(info)
            return

        if u.path.startswith("/api/sessions/"):
            d = read_session(u.path[len("/api/sessions/"):])
            if d is None:
                self._json({"error": "会话不存在"}, 404)
            else:
                self._json(d)
            return

        # 静态文件（dist/assets 或源码目录）
        rel = u.path.lstrip("/")
        ext = os.path.splitext(rel)[1].lower()
        if ext in (".html", ".js", ".mjs", ".css", ".png", ".jpg", ".jpeg", ".gif",
                   ".webp", ".ico", ".svg", ".woff2", ".woff", ".ttf", ".map"):
            types = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                     ".mjs": "text/javascript; charset=utf-8",
                     ".css": "text/css; charset=utf-8", ".png": "image/png",
                     ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
                     ".webp": "image/webp",
                     ".ico": "image/x-icon", ".svg": "image/svg+xml",
                     ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
                     ".map": "application/json"}
            self._send_file(rel, types[ext])
            return

        self._json({"error": "not found"}, 404)

    def do_POST(self):
        u = urlparse(self.path)
        try:
            if u.path == "/api/start":
                b = self._body()
                label = start_model(b.get("id"), b.get("ctx") or 8192)
                self._json({"ok": True, "label": label})
                return
            if u.path == "/api/stop":
                stop_model()
                self._json({"ok": True})
                return
            if u.path == "/api/open-dir":
                target = (self._body() or {}).get("target")
                path = open_dir(target)
                if not path:
                    self._json({"error": "unknown target"}, 400)
                    return
                self._json({"ok": True, "path": path})
                return
            if u.path == "/api/chat":
                self._chat(self._body())
                return
            if u.path == "/api/sessions":
                b = self._body()
                sid = b.get("id") or (time.strftime("%Y%m%d-%H%M%S") + "-" + os.urandom(2).hex())
                self._json(write_session(sid, b))
                return
            if u.path.startswith("/api/sandbox/"):
                self._sandbox_op(u.path)
                return
        except Exception as e:
            self._json({"error": str(e)}, 500)
            return
        self._json({"error": "not found"}, 404)

    # ---------- 沙箱写操作 ----------
    def _sandbox_op(self, path):
        parts = path[len("/api/sandbox/"):].split("/", 1)
        sid = parts[0]
        op = parts[1] if len(parts) > 1 else ""
        if not sb_root(sid):
            self._json({"error": "非法会话 id"}, 400)
            return
        b = self._body()
        rel = b.get("path") or ""

        if op == "write":
            raw = b.get("b64")
            if raw is None:
                data = (b.get("content") or "").encode("utf-8")
            else:
                data = base64.b64decode(raw)
            self._json({"ok": True, "path": sb_write(sid, rel, data), **sb_list(sid)})
            return

        if op == "mkdir":
            p = sb_safe(sid, rel)
            if not p or p == sb_root(sid):
                self._json({"error": "非法路径"}, 400)
                return
            os.makedirs(p, exist_ok=True)
            self._json({"ok": True, **sb_list(sid)})
            return

        if op == "delete":
            self._json({"ok": sb_delete(sid, rel), **sb_list(sid)})
            return

        if op == "open":
            base = sb_root(sid)
            os.makedirs(base, exist_ok=True)
            try:
                if os.name == "nt":
                    subprocess.Popen(["explorer", base])
                else:
                    subprocess.Popen(["xdg-open", base])
            except Exception:
                pass
            self._json({"ok": True, "root": base})
            return

        if op == "run":
            try:
                self._json(sb_run(sid, rel, b.get("timeout")))
            except ValueError as e:
                self._json({"error": str(e)}, 400)
            return

        self._json({"error": "未知操作"}, 404)

    def do_PUT(self):
        u = urlparse(self.path)
        if u.path == "/api/settings":
            try:
                self._json(write_settings(self._body()))
            except Exception as e:
                self._json({"error": str(e)}, 500)
            return
        if u.path.startswith("/api/sessions/"):
            sid = u.path[len("/api/sessions/"):]
            try:
                self._json(write_session(sid, self._body()))
            except ValueError as e:
                self._json({"error": str(e)}, 400)
            except Exception as e:
                self._json({"error": str(e)}, 500)
            return
        self._json({"error": "not found"}, 404)

    def do_DELETE(self):
        u = urlparse(self.path)
        if u.path.startswith("/api/sessions/"):
            sid = u.path[len("/api/sessions/"):]
            ok = delete_session(sid)
            sb_purge(sid)
            self._json({"ok": ok})
            return
        if u.path.startswith("/api/sandbox/"):
            parts = u.path[len("/api/sandbox/"):].split("/", 1)
            sid = parts[0]
            q = parse_qs(u.query)
            try:
                self._json({"ok": sb_delete(sid, q.get("path", [""])[0]), **sb_list(sid)})
            except ValueError as e:
                self._json({"error": str(e)}, 400)
            return
        self._json({"error": "not found"}, 404)

    # ---------- 流式对话 ----------
    def _chat(self, body):
        if not health_ok():
            self._json({"error": "模型还没启动或仍在加载，稍等一下再发"}, 409)
            return

        cfg = read_settings()

        # 单次回答的 token 上限（含思考）。llama.cpp 的 max_tokens 是 n_predict，
        # 思考过程也算在里面，所以长思考模型很容易在正文开始前就把预算用光。
        raw_mt = body.get("max_tokens")
        if raw_mt is None:
            mt = cfg["max_tokens"]
        else:
            try:
                mt = int(raw_mt)
            except (TypeError, ValueError):
                mt = cfg["max_tokens"]
        # 0（或负数）= 不限，交给 llama.cpp 用 -1
        mt = 0 if mt <= 0 else max(256, min(mt, MAX_OUT))

        # 思考预算：请求里没给就跟随设置
        raw_rb = body.get("reasoning_budget")
        if raw_rb is None:
            rb = cfg["reasoning_budget"]
        else:
            try:
                rb = int(raw_rb)
            except (TypeError, ValueError):
                rb = cfg["reasoning_budget"]
        rb = max(-1, min(rb, 32768))

        payload = {
            "model": "local",
            "messages": body.get("messages") or [],
            "temperature": body.get("temperature", 0.7),
            "top_p": body.get("top_p", 0.95),
            "top_k": body.get("top_k", 20),
            "max_tokens": -1 if mt == 0 else mt,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if rb >= 0:
            payload["reasoning_budget"] = rb
        req = urllib.request.Request(
            "http://%s:%d/v1/chat/completions" % (HOST, PORT),
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json",
                     "Authorization": "Bearer " + API_KEY},
        )

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        try:
            with OPENER.open(req, timeout=1800) as r:
                for line in r:
                    if not line.strip():
                        continue
                    if line.startswith(b"data: "):
                        self.wfile.write(line if line.endswith(b"\n") else line + b"\n")
                        self.wfile.flush()
                        if line.strip() == b"data: [DONE]":
                            break
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            try:
                msg = json.dumps({"error": str(e)}, ensure_ascii=False)
                self.wfile.write(("data: " + msg + "\n\n").encode("utf-8"))
                self.wfile.flush()
            except Exception:
                pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # Windows 上 SO_REUSEADDR 允许两个进程绑同一端口，请求会被随机分走，
    # 会出现"改了代码却像没生效"的诡异现象，所以关掉，让重复启动直接失败
    allow_reuse_address = (os.name != "nt")


def main():
    os.chdir(ROOT)
    if not os.path.exists(os.path.join(ROOT, "index.html")):
        print("[warn] 找不到 index.html")
    try:
        srv = Server((WEB_HOST, WEB_PORT), Handler)
    except OSError as e:
        print("启动失败：端口 %d 已被占用（大概已经开着一个控制台了）。" % WEB_PORT)
        print("  换个窗口或先关掉旧的，再试一次。原始错误：%s" % e)
        input("按回车退出...")
        return
    print("=" * 56)
    print(" 本地模型控制台已启动：http://%s:%d" % (WEB_HOST, WEB_PORT))
    print(" llama-server 端口：%d    api-key：%s" % (PORT, API_KEY))
    print("=" * 56)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭 ...")
    finally:
        stop_model()
        srv.server_close()


if __name__ == "__main__":
    main()
