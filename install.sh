#!/usr/bin/env bash
set -e

INSTALL_DIR="/opt/deepseek-cli"
BIN_PATH="/usr/local/bin/ds"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "========================================="
echo "  DeepSeek CLI 安装程序"
echo "========================================="
echo ""

# 检查 Node.js
if ! command -v node &>/dev/null; then
  echo "❌ 未找到 Node.js，请先安装 Node.js 18+"
  echo "   Ubuntu: curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs"
  exit 1
fi
NODE_VER=$(node --version | sed 's/v//' | cut -d. -f1)
if [ "$NODE_VER" -lt 18 ]; then
  echo "❌ Node.js 版本过低 ($(node --version))，需要 18+"
  exit 1
fi
echo "✓ Node.js $(node --version)"

# 安装文件
echo "→ 安装到 $INSTALL_DIR ..."
sudo mkdir -p "$INSTALL_DIR"
sudo cp -r "$SRC_DIR/." "$INSTALL_DIR/"

# 安装依赖
echo "→ 安装依赖（仅生产依赖）..."
cd "$INSTALL_DIR"
sudo npm install --omit=dev --silent

# 执行权限
sudo chmod +x "$INSTALL_DIR/bin/deepseek.mjs"

# 全局命令
echo "→ 注册 ds 命令..."
sudo ln -sf "$INSTALL_DIR/bin/deepseek.mjs" "$BIN_PATH"

echo ""

# 配置 API Key
if [ -f "$INSTALL_DIR/.env" ] && grep -q "DEEPSEEK_API_KEY" "$INSTALL_DIR/.env" && ! grep -q "placeholder" "$INSTALL_DIR/.env"; then
  echo "✓ 已有 API Key 配置"
else
  echo "请输入 DeepSeek API Key（https://platform.deepseek.com 获取，直接回车跳过）："
  read -r -p "  API Key: " API_KEY
  if [ -n "$API_KEY" ]; then
    echo "DEEPSEEK_API_KEY=$API_KEY" | sudo tee "$INSTALL_DIR/.env" > /dev/null
    echo "✓ API Key 已保存"
  else
    if [ ! -f "$INSTALL_DIR/.env" ]; then
      echo "DEEPSEEK_API_KEY=your_key_here" | sudo tee "$INSTALL_DIR/.env" > /dev/null
    fi
    echo "⚠  请之后编辑 $INSTALL_DIR/.env 填入 API Key"
  fi
fi

echo ""
echo "========================================="
echo "  ✅ 安装完成！"
echo ""
echo "  启动：ds"
echo "  提问：ds '请帮我...'"
echo ""
echo "  配置：$INSTALL_DIR/.env"
echo "  卸载：sudo rm -f $BIN_PATH && sudo rm -rf $INSTALL_DIR"
echo "========================================="
