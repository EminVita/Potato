# Agent Harness

<p align="center">
  <img src="docs/images/app-screenshot.png" alt="Agent Harness Workbench Screenshot" width="100%" />
</p>

**Agent Harness** 是一个面向 Windows 桌面端的 AI 编程与多智能体协作工作台（Desktop Agent Harness），基于 **Electron + React 19 + TypeScript + SQLite** 构建，集成主协调器对话、后台并行子代理（Subagents）、上下文滑动窗口压缩、文件变更审查与快照回滚、命令审批门控以及行内线程批注等完整工程化能力。

---

## 核心特性

### 1. 主协调器与流式对话（Coordinator & Agent Loop）
- 基于 `@mariozechner/pi-agent-core` 与 `@earendil-works/pi-coding-agent` 驱动流式对话与工具调用（`src/main/core/agent-loop/`）。
- 支持 **直接对话（`direct`）** 与 **派发子代理（`subagent`）** 两种发送模式。
- 实时统计上下文占用率（Context Meter）与模型 Token / 费用消耗（`provider-usage.ts`、`usage-recorder.ts`）。

### 2. 并行子代理编排与控制（Subagent Manager）
- 通过 `/subagent <需求>` 或 `spawn_subagent` 将复杂任务派发至后台独立运行的 `@Task-x` 子代理，支持断点检查点（`checkpoint.ts`）。
- 在输入框中随时通过斜杠命令实时控制后台任务：
  - `/status`：查看所有后台任务状态
  - `/steer @Task-x <指令>`：向运行中的任务发送纠偏指令
  - `/pause @Task-x` / `/resume @Task-x` / `/kill @Task-x`：暂停、恢复或终止指定任务

### 3. 上下文管理与历史记忆（Context Manager & History Memory）
- 滑动窗口上下文管理（`sliding-window.ts`），支持通过 `/compact` 手动压缩当前会话历史并释放上下文窗口。
- 历史工具结果自动摘要裁剪与按需召回（`history-memory.ts`、`history-tools.ts`）。

### 4. 安全工具执行与变更审查（Tool Registry & Change Review）
- **工作区写锁与命令审批**：所有工作区文件写入受写锁保护（`workspace-write-lock.ts`），项目命令执行需经应用内审批确认（`project-command.ts`）。
- **变更日志与快照回滚**：每次修改自动记录变更日志（`change-journal.ts`）与项目快照（`project-snapshot.ts`），支持在右侧「变更」面板中查看 Diff 并在回滚预览后一键恢复（`restore.ts`、`revert-preview.tsx`）。

### 5. 高效工作台交互（Workbench UI）
- **右侧多页签工作区（`SideTabs`）**：集成 **变更**、**引用**、**子代理**、**评论** 四个可自由开关的侧边面板。
- **快捷引用与搜索**：
  - `@文件路径` 自动补全工作区文件引用
  - `Ctrl/Cmd + P` 快速搜索工作区文件
  - `Ctrl/Cmd + Shift + F` 工作区全文检索
  - `Ctrl/Cmd + L` 选中命令输出日志快速引用为上下文片段
- **行内线程批注（Inline Thread）**：针对回复中的代码块或段落发起行内追问与解释（`inline-thread-service.ts`、`inline-annotation.tsx`）。
- **SQLite 独立线程持久化**：使用 `better-sqlite3` Worker 线程（`sqlite-worker.ts`）持久化会话、消息、子代理状态与用量记录，支持导出 JSONL。

---

## 系统架构

<p align="center">
  <img src="docs/images/architecture.svg" alt="Agent Harness System Architecture" width="100%" />
</p>

## 协作与变更审查流程

<p align="center">
  <img src="docs/images/workflow.svg" alt="Coordinator, Subagents and Change Review Workflow" width="100%" />
</p>

---

## 目录结构

```text
src/
├── main/
│   ├── index.ts                      # Electron 主进程入口
│   ├── ipc/stream-batcher.ts         # 流式事件批处理
│   ├── storage/                      # SQLite Worker、存储客户端与用量记录
│   └── core/
│       ├── agent-loop/               # 主循环、Pi 驱动与用量统计
│       ├── auth/                     # 模型认证与配置
│       ├── change-review/            # 变更日志、项目快照与回滚恢复
│       ├── context-manager/          # 滑动窗口、上下文压缩与历史记忆
│       ├── inline-thread/            # 行内线程解释服务
│       ├── network/                  # 代理配置
│       ├── subagent-manager/         # 子代理调度、检查点与控制工具
│       ├── tool-registry/            # 代码工具、文件读写锁与命令审批
│       └── workspace/                # 工作区上下文与服务
├── preload/index.ts                  # IPC 安全桥接
├── renderer/                         # React 19 + Zustand 桌面工作台界面
└── shared/                           # 协议类型、斜杠命令与引用链接解析
tests/                                # Vitest 单元测试套件
docs/images/                          # 项目文档配图
```

---

## 快速开始

### 环境要求
- **Node.js** `>= 24`
- **pnpm**（仓库包含 `pnpm-lock.yaml` 与 `pnpm-workspace.yaml`）
- Windows 桌面环境（支持 `electron-builder` NSIS 打包）

### 安装依赖与启动

```bash
# 安装依赖
pnpm install

# 登录 / 配置模型认证
pnpm run login

# 启动开发模式（Electron + Vite 热更新）
pnpm run dev
```

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm run dev` | 启动 Electron 开发环境 |
| `pnpm run build` | 使用 `electron-vite` 构建主进程、预加载脚本与渲染进程 |
| `pnpm run typecheck` | 运行 TypeScript 类型检查 |
| `pnpm test` | 运行 Vitest 单元测试（`tests/`） |
| `pnpm run pack:win` | 构建并打包 Windows NSIS 安装包 |
| `pnpm run smoke:sqlite` | 运行 SQLite 存储冒烟测试 |
| `pnpm run export:jsonl` | 导出会话记录为 JSONL |

---

## 技术栈

- **桌面框架**：Electron 38 + `electron-vite` + `electron-builder`
- **前端界面**：React 19 + TypeScript 5.9 + Zustand 5 + `marked` + `diff`
- **Agent 核心**：`@mariozechner/pi-agent-core`、`@mariozechner/pi-ai`、`@earendil-works/pi-coding-agent`
- **数据存储**：`better-sqlite3`（独立 Worker 线程）
- **测试框架**：Vitest
