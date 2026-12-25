> **📥 工具箱下载地址（Windows / macOS / Android）**：[https://111330.com](https://111330.com)  
> **🌐 官方网站 / 官网地址**：[https://111330.com](https://111330.com)

# 本地NotebookLM双人AI播客工坊 (`com.111330.aipodcast`)

受 `open-notebook` 与 `Podcastfy` 启发，零 Python、零 Docker 的本地桌面双人 AI 播客制作工坊。

## 核心能力

1. **多源素材一键吸收**：支持拖入或选择 `.txt` / `.md` / `.srt` / `.vtt` / `.html` / `.pdf` 文档（内置纯 JS PDF 文本提取与网页正文可读性抓取），也支持直接粘贴网页 URL 或纯文本。
2. **5 大 AI 协议 + 16+ 国内外模型预设**：
   - `openai-chat`（DeepSeek、通义千问、豆包火山方舟、智谱 GLM、Kimi、硅基流动、阶跃星辰、MiniMax、OpenAI、OpenRouter、Groq、LM Studio）
   - `openai-responses`（OpenAI Responses API）
   - `anthropic`（Claude Messages API）
   - `gemini`（Google Gemini API）
   - `ollama`（本地 Ollama 原生接口，完全隐私离线）
   - 支持流式生成、在线拉取模型列表、连通性测试。
3. **双人播客对话引擎 + 逐行可视化脚本编辑器**：
   - 内置 4 套风格人设：**深度科普**、**轻松吐槽**、**商业复盘**、**英语磨耳朵双语**。
   - 支持 3–20 分钟目标时长、自定义主理人 / 嘉宾角色、逐行增删改、一键切换说话人 A↔B、单句 AI 润色与单句试听。
4. **免费双音色 TTS + FFmpeg 专业母带混音**：
   - 支持 **Edge-TTS 免费双音色**（零 Key，如 `zh-CN-XiaoxiaoNeural` 晓晓 + `zh-CN-YunxiNeural` 云希）、**OpenAI 兼容 `/v1/audio/speech`** 以及 **自定义 HTTP TTS**。
   - 通过组件市场 `ffmpeg` 自动拼接双人语音与 `250ms–450ms` 自然气口停顿、双声道微定位、片头片尾 BGM（内置轻音乐或本地音频）自动闪避 (`sidechaincompress`) 与 `-16 LUFS` 响度标准化 (`loudnorm`)。
   - 同步输出立体声 **MP3 / WAV**、精准时间轴说话人标签 **`.srt`**、**`.lrc`** 与 **Markdown Show Notes**。

---

> **运行时说明**：源码中引用的共享 `kit/` 目录由 111330.com 工具箱客户端运行时统一提供，不包含在本插件独立仓库内。
