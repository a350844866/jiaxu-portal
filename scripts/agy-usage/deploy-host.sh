#!/bin/bash
# 家服侧部署 Antigravity(agy) token 用量链路(幂等)。在 portal 仓库根执行:
#   bash scripts/agy-usage/deploy-host.sh
# 停用: sudo systemctl disable --now agy-usage-snapshot.timer
#
# 全程 jiaxu: 合并器以 jiaxu 跑(本机会话库在 jiaxu 家目录), 账本与发布目录都归 jiaxu, 不经 root。
# 来源机(MBP / 电竞房)的安装器、抽取脚本、接收端也放这里, 来源机从这里 scp 拿。
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
D=/data/claude-usage/agy-usage
R=/data/claude-usage/remote-agy
P=/data/portal-state/agy

[ "$(id -un)" = jiaxu ] || { echo "以 jiaxu 执行(脚本内部按需 sudo 装 systemd 单元)" >&2; exit 1; }
[ -d "$P" ] && [ "$(stat -c %U "$P")" = jiaxu ] || { echo "$P 不存在或不归 jiaxu(应由 agy-quota-sample 部署时建好)" >&2; exit 1; }
install -d -m 755 "$D"
# 账本与各机接收文件只给 jiaxu(合并器 / 接收端都以 jiaxu 跑); 门户只读发布出去的快照
install -d -m 700 "$D/ledger" "$R"
install -m 755 "$SRC/agy_usage_extract.py" "$SRC/agy_usage_aggregate.py" "$SRC/recv_agy_frame.py" "$SRC/mbp-install.sh" "$D/"
install -m 644 "$SRC/gaming-install.ps1" "$D/"
sudo install -o root -g root -m 644 "$SRC/systemd/agy-usage-snapshot.service" "$SRC/systemd/agy-usage-snapshot.timer" /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now agy-usage-snapshot.timer
sudo systemctl start agy-usage-snapshot.service
systemctl --no-pager --lines=5 status agy-usage-snapshot.service || true
