'use strict';

/**
 * Two-Host Conversational Podcast Dialogue Engine for com.111330.aipodcast.
 *
 * Features:
 *  - 4 curated podcast persona/tone styles:
 *      1. deep-dive         (深度科普 · NotebookLM 经典拆解)
 *      2. casual-banter     (轻松吐槽 · 脱口秀对谈)
 *      3. business-review   (商业复盘 · 案例与方法论)
 *      4. bilingual-english (英语磨耳朵双语 · 地道英文+中文点拨)
 *  - Target duration 3–20 min with dynamic turn & word count budgeting
 *  - Natural banter, interjections, analogies, and structured summary
 *  - Robust JSON & plain-text dialogue parser
 *  - Offline local fallback script generator
 *  - Markdown Show Notes generator & JSON ProjectStore
 */

const fs = require('fs');
const path = require('path');
const { extractJsonFromAiText } = require('./ai-protocols');

const PODCAST_STYLES = [
  {
    id: 'deep-dive',
    name: '深度科普',
    badge: 'NotebookLM 经典',
    description: '由浅入深、类比生动、抽丝剥茧拆解核心概念，适合论文、长文与技术资料',
    defaultHostA: '林溪（主理人）',
    defaultHostB: '周舟（科普嘉宾）',
    defaultPauseMs: 320,
    language: 'zh',
    promptRules: [
      '采用 NotebookLM Deep Dive 风格：主理人善于提问、抓重点和串联节奏；嘉宾擅长用生活类比、反直觉细节和清晰逻辑把复杂概念讲透。',
      '对话必须包含自然口语过渡与真实插话（如“等等，这个点太关键了”“你刚才提到那个例子让我想起…”“说白了就是…”），禁止像念 PPT 或机器朗读。',
      '结构包含：悬念开场引出主题 → 3~4 个层层递进的核心板块 → 听众常见误区拆解 → 金句总结收尾。'
    ]
  },
  {
    id: 'casual-banter',
    name: '轻松吐槽',
    badge: '聊天局',
    description: '朋友唠嗑与轻度吐槽风，节奏明快、抛梗接梗自然，适合热点资讯与日常读物',
    defaultHostA: '晓晓（主理人）',
    defaultHostB: '云希（毒舌搭档）',
    defaultPauseMs: 280,
    language: 'zh',
    promptRules: [
      '采用轻松对谈/播客聊天局风格：像两位默契老友在咖啡馆录播客，有适度幽默、温和吐槽、共情和意想不到的角度。',
      '频繁短轮次互动，允许互相打断、接话茬、追问细节，让听众感觉“嘴替在耳边聊天”。',
      '即使轻松也要言之有物：每轮吐槽背后都要紧扣原始素材里的真实事实或数据，最后给出走心的一句话收束。'
    ]
  },
  {
    id: 'business-review',
    name: '商业复盘',
    badge: '方法论拆解',
    description: '聚焦商业模式、决策逻辑、成本收益与可复用框架，适合财报、研报与行业长文',
    defaultHostA: '苏晴（商业主播）',
    defaultHostB: '陈默（战略顾问）',
    defaultPauseMs: 360,
    language: 'zh',
    promptRules: [
      '采用专业商业播客复盘风格（类似《商业就是这样》《硅谷101》）：冷静敏锐、数据驱动、直击商业本质。',
      '拆解维度覆盖：表面现象 → 底层供需与利益结构 → 关键转折点/胜负手 → 对普通人或从业者的可执行启发。',
      '对话克制专业但保持自然口语感，避免堆砌空洞黑话，每抛出一个术语都顺手用一句大白话解释清楚。'
    ]
  },
  {
    id: 'bilingual-english',
    name: '英语磨耳朵双语',
    badge: '中英双语',
    description: '地道英文主对话搭配中文点拨核心表达与高频短语，兼顾信息吸收与听力训练',
    defaultHostA: 'Emma (Host)',
    defaultHostB: 'Alex (Co-host)',
    defaultPauseMs: 380,
    language: 'bilingual',
    promptRules: [
      '采用中英双语播客风格：约 70% 为自然地道、语速适中的英文口语对谈，穿插约 30% 的中文要点拆解与地道表达点拨。',
      '每当出现值得学习的英文短语、习语或专业词时，由另一位主播自然接一句中文解释或场景举例，不破坏播客沉浸感。',
      '英文句子长度适中、适合朗读，避免过长从句；结尾用双语回顾 3 个核心观点与关键词汇。'
    ]
  }
];

function getStylePreset(styleId) {
  return PODCAST_STYLES.find((s) => s.id === styleId) || PODCAST_STYLES[0];
}

function clampDurationMin(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 6;
  return Math.max(3, Math.min(20, Math.round(n)));
}

function clampPauseMs(val, fallback = 340) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(150, Math.min(1500, Math.round(n)));
}

function estimateLineDurationSec(text, rate = 1.0) {
  const clean = String(text || '').trim();
  if (!clean) return 0.6;
  const cjk = (clean.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) || []).length;
  const enWords = (clean.replace(/[\u4e00-\u9fff\u3040-\u30ff]/g, ' ').match(/[A-Za-z0-9]+/g) || []).length;
  const punct = (clean.match(/[，。！？、；：,.!?;:…—]/g) || []).length;
  const spd = Math.max(0.5, Math.min(2.0, Number(rate) || 1.0));
  // ~4.1 Chinese chars/sec or ~2.5 English words/sec at 1.0x
  const raw = (cjk / 4.1 + enWords / 2.5 + punct * 0.14) / spd;
  return Math.max(0.8, Math.round(raw * 100) / 100);
}

/** Build system + user messages for two-host podcast script generation */
function buildDialoguePrompt(combinedText, options = {}) {
  const style = getStylePreset(options.styleId);
  const durationMin = clampDurationMin(options.durationMin || 6);
  const hostA = String(options.hostA || style.defaultHostA).trim();
  const hostB = String(options.hostB || style.defaultHostB).trim();
  const hostAPersona = String(options.hostAPersona || '主理人：把控节奏、善于替听众发问、总结提炼').trim();
  const hostBPersona = String(options.hostBPersona || '嘉宾：知识渊博、善用比喻、补充深度洞察与反常识细节').trim();
  const focusNote = String(options.focusNote || '').trim();
  const pauseDefault = clampPauseMs(options.pauseMs, style.defaultPauseMs);

  // Target total spoken chars/words and turn count for 3–20 min
  const targetChars = Math.round(durationMin * 230);
  const targetTurns = Math.max(12, Math.min(80, Math.round(durationMin * 4.5)));

  const system = [
    '你是一位顶尖播客制作人兼编剧，专门将任意文档、网页、论文或字幕改写成极度自然、像真人录制的双人播客对话脚本。',
    `当前节目风格：【${style.name}】`,
    ...style.promptRules,
    '',
    '【主持人设定】',
    `- Host A (${hostA}): ${hostAPersona}`,
    `- Host B (${hostB}): ${hostBPersona}`,
    '',
    '【篇幅与节奏目标】',
    `- 目标总时长：约 ${durationMin} 分钟（总字数约 ${targetChars} 字/词，对话轮次约 ${targetTurns} 句，双人自然交替）。`,
    '- 每句台词控制在 15~95 字之间，适合 TTS 一气呵成朗读，不要写舞台括号动作（如“（大笑）”“[鼓掌]”），用自然口语词（如“哈哈”“哇”“对对对”）表达情绪。',
    `- 每句设置合理的 pauseAfterMs（自然停顿气口，常规交替 250~450，转场/章节切换可给 550~700，默认 ${pauseDefault}）。`,
    '',
    '【输出格式要求】',
    '你必须只输出严格合法的 JSON（不要附加 Markdown 以外的解释文字），格式如下：',
    '{',
    '  "title": "吸引人的播客单集标题（≤28字）",',
    '  "subtitle": "一句话节目看点",',
    '  "summary": "100~180字单集简介（用于 Show Notes）",',
    '  "takeaways": ["核心亮点1", "核心亮点2", "核心亮点3"],',
    '  "chapters": [',
    '    { "title": "章节标题", "startLineIndex": 0 }',
    '  ],',
    '  "lines": [',
    '    {',
    '      "speaker": "A",',
    '      "text": "台词正文（纯口语文本，无括号舞台提示）",',
    '      "emotion": "warm | excited | curious | thoughtful | humorous",',
    `      "pauseAfterMs": ${pauseDefault}`,
    '    }',
    '  ]',
    '}'
  ].join('\n');

  const userParts = [
    `请基于以下素材，创作一期约 ${durationMin} 分钟的双人播客脚本（风格：${style.name}，A=${hostA}，B=${hostB}）。`
  ];
  if (focusNote) {
    userParts.push(`用户补充重点要求：${focusNote}`);
  }
  userParts.push('', '【参考素材】', String(combinedText || '').trim());

  return {
    system,
    messages: [{ role: 'user', content: userParts.join('\n') }],
    meta: {
      styleId: style.id,
      durationMin,
      targetChars,
      targetTurns,
      hostA,
      hostB
    }
  };
}

function normalizeSpeaker(raw, hostA, hostB) {
  const s = String(raw || '').trim();
  const low = s.toLowerCase();
  if (low === 'a' || low === 'host a' || low === 'host_a' || low === 'host1' || low === '1'
    || low.includes('主理人') || low.includes('主播a') || (hostA && s === hostA)) {
    return 'A';
  }
  if (low === 'b' || low === 'host b' || low === 'host_b' || low === 'host2' || low === '2'
    || low.includes('嘉宾') || low.includes('搭档') || low.includes('主播b') || low.includes('co-host') || (hostB && s === hostB)) {
    return 'B';
  }
  return null;
}

function cleanSpokenText(text) {
  return String(text || '')
    .replace(/\[(?:笑声|掌声|音乐|停顿|bgm|laughs?|applause)[^\]]*\]/gi, '')
    .replace(/[（(](?:笑|大笑|轻笑|停顿|叹气|点头|鼓掌|背景音乐)[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parse plain-text fallback format like "A: ..." / "Host A：..." */
function parsePlainDialogueFallback(rawText, options = {}) {
  const hostA = String(options.hostA || '主理人').trim();
  const hostB = String(options.hostB || '嘉宾').trim();
  const defaultPauseMs = clampPauseMs(options.pauseMs, 340);
  const rawLines = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  let toggle = 0;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```')) continue;
    const m = /^([^:：]{1,24})[:：]\s*(.+)$/.exec(trimmed);
    let speaker = null;
    let text = '';
    if (m) {
      speaker = normalizeSpeaker(m[1], hostA, hostB);
      text = cleanSpokenText(m[2]);
    } else if (trimmed.length >= 6) {
      text = cleanSpokenText(trimmed);
    }
    if (!text) continue;
    if (!speaker) {
      speaker = toggle % 2 === 0 ? 'A' : 'B';
      toggle++;
    }
    lines.push({
      id: `line_${lines.length + 1}`,
      speaker,
      hostName: speaker === 'A' ? hostA : hostB,
      text,
      emotion: 'warm',
      pauseAfterMs: defaultPauseMs,
      estDurationSec: estimateLineDurationSec(text)
    });
  }
  return lines;
}

/** Parse structured LLM output (JSON or fallback text) into normalized podcast script */
function parseDialogueResponse(rawText, options = {}) {
  const hostA = String(options.hostA || '主理人').trim();
  const hostB = String(options.hostB || '嘉宾').trim();
  const defaultPauseMs = clampPauseMs(options.pauseMs, 340);

  let parsed = null;
  try {
    parsed = extractJsonFromAiText(rawText);
  } catch (_) {
    parsed = null;
  }

  let rawItems = [];
  let title = '';
  let subtitle = '';
  let summary = '';
  let takeaways = [];
  let chapters = [];

  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed)) {
      rawItems = parsed;
    } else {
      title = String(parsed.title || '').trim();
      subtitle = String(parsed.subtitle || '').trim();
      summary = String(parsed.summary || '').trim();
      takeaways = Array.isArray(parsed.takeaways)
        ? parsed.takeaways.map((t) => String(t || '').trim()).filter(Boolean)
        : [];
      chapters = Array.isArray(parsed.chapters)
        ? parsed.chapters
          .filter((c) => c && c.title)
          .map((c) => ({
            title: String(c.title).trim(),
            startLineIndex: Math.max(0, Math.floor(Number(c.startLineIndex) || 0))
          }))
        : [];
      rawItems = Array.isArray(parsed.lines)
        ? parsed.lines
        : (Array.isArray(parsed.dialogue) ? parsed.dialogue : (Array.isArray(parsed.script) ? parsed.script : []));
    }
  }

  let lines = [];
  if (rawItems.length) {
    let idx = 0;
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      const text = cleanSpokenText(item.text || item.content || item.line || '');
      if (!text) continue;
      const speaker = normalizeSpeaker(item.speaker || item.host || item.role, hostA, hostB) || (idx % 2 === 0 ? 'A' : 'B');
      lines.push({
        id: `line_${idx + 1}`,
        speaker,
        hostName: speaker === 'A' ? hostA : hostB,
        text,
        emotion: String(item.emotion || 'warm').trim(),
        pauseAfterMs: clampPauseMs(item.pauseAfterMs !== undefined ? item.pauseAfterMs : item.pauseMs, defaultPauseMs),
        estDurationSec: estimateLineDurationSec(text)
      });
      idx++;
    }
  } else {
    lines = parsePlainDialogueFallback(rawText, { hostA, hostB, pauseMs: defaultPauseMs });
  }

  if (!lines.length) {
    throw new Error('未能解析出有效双人播客台词，请重试生成或检查模型输出');
  }

  // Clamp chapters within lines range
  const validChapters = chapters
    .filter((c) => c.startLineIndex < lines.length)
    .sort((a, b) => a.startLineIndex - b.startLineIndex);
  if (!validChapters.length) {
    validChapters.push({ title: '开场与主题引入', startLineIndex: 0 });
    if (lines.length >= 6) {
      validChapters.push({ title: '核心观点拆解', startLineIndex: Math.floor(lines.length * 0.25) });
      validChapters.push({ title: '总结与启发', startLineIndex: Math.floor(lines.length * 0.8) });
    }
  }

  const totalEstSec = lines.reduce((sum, l) => sum + l.estDurationSec + l.pauseAfterMs / 1000, 0);
  const speakerACount = lines.filter((l) => l.speaker === 'A').length;
  const speakerBCount = lines.length - speakerACount;

  return {
    title: title || options.fallbackTitle || '双人 AI 深度播客',
    subtitle: subtitle || '基于多源资料生成的双人对话节目',
    summary: summary || lines.slice(0, 3).map((l) => l.text).join(' ').slice(0, 180),
    takeaways: takeaways.length ? takeaways : ['提炼原始素材的核心框架与关键论据', '通过双人问答拆解复杂概念与易错点', '总结可直接复用的行动启发'],
    chapters: validChapters,
    hostA,
    hostB,
    styleId: options.styleId || 'deep-dive',
    lines,
    stats: {
      lineCount: lines.length,
      speakerACount,
      speakerBCount,
      totalChars: lines.reduce((sum, l) => sum + l.text.length, 0),
      estDurationSec: Math.round(totalEstSec)
    }
  };
}

/** Offline local fallback script builder when no LLM key is configured */
function buildLocalFallbackScript(sources, options = {}) {
  const style = getStylePreset(options.styleId);
  const hostA = String(options.hostA || style.defaultHostA).trim();
  const hostB = String(options.hostB || style.defaultHostB).trim();
  const pauseMs = clampPauseMs(options.pauseMs, style.defaultPauseMs);
  const list = Array.isArray(sources) ? sources : [];
  const mainTitle = (list[0] && list[0].title) || '本期精选话题';

  const paragraphs = list
    .flatMap((s) => String(s.text || '').split(/\n+/))
    .map((p) => p.trim())
    .filter((p) => p.length >= 16);

  const selected = paragraphs.slice(0, 8);
  const rawLines = [
    { speaker: 'A', text: `欢迎收听今天的播客！今天我们要一起深聊一份非常有意思的资料：《${mainTitle}》。`, pauseAfterMs: pauseMs },
    { speaker: 'B', text: '没错，我刚看完这几份素材的时候也有点被惊艳到，里面有好几个反直觉的细节特别值得拆一拆。', pauseAfterMs: pauseMs }
  ];

  selected.forEach((para, idx) => {
    const snippet = para.length > 90 ? `${para.slice(0, 88)}。` : para;
    if (idx % 2 === 0) {
      rawLines.push({
        speaker: 'A',
        text: idx === 0
          ? `我们先从最核心的背景说起：材料里提到，${snippet}`
          : `顺着这个思路往下看，还有一个很关键的发现：${snippet}`,
        pauseAfterMs: pauseMs
      });
    } else {
      rawLines.push({
        speaker: 'B',
        text: `对，而且如果换个角度理解会更清楚——${snippet} 这其实就是整个问题的底层逻辑。`,
        pauseAfterMs: pauseMs + 40
      });
    }
  });

  rawLines.push(
    { speaker: 'A', text: '听完这一圈拆解，确实比自己干啃原文顺畅太多了。如果用一句话总结今天的收获，你会怎么说？', pauseAfterMs: pauseMs },
    { speaker: 'B', text: `抓住《${mainTitle}》里最核心的主线，把复杂信息变成能直接落地的判断力。感谢大家收听，我们下期再见！`, pauseAfterMs: 420 }
  );

  const lines = rawLines.map((l, i) => ({
    id: `line_${i + 1}`,
    speaker: l.speaker,
    hostName: l.speaker === 'A' ? hostA : hostB,
    text: l.text,
    emotion: 'warm',
    pauseAfterMs: l.pauseAfterMs,
    estDurationSec: estimateLineDurationSec(l.text)
  }));

  return {
    title: `${mainTitle} · 双人播客精讲`,
    subtitle: `离线预览脚本（${style.name}）`,
    summary: `本期节目围绕《${mainTitle}》展开双人对话解读，提炼核心要点与关键洞察。`,
    takeaways: selected.slice(0, 3).map((p) => p.slice(0, 60)),
    chapters: [
      { title: '开场导入', startLineIndex: 0 },
      { title: '核心内容拆解', startLineIndex: 2 },
      { title: '总结收尾', startLineIndex: Math.max(2, lines.length - 2) }
    ],
    hostA,
    hostB,
    styleId: style.id,
    lines,
    stats: {
      lineCount: lines.length,
      speakerACount: lines.filter((l) => l.speaker === 'A').length,
      speakerBCount: lines.filter((l) => l.speaker === 'B').length,
      totalChars: lines.reduce((sum, l) => sum + l.text.length, 0),
      estDurationSec: Math.round(lines.reduce((sum, l) => sum + l.estDurationSec + l.pauseAfterMs / 1000, 0))
    }
  };
}

function formatClockMmSs(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return hh > 0 ? `${pad(hh)}:${pad(mm)}:${pad(ss)}` : `${pad(mm)}:${pad(ss)}`;
}

/** Generate Markdown Show Notes with chapter timestamps, takeaways, sources & transcript */
function generateShowNotesMarkdown(script, timelineEntries = [], sources = []) {
  const s = script || {};
  const hostA = s.hostA || 'Host A';
  const hostB = s.hostB || 'Host B';
  const entries = Array.isArray(timelineEntries) ? timelineEntries : [];
  const totalSec = entries.length
    ? entries[entries.length - 1].endSec
    : (s.stats && s.stats.estDurationSec) || 0;

  const md = [
    `# ${s.title || '双人 AI 播客'}`,
    '',
    s.subtitle ? `> ${s.subtitle}` : '',
    '',
    `- **主播阵容**：${hostA} × ${hostB}`,
    `- **节目时长**：${formatClockMmSs(totalSec)}`,
    `- **生成时间**：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    '',
    '## 本期简介',
    '',
    s.summary || '基于多源资料生成的双人对话播客节目。',
    ''
  ];

  if (Array.isArray(s.takeaways) && s.takeaways.length) {
    md.push('## 核心亮点', '');
    for (const item of s.takeaways) {
      md.push(`- ${item}`);
    }
    md.push('');
  }

  if (Array.isArray(s.chapters) && s.chapters.length) {
    md.push('## 时间轴章节', '');
    for (const ch of s.chapters) {
      const idx = Math.max(0, Math.min(entries.length - 1, Number(ch.startLineIndex) || 0));
      const ts = entries[idx] ? formatClockMmSs(entries[idx].startSec) : '00:00';
      md.push(`- \`${ts}\` ${ch.title}`);
    }
    md.push('');
  }

  if (Array.isArray(sources) && sources.length) {
    md.push('## 参考素材', '');
    for (const src of sources) {
      md.push(`- **${src.title || '未命名素材'}**（${src.origin || src.kind || '本地'}）`);
    }
    md.push('');
  }

  md.push('## 完整双人逐字稿', '');
  const list = entries.length ? entries : (Array.isArray(s.lines) ? s.lines : []);
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const speakerLabel = item.hostName || (item.speaker === 'A' ? hostA : hostB);
    const tsPrefix = item.startSec !== undefined ? `\`[${formatClockMmSs(item.startSec)}]\` ` : '';
    md.push(`${tsPrefix}**${speakerLabel}**：${item.text}`);
    md.push('');
  }

  return md.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/** Simple JSON file store for saving podcast studio projects */
class ProjectStore {
  constructor(dataDir) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'projects.json');
  }

  _readAll() {
    try {
      if (!fs.existsSync(this.file)) return [];
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch (_) {
      return [];
    }
  }

  _writeAll(list) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(list, null, 2), 'utf8');
  }

  list() {
    return this._readAll().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  get(id) {
    return this._readAll().find((p) => p.id === id) || null;
  }

  save(project) {
    const all = this._readAll();
    const now = Date.now();
    const record = Object.assign({
      id: project.id || `pod_${now.toString(36)}`,
      createdAt: project.createdAt || now,
      updatedAt: now
    }, project, { updatedAt: now });
    const idx = all.findIndex((p) => p.id === record.id);
    if (idx >= 0) all[idx] = record;
    else all.unshift(record);
    this._writeAll(all.slice(0, 60));
    return record;
  }

  remove(id) {
    const all = this._readAll().filter((p) => p.id !== id);
    this._writeAll(all);
    return true;
  }
}

module.exports = {
  PODCAST_STYLES,
  getStylePreset,
  clampDurationMin,
  clampPauseMs,
  estimateLineDurationSec,
  buildDialoguePrompt,
  normalizeSpeaker,
  cleanSpokenText,
  parseDialogueResponse,
  buildLocalFallbackScript,
  formatClockMmSs,
  generateShowNotesMarkdown,
  ProjectStore
};
