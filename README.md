# dsh-readaloud-plus · 朗读回答

让 DSH 用自然人声把每条回答念出来。

- **每条回答一个喇叭**：鼠标移到已完成的回答上，操作栏里（复制、赞、踩、分支之后）出现 🔊，点一下念，再点停止。
- **⌃ 打开设置**：喇叭右边的小箭头（只在最新那条回答上出现）打开设置面板；面板是毛玻璃，点外面或按 Esc 收起。
- **自动朗读**：面板第一行。打开后每条新回答写完就自动念；正在念的时候来了新回答，直接切到新的，不会排队念旧的。
- 语速滑杆 **0.5×–2.5×**，拖了立刻作用在**正在念的这一句**上（合成始终按自然人声做，倍速只作用在播放）。
- 代码块和表格默认**跳过**，在「更多设置」里可以单独打开。
- **念到哪段标哪段**：「更多设置」里的「高亮正在念的段落」，默认关。打开后念到哪一段就把那一整段标出来（列表**一行一行**地标，表格也**一行一行**地标，代码块整块标），页面**不会自动滚动**；点高亮的地方暂停，再点一下**从那句接着念**——已经合成好的音频不重做。念完或停止时标记消失。
- 面板底部两行提示词：**添加模型**（接一个新的语音引擎）、**没声音时排查**。点右侧「开新会话设置」＝开一个新会话，提示词已经填在输入框里，按 ⏎ 就会让 DSH 自己动手。

面板结构（从上到下）：自动朗读 → 引擎 → 音色 → 试听 → 语速 → 更多设置（朗读高亮 / 读代码块 / 读表格 / 添加模型 / 没声音时排查）。

## 界面

![朗读面板：自动朗读、引擎、音色、试听、语速，以及「更多设置」里的朗读高亮、读代码块、读表格、添加模型、没声音时排查](https://raw.githubusercontent.com/Frey-Good/dsh-readaloud/main/assets/screenshots/panel.png)

![切换引擎：微软在线（Edge）、DeepSeek 官方 TTS（在线）、本地 Kokoro（离线）、Windows 系统语音（离线）](https://raw.githubusercontent.com/Frey-Good/dsh-readaloud/main/assets/screenshots/engines.png)

## 装

```bash
# 装了 dsh 命令行才用这个：参数原样转给 profile 目录里的 pnpm
dsh plugin --profile desktop add dsh-readaloud-plus                                   # 从 npm
dsh plugin --profile desktop add git+https://github.com/Frey-Good/dsh-readaloud.git   # 从 GitHub（同一份源码）
```

桌面版没有命令行也行：**插件** 页 → **添加插件**，贴下面任意一条都行：

```
dsh-readaloud-plus
git+https://github.com/Frey-Good/dsh-readaloud.git
https://github.com/Frey-Good/dsh-readaloud/releases/download/v1.6.0/dsh-readaloud-plus-1.6.0.tgz
```

（「添加插件」认 npm 包名、Git 地址、远程 tgz、本地目录，四条路装出来是同一份。）

装完重启 DSH（或在插件页刷新），回答操作栏里就有喇叭了。

默认的微软在线音色是**纯 Node 实现**：不需要 Python，不需要 `pip install`，也不需要任何 key。只要有网。

## 声音从哪来、免费吗

| 引擎 | 声音来源 | 费用 | 联网 | 需要什么 |
| --- | --- | --- | --- | --- |
| `edge`（默认） | 微软 Edge「大声朗读」用的在线神经网络语音（晓晓、云希…），走 `speech.platform.bing.com` | 免费，不要 key、不计费 | 要 | 什么都不用装 |
| `deepseek` | DeepSeek 官方 TTS（`POST /v1/tools/tts`，音色 stella / tide） | 按字符计费，约 1.5 元/万字符（限时五折） | 要 | `DEEPSEEK_API_KEY`（`~/.dsh/.credentials.yaml` 里通常已有） |
| `sherpa` | 本地 sherpa-onnx 上的 Kokoro 模型（**完全离线**，CPU 即可） | 免费 | 不要 | `python -m pip install sherpa-onnx` + 一份 Kokoro 模型目录 |
| `windows-sapi` | Windows 自带 SAPI 语音（Huihui / Kangkang…） | 免费 | 不要 | Windows + PowerShell |
| `macos-say` | macOS 自带 `say` 与系统语音包 | 免费 | 不要 | 一台 Mac（**未实测**，见下） |
| `openai` | 任何兼容 `POST {baseUrl}/audio/speech` 的服务：OpenAI、Azure、Kokoro、GPT-SoVITS、硅基流动、自建服务 | 看服务商 | 要 | 自己的 key / 地址 |

关于 Edge 这条要说实话：它**没有官方 API**，用的是 Edge 浏览器朗读功能的同一个签名 websocket 接口。签名（`Sec-MS-GEC`）和 websocket 客户端都是本插件自己实现的（`providers/edge-token.js`、`providers/edge-ws.js`，零依赖，签名算法逐位对照过 `edge-tts` 的实现）。所以它免费、不用注册，但属于非官方通道——微软可以随时改接口，也可能因为请求过多返回 403。这也是做成多引擎的原因：Edge 挂了还能换别的。

## 配置另外两个引擎

前四个引擎自动探测；`sherpa` 和 `openai` 需要路径或 key，写在 `~/.dsh/readaloud.json`（也可以走环境变量）：

```json
{
  "openai": {
    "baseUrl": "https://api.openai.com/v1",
    "apiKey": "sk-...",
    "model": "tts-1",
    "format": "mp3",
    "voices": [{ "id": "nova", "label": "Nova", "hint": "女声" }]
  },
  "sherpa": {
    "modelDir": "C:/models/kokoro-zh"
  }
}
```

- `openai` 走 OpenAI 的 `/audio/speech` 协议，`baseUrl` 结尾的 `/v1` 要带上。
- `sherpa` 的模型目录里要有 `model.onnx + voices.bin + tokens.txt`（Kokoro 那一套）。
- 环境变量优先：`DSH_READALOUD_TTS_BASE_URL` / `_API_KEY` / `_MODEL` / `_FORMAT`。
- 改完刷新页面即可。哪个引擎不可用，面板里不会出现它。

## 已知限制

- **`macos-say` 没在真 Mac 上跑过**：代码按 macOS 的 `say` 写的，但作者手上没有 Mac。macOS 用户如果它不可用，用 `edge` 或 `openai`。
- **Kokoro 不随插件分发**：模型要自己准备（Hugging Face 上的 Kokoro ONNX），插件只负责读你给的目录。
- **DeepSeek 官方 TTS 计费**：默认不会选它，需要自己切；分句太多时会产生多次请求。
- 朗读长回答时第一句要等合成，之后边播边合成。
- **高亮按段落对齐**：段落的文字先在页面上找到，再标出来。列表和表格按条/按行对齐（念到哪一条、哪一行就标哪一条、哪一行），一整条长到要拆成几段音频时也还是标这一条；代码块这类页面上多了标签条、逐行跨度的块，会退一步用「开头几个字 + 整块」来标；实在对不上的段落取前后两段之间的空隙。虚拟滚动里已经被回收的旧回答标不了（那些节点已经不在页面上）。

## 隐私与安全

- 朗读时**只有正文**发往当前选中的引擎。选 `windows-sapi` / `macos-say` / `sherpa` 就完全不出本机；选 `edge` / `deepseek` / `openai` 就发往对应服务。不朗读时不发送。
- 音频缓存在系统临时目录 `dsh-readaloud-cache`（按 `sha256(引擎|音色|文本)` 命名），超过 240 个清最旧的，可随时整目录删除。
- 插件不收集任何统计信息，不上报日志，不读写插件目录以外的文件（除了上面这个缓存目录）。
- Host 侧的 HTTP 路由只接受 DSH 自己的同源会话（走 `connection.admit`，别的网站打不进来），只允许 `GET` / `HEAD`，没有能执行外部命令或写入任意路径的接口。
- 设置存在浏览器 `localStorage`（`dsh-readaloud/settings/v1`），不含任何密钥。

## English

**dsh-readaloud** adds a read-aloud speaker to every finished DSH reply. Click 🔊 to read, click again to stop. The ⌃ arrow next to it (newest reply only) opens a glass panel with: auto-read switch, engine, voice, a preview line, speed 0.5×–2.5× (applied to the sentence that is playing), and **更多设置** with the highlight-while-reading switch (off by default: the paragraph being spoken is marked, click it to pause, click again to continue) plus code-block / table toggles. Two footer rows hand DSH a ready-made prompt in a new session (add an engine, debug a silent engine).

Engines: `edge` (default, Edge's neural voices, pure Node — no Python, free, unofficial), `deepseek` (official TTS, metered), `sherpa` (offline Kokoro, needs local models), `windows-sapi` (offline), `macos-say` (**untested** — no Mac available), `openai` (any OpenAI-compatible `/audio/speech`).

Install with `dsh plugin --profile desktop add dsh-readaloud-plus` (npm), or `…  add git+https://github.com/Frey-Good/dsh-readaloud.git`, or **Plugins → Add plugin** in the Desktop app. The default engine needs nothing else — no Python, no key. UI settings live in the browser's `localStorage` (`dsh-readaloud/settings/v1`); engine settings — the sherpa model directory, an OpenAI-compatible base URL and key — live in `~/.dsh/readaloud.json` or environment variables, and the DeepSeek key comes from `~/.dsh/.credentials.yaml`. Only the reply text is sent, and only to the engine you picked; audio is cached under the system temp dir and nothing is logged or collected.

## 实现

- `index.js`：Host 半。`GET /dsh-readaloud/speak?text=&voice=&provider=`（返回音频，支持 Range）、`GET /providers`（引擎清单 + 可用性 + 音色）、`GET /status`、`GET /warm`（提前把引擎热起来）。按 `sha256(provider|voice|text)` 缓存，先写 `.part` 再原子改名，同一句话的并发请求只合成一次。
- `providers/`：引擎层，一个引擎一个文件，接口是 `probe / voices / resolveVoice / synthesize`。加引擎 = 加一个文件 + `providers/index.js` 里一行。
  - `edge-native.js` + `edge-token.js` + `edge-ws.js`：纯 Node 直连微软的朗读 websocket。`edge-token.js` 按位移植了 `Sec-MS-GEC` v2 签名（对照 `edge-tts` 逐条验证过），`edge-ws.js` 是 200 行的最小 WebSocket 客户端（Node 自带的 `WebSocket` 不能带自定义请求头，握手必须自己来）。连接复用，第二句起约 0.4 秒出声。
  - `deepseek.js`：官方 TTS，流式 WAV 要重写 RIFF/data 长度，多段再拼起来。
  - `sherpa.js` + `sherpa_worker.py`：常驻进程跑 sherpa-onnx Kokoro（24 kHz），首句等模型加载 1–3 秒。
  - `windows-sapi.js`：PowerShell + `System.Speech`，文本写临时文件再读，绕开引号和编码。
  - `macos-say.js`：`say -v ?` 列语音，`say -o … --file-format=WAVE` 出 16-bit PCM。
  - `openai.js`：兼容接口。
- `client.js`：一个 slot 入口（`conversation.chat.assistant-actions`）+ 播放引擎。把喇叭插到分支按钮之后、时间之前（用 portal 挂到操作栏里），文本从 Chat 快照取回复块（按快照缓存），Markdown 清洗 → 按句子切片 → 逐段 `fetch` 播放并预取下一段。朗读高亮走浏览器的 **CSS Custom Highlight API**（`CSS.highlights.set` + `::highlight()`），不往 React 渲染出来的 DOM 里插节点，所以重渲染不会把标记冲掉；正文按 DSH 自己的结构定位——操作行是 `turn-tail` 行、本身没有正文，所以取同一轮（`data-chat-turn`）里 `turn-tail` 之前的全部 `assistant-step` 行拼成一份文本，逐段用「只比字符」的归一化文本匹配，点击命中靠 `Range.getClientRects()` 自己算（Highlight 的 range 不参与命中测试）。