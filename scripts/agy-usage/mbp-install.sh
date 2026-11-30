#!/bin/bash
# MBP 一次性安装: Antigravity(agy CLI) token 用量(纯数字)定时推到家服。在 MBP 终端执行:
#   ssh home-server 'cat /data/claude-usage/agy-usage/mbp-install.sh' | bash
#
# launchd 每 10 分钟: 本地读 ~/.gemini/antigravity-cli/conversations/*.db 抽 token 数 → gzip → 经已有的
# ssh home-server 隧道交给家服接收端校验落盘。离开 MBP 的只有 记录 id / 时间 / 模型 / 项目目录名 / token 数,
# 会话内容不出机。公司断网时推送失败, 下个 tick 重试。
# 卸载: launchctl bootout gui/$(id -u)/work.liulin.agy-usage-sync; rm -rf ~/.claude/agy-usage ~/Library/LaunchAgents/work.liulin.agy-usage-sync.plist
set -euo pipefail

[ "$(uname)" = Darwin ] || { echo "只在 MBP(macOS) 上执行" >&2; exit 1; }
D="$HOME/.claude/agy-usage"
LABEL=work.liulin.agy-usage-sync
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PY="$(command -v python3 || true)"
[ -n "$PY" ] || { echo "缺 python3" >&2; exit 1; }
[ -d "$HOME/.gemini/antigravity-cli/conversations" ] || echo "注意: 没找到 ~/.gemini/antigravity-cli/conversations, 用过 agy 之后才会有数" >&2

mkdir -p "$D" "$HOME/Library/LaunchAgents"
scp -q -o BatchMode=yes home-server:/data/claude-usage/agy-usage/agy_usage_extract.py "$D/agy_usage_extract.py"

cat > "$D/sync.sh" <<EOS
#!/bin/bash
# launchd($LABEL) 每 10 分钟: 本地抽数字 → 推家服。结果一行写 sync.log(北京时间, 1MB 自截)。
exec "$PY" "\$HOME/.claude/agy-usage/agy_usage_extract.py" --host mbp --push home-server --log "\$HOME/.claude/agy-usage/sync.log"
EOS
chmod 755 "$D/sync.sh"

cat > "$PLIST" <<EOS
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$D/sync.sh</string></array>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>$D/launchd.err</string>
</dict>
</plist>
EOS

# 首跑: 打一行对账摘要(纯数字), 立刻推一次
"$PY" "$D/agy_usage_extract.py" --host mbp --push home-server --summary \
  && echo "已推到家服 remote-agy/mbp.json" || echo "首推失败(隧道不通? 看 ~/.claude/agy-usage/sync.log), launchd 会每 10 分钟重试" >&2

# bootout 返回时服务未必已卸干净, 紧接 bootstrap 常报 "Input/output error": 等它消失再装, 失败重试一次
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
for _ in 1 2 3 4 5; do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 1; done
launchctl bootstrap "gui/$(id -u)" "$PLIST" || { sleep 2; launchctl bootstrap "gui/$(id -u)" "$PLIST"; }
echo "launchd $LABEL 已加载(600s + RunAtLoad)"
