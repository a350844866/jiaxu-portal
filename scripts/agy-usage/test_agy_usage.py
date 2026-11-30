"""pytest scripts/agy-usage -q"""
import gzip
import json
import os
import sqlite3
import sys
from datetime import datetime, timedelta, timezone

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import agy_usage_aggregate as agg  # noqa: E402
import agy_usage_extract as ext  # noqa: E402
import recv_agy_frame as recv  # noqa: E402

UTC = timezone.utc


# ---------- 构造假会话库 ----------

def _v(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def vf(fn, n):
    return _v(fn << 3) + _v(n)


def lf(fn, b):
    if isinstance(b, str):
        b = b.encode()
    return _v((fn << 3) | 2) + _v(len(b)) + b


def ts_msg(sec, nanos=0):
    return vf(1, sec) + vf(2, nanos)


def usage(inp, out, cr=0, cw=0, think=0, mid="m1"):
    b = vf(1, 1532) + vf(2, inp) + vf(3, out) + vf(6, 24) + lf(7, mid)
    if cw:
        b += vf(4, cw)
    if cr:
        b += vf(5, cr)
    if think:
        b += vf(9, think)
    return b


def make_db(path, gens, steps, workspace="file:///home/u/agy-playground/proj/run1", traj_sec=1796000000):
    con = sqlite3.connect(path)
    con.executescript(
        "create table trajectory_metadata_blob (id text primary key, data blob);"
        "create table steps (idx integer primary key, metadata blob);"
        "create table gen_metadata (idx integer primary key, data blob, size integer not null default 0);"
    )
    tm = (lf(1, lf(1, workspace)) if workspace is not None else b"") + lf(2, ts_msg(traj_sec))
    con.execute("insert into trajectory_metadata_blob values ('main', ?)", (tm,))
    for i, (sec, ub) in enumerate(steps):
        con.execute("insert into steps values (?, ?)", (i, lf(1, ts_msg(sec)) + lf(9, ub)))
    for i, g in enumerate(gens):
        con.execute("insert into gen_metadata (idx, data) values (?, ?)", (i, g))
    con.commit()
    con.close()


def gen(model, ub):
    return lf(1, lf(4, ub) + lf(19, model) + lf(21, "Display"))


# ---------- extract ----------

def test_extract_db_reads_usage_ts_and_project(tmp_path, monkeypatch):
    u1 = usage(100, 30, cr=500, think=20, mid="a")
    u2 = usage(200, 10, mid="b")
    u0 = vf(1, 0)  # 失败生成: 全 0 用量, 不计
    p = tmp_path / "abc-123.db"
    make_db(str(p), [gen("gemini-4-neon", u1), gen("claude-opus-5-5-high", u2), lf(1, lf(4, u0)), b"\xff\xff"],
            [(1796000100, u1), (1796000050, u1), (1796000200, u2)])
    recs, st = ext.extract_db(str(p), "/home/u")
    assert recs == [
        ["abc-123:0", "2026-11-30T00:54:10Z", "gemini-4-neon", "proj", 100, 500, 0, 30, 20],
        ["abc-123:1", "2026-11-30T00:56:40Z", "claude-opus-5-5-high", "proj", 200, 0, 0, 10, 0],
    ]
    assert st == {"gens": 4, "bad_rows": 1, "no_usage": 1, "ts_fallback": 0}


def test_extract_db_falls_back_to_trajectory_ts_and_unknown_model(tmp_path):
    u1 = usage(5, 1, mid="zz")
    p = tmp_path / "c1.db"
    make_db(str(p), [lf(1, lf(4, u1) + lf(19, "bad model name!"))], [], workspace=None, traj_sec=1796000000)
    recs, _ = ext.extract_db(str(p), "/home/u")
    assert recs == [["c1:0", "2026-11-30T00:53:20Z", "unknown", "(无工作目录)", 5, 0, 0, 1, 0]]


@pytest.mark.parametrize("uri,home,want", [
    ("file:///home/u/agy-playground/review-bakeoff/x-1", "/home/u", "review-bakeoff"),
    ("file:///home/u/agy-playground", "/home/u", "agy-playground"),
    ("file:///home/u/work/my%20proj", "/home/u", "my proj"),
    ("file:///home/u", "/home/u", "~"),
    ("file:///srv/data/thing", "/home/u", "thing"),
    ("", "/home/u", "(无工作目录)"),
    (None, "/home/u", "(无工作目录)"),
])
def test_project_of(uri, home, want):
    assert ext.project_of(uri, home, nt=False) == want


def test_project_of_windows_paths():
    home = "C:\\Users\\13906"
    assert ext.project_of("file:///c:/Users/13906/agy-playground/x/y", home, nt=True) == "x"
    assert ext.project_of("file:///D:/work/proj", home, nt=True) == "proj"
    assert ext.project_of("file:///c:/users/13906", home, nt=True) == "~"


def test_extract_reads_committed_data_while_agy_holds_a_write(tmp_path):
    """agy 正在写(WAL, 未提交): 只读抽取照常拿到已提交的, 不阻塞也不报错"""
    u1, u2 = usage(3, 1, mid="a"), usage(4, 2, mid="b")
    p = tmp_path / "w.db"
    make_db(str(p), [gen("gemini-4-neon", u1)], [(1796000000, u1)])
    w = sqlite3.connect(str(p), isolation_level=None)
    w.execute("pragma journal_mode=wal")
    w.execute("begin immediate")
    w.execute("insert into gen_metadata (idx, data) values (1, ?)", (gen("gemini-4-neon", u2),))
    try:
        recs, st = ext.extract_db(str(p), "/home/u")
    finally:
        w.execute("rollback")
        w.close()
    assert [r[0] for r in recs] == ["w:0"] and st["ts_fallback"] == 0


def test_ts_fallback_counted(tmp_path):
    u1 = usage(3, 1, mid="no-step")
    make_db(str(tmp_path / "f.db"), [gen("gemini-4-neon", u1)], [])
    f = ext.build_frame("home", str(tmp_path))
    assert f["ts_fallback"] == 1 and f["records"][0][1] == "2026-11-30T00:53:20Z"


def test_build_frame_counts_db_errors(tmp_path):
    u1 = usage(1, 1, mid="a")
    make_db(str(tmp_path / "ok.db"), [gen("gemini-4-neon", u1)], [(1796000000, u1)])
    (tmp_path / "broken.db").write_bytes(b"not a sqlite file at all" * 100)
    (tmp_path / "bad name!.db").write_bytes(b"")
    f = ext.build_frame("home", str(tmp_path), datetime(2026, 11, 30, tzinfo=UTC))
    assert f["files"] == 3 and f["db_errors"] == 2 and len(f["records"]) == 1
    assert f["kind"] == "agy-usage-host" and f["conv_dir_found"] is True


def test_one_odd_db_does_not_sink_the_host(tmp_path):
    """SQLite 不强制列类型: blob 列里塞 TEXT / 整数 只跳过那一行 / 那个库, 其余照常出帧"""
    u1 = usage(3, 1, mid="a")
    make_db(str(tmp_path / "ok.db"), [gen("gemini-4-neon", u1)], [(1796000000, u1)])
    p = tmp_path / "odd.db"
    make_db(str(p), [gen("gemini-4-neon", u1)], [(1796000000, u1)])
    con = sqlite3.connect(str(p))
    con.execute("insert into gen_metadata (idx, data) values (5, 'text in a blob column')")
    con.execute("insert into gen_metadata (idx, data) values (6, 42)")
    con.execute("insert into steps values (9, 'text step')")
    con.execute("update trajectory_metadata_blob set data = 'oops'")
    con.commit()
    con.close()
    f = ext.build_frame("home", str(tmp_path))
    assert f["db_errors"] == 0 and f["bad_rows"] == 2
    assert sorted(r[0] for r in f["records"]) == ["odd:0", "ok:0"]


def test_unexpected_exception_counts_as_db_error(tmp_path, monkeypatch):
    u1 = usage(3, 1, mid="a")
    make_db(str(tmp_path / "a.db"), [gen("gemini-4-neon", u1)], [(1796000000, u1)])
    monkeypatch.setattr(ext, "extract_db", lambda *a: (_ for _ in ()).throw(TypeError("boom")))
    f = ext.build_frame("home", str(tmp_path))
    assert f["db_errors"] == 1 and f["records"] == []


def test_build_frame_missing_dir(tmp_path):
    f = ext.build_frame("home", str(tmp_path / "nope"))
    assert f["conv_dir_found"] is False and f["records"] == []


def test_pb_fields_rejects_truncated():
    with pytest.raises(ext.PbError):
        ext.pb_fields(lf(1, b"abcdef")[:-2])
    with pytest.raises(ext.PbError):
        ext.pb_fields(b"\x80" * 12)


# ---------- receiver ----------

def _frame(host="mbp", records=None):
    return {"schema": 1, "kind": "agy-usage-host", "host": host, "generated_at": "2026-11-30T00:00:00Z",
            "conv_dir_found": True, "records": records or []}


def _send(tmp_path, frame, host="mbp"):
    return recv.receive(host, gzip.compress(json.dumps(frame).encode()), str(tmp_path))


def _stored(tmp_path, host="mbp"):
    return json.loads((tmp_path / (host + ".json")).read_text())


def test_receive_writes_atomically_and_private(tmp_path):
    msg = _send(tmp_path, _frame(records=[rec(1, "2026-11-30T00:00:00Z")]))
    assert msg.startswith("OK mbp frame=1 carried=0 pruned=0 invalid=0")
    s = _stored(tmp_path)
    assert s["kind"] == "agy-usage-host" and s["host"] == "mbp" and len(s["records"]) == 1
    assert sorted(p.name for p in tmp_path.iterdir()) == [".mbp.lock", "mbp.json"]
    assert oct(os.stat(tmp_path / "mbp.json").st_mode & 0o777) == "0o600"


def test_receive_accumulates_across_pushes(tmp_path):
    """两次推送之间来源机删了会话库: 前一帧独有、合并器还没消费的记录不能被覆盖掉"""
    _send(tmp_path, _frame(records=[rec(1, "2026-11-30T00:00:00Z"), rec(2, "2026-11-30T01:00:00Z")]))
    msg = _send(tmp_path, dict(_frame(records=[rec(2, "2026-11-30T01:00:00Z", out=9, think=1)]),
                               generated_at="2026-11-30T00:10:00Z", db_errors=1))
    assert "carried=1" in msg
    s = _stored(tmp_path)
    assert sorted(r[0] for r in s["records"]) == ["c1:1", "c2:2"]
    assert next(r for r in s["records"] if r[0] == "c2:2")[7] == 9
    assert s["generated_at"] == "2026-11-30T00:10:00Z" and s["db_errors"] == 1


@pytest.mark.parametrize("host,frame,err", [
    ("home", _frame("home"), "host not allowed"),
    ("mbp", _frame("gaming"), "host mismatch"),
    ("mbp", dict(_frame(), kind="x"), "kind/schema"),
    ("mbp", dict(_frame(), records=None), "no records"),
    ("mbp", dict(_frame(), conv_dir_found=False), "conversation dir"),
    ("mbp", dict(_frame(), generated_at="x"), "generated_at"),
    ("mbp", _frame(records=[["junk"], ["c:1", "", "m", "p", -1, 0, 0, 0, 0]]), "no valid records"),
])
def test_receive_rejects_and_keeps_previous(tmp_path, host, frame, err):
    _send(tmp_path, _frame(records=[rec(7, "2026-11-30T00:00:00Z")]))
    before = (tmp_path / "mbp.json").read_bytes()
    with pytest.raises(ValueError, match=err):
        _send(tmp_path, frame, host)
    assert (tmp_path / "mbp.json").read_bytes() == before


def test_receive_main_rejects_garbage_and_keeps_previous(tmp_path, monkeypatch, capsys):
    _send(tmp_path, _frame(records=[rec(7, "2026-11-30T00:00:00Z")]))
    before = (tmp_path / "mbp.json").read_bytes()
    monkeypatch.setenv("AGY_REMOTE_DIR", str(tmp_path))
    good = gzip.compress(json.dumps(_frame()).encode())
    for payload in (b"not gzip at all", good[:len(good) // 2]):
        monkeypatch.setattr(sys, "stdin", type("S", (), {"buffer": __import__("io").BytesIO(payload)})())
        assert recv.main(["mbp"]) == 1
        assert (tmp_path / "mbp.json").read_bytes() == before
    assert "REJECT mbp" in capsys.readouterr().err


def test_receive_drops_invalid_records_but_keeps_valid(tmp_path):
    msg = _send(tmp_path, _frame(records=[["junk"], rec(1, "2026-11-30T00:00:00Z")]))
    assert "invalid=1" in msg
    s = _stored(tmp_path)
    assert s["invalid_records"] == 1 and len(s["records"]) == 1


def test_receive_bounds_decompressed_size(tmp_path, monkeypatch):
    monkeypatch.setattr(recv, "MAX_RAW_BYTES", 100)
    with pytest.raises(ValueError, match="too large"):
        recv.receive("mbp", gzip.compress(json.dumps(_frame(records=[["x"] * 50])).encode()), str(tmp_path))


# ---------- aggregate ----------

NOW = datetime(2026, 11, 30, 12, 0, tzinfo=UTC)  # 北京 20:00


def rec(i, ts, model="gemini-4-neon", project="p", inp=10, cr=100, cw=0, out=5, think=2, conv=None):
    return ["%s:%d" % (conv or "c%d" % i, i), ts, model, project, inp, cr, cw, out, think]


def test_valid_record():
    assert agg.valid_record(rec(1, "2026-11-30T00:00:00Z"))
    assert agg.valid_record(rec(1, ""))  # 无时间戳也收, 只进 all_time
    assert not agg.valid_record(rec(1, "x")[:8])
    assert not agg.valid_record(["noconv", "", "m", "p", 1, 1, 1, 1, 0])
    assert not agg.valid_record(rec(1, "", think=10, out=5))  # 思考不可能多于输出
    assert not agg.valid_record(rec(1, "", inp=-1))
    assert not agg.valid_record(rec(1, "", inp=True))
    assert not agg.valid_record(rec(1, "", model="\ud800"))


def test_ingest_frame_rejections():
    good = _frame("mbp", [rec(1, "2026-11-30T00:00:00Z")])
    info, recs = agg.ingest_frame(good, "mbp", NOW)
    assert info["ok"] and len(recs) == 1 and info["stale"]  # 帧 12 小时前生成 → 未同步
    assert agg.ingest_frame(good, "gaming", NOW)[0]["error"].startswith("帧内 host")
    assert "未找到" in agg.ingest_frame(dict(good, conv_dir_found=False), "mbp", NOW)[0]["error"]
    future = dict(good, generated_at="2026-11-30T13:00:00Z")
    assert "未来" in agg.ingest_frame(future, "mbp", NOW)[0]["error"]
    info, recs = agg.ingest_frame(dict(good, records=[rec(1, ""), ["junk"]]), "mbp", NOW)
    assert info["invalid_records"] == 1 and len(recs) == 1


def test_ledger_keeps_records_that_left_the_frame(tmp_path):
    remote, ledger = tmp_path / "remote", tmp_path / "ledger"
    remote.mkdir(); ledger.mkdir()
    conv = tmp_path / "conv"; conv.mkdir()
    gen_at = "2026-11-30T11:55:00Z"
    r1, r2 = rec(1, "2026-11-30T01:00:00Z"), rec(2, "2026-11-30T02:00:00Z")
    (remote / "mbp.json").write_text(json.dumps(dict(_frame("mbp", [r1, r2]), generated_at=gen_at)))
    infos, per = agg.collect_hosts(str(remote), str(ledger), str(conv), NOW)
    assert len(per["mbp"]) == 2
    # 下一帧里 r1 没了(会话库被删), r2 token 变大(流式补完): 账本留 r1, r2 取大
    r2b = rec(2, "2026-11-30T02:00:00Z", out=50)
    (remote / "mbp.json").write_text(json.dumps(dict(_frame("mbp", [r2b]), generated_at=gen_at)))
    infos, per = agg.collect_hosts(str(remote), str(ledger), str(conv), NOW)
    assert sorted(per["mbp"]) == ["c1:1", "c2:2"] and per["mbp"]["c2:2"][7] == 50
    mbp = next(i for i in infos if i["host"] == "mbp")
    assert mbp["ok"] and not mbp["stale"] and mbp["ledger_gens"] == 2
    # 帧坏了: 账本照样计入, 卡片上标错
    (remote / "mbp.json").write_text("{bad")
    infos, per = agg.collect_hosts(str(remote), str(ledger), str(conv), NOW)
    assert len(per["mbp"]) == 2
    assert next(i for i in infos if i["host"] == "mbp")["error"] == "帧不是合法 JSON"
    # 预期主机都在列表里(缺帧也报)
    assert [i["host"] for i in infos][:3] == ["home", "mbp", "gaming"]


@pytest.mark.parametrize("content", [
    "[]",
    "{bad",
    json.dumps({"schema": 1, "kind": "agy-usage-ledger", "host": "gaming", "records": []}),  # 别的机器的账本
    json.dumps({"schema": 1, "kind": "agy-usage-ledger", "host": "mbp", "records": [["junk"]]}),
])
def test_bad_ledger_blocks_publishing(tmp_path, content):
    """账本坏了不能从当前帧重建(来源库可能早被清): 抛出 → 本轮不发布, 卡片按陈旧降级"""
    p = tmp_path / "mbp.json"
    p.write_text(content)
    with pytest.raises(agg.LedgerUnreadable):
        agg.load_ledger(str(p), "mbp")
    assert p.read_text() == content


def test_ledger_symlink_refused(tmp_path):
    real = tmp_path / "real.json"
    real.write_text(json.dumps({"schema": 1, "kind": "agy-usage-ledger", "host": "mbp", "records": []}))
    os.symlink(real, tmp_path / "mbp.json")
    with pytest.raises(agg.LedgerUnreadable):
        agg.load_ledger(str(tmp_path / "mbp.json"), "mbp")


def test_main_does_not_publish_when_ledger_bad(tmp_path):
    (tmp_path / "ledger").mkdir()
    (tmp_path / "ledger" / "home.json").write_text("{bad")
    out = tmp_path / "out.json"
    rc = agg.main(["--remote-dir", str(tmp_path / "r"), "--ledger-dir", str(tmp_path / "ledger"),
                   "--conv-dir", str(tmp_path / "conv"), "--quota", str(tmp_path / "q.json"), "--out", str(out)])
    assert rc == 1 and not out.exists()


def test_newer_frame_wins_ties_so_late_timestamps_get_fixed(tmp_path):
    """上一轮只拿到会话创建时间(那一步还没写), 这一轮 token 一样但拿到了真时间 → 用新的"""
    remote, ledger, conv = tmp_path / "remote", tmp_path / "ledger", tmp_path / "conv"
    remote.mkdir(); ledger.mkdir(); conv.mkdir()
    for ts in ("2026-11-29T10:00:00Z", "2026-11-30T09:00:00Z"):
        (remote / "mbp.json").write_text(json.dumps(dict(_frame("mbp", [rec(1, ts)]), generated_at="2026-11-30T11:55:00Z")))
        _, per = agg.collect_hosts(str(remote), str(ledger), str(conv), NOW)
    assert per["mbp"]["c1:1"][1] == "2026-11-30T09:00:00Z"
    assert oct(os.stat(ledger / "mbp.json").st_mode & 0o777) == "0o600"


def test_same_id_on_two_hosts_counts_per_host():
    """不跨机去重: 一台来源机不能用同 id 改写另一台的记录; 撞了只计数"""
    per = {"home": {"c1:1": rec(1, "2026-11-30T10:00:00Z")},
           "mbp": {"c1:1": rec(1, "2026-11-30T10:00:00Z", model="claude-opus-5-5-high", out=500)}}
    s = agg.build_snapshot([agg.new_info("home"), agg.new_info("mbp")], per, NOW)
    assert s["dedup"]["cross_host_dups"] == 1 and s["windows"]["today"]["totals"]["gens"] == 2
    assert {r["host"]: r["output"] for r in s["windows"]["today"]["by_host"]} == {"home": 5, "mbp": 500}
    assert s["windows"]["today"]["totals"]["convs"] == 2  # 会话也按 (机器, 会话) 计


def test_windows_follow_beijing_day_and_month():
    per = {"home": {}, "mbp": {}}
    rows = [
        ("home", rec(1, "2026-11-29T15:59:59Z")),  # 北京 11-29 23:59:59 → 不算今日
        ("home", rec(2, "2026-11-29T16:00:00Z")),  # 北京 11-30 00:00 → 今日
        ("mbp", rec(3, "2026-10-31T16:00:00Z", model="claude-opus-5-5-high")),  # 北京 11-01 00:00 → 本月
        ("mbp", rec(4, "2026-10-31T15:59:00Z")),  # 北京 10-31 → 不算本月, 也不在近 7 天
        ("home", rec(5, "")),  # 无时间戳
        ("home", rec(6, "2026-11-30T13:00:00Z")),  # 超出时钟偏差的未来记录: 只进 all_time
    ]
    for h, r in rows:
        per[h][r[0]] = r
    s = agg.build_snapshot([agg.new_info("home"), agg.new_info("mbp")], per, NOW)
    w = s["windows"]
    assert w["today"]["totals"]["gens"] == 1 and w["today"]["start"] == "2026-11-29T16:00:00Z"
    assert w["month"]["totals"]["gens"] == 3 and w["month"]["start"] == "2026-10-31T16:00:00Z"
    assert w["d7"]["totals"]["gens"] == 2
    assert s["all_time"]["totals"]["gens"] == 6 and s["dedup"]["undated_gens"] == 1
    assert {r["host"]: r["gens"] for r in w["month"]["by_host"]} == {"home": 2, "mbp": 1}
    assert w["month"]["totals"]["total"] == 3 * (10 + 100 + 5)
    assert s["hosts"][1]["counted_gens"] == 2


def test_convs_counted_once_per_conversation():
    per = {"home": {}}
    for i in range(3):
        r = rec(i, "2026-11-30T10:00:00Z", conv="same")
        per["home"][r[0]] = r
    s = agg.build_snapshot([agg.new_info("home")], per, NOW)
    t = s["windows"]["today"]["totals"]
    assert t["gens"] == 3 and t["convs"] == 1


def test_top_n_folds_rest(monkeypatch):
    monkeypatch.setattr(agg, "TOP_PROJECTS", 2)
    per = {"home": {}}
    for i, (proj, n) in enumerate([("a", 5), ("b", 4), ("c", 3), ("d", 2)]):
        r = rec(i, "2026-11-30T10:00:00Z", project=proj, inp=n)
        per["home"][r[0]] = r
    s = agg.build_snapshot([agg.new_info("home")], per, NOW)
    rows = s["windows"]["today"]["by_project"]
    assert [r["project"] for r in rows] == ["a", "b", "(其他 2 个)"]
    assert rows[-1]["rest"] is True and rows[-1]["gens"] == 2 and rows[-1]["input"] == 5


def _quota_frame(tmp_path, groups):
    p = tmp_path / "agy-quota.json"
    p.write_text(json.dumps({"ok": True, "sampled_at": "2026-11-30T11:50:00Z", "groups": groups}))
    return str(p)


def test_quota_windows_by_group_family(tmp_path):
    groups = [
        {"name": "GEMINI MODELS", "buckets": [
            {"window": "5h", "status": "refreshes", "resets_at": "2026-11-30T14:00:00Z"},
            {"window": "weekly", "status": "refreshes", "resets_at": "2026-12-04T11:47:00Z"},
        ]},
        {"name": "CLAUDE AND GPT MODELS", "buckets": [
            {"window": "5h", "status": "available", "resets_at": None},  # 没开始计时
            {"window": "weekly", "status": "refreshes", "resets_at": "2026-11-30T11:00:00Z"},  # 已过重置时刻
        ]},
    ]
    qws, note = agg.load_quota_windows(_quota_frame(tmp_path, groups), NOW)
    assert note is None
    assert [(q["family"], q["window"]) for q in qws] == [("gemini", "5h"), ("gemini", "weekly")]
    per = {"home": {}}
    for r in [rec(1, "2026-11-30T09:30:00Z"),  # 5h 窗起点 09:00 之后
              rec(2, "2026-11-30T08:30:00Z"),  # 只在周窗
              rec(3, "2026-11-30T09:30:00Z", model="claude-opus-5-5-high")]:  # 别的组
        per["home"][r[0]] = r
    s = agg.build_snapshot([agg.new_info("home")], per, NOW, qws)
    got = {(q["group"], q["window"]): q["totals"]["gens"] for q in s["quota_windows"]}
    assert got == {("GEMINI MODELS", "5h"): 1, ("GEMINI MODELS", "weekly"): 2}
    assert s["quota_windows"][0]["start"] == "2026-11-30T09:00:00Z"


def test_quota_window_is_half_open(tmp_path):
    """[起点, 重置时刻): 来源机时钟略快、标在重置时刻之后的记录属于下一个窗口"""
    groups = [{"name": "GEMINI MODELS", "buckets": [
        {"window": "5h", "status": "refreshes", "resets_at": "2026-11-30T12:02:00Z"}]}]
    qws, _ = agg.load_quota_windows(_quota_frame(tmp_path, groups), NOW)
    per = {"home": {}}
    for r in [rec(1, "2026-11-30T07:02:00Z"),  # 恰好是起点 → 算
              rec(2, "2026-11-30T07:01:59Z"),  # 起点之前 → 不算
              rec(3, "2026-11-30T12:02:00Z")]:  # 恰好是重置时刻(时钟偏差内的未来) → 不算
        per["home"][r[0]] = r
    s = agg.build_snapshot([agg.new_info("home")], per, NOW, qws)
    assert s["quota_windows"][0]["totals"]["gens"] == 1


def test_quota_windows_missing_or_bad(tmp_path):
    assert agg.load_quota_windows(str(tmp_path / "none.json"), NOW) == ([], "额度帧尚未生成")
    (tmp_path / "bad.json").write_text("{")
    assert agg.load_quota_windows(str(tmp_path / "bad.json"), NOW) == ([], "额度帧不可读")


def test_model_family():
    assert agg.model_family("gemini-4-neon") == "gemini"
    assert agg.model_family("orchestrator-neon") == "gemini"  # agy 只有两组, 非 Claude/GPT 都在 Gemini 组
    assert agg.model_family("claude-sonnet-5-5-low") == "claude_gpt"
    assert agg.model_family("gpt-oss-120b-medium") == "claude_gpt"
    assert agg.model_family("unknown") == "other"


def test_exhausted_window_still_counted(tmp_path):
    groups = [{"name": "CLAUDE AND GPT MODELS", "buckets": [
        {"window": "weekly", "status": "exhausted", "resets_at": "2026-12-04T14:21:00Z"}]}]
    qws, _ = agg.load_quota_windows(_quota_frame(tmp_path, groups), NOW)
    assert [(q["family"], q["window"]) for q in qws] == [("claude_gpt", "weekly")]


def test_extract_suspect_flags_structure_change():
    frame = dict(_frame("mbp", [rec(1, "2026-11-30T11:00:00Z")]), generated_at="2026-11-30T11:55:00Z",
                 gens=40, frame_records=1)
    info, _ = agg.ingest_frame(frame, "mbp", NOW)
    assert info["extract_suspect"] is True
    info, _ = agg.ingest_frame(dict(frame, gens=40, frame_records=39), "mbp", NOW)
    assert info["extract_suspect"] is False
    info, _ = agg.ingest_frame(dict(frame, gens=3, frame_records=0), "mbp", NOW)  # 太少不判
    assert info["extract_suspect"] is False


def test_names_shared_across_windows(monkeypatch):
    """一个项目本月进了前 N, 近 7 天 / 今日也必须单列, 不能被并进「其他」显示成「—」"""
    monkeypatch.setattr(agg, "TOP_PROJECTS", 1)
    per = {"home": {}}
    for r in [rec(1, "2026-11-05T10:00:00Z", project="big", inp=10_000),  # 只在本月, 量大
              rec(2, "2026-11-30T10:00:00Z", project="small", inp=1),
              rec(3, "2026-11-30T10:00:00Z", project="big", inp=1)]:
        per["home"][r[0]] = r
    s = agg.build_snapshot([agg.new_info("home")], per, NOW)
    today = {r["project"]: r["gens"] for r in s["windows"]["today"]["by_project"]}
    assert today == {"big": 1, "(其他 1 个)": 1}


def test_main_end_to_end(tmp_path, monkeypatch):
    conv = tmp_path / "conv"; conv.mkdir()
    u1 = usage(100, 30, cr=500, think=20, mid="a")
    make_db(str(conv / "c-1.db"), [gen("gemini-4-neon", u1)], [(int(datetime.now(UTC).timestamp()) - 60, u1)])
    out = tmp_path / "out.json"
    rc = agg.main(["--remote-dir", str(tmp_path / "remote"), "--ledger-dir", str(tmp_path / "ledger"),
                   "--conv-dir", str(conv), "--quota", str(tmp_path / "q.json"), "--out", str(out)])
    assert rc == 0
    s = json.loads(out.read_text())
    assert s["kind"] == "agy-usage" and s["windows"]["today"]["totals"]["total"] == 630
    assert s["hosts"][0]["host"] == "home" and s["hosts"][0]["ok"]
    assert s["quota_note"] == "额度帧尚未生成"
    assert oct(os.stat(out).st_mode & 0o777) == "0o644"


# ---------- 第二轮 review 补的 ----------

def test_real_timestamp_not_reverted_by_fallback():
    """已经拿到真时间的记录, 之后一帧退回成会话创建时间(更早)或空, 不能被改回去; 与到达顺序无关"""
    real, fallback = rec(1, "2026-11-30T09:00:00Z"), rec(1, "2026-11-27T10:00:00Z")
    for order in ((real, fallback), (fallback, real), (real, rec(1, ""))):
        best = {}
        for r in order:
            agg.prefer_new(best, r)
        assert best["c1:1"][1] == "2026-11-30T09:00:00Z"
    best = {}
    for r in (real, rec(1, "2026-11-27T10:00:00Z", out=50)):  # token 更大的(流式补完)照样胜
        agg.prefer_new(best, r)
    assert best["c1:1"][7] == 50


def test_receive_rejects_future_frame(tmp_path):
    now = datetime(2026, 11, 30, 0, 0, tzinfo=UTC)
    f = dict(_frame(records=[rec(1, "2026-11-30T00:00:00Z")]), generated_at="2026-11-30T00:06:00Z")
    with pytest.raises(ValueError, match="future"):
        recv.receive("mbp", gzip.compress(json.dumps(f).encode()), str(tmp_path), now=now)
    f["generated_at"] = "2026-11-30T00:04:00Z"  # 5 分钟以内的偏差照收
    assert recv.receive("mbp", gzip.compress(json.dumps(f).encode()), str(tmp_path), now=now).startswith("OK")


@pytest.mark.parametrize("content", ["{bad", "[]", json.dumps({"kind": "agy-usage-host", "host": "gaming", "records": []})])
def test_receive_refuses_to_overwrite_unreadable_file(tmp_path, content):
    (tmp_path / "mbp.json").write_text(content)
    with pytest.raises(OSError, match="not overwriting"):
        _send(tmp_path, _frame(records=[rec(1, "2026-11-30T00:00:00Z")]))
    assert (tmp_path / "mbp.json").read_text() == content


def test_receive_late_frame_keeps_newer_header_but_adds_records(tmp_path):
    _send(tmp_path, dict(_frame(records=[rec(1, "2026-11-30T00:00:00Z")]), generated_at="2026-11-30T00:20:00Z", files=9))
    msg = _send(tmp_path, dict(_frame(records=[rec(2, "2026-11-30T00:05:00Z")]), generated_at="2026-11-30T00:10:00Z", files=3))
    assert "late frame" in msg
    s = _stored(tmp_path)
    assert s["generated_at"] == "2026-11-30T00:20:00Z" and s["files"] == 9
    assert sorted(r[0] for r in s["records"]) == ["c1:1", "c2:2"]


def test_receive_prunes_old_carried_records(tmp_path):
    now = datetime(2026, 11, 30, 12, 0, tzinfo=UTC)
    old, recent = rec(1, "2026-09-01T00:00:00Z"), rec(2, "2026-11-29T00:00:00Z")
    gz = lambda f: gzip.compress(json.dumps(f).encode())
    recv.receive("mbp", gz(dict(_frame(records=[old, recent]), generated_at="2026-11-30T11:00:00Z")), str(tmp_path), now=now)
    msg = recv.receive("mbp", gz(dict(_frame(records=[rec(3, "2026-11-30T11:00:00Z")]), generated_at="2026-11-30T11:50:00Z")),
                       str(tmp_path), now=now)
    assert "pruned=1" in msg
    assert sorted(r[0] for r in _stored(tmp_path)["records"]) == ["c2:2", "c3:3"]


def test_receive_size_cap_keeps_previous(tmp_path, monkeypatch):
    _send(tmp_path, _frame(records=[rec(1, "2026-11-30T00:00:00Z")]))
    before = (tmp_path / "mbp.json").read_bytes()
    big = [rec(i, "2026-11-30T00:00:00Z") for i in range(2, 200)]
    real_agg = recv._agg
    def small_agg():
        m = real_agg()
        m.HOST_MAX_BYTES = len(before) + 500
        return m
    monkeypatch.setattr(recv, "_agg", small_agg)
    with pytest.raises(OSError, match="exceed"):
        _send(tmp_path, _frame(records=big))
    assert (tmp_path / "mbp.json").read_bytes() == before


def test_bad_quota_bucket_is_skipped(tmp_path):
    groups = [{"name": "GEMINI MODELS", "buckets": [
        {"window": ["5h"], "status": "refreshes", "resets_at": "2026-11-30T14:00:00Z"},
        {"window": {"x": 1}, "status": "refreshes", "resets_at": "2026-11-30T14:00:00Z"},
        {"window": "weekly", "status": "refreshes", "resets_at": "2026-12-04T11:47:00Z"}]}]
    qws, note = agg.safe_quota_windows(_quota_frame(tmp_path, groups), NOW)
    assert note is None and [q["window"] for q in qws] == ["weekly"]


def test_ledger_write_over_cap_blocks_publishing(tmp_path, monkeypatch):
    remote, ledger, conv = tmp_path / "remote", tmp_path / "ledger", tmp_path / "conv"
    remote.mkdir(); ledger.mkdir(); conv.mkdir()
    (remote / "mbp.json").write_text(json.dumps(dict(_frame("mbp", [rec(i, "2026-11-30T10:00:00Z") for i in range(50)]),
                                                     generated_at="2026-11-30T11:55:00Z")))
    monkeypatch.setattr(agg, "LEDGER_MAX_BYTES", 1000)
    with pytest.raises(agg.LedgerUnreadable, match="上限"):
        agg.collect_hosts(str(remote), str(ledger), str(conv), NOW)
    assert not (ledger / "mbp.json").exists()


def test_oversized_blob_skipped_in_sql(tmp_path, monkeypatch):
    monkeypatch.setattr(ext, "MAX_BLOB_BYTES", 64)
    u1 = usage(3, 1, mid="a")
    p = tmp_path / "s.db"
    make_db(str(p), [gen("gemini-4-neon", u1), gen("gemini-4-neon", u1) + b"\x00" * 100], [(1796000000, u1)])
    recs, st = ext.extract_db(str(p), "/home/u")
    assert [r[0] for r in recs] == ["s:0"] and st["bad_rows"] == 1
