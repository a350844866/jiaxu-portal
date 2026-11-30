#!/usr/bin/env python3
"""
agy_usage_aggregate — 家服侧(jiaxu): 合并各机 Antigravity(agy) token 用量 → jiaxu-portal 快照.

输入:
  本机   ~/.gemini/antigravity-cli/conversations/*.db   (本进程直接调 agy_usage_extract 抽, host=home)
  远端   /data/claude-usage/remote-agy/<host>.json      (来源机本地抽好、经 recv_agy_frame.py 落盘)
           mbp.json    ← MBP launchd(mbp-install.sh)
           gaming.json ← 电竞房计划任务(桌面版 Antigravity 的会话库)
  额度帧 /data/portal-state/agy/agy-quota.json          (agy-quota-sample 写; 只取各组 5h / 周窗的重置时刻)
账本: /data/claude-usage/agy-usage/ledger/<host>.json  (按记录 id 并集累积, 只增不减)
输出: /data/portal-state/agy/agy-usage.json            (原子写; schema=1)

为什么要账本: 来源帧每次全量重扫会话库, 会话库被删(agy 清理 / 手动清)后老记录会从帧里消失;
帧缺失 / 损坏 / 来源机关机时也不能让快照归零. 账本把每次看到的记录按 id 保留, 帧只负责「新增」.

口径:
- 一条记录 = 一次模型生成(agy 一次调用里模型每轮回复各算一次); 会话数 = 不同会话库个数
- total = 输入(不含缓存命中) + 缓存命中 + 缓存写入 + 输出(含思考); 思考 token 单列但已含在输出里
- 日 / 月边界 = 北京时间, 与 portal 其它卡一致; 「近 7 天」= 当前时刻往回 168 小时
- 额度窗内用量: 各模型组(Gemini / Claude+GPT)按额度帧给的重置时刻反推窗口起点(5h / 7d), 统计该组模型
  在窗口内的 token. 三台机器登的是同一个号、额度共用, 所以按全部机器合计
- 只有数字: 报错文案固定措辞, 不回显帧里的值(远端帧视为不可信)
"""
from __future__ import annotations

import argparse
import errno
import importlib.util
import json
import os
import re
import stat
import sys
import tempfile
from datetime import datetime, timedelta, timezone

SCHEMA = 1
KIND = "agy-usage"
HOST_KIND = "agy-usage-host"
HOST_SCHEMA = 1
LEDGER_KIND = "agy-usage-ledger"
LEDGER_SCHEMA = 1
BJ = timezone(timedelta(hours=8))
HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_REMOTE_DIR = "/data/claude-usage/remote-agy"
DEFAULT_LEDGER_DIR = "/data/claude-usage/agy-usage/ledger"
DEFAULT_OUT = "/data/portal-state/agy/agy-usage.json"
DEFAULT_QUOTA = "/data/portal-state/agy/agy-quota.json"
DEFAULT_LOCAL_CONV = "~/.gemini/antigravity-cli/conversations"
LOCAL_HOST = "home"
# 预期来源机: 帧缺失也要在卡片上报出来, 不能静默少算一台
EXPECTED_HOSTS = {"home": "家服", "mbp": "MBP（公司）", "gaming": "电竞房 PC"}
HOST_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
HOST_MAX_BYTES = 64 * 1024 * 1024
LEDGER_MAX_BYTES = 4 * HOST_MAX_BYTES
QUOTA_MAX_BYTES = 64 * 1024
# 来源机 10 分钟推一次; MBP 下班断网后不再同步是常态, 超过 30 分钟只标「未同步」, 历史照常计入
HOST_STALE_SECONDS = 30 * 60
FUTURE_SKEW_SECONDS = 5 * 60
TOP_PROJECTS = 15
TOP_MODELS = 15
ID_MAX, TS_MAX, MODEL_MAX, PROJECT_MAX = 200, 64, 64, 128
COUNT_MAX = 1 << 40
SNAPSHOT_MAX_BYTES = 200 * 1024
WINDOW_SPAN = {"5h": timedelta(hours=5), "weekly": timedelta(days=7)}


# ---------- 记录 ----------
# [id, ts, model, project, input, cache_read, cache_write, output, thinking]

def _count(v):
    return v if isinstance(v, int) and not isinstance(v, bool) and 0 <= v < COUNT_MAX else None


def _utf8_ok(s: str) -> bool:
    try:
        s.encode("utf-8")
        return True
    except UnicodeEncodeError:  # 帧里转义出的孤立代理项(\ud800)会让账本 / 快照的 UTF-8 输出崩掉
        return False


def valid_record(r) -> bool:
    return (
        isinstance(r, list)
        and len(r) == 9
        and isinstance(r[0], str) and bool(r[0]) and ":" in r[0]
        and all(isinstance(x, str) for x in r[1:4])
        and len(r[0]) <= ID_MAX and len(r[1]) <= TS_MAX and 0 < len(r[2]) <= MODEL_MAX and 0 < len(r[3]) <= PROJECT_MAX
        and all(_utf8_ok(x) for x in r[0:4])
        and all(_count(x) is not None for x in r[4:9])
        and r[8] <= r[7]
    )


def total(r) -> int:
    return r[4] + r[5] + r[6] + r[7]


def conv_of(r) -> str:
    return r[0].rsplit(":", 1)[0]


def keep_max(best: dict, r) -> None:
    """同一批里同 id 取 token 合计大的(流式补完的那条); 相等时先到的留下."""
    prev = best.get(r[0])
    if prev is None or total(r) > total(prev):
        best[r[0]] = r


def prefer_new(best: dict, r) -> None:
    """一帧并入已有累积(接收文件 / 账本): token 合计大的胜; 相等时取时间更晚的.
    时间只会从「会话创建时间」(抽取时找不到那一步的回退值, 必然不晚于真时间)升级到真时间, 不会反过来被
    改回回退值; 规则与到达顺序无关, 乱序到达的旧帧也改不坏. ISO 'YYYY-MM-DDTHH:MM:SSZ' 按字符串比即按时间比, 空串最小."""
    prev = best.get(r[0])
    if prev is None or total(r) > total(prev) or (total(r) == total(prev) and r[1] > prev[1]):
        best[r[0]] = r


def parse_ts(s):
    if not isinstance(s, str) or not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        dt = dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        dt.astimezone(BJ)  # 9999-12-31T20:00Z 这类值换算北京时会溢出: 在这里拦下, 当作无时间戳
    except (ValueError, OverflowError):
        return None
    return dt


def iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def model_family(model: str) -> str:
    """模型 → 额度组. agy 只有两组: Claude + GPT 组(claude-* / gpt-oss-*), 其余(Gemini 各型号、
    Orchestrator 等)都在 Gemini 组 —— 所以不认识的前缀归 Gemini, 不另立一组漏算; 抽不出模型名的才是 other."""
    m = model.lower()
    if m.startswith("claude") or m.startswith("gpt"):
        return "claude_gpt"
    if m == "unknown":
        return "other"
    return "gemini"


def group_family(name: str):
    n = name.lower()
    if "claude" in n or "gpt" in n:
        return "claude_gpt"
    if "gemini" in n:
        return "gemini"
    return None


# ---------- 读文件 ----------

class _NotRegularFile(Exception):
    pass


class _TooLarge(Exception):
    pass


class LedgerUnreadable(Exception):
    """账本存在却读不到(I/O 错误 / 权限): 不能当损坏去重建, 本轮整体不发布."""


def read_regular_file(path: str, max_bytes: int) -> bytes:
    """不跟随符号链接、只收普通文件、经同一个 fd 最多读 max_bytes+1 字节."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise _NotRegularFile()
        chunks, n = [], 0
        while n <= max_bytes:
            b = os.read(fd, min(1 << 20, max_bytes + 1 - n))
            if not b:
                break
            chunks.append(b)
            n += len(b)
        if n > max_bytes:
            raise _TooLarge()
        return b"".join(chunks)
    finally:
        os.close(fd)


def write_atomic(path: str, obj: dict, mode: int = 0o644) -> None:
    d = os.path.dirname(path) or "."
    fd, tmp = tempfile.mkstemp(prefix="." + os.path.basename(path) + ".", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# ---------- 各机帧 ----------

def new_info(host: str) -> dict:
    return {
        "host": host, "label": EXPECTED_HOSTS.get(host, host), "ok": False, "error": None,
        "source_generated_at": None, "age_seconds": None, "stale": True,
        "files": None, "db_errors": None, "frame_records": None, "invalid_records": 0,
        "frame_gens": None, "ts_fallback": None, "extract_suspect": False,
        "ledger_gens": 0, "counted_gens": 0,
    }


def ingest_frame(frame, host: str, now: datetime):
    """校验一帧 → (info, id → record). 帧不合格时 records 为空、info.error 说明原因(固定措辞)."""
    info = new_info(host)

    def fail(msg):
        info["error"] = msg
        return info, {}

    if not isinstance(frame, dict) or frame.get("kind") != HOST_KIND:
        return fail("帧结构不符（kind）")
    if frame.get("schema") != HOST_SCHEMA:
        return fail("帧 schema 版本不符（期望 %d）" % HOST_SCHEMA)
    if frame.get("host") != host:
        return fail("帧内 host 与来源不符，拒收（防重复计数）")
    if frame.get("conv_dir_found") is not True:
        return fail("来源机未找到 agy 会话目录（账本保留旧数据）")
    gen = parse_ts(frame.get("generated_at"))
    if gen is None:
        return fail("帧缺 generated_at")
    age = (now - gen).total_seconds()
    if age < -FUTURE_SKEW_SECONDS:
        return fail("帧时间在未来（来源机时钟偏差？）")
    records = frame.get("records")
    if not isinstance(records, list):
        return fail("帧缺 records")
    best, invalid = {}, 0
    for r in records:
        if valid_record(r):
            keep_max(best, r)
        else:
            invalid += 1
    # 本帧新抽到的条数: 接收端并过的帧在帧头记着(records 里还有前几帧带过来的), 本机帧就是 records 本身
    fresh = _count(frame.get("frame_records"))
    fresh = len(best) if fresh is None else fresh
    gens = _count(frame.get("gens"))
    info.update(
        ok=True,
        source_generated_at=iso_utc(gen),
        age_seconds=max(0, int(age)),
        stale=age > HOST_STALE_SECONDS,
        files=_count(frame.get("files")),
        db_errors=_count(frame.get("db_errors")),
        frame_records=fresh,
        # 接收端已滤掉、并记在帧头里的不合格记录也算上
        invalid_records=invalid + (_count(frame.get("invalid_records")) or 0),
        frame_gens=gens,
        ts_fallback=_count(frame.get("ts_fallback")),
        # 库里有生成、却大半抽不出用量: 多半是 agy 升级改了存储结构, 数字会停住不动 —— 要在卡片上喊出来
        extract_suspect=bool(gens and gens >= 10 and fresh < gens * 0.5),
    )
    return info, best


def load_remote(path: str, host: str, now: datetime):
    try:
        raw = read_regular_file(path, HOST_MAX_BYTES)
    except FileNotFoundError:
        info = new_info(host)
        info["error"] = "未收到该机帧（同步未安装或从未成功）"
        return info, {}
    except (_TooLarge, _NotRegularFile, OSError) as e:
        info = new_info(host)
        if isinstance(e, _TooLarge):
            info["error"] = "帧过大，拒收"
        elif isinstance(e, OSError) and e.errno == errno.ELOOP:
            info["error"] = "帧是符号链接，拒收"
        elif isinstance(e, _NotRegularFile):
            info["error"] = "帧不是普通文件，拒收"
        else:
            info["error"] = "读帧失败（errno %s）" % getattr(e, "errno", "?")
        return info, {}
    try:
        frame = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        info = new_info(host)
        info["error"] = "帧不是合法 JSON"
        return info, {}
    return ingest_frame(frame, host, now)


def load_local(conv_dir: str, now: datetime):
    """本机直接抽(不落中间文件). 抽取模块与本脚本同目录, 按文件路径加载(python -I 下脚本目录不在 sys.path)."""
    spec = importlib.util.spec_from_file_location("agy_usage_extract", os.path.join(HERE, "agy_usage_extract.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    # 走一遍 JSON 往返: 与远端帧经过完全相同的校验路径
    frame = json.loads(json.dumps(mod.build_frame(LOCAL_HOST, conv_dir, now), ensure_ascii=False))
    return ingest_frame(frame, LOCAL_HOST, now)


def load_ledger(path: str, host: str) -> dict:
    """→ id → record. 缺文件 = 空账本. 读不到 / 内容坏 / 有不合格记录 → 抛 LedgerUnreadable, 本轮整体不发布:
    来源会话库可能早被清掉, 从当前帧「重建」等于让累计用量悄悄倒退; 卡片按快照陈旧降级, 人来查(journal 有原因)."""
    try:
        raw = read_regular_file(path, LEDGER_MAX_BYTES)
    except FileNotFoundError:
        return {}
    except (_TooLarge, _NotRegularFile, OSError) as e:
        raise LedgerUnreadable("%s 读不了（%s）" % (os.path.basename(path), type(e).__name__))
    try:
        obj = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        raise LedgerUnreadable("%s 不是合法 JSON" % os.path.basename(path))
    if not (isinstance(obj, dict) and obj.get("kind") == LEDGER_KIND and obj.get("schema") == LEDGER_SCHEMA
            and obj.get("host") == host and isinstance(obj.get("records"), list)):
        raise LedgerUnreadable("%s 结构不符" % os.path.basename(path))
    best = {}
    for r in obj["records"]:
        if not valid_record(r):
            raise LedgerUnreadable("%s 有不合格记录" % os.path.basename(path))
        keep_max(best, r)
    return best


def discover_hosts(*dirs) -> list:
    extra = set()
    for d in dirs:
        if not d:
            continue
        try:
            for fn in os.listdir(d):
                if fn.endswith(".json") and not fn.startswith(".") and HOST_RE.match(fn[:-5]):
                    extra.add(fn[:-5])
        except OSError:
            pass
    return list(EXPECTED_HOSTS) + sorted(extra - set(EXPECTED_HOSTS))


def collect_hosts(remote_dir: str, ledger_dir: str, conv_dir: str, now: datetime):
    infos, per_host = [], {}
    for h in discover_hosts(remote_dir, ledger_dir):
        if h == LOCAL_HOST:
            info, records = load_local(conv_dir, now)
        else:
            info, records = load_remote(os.path.join(remote_dir, h + ".json"), h, now)
        lpath = os.path.join(ledger_dir, h + ".json")
        ledger = load_ledger(lpath, h)
        merged = dict(ledger)
        for r in records.values():
            prefer_new(merged, r)
        if merged != ledger:
            obj = {
                "schema": LEDGER_SCHEMA, "kind": LEDGER_KIND, "host": h, "updated_at": iso_utc(now),
                "records": sorted(merged.values(), key=lambda r: (r[1], r[0])),
            }
            # 写得出、下一轮却读不回来(超过读上限)的账本会让快照从此停更: 写前就拦, 旧账本不动
            if len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > LEDGER_MAX_BYTES:
                raise LedgerUnreadable("%s 将超过 %d 字节上限" % (os.path.basename(lpath), LEDGER_MAX_BYTES))
            write_atomic(lpath, obj, mode=0o600)
        info["ledger_gens"] = len(merged)
        infos.append(info)
        if merged:
            per_host[h] = merged
    return infos, per_host


def merge(per_host: dict):
    """各机记录各自成立, 按 (host, id) 计, 不跨机去重: 会话库是各机本地文件、id 是 UUID, 正常不会撞;
    跨机去重反而让一台来源机能用同 id 改写别的机器的记录. 撞了只计数(dedup.cross_host_dups)供排查.
    → ([(host, rec)], 跨机同 id 条数)"""
    chosen, seen, dups = [], set(), 0
    for host in sorted(per_host):
        for rid, r in per_host[host].items():
            if rid in seen:
                dups += 1
            seen.add(rid)
            chosen.append((host, r))
    return chosen, dups


# ---------- 额度帧 → 各组窗口 ----------

def load_quota_windows(path: str, now: datetime):
    """读额度帧, 取出「正在计时」的 5h / 周窗: → ([{group, family, window, start, resets_at}], 说明或 None)."""
    try:
        frame = json.loads(read_regular_file(path, QUOTA_MAX_BYTES).decode("utf-8"))
    except FileNotFoundError:
        return [], "额度帧尚未生成"
    except (_TooLarge, _NotRegularFile, OSError, ValueError, RecursionError):
        return [], "额度帧不可读"
    groups = frame.get("groups") if isinstance(frame, dict) else None
    if not isinstance(groups, list):
        return [], "额度帧里没有模型组"
    out = []
    for g in groups[:8]:
        if not isinstance(g, dict) or not isinstance(g.get("name"), str):
            continue
        fam = group_family(g["name"])
        if fam is None:
            continue
        buckets = g.get("buckets") if isinstance(g.get("buckets"), list) else []
        for b in buckets[:8]:
            if not isinstance(b, dict):
                continue
            w = b.get("window")
            span = WINDOW_SPAN.get(w) if isinstance(w, str) else None  # 坏帧里可能是数组 / 对象(不可哈希)
            reset = parse_ts(b.get("resets_at"))
            # 正在计时(refreshes)和已用尽(exhausted, 也带重置时刻)都算 —— 用尽时正是最想看窗内用了多少;
            # 窗口没开始计时(available)没有重置时刻; 已过重置时刻的帧还没刷新, 这两种不算
            if (span is None or reset is None or b.get("status") not in ("refreshes", "exhausted")
                    or reset <= now or reset - span > now):
                continue
            out.append({"group": g["name"][:100], "family": fam, "window": w,
                        "start": reset - span, "resets_at": reset})
    return out, None


def safe_quota_windows(path: str, now: datetime):
    """额度帧只是锦上添花: 它出任何意外都不能让 token 快照停更."""
    try:
        return load_quota_windows(path, now)
    except Exception:  # noqa: BLE001
        return [], "额度帧解析出错，窗内用量本轮不算"


# ---------- 汇总 ----------

def new_bucket() -> dict:
    return {"gens": 0, "convs": set(), "input": 0, "cache_read": 0, "cache_write": 0, "output": 0, "thinking": 0, "total": 0}


def add(b: dict, r, host: str) -> None:
    b["gens"] += 1
    b["convs"].add((host, conv_of(r)))  # 与生成同口径: 按 (机器, 会话) 计, 不跨机合并
    b["input"] += r[4]
    b["cache_read"] += r[5]
    b["cache_write"] += r[6]
    b["output"] += r[7]
    b["thinking"] += r[8]
    b["total"] += total(r)


def finish(b: dict) -> dict:
    out = dict(b)
    out["convs"] = len(b["convs"])
    return out


def new_window(label: str, start: datetime) -> dict:
    return {"label": label, "start": iso_utc(start), "totals": new_bucket(),
            "by_model": {}, "by_host": {}, "by_project": {}}


def add_window(w: dict, host: str, r) -> None:
    add(w["totals"], r, host)
    for key, name in (("by_model", r[2]), ("by_host", host), ("by_project", r[3])):
        add(w[key].setdefault(name, new_bucket()), r, host)


def shared_top(windows: dict, key: str, top: int) -> set:
    """三个窗口共用一份名单(按本月、再按近 7 天的 total 排前 top): 各窗口各截各的话, 一个项目在本月进了前 N、
    在近 7 天被并进「其他」, 那一格会显示「—」像是没用过. 近 7 天在月初会跨到上个月, 所以两个窗口的名字取并集."""
    names = set(windows["month"][key]) | set(windows["d7"][key])

    def score(n):
        m, d = windows["month"][key].get(n), windows["d7"][key].get(n)
        return (-(m["total"] if m else 0), -(d["total"] if d else 0), n)

    return set(sorted(names, key=score)[:top])


def finish_window(w: dict, keep: dict) -> dict:
    def rows(d: dict, names: set, name_key: str):
        items = sorted(d.items(), key=lambda kv: (-kv[1]["total"], kv[0]))
        out = [dict(finish(b), **{name_key: k}) for k, b in items if k in names]
        folded = [b for k, b in items if k not in names]
        if folded:
            rest = new_bucket()
            for b in folded:
                for k in ("gens", "input", "cache_read", "cache_write", "output", "thinking", "total"):
                    rest[k] += b[k]
                rest["convs"] |= b["convs"]
            out.append(dict(finish(rest), **{name_key: "(其他 %d 个)" % len(folded), "rest": True}))
        return out

    return {
        "label": w["label"], "start": w["start"], "totals": finish(w["totals"]),
        "by_model": rows(w["by_model"], keep["by_model"], "model"),
        "by_host": rows(w["by_host"], set(w["by_host"]), "host"),
        "by_project": rows(w["by_project"], keep["by_project"], "project"),
    }


def build_snapshot(infos: list, per_host: dict, now: datetime, quota_windows=None, quota_note=None) -> dict:
    now_bj = now.astimezone(BJ)
    day_start = now_bj.replace(hour=0, minute=0, second=0, microsecond=0)
    month_start = day_start.replace(day=1)
    d7_start = now - timedelta(days=7)
    chosen, cross = merge(per_host)

    windows = {
        "today": new_window("今日", day_start),
        "d7": new_window("近 7 天", d7_start),
        "month": new_window("本月", month_start),
    }
    qws = [dict(q, totals=new_bucket()) for q in (quota_windows or [])]
    all_time, undated, counted, first, last = new_bucket(), 0, {}, None, None
    for host, r in chosen:
        counted[host] = counted.get(host, 0) + 1
        add(all_time, r, host)
        dt = parse_ts(r[1])
        if dt is None:
            undated += 1
            continue
        first = dt if first is None or dt < first else first
        last = dt if last is None or dt > last else last
        if dt > now + timedelta(seconds=FUTURE_SKEW_SECONDS):
            continue
        if dt >= month_start:
            add_window(windows["month"], host, r)
        if dt >= day_start:
            add_window(windows["today"], host, r)
        if dt >= d7_start:
            add_window(windows["d7"], host, r)
        fam = model_family(r[2])
        for q in qws:
            # [起点, 重置时刻): 来源机时钟略快时, 重置后的记录不能算进上一个窗口
            if q["family"] == fam and q["start"] <= dt < q["resets_at"]:
                add(q["totals"], r, host)
    for info in infos:
        info["counted_gens"] = counted.get(info["host"], 0)
    keep = {"by_model": shared_top(windows, "by_model", TOP_MODELS),
            "by_project": shared_top(windows, "by_project", TOP_PROJECTS)}

    return {
        "schema": SCHEMA,
        "kind": KIND,
        "generated_at": iso_utc(now),
        "tz": "Asia/Shanghai",
        "today": now_bj.strftime("%Y-%m-%d"),
        "month": now_bj.strftime("%Y-%m"),
        "hosts": infos,
        "windows": {k: finish_window(w, keep) for k, w in windows.items()},
        "quota_windows": [
            {"group": q["group"], "window": q["window"], "start": iso_utc(q["start"]),
             "resets_at": iso_utc(q["resets_at"]), "totals": finish(q["totals"])}
            for q in qws
        ],
        "quota_note": quota_note,
        "all_time": {"totals": finish(all_time),
                     "first_ts": iso_utc(first) if first else None,
                     "last_ts": iso_utc(last) if last else None},
        "dedup": {"counted_gens": len(chosen), "cross_host_dups": cross, "undated_gens": undated},
        # 额度窗起点由「重置时刻 − 5h / 7d」反推, 重置时刻本身是采样器从分钟级倒计时推的(±1 分钟)
        "quota_window_basis": "estimated",
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="合并 Antigravity 用量 → portal 快照")
    ap.add_argument("--remote-dir", default=DEFAULT_REMOTE_DIR)
    ap.add_argument("--ledger-dir", default=DEFAULT_LEDGER_DIR)
    ap.add_argument("--conv-dir", default=DEFAULT_LOCAL_CONV)
    ap.add_argument("--quota", default=DEFAULT_QUOTA)
    ap.add_argument("--out", default=DEFAULT_OUT)
    a = ap.parse_args(argv)
    now = datetime.now(timezone.utc)
    os.makedirs(a.ledger_dir, exist_ok=True)
    import fcntl  # 只在家服(Linux)跑

    lock = open(os.path.join(a.ledger_dir, ".lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("skip: another run holds the lock", file=sys.stderr)
        return 0
    try:
        try:
            infos, per_host = collect_hosts(a.remote_dir, a.ledger_dir, a.conv_dir, now)
        except LedgerUnreadable as e:
            # 不发布: 卡片按快照陈旧降级, 比悄悄发一份缩水的数更容易被发现
            print("FAILED: 账本不可读（%s），本轮不发布快照" % e, file=sys.stderr)
            return 1
        qws, qnote = safe_quota_windows(a.quota, now)
        snap = build_snapshot(infos, per_host, now, qws, qnote)
        size = len(json.dumps(snap, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if size > SNAPSHOT_MAX_BYTES:
            print("FAILED: 快照 %dB 超过上限 %dB，本轮不发布" % (size, SNAPSHOT_MAX_BYTES), file=sys.stderr)
            return 1
        write_atomic(a.out, snap)
    finally:
        lock.close()
    # journal 只留数字与状态
    hosts = " ".join(
        "%s:%s/%d" % (i["host"], ("ok" if not i["stale"] else "stale") if i["ok"] else "err", i["ledger_gens"])
        for i in snap["hosts"]
    )
    t = snap["windows"]["today"]["totals"]
    m = snap["windows"]["month"]["totals"]
    print("ok %s today=%d/%dgens month=%d/%dgens quota_windows=%d" % (
        hosts, t["total"], t["gens"], m["total"], m["gens"], len(snap["quota_windows"])))
    return 0


if __name__ == "__main__":
    sys.exit(main())
