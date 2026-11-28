#!/usr/bin/env python3
"""preview.sh 的配置生成器：读 stdin 上线上容器的 `docker inspect` JSON，往工作目录写四样东西。

  env.list     按名字白名单挑出的环境变量（usage 库连接 + 路径类），0600
  mounts.nul   预览容器的 --mount 参数，NUL 分隔；线上的 bind 挂载照搬成只读，认证目录及其上级目录不带
  auth/config.json  临时认证配置（随机 jwtSecret，口令哈希不可用）
  cookie.txt   用这个临时 jwtSecret 签的会话 token（HS256，2 小时），0600

用法：docker inspect --type container <容器> | prepare.py <工作目录> <容器内认证目录>
任何一步不放心就非零退出（挂载类型不认识、路径里有逗号、值里有换行……），由 preview.sh 中止。
"""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import time

# 透传的环境变量：usage 库连接，以及名字以 _DIR / _DIRS / _PATH 结尾的路径类；其余（各种凭证、主机地址）都不给
ENV_ALLOW = re.compile(r"^(USAGE_DB_(HOST|PORT|USER|PASS|NAME)|[A-Z0-9_]+_(DIR|DIRS|PATH))$")
# 认证目录由预览自己给；会改变模块 / 动态库解析的变量不从别处带进来（镜像自己设的那份照旧生效）
ENV_DENY = {"AUTH_DIR", "NODE_PATH", "LD_LIBRARY_PATH", "LD_PRELOAD", "PYTHONPATH", "PATH"}
# 这些目录里放的是 SSH 私钥一类能对外发起动作的东西：预览里用空的 tmpfs 盖住
HIDE_SUBDIRS = (".ssh",)
TOKEN_TTL_S = 7200


def write_private(path: str, data: str, mode: int = 0o600) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    with os.fdopen(fd, "w") as f:
        f.write(data)
    os.chmod(path, mode)  # 不受 umask 影响


def is_same_or_parent(parent: str, child: str) -> bool:
    parent = os.path.normpath(parent)
    child = os.path.normpath(child)
    return child == parent or child.startswith(parent.rstrip("/") + "/")


def overlaps(a: str, b: str) -> bool:
    """两条路径是同一个、或一条在另一条里面（先解符号链接再比）。"""
    a, b = os.path.realpath(a), os.path.realpath(b)
    return is_same_or_parent(a, b) or is_same_or_parent(b, a)


def build_env(env_list: list) -> str:
    lines = []
    for item in env_list:
        name, sep, value = item.partition("=")
        if not sep or name in ENV_DENY or not ENV_ALLOW.match(name):
            continue
        if "\n" in value or "\r" in value:
            raise SystemExit(f"prepare: 环境变量 {name} 的值含换行，不透传就起不来，中止")
        lines.append(f"{name}={value}")
    return "\n".join(lines) + "\n"


def build_mounts(mounts: list, auth_dest: str, real_auth_sources: list) -> list:
    out = []
    for m in mounts:
        kind, src, dst = m.get("Type"), m.get("Source", ""), m.get("Destination", "")
        # 认证目录本身、它的上级目录、或它里面的某个文件：一律不带（预览用自己的临时认证目录）
        if is_same_or_parent(dst, auth_dest) or is_same_or_parent(auth_dest, dst):
            real_auth_sources.append(src)
            continue
        if kind != "bind":
            raise SystemExit(f"prepare: 不认识的挂载类型 {kind!r}（{dst}），预览只照搬 bind 挂载，中止")
        if "," in src or "," in dst or "\0" in src or "\0" in dst:
            raise SystemExit(f"prepare: 挂载路径里有逗号，--mount 写不了：{dst}")
        if not os.path.exists(src):
            raise SystemExit(f"prepare: 挂载源不存在（不想让 docker 顺手建目录）：{src}")
        out.append(f"type=bind,src={src},dst={dst},readonly")
    # 线上认证目录的源路径不能经由别的挂载再露出来（上级、下级、符号链接别名都算）
    for spec in out:
        src = spec.split(",")[1][len("src="):]
        for auth_src in real_auth_sources:
            if auth_src and overlaps(src, auth_src):
                raise SystemExit(f"prepare: 挂载 {src} 会把线上认证目录 {auth_src} 带进预览，中止")
    # 数据目录里的 SSH 私钥等用空 tmpfs 盖住：预览没有理由对外发起 SSH
    for spec in list(out):
        src, dst = (part.split("=", 1)[1] for part in spec.split(",")[1:3])
        for sub in HIDE_SUBDIRS:
            if os.path.isdir(os.path.join(src, sub)):
                out.append(f"type=tmpfs,dst={os.path.join(dst, sub)},tmpfs-size=65536")
    return out


def sign_session(jwt_secret: str, now: int) -> str:
    b64 = lambda raw: base64.urlsafe_b64encode(raw).rstrip(b"=")
    head = b64(json.dumps({"alg": "HS256"}, separators=(",", ":")).encode())
    body = b64(json.dumps({"authenticated": True, "iat": now, "exp": now + TOKEN_TTL_S}, separators=(",", ":")).encode())
    sig = b64(hmac.new(jwt_secret.encode(), head + b"." + body, hashlib.sha256).digest())
    return (head + b"." + body + b"." + sig).decode()


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    work, auth_dest = sys.argv[1], sys.argv[2]
    data = json.load(sys.stdin)
    if not isinstance(data, list) or len(data) != 1:
        raise SystemExit("prepare: stdin 不是单个容器的 docker inspect 输出")
    info = data[0]
    # 源容器自己的 AUTH_DIR 必须就是约定的那个绝对路径，否则「排除认证目录」排的不是真的那个
    env = dict(item.partition("=")[::2] for item in (info.get("Config", {}).get("Env") or []))
    if os.path.normpath(env.get("AUTH_DIR", "")) != os.path.normpath(auth_dest):
        raise SystemExit(f"prepare: 源容器的 AUTH_DIR 不是 {auth_dest}（是 {env.get('AUTH_DIR')!r}），不照它起预览")

    write_private(os.path.join(work, "env.list"), build_env(info.get("Config", {}).get("Env") or []))
    mounts = build_mounts(info.get("Mounts") or [], auth_dest, [])
    write_private(os.path.join(work, "mounts.nul"), "".join(m + "\0" for m in mounts))

    jwt_secret = secrets.token_urlsafe(32)
    config = {
        "passwordHash": "!preview-no-password-login",  # 不是合法 bcrypt 哈希：口令登录永远失败
        "totpSecret": base64.b32encode(secrets.token_bytes(20)).decode(),
        "jwtSecret": jwt_secret,
    }
    # 0644：容器里的进程不是宿主的属主；外层工作目录是 0700，宿主上别的用户走不到这里
    write_private(os.path.join(work, "auth", "config.json"), json.dumps(config), 0o644)
    write_private(os.path.join(work, "cookie.txt"), sign_session(jwt_secret, int(time.time())))
    return 0


if __name__ == "__main__":
    sys.exit(main())
