import paramiko
import os
import sys
sys.stdout.reconfigure(encoding='utf-8', errors='replace')

HOST = '49.51.38.208'
USER = 'ubuntu'
PASS = 'cac-000.'

LOCAL_TAR = r'C:\Users\Administrator\Desktop\ds-ai-cli.tar.gz'
REMOTE_TAR = '/tmp/ds-ai-cli.tar.gz'

INSTALL_SCRIPT = r"""#!/usr/bin/env bash
set -e

INSTALL_DIR="/opt/ds-ai-cli"
BIN_PATH="/usr/local/bin/ds"

echo "========================================="
echo "  DeepSeek CLI 安装程序"
echo "========================================="

# 检查 Node.js
if ! command -v node &>/dev/null; then
  echo "→ 安装 Node.js 20..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

NODE_VER=$(node --version | sed 's/v//' | cut -d. -f1)
if [ "$NODE_VER" -lt 18 ]; then
  echo "❌ Node.js 版本过低，需要 18+"
  exit 1
fi
echo "✓ Node.js $(node --version)"

# 下载并解压
echo "→ 下载安装包..."
sudo mkdir -p "$INSTALL_DIR"
curl -fsSL http://49.51.38.208/ds-ai-cli.tar.gz | sudo tar -xz -C "$INSTALL_DIR"

# 安装依赖
echo "→ 安装依赖..."
cd "$INSTALL_DIR"
sudo npm install --omit=dev --silent

# 可执行权限
sudo chmod +x "$INSTALL_DIR/bin/deepseek.mjs"

# 全局命令
sudo ln -sf "$INSTALL_DIR/bin/deepseek.mjs" "$BIN_PATH"

# 配置 API Key
if [ -f "$INSTALL_DIR/.env" ] && grep -q "DEEPSEEK_API_KEY" "$INSTALL_DIR/.env"; then
  echo "✓ 已有 API Key 配置"
else
  echo ""
  echo "请输入 DeepSeek API Key（https://platform.deepseek.com 获取）："
  read -r -p "  API Key: " API_KEY
  if [ -n "$API_KEY" ]; then
    echo "DEEPSEEK_API_KEY=$API_KEY" | sudo tee "$INSTALL_DIR/.env" > /dev/null
    echo "✓ API Key 已保存"
  else
    echo "⚠  请之后编辑 $INSTALL_DIR/.env 填入 API Key"
  fi
fi

echo ""
echo "========================================="
echo "  ✅ 安装完成！"
echo ""
echo "  启动：ds"
echo "  卸载：sudo rm -f $BIN_PATH && sudo rm -rf $INSTALL_DIR"
echo "========================================="
"""

client = paramiko.SSHClient()
client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
print(f"连接 {HOST}...")
client.connect(HOST, username=USER, password=PASS)

# 上传压缩包
print("上传压缩包...")
sftp = client.open_sftp()
sftp.put(LOCAL_TAR, REMOTE_TAR)
sftp.close()
print("✓ 压缩包上传完成")

# 移动到 web 目录
cmds = [
    "sudo mv /tmp/ds-ai-cli.tar.gz /var/www/html/ds-ai-cli.tar.gz",
    "sudo chmod 644 /var/www/html/ds-ai-cli.tar.gz",
]
for cmd in cmds:
    stdin, stdout, stderr = client.exec_command(cmd)
    stdout.channel.recv_exit_status()
    err = stderr.read().decode()
    if err:
        print(f"  stderr: {err}")

# 写安装脚本
print("写安装脚本...")
stdin, stdout, stderr = client.exec_command("sudo tee /var/www/html/install.sh > /dev/null")
stdin.write(INSTALL_SCRIPT.encode('utf-8'))
stdin.channel.shutdown_write()
stdout.channel.recv_exit_status()

stdin, stdout, stderr = client.exec_command("sudo chmod 644 /var/www/html/install.sh")
stdout.channel.recv_exit_status()

print("✓ 安装脚本写入完成")

# 验证
stdin, stdout, stderr = client.exec_command("ls -lh /var/www/html/ds-ai-cli.tar.gz /var/www/html/install.sh")
print(stdout.read().decode())

client.close()
print("\n完成！同事运行以下命令安装：")
print("  curl -fsSL http://49.51.38.208/install.sh | bash")
