#!/usr/bin/env python3
"""对 preview.sh 起的预览实例截图（无头 Chrome + 临时会话 cookie）。一般不直接调，由 preview.sh 带上 --base / --cookie-file。

定位方式三选一（都不给 = --full）：
  --text T       页面上出现文字 T 的元素；默认往上取最近一层「带圆角边框」的卡片容器，--no-card 则只截该元素
  --selector S   CSS 选择器
  --full         整页
每个 (宽度 × 配色) 出一张：<out>/<name>-<宽度>-<配色>.png，并打印元素包围盒与页面是否出现横向滚动。
任何一张失败（跳到登录页、HTTP 非 200、目标没出现、超时）整体退出码非零。
"""
import argparse
import asyncio
import os
import sys
from urllib.parse import urlsplit

from playwright.async_api import async_playwright

CARD_XPATH = "xpath=ancestor-or-self::*[contains(@class,'rounded') and contains(@class,'border')]"
CARD_MIN_W, CARD_MIN_H = 200, 60  # 比这小的多半是圆角标签 / 分隔线，不是卡片
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def csv_ints(value: str) -> list:
    try:
        out = [int(v) for v in value.split(",") if v.strip()]
    except ValueError:
        raise argparse.ArgumentTypeError(f"不是逗号分隔的整数: {value!r}")
    if not out or any(w < 200 or w > 4000 for w in out):
        raise argparse.ArgumentTypeError(f"宽度要在 200–4000 之间且至少一个: {value!r}")
    return out


def csv_schemes(value: str) -> list:
    out = [v.strip() for v in value.split(",") if v.strip()]
    if not out or any(s not in ("dark", "light") for s in out):
        raise argparse.ArgumentTypeError(f"配色只能是 dark / light: {value!r}")
    return out


def positive_int(value: str) -> int:
    n = int(value)
    if n <= 0:
        raise argparse.ArgumentTypeError("必须是正数")
    return n


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--base", required=True, help="预览实例地址，只接受本机回环，如 http://127.0.0.1:3299")
    p.add_argument("--cookie-file", required=True)
    p.add_argument("--path", default="/", help="要打开的页面路径（以 / 开头）")
    target = p.add_mutually_exclusive_group()
    target.add_argument("--text")
    target.add_argument("--selector")
    target.add_argument("--full", action="store_true")
    p.add_argument("--no-card", action="store_true", help="配合 --text：不往上找卡片容器")
    p.add_argument("--wait-text", help="截图前等这段文字出现（默认等 --text）")
    p.add_argument("--settle-ms", type=positive_int, default=1500, help="目标出现后再等多久（数据接口返回、动画）")
    p.add_argument("--widths", type=csv_ints, default=[1440, 390])
    p.add_argument("--schemes", type=csv_schemes, default=["dark"])
    p.add_argument("--scale", type=float, default=2.0)
    p.add_argument("--out", default="./ui-preview-shots")
    p.add_argument("--name", default="shot")
    p.add_argument("--chrome", default=os.environ.get("PREVIEW_CHROME", "/usr/bin/google-chrome"))
    p.add_argument("--timeout-ms", type=positive_int, default=30000, help="单步等待上限")
    a = p.parse_args()
    base = urlsplit(a.base)
    if base.scheme != "http" or base.hostname not in LOOPBACK_HOSTS or base.path not in ("", "/"):
        p.error(f"--base 只接受本机回环地址: {a.base!r}")
    if not a.path.startswith("/") or a.path.startswith("//"):
        p.error(f"--path 要以单个 / 开头: {a.path!r}")
    if not (a.text or a.selector or a.full):
        a.full = True
    return a


async def one_shot(browser, a, token: str, width: int, scheme: str, out: str) -> str:
    origin = a.base.rstrip("/")
    ctx = await browser.new_context(
        viewport={"width": width, "height": 1000 if width >= 700 else 844},
        color_scheme=scheme,
        device_scale_factor=a.scale,
        service_workers="block",
    )
    try:
        await ctx.add_cookies([{"name": "portal_session", "value": token, "url": origin, "httpOnly": True}])
        # 只放行发往预览实例本身的请求：cookie 不按端口隔离，别的本机服务和外网一律不碰
        async def only_origin(route):
            u = urlsplit(route.request.url)
            if u.scheme in ("data", "blob", "about") or f"{u.scheme}://{u.netloc}" == origin:
                await route.continue_()
            else:
                await route.abort()

        await ctx.route("**/*", only_origin)
        page = await ctx.new_page()
        page.set_default_timeout(a.timeout_ms)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e).replace(token, "<token>")[:200]))

        def check_url(when: str) -> None:
            u = urlsplit(page.url)
            if f"{u.scheme}://{u.netloc}" != origin:
                raise RuntimeError(f"{when}：页面离开了预览实例（{u.scheme}://{u.netloc}）")
            if u.path.startswith("/auth/"):
                raise RuntimeError(f"{when}：被重定向到 {u.path}，会话 cookie 没生效")

        resp = await page.goto(origin + a.path, wait_until="domcontentloaded", timeout=a.timeout_ms)
        status = resp.status if resp else None
        if status != 200:
            raise RuntimeError(f"HTTP {status}")
        check_url("打开后")
        wait_text = a.wait_text or a.text
        if wait_text:
            await page.get_by_text(wait_text).locator("visible=true").first.wait_for(timeout=a.timeout_ms)
        await page.wait_for_timeout(a.settle_ms)
        check_url("截图前")
        box = None
        if a.full:
            await page.screenshot(path=out, full_page=True)
        else:
            if a.selector:
                loc = page.locator(a.selector).first
            else:
                loc = page.get_by_text(a.text).locator("visible=true").first
            if a.text and not a.no_card:
                # 由近到远找第一个够大的「圆角 + 边框」祖先；找不到就截文字元素本身
                for cand in reversed(await loc.locator(CARD_XPATH).all()):
                    cbox = await cand.bounding_box()
                    if cbox and cbox["width"] >= CARD_MIN_W and cbox["height"] >= CARD_MIN_H:
                        loc = cand
                        break
            await loc.scroll_into_view_if_needed(timeout=a.timeout_ms)
            await loc.screenshot(path=out, timeout=a.timeout_ms)
            box = await loc.bounding_box()
        check_url("截图后")
        with open(out, "rb") as f:  # 截图文件得真的是一张 PNG
            if os.path.islink(out) or f.read(8) != b"\x89PNG\r\n\x1a\n":
                raise RuntimeError("输出不是 PNG 文件")
        scroll_w = await page.evaluate("document.documentElement.scrollWidth")
        line = f"http=200 scrollWidth={scroll_w}/{width}" + (" 横向溢出!" if scroll_w > width else "")
        if box:
            line += " box=" + str({k: round(v) for k, v in box.items()})
        for e in errors:
            line += f"\n  pageerror: {e}"
        return line
    finally:
        await ctx.close()


async def main() -> int:
    a = parse_args()
    with open(a.cookie_file) as f:
        token = f.read().strip()
    os.makedirs(a.out, mode=0o700, exist_ok=True)
    st = os.stat(a.out)
    if st.st_uid != os.getuid() or st.st_mode & 0o022:
        # 截图里是登录后才看得到的内容：不往别人的、或别人能动的目录里写（防预先摆好的符号链接）
        print(f"输出目录 {a.out} 不属于当前用户或对他人可写，换一个", file=sys.stderr)
        return 2
    # 一张图的总时限：打开 + 等目标 + 稳定 + 截图，各步都有自己的上限，这里再兜一层
    deadline_s = (a.timeout_ms * 4 + a.settle_ms) / 1000 + 10
    failures = 0
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(headless=True, executable_path=a.chrome, args=["--no-sandbox"])
        try:
            for width in a.widths:
                for scheme in a.schemes:
                    label = f"{a.name}-{width}-{scheme}"
                    out = os.path.join(a.out, f"{label}.png")
                    try:
                        line = await asyncio.wait_for(one_shot(browser, a, token, width, scheme, out), timeout=deadline_s)
                        print(f"{label}: {line} -> {out}")
                    except Exception as e:  # 一张失败不挡其它尺寸，但整体退出码非零
                        failures += 1
                        msg = str(e).replace(token, "<token>")[:300] or type(e).__name__
                        print(f"{label}: FAILED {type(e).__name__}: {msg}", file=sys.stderr)
        finally:
            await browser.close()
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
