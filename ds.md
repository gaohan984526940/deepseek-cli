# ds.md — 项目规则文件

## 项目简介
deepseek-cli 是一个基于 DeepSeek API 的 CLI 交互式 AI 助手客户端。支持会话管理、流式输出、工具调用等功能。

## 技术栈
- **语言/运行时**: TypeScript (5.5), Node.js
- **运行方式**: tsx (TypeScript 直接执行)
- **测试**: Jest + ts-jest
- **环境变量**: dotenv

## 目录结构

```
.claude/
  settings.local.json    # Claude 本地配置
bin/
  deepseek.mjs           # CLI 入口脚本
docs/
  superpowers/           # 功能文档/规范
    plans/
    specs/
src/
  agent.ts               # AI Agent 核心实现
  agent.test.ts
  compactor.ts           # 上下文压缩逻辑
  dsmd.ts                # DS Markdown 解析
  history.ts             # 会话历史管理
  history.test.ts
  index.ts               # 主入口
  init.ts                # 初始化逻辑
  session.ts             # 会话管理
  stream.ts              # 流式输出处理
  stream.test.ts
  tools.ts               # 工具调用
  tools.test.ts
  types.ts               # 类型定义
  types.test.ts
jest.config.js
tsconfig.json
```

## 常用命令

```bash
# 启动 CLI
npm start

# 运行测试
npm test

# 查看 env 配置示例
cat .env.example
```

## 代码规范

- **语言**: TypeScript 严格模式
- **测试**: 核心模块应有对应 `.test.ts` 文件
- **导入**: 使用 ES Module 语法 (`import/export`)
- **环境变量**: 通过 `.env` 文件加载，参考 `.env.example`

## 注意事项

1. **API Key 配置**: 必须在 `.env` 中设置 `DEEPSEEK_API_KEY`，不要提交到版本控制
2. **测试运行**: 必须使用 `node --experimental-vm-modules` 标志运行 Jest（已在脚本中配置）
3. **CLI 入口**: `bin/deepseek.mjs` 是外部调用入口，`src/index.ts` 是内部主模块
4. **Agent 架构**: 核心逻辑在 `agent.ts`，工具调用通过 `tools.ts` 扩展