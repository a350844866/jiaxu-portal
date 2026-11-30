#!/usr/bin/env python3
"""
agy_usage_extract — 来源机本地: 抽 Antigravity(agy CLI / 桌面版) 每次模型生成的 token 数 → 一帧纯数字 JSON.

数据在哪: agy 每个会话一个 SQLite(`~/.gemini/antigravity-cli/conversations/<会话 id>.db`; 桌面版在
`~/.gemini/antigravity/conversations/`), 表里的列是 protobuf blob. 本脚本只读其中三处:
  - gen_metadata.data   每次模型生成一行: 字段 1 → {19: 模型 id, 4: 用量}
  - steps.metadata      每一步: 字段 1 = 创建时刻 {秒, 纳秒}, 字段 9 = 该步所属生成的用量(带同一个响应 id)
  - trajectory_metadata_blob(id='main').data   字段 1.1 = 工作目录 URI, 字段 2 = 会话创建时刻
用量(字段 4 内): 2 = 输入(不含缓存命中), 3 = 输出(含思考), 4 = 缓存写入, 5 = 缓存命中, 7 = 响应 id,
9 = 思考 token(已含在 3 里). 字段号来自对真实会话库的逐字段比对(2026-11-30, agy 1.5.20 / 桌面版 2.35.2),
agy 升级改了结构时这里会抽出 0 条或全 unknown —— 帧里的计数会让卡片看得出来.

离开来源机的只有: 记录 id(会话 id:生成序号)/ 时间 / 模型 id / 项目目录名 / token 数. 不读、不传会话内容.

用法:
  agy_usage_extract.py --host mbp --out frame.json [--summary]
  agy_usage_extract.py --host gaming --conv-dir ~/.gemini/antigravity/conversations --push jiaxu-home
    --push: 帧 gzip 后经 `ssh <dest> python3 -I <receiver> <host>` 送到家服, 由接收端校验后原子落盘

标准库, 兼容 python3.8(MBP 系统 python).
"""
from __future__ import annotations

import argparse
import glob
import gzip
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import unquote, urlparse

HOST_SCHEMA = 1
KIND = "agy-usage-host"
BJ = timezone(timedelta(hours=8))
DEFAULT_CONV_DIR = "~/.gemini/antigravity-cli/conversations"
DEFAULT_RECEIVER = "/data/claude-usage/agy-usage/recv_agy_frame.py"
PLAYGROUND = "agy-playground"
HOST_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
STEM_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$")
MODEL_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._:/-]{0,63}$")
PROJECT_MAX = 128
DB_TIMEOUT_S = 2.0
# 实测 gen_metadata 一行 ~1KB、steps.metadata 几百字节; 超过这个的不是我们认识的结构
MAX_BLOB_BYTES = 4 * 1024 * 1024
# 类型 / 大小在 SQLite 里就筛掉: 不是 blob 或超大的行返回 NULL, 不把它读进 Python 内存
_BLOB_OR_NULL = "case when typeof({c})='blob' and length({c}) between 1 and ? then {c} end"
PUSH_TIMEOUT_S = 120
LOG_MAX_BYTES = 1 << 20


class PbError(Exception):
    pass


def _varint(b: bytes, i: int):
    r = 0
    for shift in range(0, 70, 7):
        if i >= len(b):
            raise PbError("truncated varint")
        x = b[i]
        i += 1
        r |= (x & 0x7F) << shift
        if x < 0x80:
            return r, i
    raise PbError("varint too long")


def pb_fields(b: bytes) -> list:
    """一层 protobuf 解码 → [(字段号, 线型, 值)]; 值是 int(varint)或 bytes(定长 / length-delimited)."""
    out, i, n = [], 0, len(b)
    while i < n:
        key, i = _varint(b, i)
        fn, wt = key >> 3, key & 7
        if fn == 0:
            raise PbError("field 0")
        if wt == 0:
            v, i = _varint(b, i)
        elif wt == 1:
            v, i = b[i:i + 8], i + 8
        elif wt == 5:
            v, i = b[i:i + 4], i + 4
        elif wt == 2:
            ln, i = _varint(b, i)
            v, i = b[i:i + ln], i + ln
        else:
            raise PbError("wire type %d" % wt)
        if i > n:
            raise PbError("truncated field")
        out.append((fn, wt, v))
    return out


def pb_first(fields: list, fn: int, wt: int):
    for f, w, v in fields:
        if f == fn and w == wt:
            return v
    return None


def pb_str(fields: list, fn: int):
    v = pb_first(fields, fn, 2)
    if v is None:
        return None
    try:
        return v.decode("utf-8")
    except UnicodeDecodeError:
        return None


def pb_ts(b) -> float | None:
    """google.protobuf.Timestamp {1: 秒, 2: 纳秒} → epoch 秒; 坏值 / 不合理年份 → None."""
    if not isinstance(b, (bytes, bytearray)):
        return None
    try:
        f = pb_fields(b)
    except PbError:
        return None
    sec = pb_first(f, 1, 0)
    nanos = pb_first(f, 2, 0) or 0
    # 2020-01-01 .. 2100-01-01 之外的当坏值
    if not isinstance(sec, int) or not (1577836800 <= sec < 4102444800) or nanos >= 10 ** 9:
        return None
    return sec + nanos / 1e9


def parse_usage(b: bytes) -> dict | None:
    try:
        f = pb_fields(b)
    except PbError:
        return None
    ints = {fn: v for fn, wt, v in f if wt == 0}
    mid = pb_str(f, 7) or ""
    return {
        "input": ints.get(2, 0),
        "output": ints.get(3, 0),
        "cache_write": ints.get(4, 0),
        "cache_read": ints.get(5, 0),
        "thinking": ints.get(9, 0),
        "mid": mid,
    }


def iso_utc(epoch: float) -> str:
    return datetime.fromtimestamp(int(epoch), tz=timezone.utc).isoformat().replace("+00:00", "Z")


def project_of(uri: str | None, home: str, nt: bool | None = None) -> str:
    """工作目录 → 项目名: ~/agy-playground/<X>/... 归到 X; 其它取目录名. 只出目录名, 不出完整路径.
    nt: 按 Windows 规则(路径不分大小写)比较; 默认看本机."""
    nt = (os.name == "nt") if nt is None else nt
    if not uri:
        return "(无工作目录)"
    p = unquote(urlparse(uri).path) if uri.startswith("file:") else uri
    p = p.replace("\\", "/")
    # Windows: file:///C:/Users/... → /C:/Users/...; 统一成小写盘符比较
    if re.match(r"^/[A-Za-z]:/", p):
        p = p[1:]
    parts = [x for x in p.split("/") if x]
    hparts = [x for x in home.replace("\\", "/").split("/") if x]
    # Windows 路径不分大小写(URI 里盘符常是小写 c:, HOME 是 C:)
    fold = (lambda xs: [x.lower() for x in xs]) if nt else (lambda xs: xs)
    if hparts and fold(parts[:len(hparts)]) == fold(hparts):
        rest = parts[len(hparts):]
        if rest and rest[0] == PLAYGROUND:
            name = rest[1] if len(rest) > 1 else PLAYGROUND
        else:
            name = rest[-1] if rest else "~"
    else:
        name = parts[-1] if parts else "/"
    name = "".join(ch for ch in name if ch.isprintable())[:PROJECT_MAX]
    return name or "(无工作目录)"


def _is_blob(v) -> bool:
    """SQLite 列类型不强制: 声明成 BLOB 的列里也可能是 TEXT / 整数; 只解真正的 blob, 太大的不解."""
    return isinstance(v, (bytes, bytearray)) and 0 < len(v) <= MAX_BLOB_BYTES


def _connect_ro(path: str) -> sqlite3.Connection:
    uri = Path(path).resolve().as_uri() + "?mode=ro"
    return sqlite3.connect(uri, uri=True, timeout=DB_TIMEOUT_S)


def extract_db(path: str, home: str):
    """→ (records, stats). records = [[id, ts, model, project, input, cache_read, cache_write, output, thinking]]"""
    stem = os.path.basename(path)[:-3]
    stats = {"gens": 0, "bad_rows": 0, "no_usage": 0, "ts_fallback": 0}
    if not STEM_RE.match(stem):
        raise ValueError("bad file name")
    con = _connect_ro(path)
    try:
        # 三张表在同一个读事务里查(WAL 下是同一个快照): 否则两次查询之间 agy 提交了新的一轮,
        # 会读到 gen_metadata 里的新生成、却在先查的 steps 里找不到它的时间, 落到会话创建时间上
        con.execute("BEGIN")
        traj_ts, uri = None, None
        row = con.execute("select %s from trajectory_metadata_blob where id='main'" % _BLOB_OR_NULL.format(c="data"), (MAX_BLOB_BYTES,)).fetchone()
        if row and _is_blob(row[0]):
            try:
                tf = pb_fields(row[0])
                ws = pb_first(tf, 1, 2)
                uri = pb_str(pb_fields(ws), 1) if ws is not None else None
                traj_ts = pb_ts(pb_first(tf, 2, 2))
            except PbError:
                pass
        project = project_of(uri, home)

        # 响应 id → 最早一步的创建时刻
        step_ts = {}
        for (md,) in con.execute("select %s from steps where metadata is not null" % _BLOB_OR_NULL.format(c="metadata"), (MAX_BLOB_BYTES,)):
            if not _is_blob(md):
                continue
            try:
                sf = pb_fields(md)
            except PbError:
                continue
            ub = pb_first(sf, 9, 2)
            if ub is None:
                continue
            u = parse_usage(ub)
            ts = pb_ts(pb_first(sf, 1, 2))
            if u is None or not u["mid"] or ts is None:
                continue
            prev = step_ts.get(u["mid"])
            if prev is None or ts < prev:
                step_ts[u["mid"]] = ts

        records = []
        for idx, data in con.execute("select idx, %s from gen_metadata order by idx" % _BLOB_OR_NULL.format(c="data"), (MAX_BLOB_BYTES,)):
            stats["gens"] += 1
            if not isinstance(idx, int) or not _is_blob(data):
                stats["bad_rows"] += 1
                continue
            try:
                f1b = pb_first(pb_fields(data), 1, 2)
                if f1b is None:
                    stats["no_usage"] += 1
                    continue
                f1 = pb_fields(f1b)
            except PbError:
                stats["bad_rows"] += 1
                continue
            ub = pb_first(f1, 4, 2)
            u = parse_usage(ub) if ub is not None else None
            # 失败 / 被取消的生成会留一行全 0 的用量(实测模型名也是空的): 不计
            if u is None or not (u["input"] or u["output"] or u["cache_read"] or u["cache_write"]):
                stats["no_usage"] += 1
                continue
            model = pb_str(f1, 19) or ""
            model = model if MODEL_RE.match(model) else "unknown"
            ts = step_ts.get(u["mid"]) if u["mid"] else None
            if ts is None:
                # 找不到这次生成对应的步: 先记会话创建时间(可能早几天), 计数让家服看得见;
                # 下一轮拿到真时间时家服按「新帧优先」改过来
                stats["ts_fallback"] += 1
                ts = traj_ts
            records.append([
                "%s:%d" % (stem, idx),
                iso_utc(ts) if ts is not None else "",
                model,
                project,
                u["input"], u["cache_read"], u["cache_write"], u["output"], u["thinking"],
            ])
        return records, stats
    finally:
        con.close()


def build_frame(host: str, conv_dir: str, now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    conv_dir = os.path.expanduser(conv_dir)
    home = os.path.expanduser("~")
    frame = {
        "schema": HOST_SCHEMA, "kind": KIND, "host": host,
        "generated_at": now.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "conv_dir_found": os.path.isdir(conv_dir),
        "files": 0, "db_errors": 0, "gens": 0, "bad_rows": 0, "no_usage": 0, "ts_fallback": 0, "records": [],
    }
    if not frame["conv_dir_found"]:
        return frame
    for path in sorted(glob.glob(os.path.join(glob.escape(conv_dir), "*.db"))):
        frame["files"] += 1
        try:
            recs, st = extract_db(path, home)
        except Exception:  # noqa: BLE001 —— 单个库出任何问题都只跳过它, 不能拖垮整台机器这一帧
            # 被 agy 锁着 / 半写 / 不是会话库 / 结构变了: 这一轮跳过, 家服账本保留它上次的记录
            frame["db_errors"] += 1
            continue
        frame["records"].extend(recs)
        for k in ("gens", "bad_rows", "no_usage", "ts_fallback"):
            frame[k] += st[k]
    return frame


def write_atomic(path: str, data: bytes) -> None:
    d = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(prefix="." + os.path.basename(path) + ".", dir=d)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def push(frame_bytes: bytes, dest: str, host: str, receiver: str) -> str:
    """gzip 帧 → ssh dest 上的接收端(校验 + 原子落盘). 失败抛 RuntimeError(只带退出码与接收端的一行说明)."""
    kw = {}
    if os.name == "nt":
        kw["creationflags"] = 0x08000000  # CREATE_NO_WINDOW: pythonw 计划任务里不弹黑框
    cmd = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", dest, "python3 -I %s %s" % (receiver, host)]
    p = subprocess.run(cmd, input=gzip.compress(frame_bytes), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       timeout=PUSH_TIMEOUT_S, **kw)
    msg = (p.stdout or b"").decode("utf-8", "replace").strip().splitlines()
    err = (p.stderr or b"").decode("utf-8", "replace").strip().splitlines()
    if p.returncode != 0:
        raise RuntimeError("push exit %d: %s" % (p.returncode, (err or msg or [""])[-1][:300]))
    return (msg or [""])[-1][:300]


def log_line(path: str | None, text: str) -> None:
    if not path:
        print(text, file=sys.stderr)
        return
    try:
        if os.path.exists(path) and os.path.getsize(path) > LOG_MAX_BYTES:
            with open(path, "rb") as f:
                tail = f.read()[-LOG_MAX_BYTES // 4:]
            with open(path, "wb") as f:
                f.write(tail)
        with open(path, "a", encoding="utf-8") as f:
            f.write("[%s] %s\n" % (datetime.now(BJ).strftime("%Y-%m-%d %H:%M:%S"), text))
    except OSError:
        pass


def summary(frame: dict) -> str:
    recs = frame["records"]
    tot = sum(r[4] + r[5] + r[6] + r[7] for r in recs)
    models = {}
    for r in recs:
        models[r[2]] = models.get(r[2], 0) + 1
    top = ", ".join("%s×%d" % kv for kv in sorted(models.items(), key=lambda kv: -kv[1])[:5])
    return "host=%s files=%d db_errors=%d gens=%d records=%d total_tokens=%d models: %s" % (
        frame["host"], frame["files"], frame["db_errors"], frame["gens"], len(recs), tot, top or "-")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="抽 Antigravity 会话库里的 token 用量(只出数字)")
    ap.add_argument("--host", required=True)
    ap.add_argument("--conv-dir", default=DEFAULT_CONV_DIR)
    ap.add_argument("--out", help="帧写到这个文件(原子写)")
    ap.add_argument("--push", metavar="SSH_DEST", help="gzip 后经 ssh 送到家服接收端")
    ap.add_argument("--receiver", default=DEFAULT_RECEIVER)
    ap.add_argument("--log", help="一行结果追加到这个文件(北京时间, 1MB 自截); 不给则打到 stderr")
    ap.add_argument("--summary", action="store_true", help="stdout 打一行对账摘要")
    a = ap.parse_args(argv)
    if not HOST_RE.match(a.host):
        print("bad --host", file=sys.stderr)
        return 2
    try:
        return _run(a)
    except Exception as e:  # noqa: BLE001 —— pythonw 下 stderr 是空的, 不落日志就是静默失败
        log_line(a.log, "failed: %s: %s" % (type(e).__name__, str(e)[:300]))
        return 1


def _run(a) -> int:
    t0 = time.time()
    frame = build_frame(a.host, a.conv_dir)
    if not frame["conv_dir_found"]:
        # 目录不在(没装 / 路径变了): 不出帧也不推 —— 推一帧 0 条会被当成「该机没有用量」;
        # 不推的话家服按帧陈旧标出这台, 账本里的旧记录照常计入
        log_line(a.log, "conv dir not found: %s" % a.conv_dir)
        return 3
    data = json.dumps(frame, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if a.out:
        write_atomic(a.out, data)
    if a.summary:
        print(summary(frame))
    if a.push:
        try:
            res = push(data, a.push, a.host, a.receiver)
        except (OSError, subprocess.SubprocessError, RuntimeError) as e:
            log_line(a.log, "push failed: %s | %s" % (str(e)[:300], summary(frame)))
            return 1
        log_line(a.log, "pushed %.1fs: %s | %s" % (time.time() - t0, res, summary(frame)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
