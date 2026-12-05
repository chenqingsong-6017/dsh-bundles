#!/usr/bin/env bash
# probe.sh —— Docker 能否服务 DSH 验证的入口探针
#
# 跑法（在 Git Bash 里）：
#   bash D:/AI/dsh-bundles/_ops/docker/probe.sh
#
# 三道闸，任何一道红就停，并说明红在哪：
#   1 daemon 可达
#   2 镜像可构建（build 内含 dsh --version 闸）
#   3 容器内 CLI 可复现启动
#
# 本脚本**只读**：不挂载宿主 ~/.dsh，不写任何生产数据。

set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="dsh-probe:latest"
DSH_VERSION="${DSH_VERSION:-0.2.2-rc.5}"

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
gray()  { printf '\033[90m%s\033[0m\n' "$*"; }

echo "=== DSH × Docker 探针 ==="
echo "镜像    : $IMAGE"
echo "版本    : $DSH_VERSION"
echo "脚本位置: $DIR"
echo

# ---------- 闸 1：daemon ----------
echo "[1/3] daemon 可达性"
if ! server=$(docker info --format '{{.ServerVersion}}' 2>/dev/null) || [ -z "$server" ]; then
  red "  FAIL：连不上 Docker daemon"
  echo "  原因通常是 Docker Desktop 未启动（或 WSL 后端未就绪）。"
  echo "  动作：手动启动 Docker Desktop，等托盘图标显示 Running，再重跑本脚本。"
  echo "  注意：本 agent 的沙箱把 wsl.exe 列入程序黑名单，无法代你启动后端；"
  echo "        Docker Desktop 自己启动后端不受该黑名单影响（此条为推断，需你实测一次）。"
  exit 1
fi
green "  PASS：daemon $server"
echo

# ---------- 闸 2：构建（含 dsh --version 闸） ----------
echo "[2/3] 构建镜像（首次会下载 50+ 包，5–15 分钟，请勿中断）"
if ! docker build -f "$DIR/Dockerfile.probe" --build-arg "DSH_VERSION=$DSH_VERSION" -t "$IMAGE" "$DIR"; then
  red "  FAIL：镜像构建失败"
  echo "  判读方向："
  echo "   - npm 报 404          → 该版本号不存在，改用 npm view @deepseek-ai/dsh dist-tags 查"
  echo "   - node-gyp 编译报错    → 依赖缺 Linux prebuild，需在 Dockerfile 补库或换基础镜像"
  echo "   - 构建期 'dsh --version' 非零 → CLI 起来了但初始化失败，把上面日志整段留下"
  exit 1
fi
green "  PASS：镜像构建成功，且构建期 'dsh --version' 已通过"
echo

# ---------- 闸 3：容器内可复现 ----------
echo "[3/3] 容器内 CLI 复现"
if ! out=$(docker run --rm "$IMAGE" dsh --version 2>&1); then
  red "  FAIL：容器内 dsh --version 非零"
  echo "$out" | tail -20
  exit 1
fi
green "  PASS：$out"
echo

green "=== 三道闸全过 ==="
echo "结论（可写进证据链）：dsh CLI 版本 $out 可在 Linux 容器内启动。"
echo "仍未证明：headless profile 能否组装、能否跑真实任务（需要凭据，另说）。"
