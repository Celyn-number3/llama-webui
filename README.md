<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="本地模型控制台：在浏览器里起停 llama-server，流式对话、会话留存、文件沙箱">
</p>

<p align="center">
  <strong>给 llama.cpp 用户的本地控制台：在浏览器里起停 llama-server、流式对话，每一轮对话和文件都留在本机。</strong><br>
  后端只有一个 Python 文件，前端用 Vite 构建；不用 Docker、不用数据库，数据全部落在 <code>data/</code> 目录里。
</p>

<p align="center">
  <a href="https://github.com/Celyn-number3/llama-webui/stargazers"><img src="https://img.shields.io/github/stars/Celyn-number3/llama-webui?style=flat-square&color=5b8cff&label=stars" alt="GitHub stars"></a>
  <a href="https://github.com/Celyn-number3/llama-webui/network/members"><img src="https://img.shields.io/github/forks/Celyn-number3/llama-webui?style=flat-square&color=5b8cff&label=forks" alt="GitHub forks"></a>
  <a href="https://github.com/Celyn-number3/llama-webui/issues"><img src="https://img.shields.io/github/issues/Celyn-number3/llama-webui?style=flat-square&color=f0a63a&label=issues" alt="Open issues"></a>
  <a href="https://github.com/Celyn-number3/llama-webui/commits"><img src="https://img.shields.io/github/last-commit/Celyn-number3/llama-webui?style=flat-square&color=35c07f&label=last%20commit" alt="Last commit"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/Celyn-number3/llama-webui?style=flat-square&color=8b95a7&label=license" alt="License"></a>
  <img src="https://img.shields.io/badge/python-3.9%2B-5b8cff?style=flat-square" alt="Python 3.9+">
</p>

<p align="center">
  <img src="./assets/readme/screenshot.png" width="100%" alt="控制台界面：左侧会话列表，中间两轮问答，回答带代码高亮，思考过程折叠">
</p>

## 这是什么

`llama-server` 的命令行参数记不住，每次换模型都要翻笔记；聊完的内容散在终端里，翻不回去。

这个项目把这些事搬到浏览器：选模型、设上下文、点「启动模型」，然后直接对话。回答按 Markdown 渲染，思考过程单独折叠，每轮的 token 数和速度都记在下面。

## 和一般的 chat 前端有什么不同

- **起停模型在页面里。** 后端用 `Popen` 拉起 `llama-server`，把 `/v1/chat/completions` 的 SSE 原样转发给浏览器。不用另开一个终端窗口。
- **会话是磁盘上的 JSON。** 一个对话一个文件，清缓存、换浏览器、重启服务都不会丢；文件是纯文本，可以直接备份或用编辑器改。
- **每个会话有一个文件夹。** 模型输出的代码块只要在语言位置写上 `file:路径`，内容就会自动落盘，可以在侧栏里预览、下载，`.py` / `.js` 还能直接运行。
- **后端零依赖。** `app.py` 只 import Python 标准库，没有 requirements.txt，也没有虚拟环境要建。

## 怎么工作

<p align="center">
  <img src="./assets/readme/flow.svg" width="100%" alt="请求路径：浏览器经 app.py 转发到 llama-server，会话与文件写入本地 data 目录">
</p>

| 端口 | 谁 | 作用 |
|---|---|---|
| `8890` | `app.py` | 页面、`/api/*`、静态资源 |
| `8888` | `llama-server` | OpenAI 兼容的 `/v1`，只监听本机 |

浏览器只和 `8890` 说话；`8888` 的 API key 由后端持有，不发给前端。

## 快速开始

**需要**：Python 3.9+、Node 20+（只在构建前端时用）、一份 [llama.cpp](https://github.com/ggml-org/llama.cpp) 的 `llama-server`。

```bash
git clone https://github.com/Celyn-number3/llama-webui.git
cd llama-webui
npm install
npm run build
python app.py
```

然后打开 <http://127.0.0.1:8890>。

Windows 上也可以直接双击 **`启动控制台.bat`**：它会检查 `dist/` 是否存在，没有就先 `npm run build`，再启动后端并打开浏览器。

### 告诉它 llama-server 在哪

按顺序找：环境变量 `LLAMA_SERVER` → 仓库上一级目录下的 `llama-b9190-bin-win-cuda-12.4-x64/llama-server.exe` → `PATH` 里的 `llama-server`。

```bash
# Windows
set LLAMA_SERVER=D:\llama.cpp\llama-server.exe
# macOS / Linux
export LLAMA_SERVER=/opt/llama.cpp/build/bin/llama-server
```

### 告诉它模型在哪

默认有 4 个内置预设，指向仓库上一级目录里的 GGUF 文件。换成你自己的：复制 `models.example.json` 为 `models.json` 再改。

```json
[
  {
    "id": "my-9b-q6",
    "label": "MyModel-9B · Q6_K",
    "model": "models/MyModel-9B.Q6_K.gguf",
    "mmproj": "models/MyModel-9B.mmproj-f16.gguf",
    "ctx": 131072,
    "extra": ["--spec-type", "draft-mtp", "--spec-draft-n-max", "4"]
  }
]
```

- 路径可以写绝对路径，也可以相对**仓库的上一级目录**
- `mmproj` 可选，文件存在时才会加 `--mmproj`，用于多模态模型
- `extra` 会原样拼到 `llama-server` 命令行末尾
- `models.json` 已在 `.gitignore` 里，不会被提交

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `LLAMA_SERVER` | 自动探测 | `llama-server` 可执行文件路径 |
| `LLM_PORT` | `8888` | llama-server 端口 |
| `LLM_WEB_PORT` | `8890` | 控制台端口 |
| `LLM_API_KEY` | `123456` | 调 llama-server 用的 key |
| `LLM_DATA_DIR` | `./data` | 会话、沙箱、设置的存放目录 |

## 功能

### 对话

- SSE 流式输出，逐字上屏；`reasoning_content` 自动收进「思考过程（N 字）」折叠块
- 回答按 Markdown 渲染：标题、列表、表格、引用、代码高亮（markdown-it + highlight.js）
- 流式渲染是增量的：块结构没变时只替换变化的节点，长回答不会每来一个字就整段重排
- 每轮下面显示 `tokens · 耗时 · tok/s`

### 会话

左侧列表按更新时间倒序，标题取第一条提问的前 28 字。点开即恢复当时的完整对话，包括思考过程和速度统计。删除会话会连带删掉它的沙箱目录。

### 沙箱

每个会话对应 `data/sandboxes/<会话id>/` 一个目录：

- 上传、新建、下载、删除文件，支持子目录
- 文本带语法高亮，图片直接显示，HTML 可以「渲染预览」（跑在不带 `allow-same-origin` 的 iframe 里）
- `.py` 用 Python 跑、`.js` / `.mjs` 用 Node 跑，输出和退出码显示在面板底部
- 默认 30 秒超时，超时连子进程一起杀；工作目录锁在脚本所在目录

### 设置

- **系统提示词**：作为 `system` 消息放在每次请求最前面，留空则完全不发
- **单次回答上限**：`max_tokens`，**包含思考过程**。范围 0~131072，0 表示不限
- **思考预算**：`reasoning_budget`，-1 不限、0 不思考、N 表示思考满 N 个 token 后强制收尾进入正文
- **资源与下载**：面板底部显示 `llama-server` 和模型目录的**真实路径**，可以一键在文件管理器里打开；旁边有 llama.cpp 发布页和 GGUF 模型站（HuggingFace / 魔搭）的入口，省得再去搜

> 长思考模型容易把预算全用在思考上，正文一个字没有。撞上时气泡里会给出提示和「限制思考后重试」按钮，不用自己算参数。

## HTTP 接口

后端暴露的就是这些，想接脚本或别的界面可以直接用：

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/models` | 模型列表（含文件是否存在） |
| `POST` | `/api/start` | 启动 llama-server，`{id, ctx}` |
| `POST` | `/api/stop` | 停止 |
| `GET` | `/api/status?since=N` | 状态 + 增量日志 |
| `POST` | `/api/chat` | 流式对话，透传 SSE |
| `GET` / `POST` | `/api/sessions` | 列出 / 新建会话 |
| `GET` / `PUT` / `DELETE` | `/api/sessions/<id>` | 读取 / 覆盖 / 删除 |
| `GET` / `PUT` | `/api/settings` | 全局设置（支持部分更新） |
| `GET` | `/api/sandbox/<id>` | 文件列表 |
| `POST` | `/api/sandbox/<id>/write` | 写文件（文本或 base64） |
| `GET` | `/api/sandbox/<id>/raw?path=` | 读文件 |
| `POST` | `/api/sandbox/<id>/run` | 执行脚本 |
| `DELETE` | `/api/sandbox/<id>/delete?path=` | 删除文件 |
| `GET` | `/api/version` | 前端构建指纹 |

## 已知限制

- **只监听 `127.0.0.1`，没有登录。** 这是单人本机工具，别直接暴露到公网。
- **沙箱是文件隔离，不是进程隔离。** 脚本以当前用户身份运行，能读写整个磁盘、能联网。只跑你信得过的代码。
- **Windows 优先。** 端口占用清理依赖 `netstat -ano`，其他系统上会跳过这一步。
- 不负责下载模型，也不帮你选量化版本。

## 开发

Windows 上双击 **`开发模式.bat`**：一个窗口跑后端，一个窗口跑 Vite，自动打开 5173。

也可以分开启动：

```bash
python app.py
npm run dev          # 5173，/api 代理到 8890
```

改 `src/style.css` 是热替换，改 `src/main.js` 会整页刷新（输入框草稿会存到 sessionStorage，刷新后还在）。

## License

[MIT](./LICENSE)
