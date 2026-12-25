'use strict';

/**
 * Main Process Entry for `com.111330.aipodcast` — 本地NotebookLM双人AI播客工坊
 * Standalone plugin using `./kit/main/app` (`tools: ['ffmpeg']`).
 * Zero Python / Zero Docker.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { createApp } = require('./kit/main/app');
const {
  PROTOCOLS,
  AI_PRESETS,
  createProfileFromPreset,
  sanitizeProfileForLog,
  chatCompletion,
  fetchModels,
  testConnection
} = require('./lib/ai-protocols');
const {
  ingestFile,
  fetchUrlSource,
  createTextSource,
  combineSources
} = require('./lib/ingest');
const {
  PODCAST_STYLES,
  getStylePreset,
  clampDurationMin,
  clampPauseMs,
  estimateLineDurationSec,
  buildDialoguePrompt,
  parseDialogueResponse,
  buildLocalFallbackScript,
  generateShowNotesMarkdown,
  ProjectStore
} = require('./lib/dialogue');
const {
  EDGE_VOICES,
  OPENAI_VOICES,
  synthesizeLine,
  probeDuration,
  buildPodcastTimeline,
  generateSpeakerSrt,
  generateSpeakerLrc,
  masterPodcastAudio
} = require('./lib/audio-mixer');

function safeBaseName(name) {
  return String(name || 'podcast')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 64)
    .trim() || 'podcast';
}

function defaultProfiles() {
  return [
    createProfileFromPreset('deepseek', { id: 'prof_default_deepseek', name: 'DeepSeek (推荐双人脚本)' }),
    createProfileFromPreset('qwen', { id: 'prof_default_qwen', name: '通义千问 (DashScope)' }),
    createProfileFromPreset('openai', { id: 'prof_default_openai', name: 'OpenAI GPT-4o' }),
    createProfileFromPreset('gemini', { id: 'prof_default_gemini', name: 'Gemini 2.5 Flash' }),
    createProfileFromPreset('ollama', { id: 'prof_default_ollama', name: 'Ollama (本地隐私模型)' })
  ];
}

function cleanupDirSafe(dir) {
  try {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
}

module.exports = createApp({
  title: '本地NotebookLM双人AI播客工坊',
  page: 'ui/index.html',
  width: 1360,
  height: 860,
  minWidth: 1020,
  minHeight: 680,
  tools: ['ffmpeg'],
  settings: {
    outputDir: '',
    aiProfiles: defaultProfiles(),
    activeProfileId: 'prof_default_deepseek',
    styleId: 'deep-dive',
    durationMin: 6,
    hostA: '林溪（主理人）',
    hostB: '周舟（科普嘉宾）',
    hostAPersona: '主理人：把控节奏、善于替听众发问、总结提炼',
    hostBPersona: '嘉宾：知识渊博、善用比喻、补充深度洞察与反常识细节',
    pauseMs: 340,
    ttsEngine: 'edge',
    edgeVoiceA: 'zh-CN-XiaoxiaoNeural',
    edgeVoiceB: 'zh-CN-YunxiNeural',
    rateA: 1.04,
    rateB: 1.02,
    pitchA: 0,
    pitchB: 0,
    openaiBaseUrl: 'https://api.openai.com/v1',
    openaiApiKey: '',
    openaiModel: 'tts-1',
    openaiVoiceA: 'nova',
    openaiVoiceB: 'echo',
    customEndpoint: '',
    customApiKey: '',
    customVoiceA: 'host_a',
    customVoiceB: 'host_b',
    customBodyTemplate: '',
    bgmMode: 'builtin',
    bgmPath: '',
    bgmVolume: 0.22,
    introLeadInSec: 2.2,
    outroTailSec: 3.0,
    autoDucking: true,
    loudnorm: true,
    stereoSpread: true,
    outputFormat: 'mp3',
    bitrate: '192k'
  },

  setup(app) {
    const defaultOutputDir = path.join(app.downloadDir(), 'AIPodcastStudio');
    const store = new ProjectStore(app.dataDir);
    let activeAbort = null;
    const tempDirs = new Set();

    function getOutputDir() {
      const custom = String(app.settings.get('outputDir') || '').trim();
      return custom && path.isAbsolute(custom) ? path.resolve(custom) : defaultOutputDir;
    }

    function getProfiles() {
      const list = app.settings.get('aiProfiles');
      if (Array.isArray(list) && list.length) return list;
      const defs = defaultProfiles();
      app.settings.set('aiProfiles', defs);
      return defs;
    }

    function getActiveProfile(overrideId) {
      const profiles = getProfiles();
      const targetId = overrideId || app.settings.get('activeProfileId');
      return profiles.find((p) => p.id === targetId) || profiles[0];
    }

    function getTtsConfig(override = {}) {
      const s = app.settings.all();
      return Object.assign({
        engine: s.ttsEngine || 'edge',
        edgeVoiceA: s.edgeVoiceA || 'zh-CN-XiaoxiaoNeural',
        edgeVoiceB: s.edgeVoiceB || 'zh-CN-YunxiNeural',
        rateA: Number(s.rateA || 1.04),
        rateB: Number(s.rateB || 1.02),
        pitchA: Number(s.pitchA || 0),
        pitchB: Number(s.pitchB || 0),
        openaiBaseUrl: s.openaiBaseUrl || 'https://api.openai.com/v1',
        openaiApiKey: s.openaiApiKey || '',
        openaiModel: s.openaiModel || 'tts-1',
        openaiVoiceA: s.openaiVoiceA || 'nova',
        openaiVoiceB: s.openaiVoiceB || 'echo',
        customEndpoint: s.customEndpoint || '',
        customApiKey: s.customApiKey || '',
        customVoiceA: s.customVoiceA || 'host_a',
        customVoiceB: s.customVoiceB || 'host_b',
        customBodyTemplate: s.customBodyTemplate || ''
      }, override || {});
    }

    function readLicenseSession() {
      try {
        if (!app.ctx.host || !app.ctx.host.supports('membership:read')) return { loggedIn: false };
        return app.ctx.host.license.session() || { loggedIn: false };
      } catch (_) {
        return { loggedIn: false };
      }
    }

    if (app.ctx.host && app.ctx.host.supports('membership:read') && app.ctx.host.supports('events:subscribe')) {
      try {
        const off = app.ctx.host.on('license:changed', () => {
          app.emit('license', readLicenseSession());
        });
        app.onDispose(off);
      } catch (_) { /* ignore */ }
    }

    app.onDispose(() => {
      if (activeAbort) {
        try { activeAbort.abort(); } catch (_) {}
        activeAbort = null;
      }
      for (const d of Array.from(tempDirs)) {
        cleanupDirSafe(d);
        tempDirs.delete(d);
      }
    });

    // ---------------- Bootstrap & Account ----------------

    app.handle('bootstrap', async () => ({
      protocols: PROTOCOLS,
      aiPresets: AI_PRESETS,
      podcastStyles: PODCAST_STYLES,
      edgeVoices: EDGE_VOICES,
      openaiVoices: OPENAI_VOICES,
      settings: app.settings.all(),
      profiles: getProfiles(),
      activeProfileId: getActiveProfile().id,
      outputDir: getOutputDir(),
      projects: store.list(),
      license: readLicenseSession()
    }));

    app.handle('license:me', async () => readLicenseSession());

    // ---------------- AI Profile Management & 5-Protocol Connectivity ----------------

    app.handle('ai:saveProfiles', async (payload) => {
      const profiles = Array.isArray(payload.profiles) ? payload.profiles : [];
      if (!profiles.length) throw new Error('至少保留一个模型配置');
      app.settings.set('aiProfiles', profiles);
      if (payload.activeProfileId) {
        app.settings.set('activeProfileId', String(payload.activeProfileId));
      }
      return { profiles, activeProfileId: getActiveProfile().id };
    });

    app.handle('ai:setActiveProfile', async (payload) => {
      const id = String(payload.id || '').trim();
      const profiles = getProfiles();
      if (!profiles.some((p) => p.id === id)) throw new Error('未找到对应的模型配置');
      app.settings.set('activeProfileId', id);
      return { activeProfileId: id };
    });

    app.handle('ai:fetchModels', async (payload) => {
      const profile = payload.profile || getActiveProfile(payload.profileId);
      app.log('拉取模型列表:', JSON.stringify(sanitizeProfileForLog(profile)));
      const models = await fetchModels(profile, { timeoutMs: 20000 });
      return { models };
    });

    app.handle('ai:testConnection', async (payload) => {
      const profile = payload.profile || getActiveProfile(payload.profileId);
      app.log('测试 AI 连通性:', JSON.stringify(sanitizeProfileForLog(profile)));
      return testConnection(profile, { stream: false, timeoutMs: 25000 });
    });

    // ---------------- Multi-Source Document Ingestion ----------------

    app.handle('source:pickAndIngest', async () => {
      const files = await app.pickFiles({
        title: '选择文档、文章、PDF、Markdown 或字幕文件',
        multi: true,
        filters: [
          { name: '支持的文档与字幕', extensions: ['txt', 'md', 'markdown', 'pdf', 'html', 'htm', 'srt', 'vtt'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      });
      if (!files || !files.length) return { sources: [], errors: [] };
      const sources = [];
      const errors = [];
      for (const fp of files) {
        try {
          sources.push(ingestFile(fp));
        } catch (err) {
          errors.push({ path: fp, error: err.message });
        }
      }
      return { sources, errors };
    });

    app.handle('source:ingestPaths', async (payload) => {
      const paths = Array.isArray(payload.paths) ? payload.paths : [];
      const sources = [];
      const errors = [];
      for (const fp of paths) {
        try {
          sources.push(ingestFile(fp));
        } catch (err) {
          errors.push({ path: fp, error: err.message });
        }
      }
      return { sources, errors };
    });

    app.handle('source:fetchUrl', async (payload) => {
      const url = String(payload.url || '').trim();
      if (!url) throw new Error('请输入网页链接 (http:// 或 https://)');
      const source = await fetchUrlSource(url, { timeoutMs: 25000 });
      return { source };
    });

    app.handle('source:addText', async (payload) => {
      const source = createTextSource(payload.title || '', payload.text || '');
      return { source };
    });

    // ---------------- Two-Host Dialogue Script Generation ----------------

    app.handle('script:generate', async (payload) => {
      const sources = Array.isArray(payload.sources) ? payload.sources : [];
      const combined = combineSources(sources, 28000);
      const profile = payload.profile || getActiveProfile(payload.profileId);

      if (profile.protocol !== 'ollama' && !String(profile.apiKey || '').trim() && !/^http:\/\/(127\.0\.0\.1|localhost)/i.test(String(profile.baseUrl || ''))) {
        throw new Error(`当前模型「${profile.name}」尚未填写 API Key，请先在「模型与语音设置」里配置，或点击「本地离线预览脚本」体验。`);
      }

      const style = getStylePreset(payload.styleId || app.settings.get('styleId'));
      const durationMin = clampDurationMin(payload.durationMin || app.settings.get('durationMin'));
      const hostA = String(payload.hostA || app.settings.get('hostA') || style.defaultHostA).trim();
      const hostB = String(payload.hostB || app.settings.get('hostB') || style.defaultHostB).trim();
      const pauseMs = clampPauseMs(payload.pauseMs !== undefined ? payload.pauseMs : app.settings.get('pauseMs'), style.defaultPauseMs);

      const prompt = buildDialoguePrompt(combined.combinedText, {
        styleId: style.id,
        durationMin,
        hostA,
        hostB,
        hostAPersona: payload.hostAPersona || app.settings.get('hostAPersona'),
        hostBPersona: payload.hostBPersona || app.settings.get('hostBPersona'),
        focusNote: payload.focusNote || '',
        pauseMs
      });

      if (activeAbort) {
        try { activeAbort.abort(); } catch (_) {}
      }
      activeAbort = new AbortController();
      const signal = activeAbort.signal;

      app.log('开始生成双人播客脚本:', JSON.stringify(sanitizeProfileForLog(profile)), `sources=${combined.sourceCount}`, `durationMin=${durationMin}`);
      app.emit('script:status', { phase: 'streaming', message: `正在调用 ${profile.name} (${profile.model}) 生成双人脚本…` });

      try {
        const res = await chatCompletion(profile, {
          system: prompt.system,
          messages: prompt.messages,
          stream: true,
          temperature: profile.temperature,
          maxTokens: Math.max(4096, Number(profile.maxTokens) || 6000),
          signal,
          onChunk(delta, state) {
            app.emit('script:chunk', { delta, length: state.fullText.length });
          }
        });

        const script = parseDialogueResponse(res.text, {
          hostA,
          hostB,
          pauseMs,
          styleId: style.id,
          fallbackTitle: combined.titles[0] || '双人 AI 播客'
        });

        app.emit('script:status', { phase: 'done', message: `脚本生成完成：共 ${script.lines.length} 轮对话，预计 ${Math.round(script.stats.estDurationSec / 60 * 10) / 10} 分钟` });
        return { script, rawLength: res.text.length };
      } finally {
        if (activeAbort && activeAbort.signal === signal) activeAbort = null;
      }
    });

    app.handle('script:generateLocal', async (payload) => {
      const sources = Array.isArray(payload.sources) ? payload.sources : [];
      if (!sources.length) throw new Error('请先添加至少一份文档、网页或文本素材');
      const style = getStylePreset(payload.styleId || app.settings.get('styleId'));
      const script = buildLocalFallbackScript(sources, {
        styleId: style.id,
        hostA: payload.hostA || app.settings.get('hostA') || style.defaultHostA,
        hostB: payload.hostB || app.settings.get('hostB') || style.defaultHostB,
        pauseMs: clampPauseMs(payload.pauseMs !== undefined ? payload.pauseMs : app.settings.get('pauseMs'), style.defaultPauseMs)
      });
      return { script };
    });

    app.handle('script:polishLine', async (payload) => {
      const profile = payload.profile || getActiveProfile(payload.profileId);
      const lineText = String(payload.text || '').trim();
      const speakerName = String(payload.hostName || (payload.speaker === 'B' ? '嘉宾' : '主理人')).trim();
      const mode = String(payload.mode || 'natural').trim();
      if (!lineText) throw new Error('台词内容为空');

      const modeMap = {
        natural: '更口语化、像真人播客脱口而出，去掉书面腔',
        humor: '加入一点轻快幽默感或自然接梗，不油腻',
        concise: '精简提炼，更干脆利落，字数缩短 30% 左右',
        expand: '补充一个通俗生活类比或反问，更有信息量'
      };
      const res = await chatCompletion(profile, {
        system: '你是播客台词润色师。只输出润色后的单句纯台词文本，不要加引号、不要加说话人前缀、不要写舞台括号动作。',
        messages: [{
          role: 'user',
          content: `说话人：${speakerName}\n润色要求：${modeMap[mode] || modeMap.natural}\n原台词：${lineText}`
        }],
        stream: false,
        maxTokens: 400,
        temperature: 0.75
      });
      return { text: String(res.text || lineText).replace(/^["“「]|["”」]$/g, '').trim() };
    });

    app.handle('podcast:cancel', async () => {
      if (activeAbort) {
        try { activeAbort.abort(); } catch (_) {}
        activeAbort = null;
      }
      return { canceled: true };
    });

    // ---------------- Dual-Voice TTS Audition & BGM Picker ----------------

    app.handle('tts:audition', async (payload) => {
      const speaker = payload.speaker === 'B' ? 'B' : 'A';
      const text = String(payload.text || '').trim()
        || (speaker === 'A'
          ? '欢迎收听本地 AI 播客工坊，今天我们一起把这份资料聊透！'
          : '没错，里面的几个关键细节特别有意思，我们马上展开聊聊。');
      const ttsConfig = getTtsConfig(payload.ttsConfig);
      const res = await synthesizeLine({ speaker, text }, ttsConfig);
      const mime = res.format === 'wav' ? 'audio/wav' : 'audio/mpeg';
      return {
        dataUrl: `data:${mime};base64,${res.audio.toString('base64')}`,
        format: res.format,
        bytes: res.audio.length
      };
    });

    app.handle('bgm:pick', async () => {
      const files = await app.pickFiles({
        title: '选择播客背景音乐 (BGM)',
        multi: false,
        filters: [{ name: '音频文件', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'] }]
      });
      return { path: files && files[0] ? files[0] : '' };
    });

    // ---------------- Full Podcast Synthesis & FFmpeg Mastering ----------------

    app.handle('podcast:render', async (payload) => {
      await app.requireTools(['ffmpeg']);
      const ffmpegBin = app.tools.resolve('ffmpeg');
      if (!ffmpegBin) {
        const err = new Error('未找到 ffmpeg 组件，请先点击一键安装');
        err.code = 'TOOL_MISSING';
        err.toolName = 'ffmpeg';
        throw err;
      }

      const script = payload.script || {};
      const rawLines = Array.isArray(script.lines) ? script.lines.filter((l) => l && String(l.text || '').trim()) : [];
      if (!rawLines.length) throw new Error('播客脚本里还没有可合成的台词');

      if (activeAbort) {
        try { activeAbort.abort(); } catch (_) {}
      }
      activeAbort = new AbortController();
      const signal = activeAbort.signal;

      const ttsConfig = getTtsConfig(payload.ttsConfig);
      const s = app.settings.all();
      const outputFormat = String(payload.outputFormat || s.outputFormat || 'mp3').toLowerCase() === 'wav' ? 'wav' : 'mp3';
      const bgmMode = String(payload.bgmMode !== undefined ? payload.bgmMode : (s.bgmMode || 'builtin'));
      const bgmPath = String(payload.bgmPath !== undefined ? payload.bgmPath : (s.bgmPath || '')).trim();
      const effectiveBgmMode = bgmMode === 'file' && bgmPath && fs.existsSync(bgmPath)
        ? 'file'
        : (bgmMode === 'builtin' ? 'builtin' : 'none');
      const bgmVolume = Number(payload.bgmVolume !== undefined ? payload.bgmVolume : (s.bgmVolume || 0.22));
      const introLeadInSec = effectiveBgmMode === 'none' ? 0 : Number(payload.introLeadInSec !== undefined ? payload.introLeadInSec : (s.introLeadInSec || 2.2));
      const outroTailSec = effectiveBgmMode === 'none' ? 0 : Number(payload.outroTailSec !== undefined ? payload.outroTailSec : (s.outroTailSec || 3.0));
      const autoDucking = payload.autoDucking !== undefined ? !!payload.autoDucking : (s.autoDucking !== false);
      const loudnorm = payload.loudnorm !== undefined ? !!payload.loudnorm : (s.loudnorm !== false);
      const stereoSpread = payload.stereoSpread !== undefined ? !!payload.stereoSpread : (s.stereoSpread !== false);
      const defaultPauseMs = clampPauseMs(payload.pauseMs !== undefined ? payload.pauseMs : s.pauseMs, 340);

      const outBaseDir = getOutputDir();
      const episodeSlug = `${safeBaseName(script.title || 'AI播客')}_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
      const episodeDir = path.join(outBaseDir, episodeSlug);
      fs.mkdirSync(episodeDir, { recursive: true });

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aipodcast-'));
      tempDirs.add(tmpDir);

      try {
        const clips = [];
        for (let i = 0; i < rawLines.length; i++) {
          if (signal.aborted) {
            const err = new Error('播客制作已取消');
            err.code = 'ABORTED';
            throw err;
          }
          const line = rawLines[i];
          const pct = Math.round(((i + 0.2) / (rawLines.length + 2)) * 100);
          app.emit('render:progress', {
            stage: 'tts',
            current: i + 1,
            total: rawLines.length,
            percent: pct,
            message: `正在合成第 ${i + 1}/${rawLines.length} 句（${line.hostName || (line.speaker === 'B' ? 'Host B' : 'Host A')}）…`
          });

          const ttsRes = await synthesizeLine(line, ttsConfig, signal);
          const ext = ttsRes.format === 'wav' ? 'wav' : 'mp3';
          const clipFile = path.join(tmpDir, `clip_${String(i + 1).padStart(4, '0')}.${ext}`);
          fs.writeFileSync(clipFile, ttsRes.audio);

          let dur = await probeDuration(ffmpegBin, clipFile);
          if (!dur || dur <= 0) {
            dur = estimateLineDurationSec(line.text, line.speaker === 'B' ? ttsConfig.rateB : ttsConfig.rateA);
          }

          clips.push({
            id: line.id || `line_${i + 1}`,
            speaker: line.speaker === 'B' ? 'B' : 'A',
            hostName: line.hostName || (line.speaker === 'B' ? (script.hostB || 'Host B') : (script.hostA || 'Host A')),
            text: String(line.text || '').trim(),
            pauseAfterMs: clampPauseMs(line.pauseAfterMs, defaultPauseMs),
            filePath: clipFile,
            durationSec: dur
          });
        }

        app.emit('render:progress', {
          stage: 'mastering',
          current: rawLines.length,
          total: rawLines.length,
          percent: 88,
          message: '正在通过 FFmpeg 拼接双人音频、自动闪避 BGM 并执行 -16 LUFS 响度标准化…'
        });

        const baseName = safeBaseName(script.title || 'AI播客');
        const audioPath = path.join(episodeDir, `${baseName}.${outputFormat}`);
        const masterRes = await masterPodcastAudio(ffmpegBin, clips, audioPath, {
          tempDir: tmpDir,
          bgmMode: effectiveBgmMode,
          bgmPath: effectiveBgmMode === 'file' ? bgmPath : '',
          bgmVolume,
          introLeadInSec,
          outroTailSec,
          autoDucking,
          loudnorm,
          stereoSpread,
          defaultPauseMs,
          outputFormat,
          bitrate: s.bitrate || '192k',
          title: script.title || '双人 AI 播客',
          artist: `${script.hostA || 'Host A'} & ${script.hostB || 'Host B'}`,
          signal
        });

        const timeline = masterRes.timeline;
        const srtPath = path.join(episodeDir, `${baseName}.srt`);
        const lrcPath = path.join(episodeDir, `${baseName}.lrc`);
        const showNotesPath = path.join(episodeDir, `${baseName}_ShowNotes.md`);

        const srtText = generateSpeakerSrt(timeline.entries);
        const lrcText = generateSpeakerLrc(timeline.entries, {
          title: script.title,
          hostA: script.hostA,
          hostB: script.hostB
        });
        const showNotesMd = generateShowNotesMarkdown(script, timeline.entries, payload.sources || []);

        fs.writeFileSync(srtPath, srtText, 'utf8');
        fs.writeFileSync(lrcPath, lrcText, 'utf8');
        fs.writeFileSync(showNotesPath, showNotesMd, 'utf8');

        app.history.add({
          title: script.title || baseName,
          path: audioPath,
          size: masterRes.size,
          time: Date.now()
        });
        app.emit('history', true);

        const savedProject = store.save({
          id: payload.projectId || undefined,
          title: script.title || baseName,
          styleId: script.styleId || s.styleId,
          sources: (Array.isArray(payload.sources) ? payload.sources : []).map((src) => ({
            id: src.id,
            kind: src.kind,
            fileType: src.fileType,
            title: src.title,
            origin: src.origin,
            stats: src.stats,
            text: String(src.text || '').slice(0, 8000)
          })),
          script,
          lastOutput: {
            episodeDir,
            audioPath,
            srtPath,
            lrcPath,
            showNotesPath,
            durationSec: timeline.totalDurationSec,
            size: masterRes.size,
            createdAt: Date.now()
          }
        });

        app.emit('render:progress', {
          stage: 'done',
          current: rawLines.length,
          total: rawLines.length,
          percent: 100,
          message: '播客成片与精准字幕已全部输出完成！'
        });

        return {
          projectId: savedProject.id,
          episodeDir,
          audioPath,
          audioUrl: pathToFileURL(audioPath).href,
          srtPath,
          lrcPath,
          showNotesPath,
          durationSec: timeline.totalDurationSec,
          size: masterRes.size,
          timeline,
          srtPreview: srtText.slice(0, 4000),
          lrcPreview: lrcText.slice(0, 4000),
          showNotesPreview: showNotesMd.slice(0, 5000)
        };
      } finally {
        if (activeAbort && activeAbort.signal === signal) activeAbort = null;
        cleanupDirSafe(tmpDir);
        tempDirs.delete(tmpDir);
      }
    });

    // ---------------- Export Script Only & Project Persistence ----------------

    app.handle('export:script', async (payload) => {
      const script = payload.script || {};
      const lines = Array.isArray(script.lines) ? script.lines : [];
      if (!lines.length) throw new Error('当前没有可导出的播客脚本');

      const outDir = getOutputDir();
      fs.mkdirSync(outDir, { recursive: true });
      const base = safeBaseName(script.title || 'AI播客脚本');
      const stamp = Date.now().toString(36);
      const timeline = buildPodcastTimeline(lines.map((l) => ({
        id: l.id,
        speaker: l.speaker,
        hostName: l.hostName,
        text: l.text,
        pauseAfterMs: l.pauseAfterMs,
        durationSec: estimateLineDurationSec(l.text)
      })), { introLeadInSec: 0, outroTailSec: 0 });

      const mdPath = path.join(outDir, `${base}_${stamp}_ShowNotes.md`);
      const srtPath = path.join(outDir, `${base}_${stamp}_estimated.srt`);
      const lrcPath = path.join(outDir, `${base}_${stamp}_estimated.lrc`);

      fs.writeFileSync(mdPath, generateShowNotesMarkdown(script, timeline.entries, payload.sources || []), 'utf8');
      fs.writeFileSync(srtPath, generateSpeakerSrt(timeline.entries), 'utf8');
      fs.writeFileSync(lrcPath, generateSpeakerLrc(timeline.entries, { title: script.title, hostA: script.hostA, hostB: script.hostB }), 'utf8');

      return { dir: outDir, mdPath, srtPath, lrcPath };
    });

    app.handle('project:list', async () => store.list());
    app.handle('project:save', async (payload) => store.save(payload.project || {}));
    app.handle('project:load', async (payload) => {
      const p = store.get(payload.id);
      if (!p) throw new Error('未找到对应的播客项目');
      return p;
    });
    app.handle('project:delete', async (payload) => {
      store.remove(payload.id);
      return { ok: true };
    });
  }
});
