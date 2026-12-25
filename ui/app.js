/* Renderer logic for com.111330.aipodcast (本地NotebookLM双人AI播客工坊) */
(async () => {
  'use strict';

  const { $, $$, h, clear, toast, modal, confirm, busy, handleError, formatBytes, formatDuration, formatTime } = window.Kit;

  const state = {
    protocols: [],
    aiPresets: [],
    podcastStyles: [],
    edgeVoices: [],
    openaiVoices: [],
    profiles: [],
    activeProfileId: '',
    editingProfileId: '',
    settings: {},
    sources: [],
    styleId: 'deep-dive',
    script: null,
    currentProjectId: '',
    lastOutput: null,
    previewTab: 'srt',
    running: false
  };

  function getActiveProfile() {
    return state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0] || null;
  }

  function updateHeaderBadges() {
    const prof = getActiveProfile();
    const badge = $('#active-model-badge');
    if (badge) {
      badge.textContent = prof ? `${prof.name} · ${prof.model}` : '未配置模型';
    }
    const ttsBadge = $('#tts-engine-badge');
    if (ttsBadge) {
      const eng = state.settings.ttsEngine || 'edge';
      ttsBadge.textContent = eng === 'edge' ? 'Edge-TTS 免费双音色' : (eng === 'openai' ? 'OpenAI TTS' : '自定义 TTS');
    }
  }

  function renderLicense(session) {
    const pill = $('#license-pill');
    if (!pill) return;
    if (!session || !session.loggedIn) {
      pill.className = 'kit-badge';
      pill.textContent = '未登录 · 本地免费可用';
      return;
    }
    const active = session.membership && session.membership.active;
    pill.className = `kit-badge ${active ? 'ok' : 'info'}`;
    pill.textContent = `${session.user && session.user.displayName ? session.user.displayName : '已登录'}${active ? ' · 会员' : ''}${session.offline ? ' (离线)' : ''}`;
  }

  // ---------------- Sources ----------------

  function renderSources() {
    const box = $('#source-list');
    const summary = $('#source-summary');
    clear(box);
    const totalWords = state.sources.reduce((sum, s) => sum + ((s.stats && s.stats.wordCount) || 0), 0);
    summary.textContent = `${state.sources.length} 份素材 · ${totalWords} 字/词`;

    if (!state.sources.length) {
      box.append(h('div', { class: 'kit-muted', style: { fontSize: '12px', textAlign: 'center', padding: '8px' } },
        '暂无素材。导入 PDF/Markdown/HTML/SRT 或抓取网页即可开始。'));
      return;
    }

    for (const src of state.sources) {
      const badgeText = { pdf: 'PDF', markdown: 'MD', subtitle: '字幕', html: '网页', text: '文本' }[src.fileType] || '文档';
      box.append(h('div', { class: 'pod-source-item' },
        h('span', { class: 'kit-badge brand' }, badgeText),
        h('div', { class: 'pod-source-item-main' },
          h('div', { class: 'pod-source-title', title: src.title }, src.title),
          h('div', { class: 'pod-source-meta', title: src.origin },
            `${(src.stats && src.stats.wordCount) || 0} 字/词 · ${src.origin || src.kind}`)),
        h('button', {
          type: 'button',
          class: 'kit-btn sm ghost danger',
          onClick: () => {
            state.sources = state.sources.filter((x) => x.id !== src.id);
            renderSources();
          }
        }, '移除')));
    }
  }

  // ---------------- Podcast Styles ----------------

  function renderStyles() {
    const box = $('#style-chips');
    clear(box);
    for (const style of state.podcastStyles) {
      const active = state.styleId === style.id;
      box.append(h('button', {
        type: 'button',
        class: `pod-style-card ${active ? 'active' : ''}`,
        onClick: () => {
          state.styleId = style.id;
          $('#input-host-a').value = style.defaultHostA;
          $('#input-host-b').value = style.defaultHostB;
          $('#input-pause-ms').value = String(style.defaultPauseMs || 340);
          renderStyles();
        }
      },
      h('div', { class: 'pod-style-card-title' },
        h('span', null, style.name),
        h('span', { class: 'kit-badge' }, style.badge)),
      h('div', { class: 'pod-style-card-desc' }, style.description)));
    }
  }

  function updateDurationLabel() {
    const min = Number($('#input-duration').value) || 6;
    $('#duration-label').textContent = `${min} 分钟`;
    $('#duration-label').parentElement.lastChild.textContent = `（约 ${min * 230} 字）`;
  }

  // ---------------- Interactive Line-by-Line Script Editor ----------------

  function recomputeScriptStats() {
    if (!state.script || !Array.isArray(state.script.lines)) {
      $('#script-stats-line').textContent = '导入资料后点击左侧「AI 生成双人播客脚本」，或手动添加对话台词';
      return;
    }
    const lines = state.script.lines;
    const chars = lines.reduce((sum, l) => sum + String(l.text || '').length, 0);
    const estSec = lines.reduce((sum, l) => {
      const len = String(l.text || '').trim().length;
      return sum + Math.max(1.0, len / 4.0) + (Number(l.pauseAfterMs) || 340) / 1000;
    }, 0);
    const countA = lines.filter((l) => l.speaker === 'A').length;
    const countB = lines.length - countA;
    $('#script-stats-line').textContent = `共 ${lines.length} 句（A: ${countA} · B: ${countB}）· ${chars} 字 · 预计时长 ${formatDuration(estSec)}`;
  }

  function ensureScriptObj() {
    if (!state.script) {
      state.script = {
        title: $('#input-episode-title').value.trim() || '新建双人播客',
        subtitle: '',
        summary: '',
        takeaways: [],
        chapters: [],
        hostA: $('#input-host-a').value.trim() || '林溪（主理人）',
        hostB: $('#input-host-b').value.trim() || '周舟（科普嘉宾）',
        styleId: state.styleId,
        lines: []
      };
    }
    return state.script;
  }

  function renderScriptEditor() {
    const editor = $('#script-editor');
    const metaBar = $('#episode-meta-bar');
    clear(editor);

    if (!state.script || !state.script.lines || !state.script.lines.length) {
      metaBar.classList.add('kit-hidden');
      recomputeScriptStats();
      editor.append(h('div', { class: 'kit-empty' },
        h('div', { class: 'kit-empty-title' }, '还没有播客脚本'),
        h('div', null, '在左侧添加文档 / 网页 / 文本后点击「AI 生成双人播客脚本」，或点击右上角 + Host A / + Host B 手动编写。')));
      return;
    }

    $('#input-episode-title').value = state.script.title || '';
    if (state.script.summary || (state.script.takeaways && state.script.takeaways.length)) {
      metaBar.classList.remove('kit-hidden');
      $('#episode-summary').textContent = state.script.summary || '';
      const tk = $('#episode-takeaways');
      clear(tk);
      for (const item of (state.script.takeaways || []).slice(0, 5)) {
        tk.append(h('span', { class: 'kit-badge info' }, item));
      }
    } else {
      metaBar.classList.add('kit-hidden');
    }

    const hostA = $('#input-host-a').value.trim() || state.script.hostA || 'Host A';
    const hostB = $('#input-host-b').value.trim() || state.script.hostB || 'Host B';
    state.script.hostA = hostA;
    state.script.hostB = hostB;

    state.script.lines.forEach((line, idx) => {
      const isB = line.speaker === 'B';
      line.hostName = isB ? hostB : hostA;

      const speakerBtn = h('button', {
        type: 'button',
        class: `pod-speaker-pill ${isB ? 'speaker-b' : 'speaker-a'}`,
        title: '点击切换 Host A / Host B',
        onClick: () => {
          line.speaker = isB ? 'A' : 'B';
          line.hostName = line.speaker === 'B' ? hostB : hostA;
          renderScriptEditor();
        }
      }, `${isB ? 'B' : 'A'} · ${line.hostName}`);

      const pauseInput = h('input', {
        type: 'number',
        class: 'pod-pause-input',
        min: 150,
        max: 1500,
        step: 20,
        value: String(line.pauseAfterMs || 340),
        title: '本句结束后的停顿时长（毫秒）',
        onChange: (e) => {
          line.pauseAfterMs = Math.max(150, Math.min(1500, Number(e.target.value) || 340));
          recomputeScriptStats();
        }
      });

      const textarea = h('textarea', {
        class: 'pod-line-textarea',
        rows: 2,
        value: line.text || '',
        onInput: (e) => {
          line.text = e.target.value;
          recomputeScriptStats();
        }
      });

      const audBtn = h('button', {
        type: 'button',
        class: 'kit-btn sm ghost',
        title: '使用当前 TTS 引擎试听这一句',
        onClick: () => busy(audBtn, async () => {
          const r = await Kit.invoke('tts:audition', {
            speaker: line.speaker,
            text: line.text
          });
          const p = $('#audition-player');
          p.src = r.dataUrl;
          p.classList.remove('kit-hidden');
          await p.play().catch(() => {});
          toast(`正在试听第 ${idx + 1} 句`, 'ok', 1500);
        })
      }, '试听');

      const polishBtn = h('button', {
        type: 'button',
        class: 'kit-btn sm ghost',
        title: 'AI 口语润色本句台词',
        onClick: () => busy(polishBtn, async () => {
          const r = await Kit.invoke('script:polishLine', {
            speaker: line.speaker,
            hostName: line.hostName,
            text: line.text,
            mode: 'natural'
          });
          line.text = r.text;
          renderScriptEditor();
          toast('已润色本句台词', 'ok', 1500);
        })
      }, '润色');

      const moveRow = h('div', { class: 'kit-row', style: { gap: '2px' } },
        h('button', {
          type: 'button',
          class: 'kit-btn sm ghost',
          disabled: idx === 0,
          title: '上移',
          onClick: () => {
            if (idx <= 0) return;
            const arr = state.script.lines;
            [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
            renderScriptEditor();
          }
        }, '↑'),
        h('button', {
          type: 'button',
          class: 'kit-btn sm ghost',
          disabled: idx === state.script.lines.length - 1,
          title: '下移',
          onClick: () => {
            const arr = state.script.lines;
            if (idx >= arr.length - 1) return;
            [arr[idx + 1], arr[idx]] = [arr[idx], arr[idx + 1]];
            renderScriptEditor();
          }
        }, '↓'),
        h('button', {
          type: 'button',
          class: 'kit-btn sm ghost danger',
          title: '删除此句',
          onClick: () => {
            state.script.lines.splice(idx, 1);
            renderScriptEditor();
          }
        }, '×'));

      editor.append(h('div', { class: 'pod-line-row' },
        h('div', null,
          speakerBtn,
          h('div', { class: 'pod-line-meta' },
            h('span', null, `#${idx + 1}`),
            h('span', null, '停顿'),
            pauseInput,
            h('span', null, 'ms'))),
        textarea,
        h('div', { class: 'pod-line-actions' }, audBtn, polishBtn, moveRow)));
    });

    recomputeScriptStats();
  }

  // ---------------- Master Output Preview ----------------

  function renderOutputCard(out) {
    state.lastOutput = out;
    const card = $('#output-card');
    if (!out) {
      card.classList.add('kit-hidden');
      return;
    }
    card.classList.remove('kit-hidden');
    $('#output-meta-badge').textContent = `${formatDuration(out.durationSec)} · ${formatBytes(out.size)}`;

    const player = $('#podcast-player');
    if (out.audioUrl) {
      player.src = `${out.audioUrl}?t=${Date.now()}`;
    }

    const links = $('#output-file-links');
    clear(links);
    const items = [
      { label: '打开播客音频', path: out.audioPath },
      { label: '打开 .SRT 字幕', path: out.srtPath },
      { label: '打开 .LRC 歌词', path: out.lrcPath },
      { label: '打开 Show Notes (.md)', path: out.showNotesPath }
    ];
    for (const it of items) {
      if (!it.path) continue;
      links.append(h('button', {
        type: 'button',
        class: 'kit-btn sm',
        onClick: () => Kit.invoke('kit:open.path', { path: it.path }).catch(handleError)
      }, it.label));
    }

    updateOutputPreviewText();
  }

  function updateOutputPreviewText() {
    const out = state.lastOutput;
    const pre = $('#output-text-preview');
    if (!out) return;
    if (state.previewTab === 'lrc') pre.textContent = out.lrcPreview || '';
    else if (state.previewTab === 'notes') pre.textContent = out.showNotesPreview || '';
    else pre.textContent = out.srtPreview || '';
  }

  // ---------------- AI Profiles UI ----------------

  function renderProfileList() {
    const list = $('#profile-list');
    clear(list);
    for (const p of state.profiles) {
      const isActive = p.id === state.activeProfileId;
      const isEditing = p.id === state.editingProfileId;
      list.append(h('div', {
        class: `pod-profile-item ${isEditing ? 'active' : ''}`,
        onClick: () => {
          state.editingProfileId = p.id;
          state.activeProfileId = p.id;
          Kit.invoke('ai:setActiveProfile', { id: p.id }).catch(() => {});
          fillProfileForm(p);
          renderProfileList();
          updateHeaderBadges();
        }
      },
      h('div', { class: 'kit-row', style: { justifyContent: 'space-between' } },
        h('span', { class: 'pod-profile-name kit-ellipsis' }, p.name),
        isActive ? h('span', { class: 'kit-badge ok' }, '使用中') : null),
      h('div', { class: 'pod-profile-sub kit-ellipsis' }, `${p.protocol} · ${p.model}`)));
    }
  }

  function fillProfileForm(p) {
    if (!p) return;
    $('#prof-name').value = p.name || '';
    $('#prof-protocol').value = p.protocol || 'openai-chat';
    $('#prof-baseurl').value = p.baseUrl || '';
    $('#prof-apikey').value = p.apiKey || '';
    $('#prof-model').value = p.model || '';
    $('#prof-temp').value = String(p.temperature !== undefined ? p.temperature : 0.72);
    const preset = state.aiPresets.find((x) => x.id === p.presetId);
    const dl = $('#discovered-models');
    clear(dl);
    if (preset && Array.isArray(preset.modelsHint)) {
      for (const m of preset.modelsHint) dl.append(h('option', { value: m }));
    }
  }

  function readProfileForm() {
    const orig = state.profiles.find((p) => p.id === state.editingProfileId) || {};
    return Object.assign({}, orig, {
      id: orig.id || `prof_${Date.now().toString(36)}`,
      name: $('#prof-name').value.trim() || '自定义模型',
      protocol: $('#prof-protocol').value,
      baseUrl: $('#prof-baseurl').value.trim(),
      apiKey: $('#prof-apikey').value.trim(),
      model: $('#prof-model').value.trim(),
      temperature: Number($('#prof-temp').value) || 0.72
    });
  }

  // ---------------- TTS Settings UI ----------------

  function syncTtsPanels() {
    const eng = $('#tts-engine').value;
    $('#tts-panel-edge').classList.toggle('kit-hidden', eng !== 'edge');
    $('#tts-panel-openai').classList.toggle('kit-hidden', eng !== 'openai');
    $('#tts-panel-custom').classList.toggle('kit-hidden', eng !== 'custom');
  }

  function populateTtsControls() {
    const s = state.settings;
    $('#tts-engine').value = s.ttsEngine || 'edge';
    $('#tts-rate-a').value = String(s.rateA || 1.04);
    $('#tts-rate-b').value = String(s.rateB || 1.02);
    $('#tts-pitch-a').value = String(s.pitchA || 0);
    $('#tts-pitch-b').value = String(s.pitchB || 0);

    const fillSelect = (el, items, current) => {
      clear(el);
      for (const it of items) {
        el.append(h('option', { value: it.id }, it.name));
      }
      if (current) el.value = current;
    };
    fillSelect($('#tts-edge-a'), state.edgeVoices, s.edgeVoiceA || 'zh-CN-XiaoxiaoNeural');
    fillSelect($('#tts-edge-b'), state.edgeVoices, s.edgeVoiceB || 'zh-CN-YunxiNeural');
    fillSelect($('#tts-openai-a'), state.openaiVoices, s.openaiVoiceA || 'nova');
    fillSelect($('#tts-openai-b'), state.openaiVoices, s.openaiVoiceB || 'echo');

    $('#tts-openai-url').value = s.openaiBaseUrl || 'https://api.openai.com/v1';
    $('#tts-openai-key').value = s.openaiApiKey || '';
    $('#tts-openai-model').value = s.openaiModel || 'tts-1';
    $('#tts-custom-url').value = s.customEndpoint || '';
    $('#tts-custom-key').value = s.customApiKey || '';
    $('#tts-custom-a').value = s.customVoiceA || 'host_a';
    $('#tts-custom-b').value = s.customVoiceB || 'host_b';
    $('#tts-custom-tpl').value = s.customBodyTemplate || '';
    syncTtsPanels();
  }

  // ---------------- Projects List ----------------

  async function renderProjects() {
    const box = $('#projects-container');
    clear(box);
    const list = await Kit.invoke('project:list').catch(() => []);
    if (!list.length) {
      box.append(h('div', { class: 'kit-empty' },
        h('div', { class: 'kit-empty-title' }, '还没有保存的播客项目'),
        h('div', null, '生成或合成一期播客后会自动保存在这里，随时可以重新编辑台词。')));
      return;
    }

    const table = h('table', { class: 'kit-table' },
      h('thead', null, h('tr', null,
        h('th', null, '播客标题'),
        h('th', null, '台词数'),
        h('th', null, '更新时间'),
        h('th', null, ''))),
      h('tbody', null, list.map((p) => h('tr', null,
        h('td', null,
          h('div', { style: { fontWeight: 600 } }, p.title || '未命名播客'),
          h('div', { class: 'kit-muted', style: { fontSize: '12px' } }, (p.lastOutput && p.lastOutput.audioPath) || '仅脚本草稿')),
        h('td', null, String((p.script && p.script.lines && p.script.lines.length) || 0)),
        h('td', { class: 'kit-muted' }, formatTime(p.updatedAt)),
        h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
          h('button', {
            type: 'button',
            class: 'kit-btn sm primary',
            onClick: async () => {
              const full = await Kit.invoke('project:load', { id: p.id });
              state.currentProjectId = full.id;
              state.sources = Array.isArray(full.sources) ? full.sources : [];
              state.script = full.script || null;
              if (full.styleId) state.styleId = full.styleId;
              renderSources();
              renderStyles();
              renderScriptEditor();
              showTab('studio');
              toast(`已载入项目：${full.title}`, 'ok');
            }
          }, '载入编辑'),
          p.lastOutput && p.lastOutput.audioPath ? h('button', {
            type: 'button',
            class: 'kit-btn sm ghost',
            onClick: () => Kit.invoke('kit:open.path', { path: p.lastOutput.audioPath }).catch(handleError)
          }, '播放') : null,
          h('button', {
            type: 'button',
            class: 'kit-btn sm ghost danger',
            onClick: async () => {
              if (!(await confirm({ message: `确定删除项目「${p.title}」？不会删除已导出的音频文件。`, danger: true }))) return;
              await Kit.invoke('project:delete', { id: p.id });
              await renderProjects();
            }
          }, '删除'))))));
    box.append(table);
  }

  // ---------------- Event Bindings ----------------

  await Kit.init();
  const showTab = Kit.tabs($('#main-tabs'), (view) => {
    if (view === 'history') renderProjects().catch(() => {});
  });

  const boot = await Kit.invoke('bootstrap');
  state.protocols = boot.protocols || [];
  state.aiPresets = boot.aiPresets || [];
  state.podcastStyles = boot.podcastStyles || [];
  state.edgeVoices = boot.edgeVoices || [];
  state.openaiVoices = boot.openaiVoices || [];
  state.profiles = boot.profiles || [];
  state.activeProfileId = boot.activeProfileId || (state.profiles[0] && state.profiles[0].id) || '';
  state.editingProfileId = state.activeProfileId;
  state.settings = boot.settings || {};
  state.styleId = state.settings.styleId || 'deep-dive';

  renderLicense(boot.license);
  Kit.on('license', (s) => renderLicense(s));

  // Populate protocol & preset selects
  for (const proto of state.protocols) {
    $('#prof-protocol').append(h('option', { value: proto.id }, proto.label));
  }
  for (const preset of state.aiPresets) {
    $('#select-add-preset').append(h('option', { value: preset.id }, `${preset.name} (${preset.protocol})`));
  }

  // Apply studio defaults
  $('#input-duration').value = String(state.settings.durationMin || 6);
  updateDurationLabel();
  $('#input-host-a').value = state.settings.hostA || '林溪（主理人）';
  $('#input-host-b').value = state.settings.hostB || '周舟（科普嘉宾）';
  $('#input-pause-ms').value = String(state.settings.pauseMs || 340);
  $('#select-output-format').value = state.settings.outputFormat || 'mp3';
  $('#select-bgm-mode').value = state.settings.bgmMode || 'builtin';
  $('#input-bgm-vol').value = String(state.settings.bgmVolume || 0.22);
  $('#input-bgm-path').value = state.settings.bgmPath || '';
  $('#bgm-file-row').classList.toggle('kit-hidden', $('#select-bgm-mode').value !== 'file');
  $('#chk-ducking').checked = state.settings.autoDucking !== false;
  $('#chk-loudnorm').checked = state.settings.loudnorm !== false;
  $('#chk-stereo').checked = state.settings.stereoSpread !== false;
  $('#input-output-dir').value = boot.outputDir || '';

  renderSources();
  renderStyles();
  renderScriptEditor();
  renderProfileList();
  fillProfileForm(getActiveProfile());
  populateTtsControls();
  updateHeaderBadges();

  await Kit.mountTools($('#studio-tools-bar'));
  await Kit.mountTools($('#settings-tools-bar'));
  await Kit.mountHistory($('#history-container'), { emptyText: '合成完成的播客成片会记录在这里。' });

  // Source ingestion events
  $('#btn-pick-files').addEventListener('click', () => busy($('#btn-pick-files'), async () => {
    const r = await Kit.invoke('source:pickAndIngest');
    if (r.sources && r.sources.length) {
      state.sources.push(...r.sources);
      renderSources();
      toast(`已导入 ${r.sources.length} 份素材`, 'ok');
    }
    if (r.errors && r.errors.length) {
      toast(`部分文件导入失败：${r.errors[0].error}`, 'warn', 4500);
    }
  }));

  const dz = $('#dropzone');
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', async (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    const paths = Array.from(e.dataTransfer.files || []).map((f) => f.path).filter(Boolean);
    if (!paths.length) return;
    try {
      const r = await Kit.invoke('source:ingestPaths', { paths });
      if (r.sources && r.sources.length) {
        state.sources.push(...r.sources);
        renderSources();
        toast(`已拖入 ${r.sources.length} 份素材`, 'ok');
      }
      if (r.errors && r.errors.length) toast(r.errors[0].error, 'warn', 4500);
    } catch (err) {
      handleError(err);
    }
  });

  $('#btn-fetch-url').addEventListener('click', () => busy($('#btn-fetch-url'), async () => {
    const url = $('#input-url').value.trim();
    if (!url) return toast('请先输入网页链接', 'warn');
    const r = await Kit.invoke('source:fetchUrl', { url });
    state.sources.push(r.source);
    $('#input-url').value = '';
    renderSources();
    toast(`已抓取网页：${r.source.title}`, 'ok');
  }));

  $('#btn-paste-text').addEventListener('click', async () => {
    const titleInput = h('input', { class: 'kit-input', placeholder: '素材标题（可选）' });
    const textInput = h('textarea', { class: 'kit-textarea', rows: 8, placeholder: '粘贴任意文章正文、会议纪要、论文摘要或 SRT 字幕…' });
    const ok = await modal({
      title: '粘贴文本 / 字幕素材',
      wide: true,
      body: h('div', { class: 'kit-stack', style: { gap: '10px' } }, titleInput, textInput),
      actions: [
        { text: '取消', value: false },
        { text: '添加到笔记本', kind: 'primary', value: true }
      ]
    });
    if (!ok) return;
    try {
      const r = await Kit.invoke('source:addText', { title: titleInput.value, text: textInput.value });
      state.sources.push(r.source);
      renderSources();
      toast(`已添加素材：${r.source.title}`, 'ok');
    } catch (err) {
      handleError(err);
    }
  });

  $('#btn-clear-sources').addEventListener('click', () => {
    state.sources = [];
    renderSources();
  });

  $('#input-duration').addEventListener('input', updateDurationLabel);
  $('#select-bgm-mode').addEventListener('change', () => {
    $('#bgm-file-row').classList.toggle('kit-hidden', $('#select-bgm-mode').value !== 'file');
  });
  $('#btn-pick-bgm').addEventListener('click', async () => {
    const r = await Kit.invoke('bgm:pick').catch(handleError);
    if (r && r.path) {
      $('#input-bgm-path').value = r.path;
      await Kit.invoke('kit:settings.set', { bgmPath: r.path, bgmMode: 'file' });
    }
  });

  // Streaming AI script generation
  let streamBuf = '';
  Kit.on('script:status', (ev) => {
    if (!ev) return;
    $('#ai-stream-status').textContent = ev.message || '';
  });
  Kit.on('script:chunk', (ev) => {
    if (!ev || !ev.delta) return;
    streamBuf += ev.delta;
    const pre = $('#ai-stream-preview');
    pre.textContent = streamBuf.slice(-900);
    pre.scrollTop = pre.scrollHeight;
  });

  $('#btn-gen-script').addEventListener('click', async () => {
    if (!state.sources.length) return toast('请先导入或粘贴至少一份素材', 'warn');
    streamBuf = '';
    $('#ai-stream-preview').textContent = '';
    $('#ai-stream-box').classList.remove('kit-hidden');
    $('#btn-cancel-task').classList.remove('kit-hidden');
    await busy($('#btn-gen-script'), async () => {
      try {
        const r = await Kit.invoke('script:generate', {
          sources: state.sources,
          styleId: state.styleId,
          durationMin: Number($('#input-duration').value) || 6,
          hostA: $('#input-host-a').value.trim(),
          hostB: $('#input-host-b').value.trim(),
          focusNote: $('#input-focus').value.trim(),
          pauseMs: Number($('#input-pause-ms').value) || 340
        });
        state.script = r.script;
        renderScriptEditor();
        toast(`双人脚本已生成（${r.script.lines.length} 句）`, 'ok');
      } finally {
        $('#ai-stream-box').classList.add('kit-hidden');
        $('#btn-cancel-task').classList.add('kit-hidden');
      }
    });
  });

  $('#btn-gen-local').addEventListener('click', () => busy($('#btn-gen-local'), async () => {
    if (!state.sources.length) return toast('请先导入或粘贴至少一份素材', 'warn');
    const r = await Kit.invoke('script:generateLocal', {
      sources: state.sources,
      styleId: state.styleId,
      hostA: $('#input-host-a').value.trim(),
      hostB: $('#input-host-b').value.trim(),
      pauseMs: Number($('#input-pause-ms').value) || 340
    });
    state.script = r.script;
    renderScriptEditor();
    toast('已生成本地离线预览脚本，可直接逐行编辑或合成音频', 'ok');
  }));

  $('#btn-cancel-task').addEventListener('click', () => {
    Kit.invoke('podcast:cancel').catch(() => {});
  });

  // Script manual controls
  $('#input-episode-title').addEventListener('input', (e) => {
    if (state.script) state.script.title = e.target.value;
  });

  $('#btn-add-line-a').addEventListener('click', () => {
    const sc = ensureScriptObj();
    sc.lines.push({
      id: `line_${Date.now().toString(36)}`,
      speaker: 'A',
      hostName: $('#input-host-a').value.trim() || 'Host A',
      text: '',
      pauseAfterMs: Number($('#input-pause-ms').value) || 340
    });
    renderScriptEditor();
  });

  $('#btn-add-line-b').addEventListener('click', () => {
    const sc = ensureScriptObj();
    sc.lines.push({
      id: `line_${Date.now().toString(36)}`,
      speaker: 'B',
      hostName: $('#input-host-b').value.trim() || 'Host B',
      text: '',
      pauseAfterMs: Number($('#input-pause-ms').value) || 340
    });
    renderScriptEditor();
  });

  $('#btn-export-script').addEventListener('click', () => busy($('#btn-export-script'), async () => {
    if (!state.script || !state.script.lines.length) return toast('当前没有可导出的脚本', 'warn');
    const r = await Kit.invoke('export:script', { script: state.script, sources: state.sources });
    toast('已导出 Show Notes 与预估字幕 (.md / .srt / .lrc)', 'ok');
    await Kit.invoke('kit:open.dir', { dir: r.dir });
  }));

  $('#btn-save-project').addEventListener('click', () => busy($('#btn-save-project'), async () => {
    const sc = ensureScriptObj();
    const saved = await Kit.invoke('project:save', {
      project: {
        id: state.currentProjectId || undefined,
        title: sc.title || '未命名播客',
        styleId: state.styleId,
        sources: state.sources,
        script: sc
      }
    });
    state.currentProjectId = saved.id;
    toast('播客项目已保存', 'ok');
  }));

  // Render progress & mastering
  Kit.on('render:progress', (ev) => {
    if (!ev) return;
    $('#render-progress-box').classList.remove('kit-hidden');
    $('#render-progress-fill').style.width = `${Math.max(0, Math.min(100, Number(ev.percent) || 0))}%`;
    $('#render-progress-text').textContent = ev.message || '';
  });

  $('#btn-render-podcast').addEventListener('click', async () => {
    if (!state.script || !state.script.lines || !state.script.lines.length) {
      return toast('请先生成或编写双人播客脚本', 'warn');
    }
    $('#btn-cancel-task').classList.remove('kit-hidden');
    $('#render-progress-box').classList.remove('kit-hidden');
    $('#render-progress-fill').style.width = '5%';
    $('#render-progress-text').textContent = '正在检查 FFmpeg 并准备双音色合成…';

    await busy($('#btn-render-podcast'), async () => {
      try {
        const res = await Kit.invoke('podcast:render', {
          projectId: state.currentProjectId || undefined,
          sources: state.sources,
          script: state.script,
          outputFormat: $('#select-output-format').value,
          pauseMs: Number($('#input-pause-ms').value) || 340,
          bgmMode: $('#select-bgm-mode').value,
          bgmPath: $('#input-bgm-path').value.trim(),
          bgmVolume: Number($('#input-bgm-vol').value) || 0.22,
          autoDucking: $('#chk-ducking').checked,
          loudnorm: $('#chk-loudnorm').checked,
          stereoSpread: $('#chk-stereo').checked
        });
        state.currentProjectId = res.projectId || state.currentProjectId;
        renderOutputCard(res);
        toast('双人播客成片与精准字幕已输出完成！', 'ok', 3600);
      } finally {
        $('#btn-cancel-task').classList.add('kit-hidden');
      }
    });
  });

  // Output preview tabs & buttons
  for (const btn of $$('#preview-tabs .kit-tab')) {
    btn.addEventListener('click', () => {
      state.previewTab = btn.dataset.preview;
      for (const b of $$('#preview-tabs .kit-tab')) b.classList.toggle('active', b === btn);
      updateOutputPreviewText();
    });
  }
  $('#btn-open-audio').addEventListener('click', () => {
    if (state.lastOutput && state.lastOutput.audioPath) {
      Kit.invoke('kit:open.path', { path: state.lastOutput.audioPath }).catch(handleError);
    }
  });
  $('#btn-reveal-dir').addEventListener('click', () => {
    if (state.lastOutput && state.lastOutput.audioPath) {
      Kit.invoke('kit:reveal', { path: state.lastOutput.audioPath }).catch(handleError);
    }
  });

  // ---------------- Settings View Events ----------------

  $('#btn-add-profile').addEventListener('click', async () => {
    const presetId = $('#select-add-preset').value;
    const preset = state.aiPresets.find((p) => p.id === presetId) || state.aiPresets[0];
    const next = {
      id: `prof_${preset.id}_${Date.now().toString(36)}`,
      presetId: preset.id,
      name: preset.name,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      apiKey: '',
      model: preset.model,
      temperature: 0.72,
      maxTokens: 6000,
      anthropicVersion: '2023-06-01',
      extraHeaders: preset.extraHeaders || {}
    };
    state.profiles.push(next);
    state.activeProfileId = next.id;
    state.editingProfileId = next.id;
    await Kit.invoke('ai:saveProfiles', { profiles: state.profiles, activeProfileId: state.activeProfileId });
    renderProfileList();
    fillProfileForm(next);
    updateHeaderBadges();
    toast(`已添加预设：${next.name}`, 'ok');
  });

  $('#btn-save-profile').addEventListener('click', () => busy($('#btn-save-profile'), async () => {
    const updated = readProfileForm();
    const idx = state.profiles.findIndex((p) => p.id === updated.id);
    if (idx >= 0) state.profiles[idx] = updated;
    else state.profiles.push(updated);
    state.activeProfileId = updated.id;
    await Kit.invoke('ai:saveProfiles', { profiles: state.profiles, activeProfileId: updated.id });
    renderProfileList();
    updateHeaderBadges();
    toast('模型配置已保存', 'ok');
  }));

  $('#btn-delete-profile').addEventListener('click', async () => {
    if (state.profiles.length <= 1) return toast('至少保留一个模型配置', 'warn');
    state.profiles = state.profiles.filter((p) => p.id !== state.editingProfileId);
    state.activeProfileId = state.profiles[0].id;
    state.editingProfileId = state.activeProfileId;
    await Kit.invoke('ai:saveProfiles', { profiles: state.profiles, activeProfileId: state.activeProfileId });
    renderProfileList();
    fillProfileForm(state.profiles[0]);
    updateHeaderBadges();
    toast('已删除配置', 'ok');
  });

  $('#btn-fetch-models').addEventListener('click', () => busy($('#btn-fetch-models'), async () => {
    const profile = readProfileForm();
    const r = await Kit.invoke('ai:fetchModels', { profile });
    const dl = $('#discovered-models');
    clear(dl);
    for (const m of r.models || []) dl.append(h('option', { value: m }));
    const resBox = $('#ai-test-result');
    resBox.className = 'kit-banner ok';
    resBox.textContent = `已拉取到 ${(r.models || []).length} 个可用模型，可在「模型名称」输入框下拉选择。`;
  }));

  $('#btn-test-conn').addEventListener('click', () => busy($('#btn-test-conn'), async () => {
    const profile = readProfileForm();
    const resBox = $('#ai-test-result');
    try {
      const r = await Kit.invoke('ai:testConnection', { profile });
      resBox.className = 'kit-banner ok';
      resBox.textContent = `连通成功！协议：${r.protocol} · 模型：${r.model} · 延迟 ${r.latencyMs}ms · 回复：${r.reply}`;
    } catch (err) {
      resBox.className = 'kit-banner danger';
      resBox.textContent = `连通失败：${err.message}`;
    }
  }));

  $('#tts-engine').addEventListener('change', syncTtsPanels);

  function collectTtsPatch() {
    return {
      ttsEngine: $('#tts-engine').value,
      rateA: Number($('#tts-rate-a').value) || 1.04,
      rateB: Number($('#tts-rate-b').value) || 1.02,
      pitchA: Number($('#tts-pitch-a').value) || 0,
      pitchB: Number($('#tts-pitch-b').value) || 0,
      edgeVoiceA: $('#tts-edge-a').value,
      edgeVoiceB: $('#tts-edge-b').value,
      openaiBaseUrl: $('#tts-openai-url').value.trim(),
      openaiApiKey: $('#tts-openai-key').value.trim(),
      openaiModel: $('#tts-openai-model').value.trim() || 'tts-1',
      openaiVoiceA: $('#tts-openai-a').value,
      openaiVoiceB: $('#tts-openai-b').value,
      customEndpoint: $('#tts-custom-url').value.trim(),
      customApiKey: $('#tts-custom-key').value.trim(),
      customVoiceA: $('#tts-custom-a').value.trim() || 'host_a',
      customVoiceB: $('#tts-custom-b').value.trim() || 'host_b',
      customBodyTemplate: $('#tts-custom-tpl').value.trim()
    };
  }

  $('#btn-save-tts').addEventListener('click', () => busy($('#btn-save-tts'), async () => {
    const patch = collectTtsPatch();
    state.settings = await Kit.invoke('kit:settings.set', patch);
    updateHeaderBadges();
    toast('语音与输出设置已保存', 'ok');
  }));

  async function auditionSpeaker(speaker, btn) {
    await busy(btn, async () => {
      const patch = collectTtsPatch();
      const r = await Kit.invoke('tts:audition', {
        speaker,
        ttsConfig: {
          engine: patch.ttsEngine,
          edgeVoiceA: patch.edgeVoiceA,
          edgeVoiceB: patch.edgeVoiceB,
          rateA: patch.rateA,
          rateB: patch.rateB,
          pitchA: patch.pitchA,
          pitchB: patch.pitchB,
          openaiBaseUrl: patch.openaiBaseUrl,
          openaiApiKey: patch.openaiApiKey,
          openaiModel: patch.openaiModel,
          openaiVoiceA: patch.openaiVoiceA,
          openaiVoiceB: patch.openaiVoiceB,
          customEndpoint: patch.customEndpoint,
          customApiKey: patch.customApiKey,
          customVoiceA: patch.customVoiceA,
          customVoiceB: patch.customVoiceB,
          customBodyTemplate: patch.customBodyTemplate
        }
      });
      const p = $('#audition-player');
      p.src = r.dataUrl;
      p.classList.remove('kit-hidden');
      await p.play().catch(() => {});
      toast(`Host ${speaker} 音色试听已就绪`, 'ok');
    });
  }

  $('#btn-audition-a').addEventListener('click', () => auditionSpeaker('A', $('#btn-audition-a')));
  $('#btn-audition-b').addEventListener('click', () => auditionSpeaker('B', $('#btn-audition-b')));

  $('#btn-pick-output-dir').addEventListener('click', async () => {
    const dir = await Kit.invoke('kit:pick.dir', { defaultPath: $('#input-output-dir').value || undefined }).catch(handleError);
    if (dir) {
      $('#input-output-dir').value = dir;
      await Kit.invoke('kit:settings.set', { outputDir: dir });
      toast('输出目录已更新', 'ok');
    }
  });

  $('#btn-refresh-projects').addEventListener('click', () => renderProjects().catch(handleError));

  window.__appReady = true;
})();
