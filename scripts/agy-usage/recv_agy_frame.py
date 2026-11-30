#!/usr/bin/env python3
"""
recv_agy_frame — 家服接收端: 来源机经 ssh 把 gzip 过的 agy 用量帧喂到 stdin, 这里校验后并入该机的接收文件.

  (来源机) agy_usage_extract.py --host mbp --push home-server
     → ssh home-server 'python3 -I /data/claude-usage/agy-usage/recv_agy_frame.py mbp' < frame.json.gz
  → /data/claude-usage/remote-agy/mbp.json

为什么是「并入」不是「覆盖」: 合并器 5 分钟才消费一次; 若两次推送之间来源机删了会话库, 覆盖会让前一帧独有、
还没进账本的记录永远丢掉. 所以接收文件按记录 id 累积, 合并规则与账本同一个(prefer_new: token 大者胜, 相等取
时间更晚的), 与到达顺序无关; 帧头(生成时刻、库数、出错数)取 generated_at 最新的那一帧. 60 天前的旧记录早已
进了合并器账本, 从接收文件里剪掉, 免得它无限长大.

校验与合并器同一套: host 只收白名单、帧内 host 必须与参数一致、生成时刻不能超前家服 5 分钟以上、结构不对 /
有记录却一条合法的都没有就整帧拒收; 旧接收文件在却读不了也拒收 —— 拒收时旧文件原样不动(不当空文件覆盖).
stdout 回一行结果给推送端写日志.

来源身份: 这里信任 ssh 进来的调用方自报的 host. 能 ssh 进家服 jiaxu 的机器本来就有完整 shell, 接收端不是安全边界.
"""
from __future__ import annotations

import fcntl
import gzip
import importlib.util
import io
import json
import os
import sys
import tempfile
import zlib
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DIR = "/data/claude-usage/remote-agy"
ALLOWED_HOSTS = ("mbp", "gaming")
MAX_GZ_BYTES = 16 * 1024 * 1024
MAX_RAW_BYTES = 64 * 1024 * 1024
KIND = "agy-usage-host"
SCHEMA = 1
KEEP_DAYS = 60
HEADER_KEYS = ("schema", "kind", "host", "generated_at", "conv_dir_found", "files", "db_errors", "gens", "bad_rows",
               "no_usage", "ts_fallback")


def _agg():
    spec = importlib.util.spec_from_file_location("agy_usage_aggregate", os.path.join(HERE, "agy_usage_aggregate.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def read_bounded(stream, limit: int) -> bytes:
    data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("too large")
    return data


def receive(host: str, gz: bytes, out_dir: str, now: datetime | None = None) -> str:
    if host not in ALLOWED_HOSTS:
        raise ValueError("host not allowed")
    agg = _agg()
    now = now or datetime.now(timezone.utc)
    raw = read_bounded(gzip.GzipFile(fileobj=io.BytesIO(gz)), MAX_RAW_BYTES)
    frame = json.loads(raw.decode("utf-8"))
    if not isinstance(frame, dict) or frame.get("kind") != KIND or frame.get("schema") != SCHEMA:
        raise ValueError("frame kind/schema mismatch")
    if frame.get("host") != host:
        raise ValueError("frame host mismatch")
    if frame.get("conv_dir_found") is not True:
        raise ValueError("source has no conversation dir")
    gen = agg.parse_ts(frame.get("generated_at"))
    if gen is None:
        raise ValueError("frame has no generated_at")
    # 合并器会拒收超前的帧(连带累积文件里的好记录); 在这里就挡住, 不让它进累积文件
    if gen > now + timedelta(seconds=agg.FUTURE_SKEW_SECONDS):
        raise ValueError("frame generated_at is in the future (source clock?)")
    records = frame.get("records")
    if not isinstance(records, list):
        raise ValueError("frame has no records")
    new, invalid = {}, 0
    for r in records:
        if agg.valid_record(r):
            agg.keep_max(new, r)
        else:
            invalid += 1
    if records and not new:
        raise ValueError("no valid records in frame")

    os.makedirs(out_dir, mode=0o700, exist_ok=True)
    path = os.path.join(out_dir, host + ".json")
    with open(os.path.join(out_dir, "." + host + ".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)  # 同一台机器两次推送重叠时串行
        merged, old = {}, None
        try:
            old = json.loads(agg.read_regular_file(path, agg.HOST_MAX_BYTES).decode("utf-8"))
        except FileNotFoundError:
            pass
        except (ValueError, OSError, RecursionError, agg._TooLarge, agg._NotRegularFile) as e:
            # 读不了就拒收: 当空文件覆盖会丢掉里面还没进账本的记录. 要人来看(推送端日志会一直报)
            raise OSError("existing receive file unreadable (%s), not overwriting" % type(e).__name__)
        if old is not None:
            if not (isinstance(old, dict) and old.get("kind") == KIND and old.get("host") == host
                    and isinstance(old.get("records"), list)):
                raise OSError("existing receive file has unexpected structure, not overwriting")
            for r in old["records"]:
                if agg.valid_record(r):
                    agg.prefer_new(merged, r)
        carried = len(set(merged) - set(new))
        for r in new.values():
            agg.prefer_new(merged, r)
        cutoff = agg.iso_utc(now - timedelta(days=KEEP_DAYS))
        kept = {k: r for k, r in merged.items() if k in new or not r[1] or r[1] >= cutoff}
        pruned = len(merged) - len(kept)

        # 帧头取生成时刻最新的: 乱序到达的旧帧不能把同步时间和诊断计数拨回去
        old_gen = agg.parse_ts(old.get("generated_at")) if isinstance(old, dict) else None
        newest = frame if old_gen is None or gen >= old_gen else old
        out = {k: newest.get(k) for k in HEADER_KEYS}
        out.update(invalid_records=invalid if newest is frame else old.get("invalid_records", 0),
                   frame_records=len(new) if newest is frame else old.get("frame_records", 0),
                   records=sorted(kept.values(), key=lambda r: (r[1], r[0])))
        data = json.dumps(out, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(data) > agg.HOST_MAX_BYTES:
            # 合并器读不了超过上限的文件: 写之前拦下, 旧文件不动
            raise OSError("merged receive file would exceed %d bytes, not writing" % agg.HOST_MAX_BYTES)
        fd, tmp = tempfile.mkstemp(prefix="." + host + ".json.", dir=out_dir)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    return "OK %s frame=%d carried=%d pruned=%d invalid=%d bytes=%d%s" % (
        host, len(new), carried, pruned, invalid, len(data), "" if newest is frame else " (late frame: header kept)")


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1:
        print("usage: recv_agy_frame.py <host>", file=sys.stderr)
        return 2
    out_dir = os.environ.get("AGY_REMOTE_DIR", DEFAULT_DIR)
    try:
        gz = read_bounded(sys.stdin.buffer, MAX_GZ_BYTES)
        print(receive(argv[0], gz, out_dir))
        return 0
    # gzip.BadGzipFile 是 OSError; 坏的 deflate 流抛 zlib.error; JSON / UTF-8 错误是 ValueError
    except (ValueError, OSError, EOFError, zlib.error, RecursionError) as e:
        # 只回固定类别 + 我们自己写的说明, 不回显帧内容
        print("REJECT %s: %s: %s" % (argv[0][:32], type(e).__name__, str(e)[:120]), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
