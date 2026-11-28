<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# 看登录态页面的渲染结果

全站登录 + TOTP，agent 没法用真会话看页面。改完界面想看一眼，用 `scripts/ui-preview/preview.sh`：
它拿线上容器的镜像另起一个只听 127.0.0.1 的一次性容器，认证目录换成临时生成的假配置，
无头 Chrome 带临时会话 cookie 截图，截完自动清掉。不读、不改线上的 `data/auth`。

```bash
scripts/ui-preview/preview.sh --text Antigravity --out /tmp/shots          # 截含这段文字的卡片，桌面 + 手机宽度
scripts/ui-preview/preview.sh --path /token --full --out /tmp/shots         # 整页
```

要看还没部署的改动：先 `docker build -t portal-preview-local .`，再 `PREVIEW_IMAGE=portal-preview-local scripts/ui-preview/preview.sh ...`。
预览里只有 usage 库和各只读数据目录可用，NPM / n8n / state-hub 等卡片会显示不可用（没给凭证）。截图用 Read 工具看。
