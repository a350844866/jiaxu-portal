#!/usr/bin/env bash
# 登录态页面截图预览 —— 改完界面想看一眼渲染结果时用（全站登录 + TOTP，agent 没法用真会话看页面）。
#
# 做法：用线上容器正在跑的那个镜像另起一个一次性容器，只发布到 127.0.0.1；认证目录换成临时生成的
# 假配置（随机 jwtSecret + 不可用的口令哈希），再用这个临时密钥签一张 2 小时的会话 cookie 给无头 Chrome。
# 截完图容器和临时目录一起清掉。不读、不改线上的 data/auth；线上会话密钥不参与。
#
# 预览容器与线上的差别（都是有意的）：
#   - 走默认 bridge 网络，不进线上的 share-network；只额外认得 host.docker.internal（usage 库在宿主上）
#   - 线上的 bind 挂载照搬但全部只读（线上可写的 surge-rules / ws-names 这里也只读，改不了线上数据）
#   - 只透传 usage 库连接与路径类环境变量（下面 ENV_ALLOW）；NPM / n8n / state-hub / TG 等凭证都不给，
#     对应卡片会显示不可用。usage 库用的是线上同一个账号（页面本来就靠它读数）
#   - TG 相关变量显式置空、MAC_MINI_HOST / ROUTER_HOST 指回容器自己：后台采集器连不到真机，也发不出告警
#   - 数据目录里的 .ssh（Mac mini / 起会话用的私钥）用空 tmpfs 盖住，预览发不出 SSH
#   - /app/data 用空 tmpfs 盖住：2026-11-28 之前构建的镜像里带着一份构建时的 data/（含认证配置）
#
# 已知没做的：没有限制预览容器的出站网络（它没有任何服务凭证和 SSH 私钥，能做的只剩无鉴权的 GET 探活）；
# Docker Engine 28 之前，发布到 127.0.0.1 的端口对同一二层网段的主机并非绝对不可达（本机 26.1），
# 所以真正的门还是那张只有本次运行知道的会话 cookie。
#
# 用法（一次调用 = 起容器 → 截图 → 拆掉；参数原样交给 shot.py，见 shot.py --help）：
#   scripts/ui-preview/preview.sh --text Antigravity --out /tmp/shots
#   scripts/ui-preview/preview.sh --path /token --full --out /tmp/shots --widths 1440,390 --schemes dark,light
#
# 环境变量：
#   PREVIEW_PORT    宿主端口，默认 3299（被占用就报错，换一个）
#   PREVIEW_SOURCE  照哪个容器的镜像 / 挂载 / 环境起，默认 jiaxu-portal
#   PREVIEW_SHOT_TIMEOUT  截图阶段总时限（秒），默认 900
#   PREVIEW_IMAGE   改用别的镜像。要看没部署的改动：先 docker build -t portal-preview-local . 再传这里
#                   （.dockerignore 已排除 data/，本地构建不会把认证配置带进镜像）
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
PORT=${PREVIEW_PORT:-3299}
SOURCE=${PREVIEW_SOURCE:-jiaxu-portal}
PY=${PREVIEW_PYTHON:-python3}
AUTH_DEST=/data/auth
LABEL=work.liulin.portal-preview=1

NAME="portal-preview-$$-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
WORK=""
SHOT_PID=""
SHOT_TIMEOUT=${PREVIEW_SHOT_TIMEOUT:-900}

die() { echo "preview: $*" >&2; exit 1; }

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  # 截图进程（timeout 自成进程组，会把信号转给 Chrome）还在的话先收掉
  if [ -n "$SHOT_PID" ] && kill -0 "$SHOT_PID" 2>/dev/null; then
    kill -TERM "$SHOT_PID" 2>/dev/null || true
    wait "$SHOT_PID" 2>/dev/null || true
  fi
  # 按本次生成的唯一名字清理（docker run 被打断、没拿到 ID 也清得掉）；只动带本工具标签的容器
  if [ -n "$(docker ps -aq --filter "name=^${NAME}\$" --filter "label=$LABEL" 2>/dev/null)" ]; then
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    if [ -n "$(docker ps -aq --filter "name=^${NAME}\$" 2>/dev/null)" ]; then
      echo "preview: 预览容器没删掉，请手动处理：docker rm -f $NAME" >&2
      rc=1
    fi
  fi
  # 只删本次 mktemp 建的目录
  if [ -n "$WORK" ] && [ -d "$WORK" ]; then rm -rf -- "$WORK"; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[ $# -gt 0 ] || { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; trap - EXIT; exit 2; }
for arg in "$@"; do
  case "$arg" in -h|--help)
    sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; echo; echo "截图参数（shot.py）："
    "$PY" "$HERE/shot.py" --help | sed -n '/^options:/,$p'
    trap - EXIT; exit 0 ;;
  esac
done
case "$PORT" in ''|*[!0-9]*) die "PREVIEW_PORT 不是数字: $PORT" ;; esac
case "$SHOT_TIMEOUT" in ''|*[!0-9]*|0) die "PREVIEW_SHOT_TIMEOUT 要是正整数（秒）: $SHOT_TIMEOUT" ;; esac

docker inspect --type container "$SOURCE" >/dev/null 2>&1 || die "找不到容器 $SOURCE（PREVIEW_SOURCE）"
# 默认用线上容器实际在跑的镜像 ID，而不是 tag（tag 可能已指向更新的本地构建）
IMAGE=${PREVIEW_IMAGE:-$(docker inspect --type container "$SOURCE" --format '{{.Image}}')}

WORK=$(mktemp -d "${TMPDIR:-/tmp}/portal-preview.XXXXXXXX")   # 0700，名字不可预测
mkdir "$WORK/auth"

# 从线上容器的 inspect JSON 里生成：环境变量文件（按名字白名单）、挂载参数（bind 一律只读，认证目录及其上级不带）、
# 临时认证配置、会话 cookie。全部写在 0700 的 $WORK 里。
docker inspect --type container "$SOURCE" | "$PY" "$HERE/prepare.py" "$WORK" "$AUTH_DEST" \
  || die "生成预览配置失败"

mounts=()
while IFS= read -r -d '' m; do mounts+=(--mount "$m"); done < "$WORK/mounts.nul"

# 容器沿用镜像自己的用户（和线上一样的 uid，读不到宿主上只有属主可读的文件）。$WORK 是 0700，宿主上的
# 其他用户进不来；bind 挂载直接落到 auth 子目录，所以子目录 0755 / config.json 0644 就够容器读。
# 不加 --rm：启动即崩时还要看得到日志，清理统一走 cleanup。
chmod 755 "$WORK/auth"
docker run -d --name "$NAME" --label "$LABEL" \
  --add-host host.docker.internal:host-gateway \
  -p "127.0.0.1:$PORT:3000" --env-file "$WORK/env.list" \
  -e NODE_ENV=production -e AUTH_DIR="$AUTH_DEST" \
  -e MAC_MINI_HOST=127.0.0.1 -e ROUTER_HOST=127.0.0.1 \
  -e PORTAL_TG_BOT_TOKEN= -e PORTAL_TG_CHAT_ID= -e TELEGRAM_BOT_TOKEN= -e TELEGRAM_CHAT_ID= \
  --mount "type=bind,src=$WORK/auth,dst=$AUTH_DEST,readonly" "${mounts[@]}" \
  --mount "type=tmpfs,dst=/app/data,tmpfs-size=1048576" "$IMAGE" >/dev/null \
  || die "docker run 失败（端口 $PORT 被占用？换 PREVIEW_PORT）"

code=000
for _ in $(seq 1 40); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:$PORT/auth/login" || true)
  [ "$code" = 200 ] && break
  [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = true ] || break   # 启动即崩：不用等满
  sleep 1
done
if [ "$code" != 200 ]; then
  docker logs --tail 30 "$NAME" >&2 || true
  die "预览容器 40 秒内没起来（/auth/login 返回 $code）"
fi
echo "preview: up http://127.0.0.1:$PORT image=${IMAGE:0:19}" >&2

# 固定参数放最后：argparse 后者覆盖前者，调用方传不了别的 --base / --cookie-file。
# 外面再套一层 timeout：浏览器驱动卡死时由它强杀，保证能走到清理
# 放后台再 wait：前台命令没结束时 bash 不处理 INT / TERM，Ctrl-C 会干等到超时
timeout -k 10 "$SHOT_TIMEOUT" \
  "$PY" "$HERE/shot.py" "$@" --base "http://127.0.0.1:$PORT" --cookie-file "$WORK/cookie.txt" &
SHOT_PID=$!
wait "$SHOT_PID"
