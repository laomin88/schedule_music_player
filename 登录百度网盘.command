#!/bin/bash
# 登录百度网盘 · 自用终端向导
# 只在本机运行 bdpan 登录，不上传任何内容。

set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLAYER_DIR="$SCRIPT_DIR/player"
export PATH="/opt/homebrew/bin:$PATH"

pause() {
  printf '\n按回车键关闭窗口…'
  read -r _ || true
}

clear 2>/dev/null || true
printf '百度网盘登录向导\n'
printf '账号授权只在「我的应用数据/bdpan」内工作。\n'
printf '请本人阅读终端提示并在浏览器完成授权，不要把授权链接和凭据发给他人。\n\n'

if [ ! -d "$PLAYER_DIR" ]; then
  printf '未找到相邻的 player 目录，请把本脚本放在项目根目录后重试。\n'
  pause
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  printf '未找到 Node.js，请先安装 Node.js 22.12 或更高版本。\n'
  pause
  exit 1
fi

if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)' 2>/dev/null; then
  printf '需要 Node.js 22.12 或更高版本，当前为 %s。\n' "$(node -v 2>/dev/null || printf '未知')"
  pause
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  printf '未找到 npm，请检查 Node.js 安装是否完整。\n'
  pause
  exit 1
fi

cd "$PLAYER_DIR" || {
  printf '无法进入 player 目录。\n'
  pause
  exit 1
}

printf '在 %s 运行 npm run baidu:login\n\n' "$PLAYER_DIR"
npm run baidu:login
status=$?

if [ "$status" -eq 0 ]; then
  printf '\n登录流程结束，回到播放器重新检测即可。\n'
else
  printf '\n登录流程未成功结束，退出码 %s。\n' "$status"
fi

pause
