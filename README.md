<div align="center">

# 🤖 DeepSeek CLI

**终端里的 AI 编程助手 — 读写文件、执行命令、代码审查，全部搞定**

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![License](https://img.shields.io/badge/License-MIT-yellow)](LICENSE)
[![DeepSeek](https://img.shields.io/badge/Powered%20by-DeepSeek-4B5BFF)](https://deepseek.com)

</div>

---

## ✨ 功能特性

| 功能 | 描述 |
|------|------|
| 💬 **流式对话** | 实时流式输出，响应不等待 |
| 🛠️ **内置工具** | 读写文件、执行 Shell、搜索代码、Git 操作 |
| 🔌 **MCP 支持** | 连接任意 MCP 服务，扩展 AI 能力 |
| 🎭 **多模型切换** | DeepSeek V3 / R1 / V4 Flash / V4 Pro 随时切换 |
| 📋 **Skills 系统** | 注入自定义提示词模板，复用常用指令 |
| 🧠 **会话记忆** | 持久化对话历史，跨会话记忆项目上下文 |
| 📁 **@文件引用** | `@src/main.ts` 语法直接注入文件内容 |
| 📐 **项目感知** | 自动读取 `ds.md` 项目规则，理解代码库 |
| ↩️ **撤销操作** | `/undo` 回滚上一轮 AI 修改的所有文件 |
| 💰 **费用追踪** | 实时统计 Token 用量和 API 花费 |

---

## 🚀 快速开始

### 安装

```bash
# 克隆项目
git clone https://github.com/gaohan984526940/deepseek-cli.git
cd deepseek-cli

# 安装依赖
npm install

# 配置 API Key
echo "DEEPSEEK_API_KEY=sk-your-key-here" > .env
```

### 启动

```bash
npm start
```

或使用全局安装脚本（Linux/macOS）：

```bash
sudo bash install.sh
ds  # 全局命令
```

---

## 🛠️ 内置工具

AI 可直接调用以下工具完成编程任务：

| 工具 | 功能 |
|------|------|
| `read_file` | 读取文件内容 |
| `write_file` | 写入/覆盖文件 |
| `str_replace` | 精准替换文件中的指定片段 |
| `run_shell` | 执行 Shell 命令（实时流式输出）|
| `fetch_url` | 发起 HTTP GET，获取网页纯文本 |
| `glob_files` | Glob 模式匹配文件路径 |
| `grep_files` | 正则搜索文件内容 |
| `list_directory` | 树形展示目录结构 |
| `git_status` | 查看 Git 工作区状态 |
| `git_diff` | 查看文件/暂存区 Diff |
| `git_log` | 查看提交历史 |

---

## ⌨️ 会话命令

在对话中输入以下命令：

```
/model          切换 AI 模型（交互式选择）
/skill [名称]   列出或加载 Skill 模板
/mcp [子命令]   管理 MCP 服务（list / add / remove）
/add <路径>     添加文件到当前上下文
/yolo           切换自动批准模式（跳过写操作确认）
/undo           撤销上一轮 AI 修改的所有文件
/compact        手动压缩上下文（节省 Token）
/cost           查看本次会话 Token 用量和费用
/status         查看当前状态（模型、历史轮次等）
/init           扫描项目结构，重新生成 ds.md
/memory         查看/编辑 AI 记忆文件
/history        查看会话持久化状态
/doctor         检查运行环境
/clear          清除对话历史
/exit           退出程序
```

---

## 🎭 Skills 系统

Skills 是可复用的提示词模板，存放在 `~/.deepseek-cli/skills/` 目录：

```bash
# 列出所有 Skills
/skill

# 加载并注入 Skill
/skill code-review
```

创建自定义 Skill：在 `~/.deepseek-cli/skills/` 下新建 `.md` 文件即可。

---

## 🔌 MCP 扩展

通过 MCP（Model Context Protocol）连接外部工具：

```bash
# 查看已连接的 MCP 服务
/mcp list

# 添加 MCP 服务
/mcp add

# 移除 MCP 服务
/mcp remove
```

配置文件位置：`~/.deepseek-cli/mcp.json`

---

## 📐 项目感知（ds.md）

在项目根目录创建 `ds.md` 文件，AI 每次启动会自动加载它作为系统提示，理解你的项目结构和规范：

```bash
# 自动生成 ds.md（扫描当前项目）
/init
```

---

## 🌍 环境变量

| 变量 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `DEEPSEEK_API_KEY` | ✅ | — | DeepSeek API Key |
| `DEEPSEEK_MODEL` | ❌ | `deepseek-v4-flash` | 默认使用的模型 |
| `HISTORY_MAX_TURNS` | ❌ | `20` | 上下文保留的最大轮次 |

---

## 💰 模型定价参考

| 模型 | 输入（/1M tokens）| 输出（/1M tokens）|
|------|-----------------|-----------------|
| DeepSeek V3 (`deepseek-chat`) | $0.27 | $1.10 |
| DeepSeek R1 (`deepseek-reasoner`) | $0.55 | $2.19 |
| DeepSeek V4 Flash | $0.27 | $1.10 |
| DeepSeek V4 Pro | $0.55 | $2.19 |

---

## 📁 项目结构

```
deepseek-cli/
├── bin/
│   └── deepseek.mjs      # CLI 全局入口
├── src/
│   ├── index.ts          # 主入口 & 命令处理
│   ├── agent.ts          # AI Agent 核心
│   ├── tools.ts          # 内置工具集
│   ├── stream.ts         # 流式输出处理
│   ├── models.ts         # 模型管理
│   ├── mcp.ts            # MCP 协议支持
│   ├── skills.ts         # Skills 系统
│   ├── history.ts        # 会话历史
│   ├── input.ts          # 输入处理（多行/自动补全）
│   ├── atfile.ts         # @文件引用解析
│   ├── markdown.ts       # 终端 Markdown 渲染
│   ├── banner.ts         # 启动横幅
│   ├── spinner.ts        # 加载动画
│   ├── init.ts           # ds.md 自动生成
│   ├── dsmd.ts           # ds.md 加载解析
│   └── diff-viewer.ts    # 代码 Diff 可视化
├── docs/                 # 设计文档
├── install.sh            # Linux/macOS 安装脚本
├── ds.md                 # 项目规则（供 AI 读取）
└── package.json
```

---

## 🔧 开发

```bash
# 启动（开发模式）
npm start

# 运行测试
npm test
```

---

## 📄 License

[MIT](LICENSE) © han.gao
