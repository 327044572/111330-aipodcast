'use strict';

/**
 * Dual-Voice TTS & FFmpeg Podcast Mastering Engine for com.111330.aipodcast.
 *
 * Features:
 *  - Zero-key free Edge-TTS (native Node TLS/WebSocket + Sec-MS-GEC + clock-skew auto-retry)
 *  - OpenAI-compatible `/v1/audio/speech` TTS
 *  - Custom HTTP/HTTPS JSON/POST TTS endpoint
 *  - FFmpeg podcast mastering:
 *      * Alternating host clip stitching with exact 250ms–450ms natural conversational pauses
 *      * Subtle two-mic stereo studio placement (Host A / Host B)
 *      * Intro/Outro BGM bed (local audio file OR built-in synthesized ambient pad)
 *      * Sidechain auto-ducking (`sidechaincompress`) during dialogue speech
 *      * Broadcast loudness normalization (`loudnorm=I=-16:TP=-1.5:LRA=11`)
 *      * Stereo MP3 / WAV export
 *  - Exact time-aligned speaker-labeled `.srt` and `.lrc` transcript generation
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { spawn } = require('child_process');
const { URL } = require('url');

const EDGE_VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓（女 · 温暖知性 · 主理人首选）', lang: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-YunxiNeural', name: '云希（男 · 阳光自然 · 嘉宾首选）', lang: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-YunyangNeural', name: '云扬（男 · 沉稳专业 · 商业/科普）', lang: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊（女 · 活泼轻快 · 轻松吐槽）', lang: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-YunjianNeural', name: '云健（男 · 富有感染力 · 观点碰撞）', lang: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-YunxiaNeural', name: '云夏（男 · 清新温和 · 青年对谈）', lang: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北（女 · 东北风趣 · 脱口秀吐槽）', lang: 'zh-CN', gender: 'Female' },
  { id: 'zh-HK-HiuMaanNeural', name: '曉曼（女 · 粤语播客）', lang: 'zh-HK', gender: 'Female' },
  { id: 'zh-HK-WanLungNeural', name: '雲龍（男 · 粤语播客）', lang: 'zh-HK', gender: 'Male' },
  { id: 'zh-TW-HsiaoChenNeural', name: '曉臻（女 · 台湾国语）', lang: 'zh-TW', gender: 'Female' },
  { id: 'zh-TW-YunJheNeural', name: '雲哲（男 · 台湾国语）', lang: 'zh-TW', gender: 'Male' },
  { id: 'en-US-AriaNeural', name: 'Aria (US Female · Natural Host)', lang: 'en-US', gender: 'Female' },
  { id: 'en-US-GuyNeural', name: 'Guy (US Male · Podcast Co-host)', lang: 'en-US', gender: 'Male' },
  { id: 'en-US-JennyNeural', name: 'Jenny (US Female · Conversational)', lang: 'en-US', gender: 'Female' },
  { id: 'en-GB-SoniaNeural', name: 'Sonia (UK Female · Clear & Warm)', lang: 'en-GB', gender: 'Female' },
  { id: 'en-GB-RyanNeural', name: 'Ryan (UK Male · Documentary)', lang: 'en-GB', gender: 'Male' }
];

const OPENAI_VOICES = [
  { id: 'nova', name: 'nova（清晰知性女声 · 推荐 Host A）' },
  { id: 'echo', name: 'echo（自然沉稳男声 · 推荐 Host B）' },
  { id: 'alloy', name: 'alloy（中性均衡）' },
  { id: 'onyx', name: 'onyx（低沉磁性男声）' },
  { id: 'shimmer', name: 'shimmer（柔和温暖女声）' },
  { id: 'fable', name: 'fable（英伦叙述感）' }
];

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const SEC_MS_GEC_VERSION = '1-147.0.3912.72';
const WIN_EPOCH = 11644473600;
const EDGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 Edg/147.0.0.0';
const EDGE_WSS_ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold';
const EDGE_WSS_BASE = 'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1';

let globalClockSkewSec = 0;

// ---------------- Edge-TTS Helpers & WebSocket Client ----------------

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatProsodyRate(rate) {
  if (typeof rate === 'string' && /^[+-]\d+%$/.test(rate.trim())) return rate.trim();
  const num = Number(rate);
  if (!Number.isFinite(num) || num <= 0) return '+0%';
  const pct = Math.round((num - 1) * 100);
  const clamped = Math.max(-50, Math.min(100, pct));
  return `${clamped >= 0 ? '+' : ''}${clamped}%`;
}

function formatProsodyPitch(pitch) {
  if (typeof pitch === 'string' && /^[+-]\d+Hz$/i.test(pitch.trim())) return pitch.trim();
  const num = Number(pitch);
  if (!Number.isFinite(num) || num === 0) return '+0Hz';
  const clamped = Math.max(-50, Math.min(50, Math.round(num)));
  return `${clamped >= 0 ? '+' : ''}${clamped}Hz`;
}

function formatProsodyVolume(volume) {
  if (typeof volume === 'string' && /^[+-]\d+%$/.test(volume.trim())) return volume.trim();
  const num = Number(volume);
  if (!Number.isFinite(num) || num === 0) return '+0%';
  const clamped = Math.max(-50, Math.min(50, Math.round(num)));
  return `${clamped >= 0 ? '+' : ''}${clamped}%`;
}

function buildSsml(text, options = {}) {
  const voice = String(options.voice || 'zh-CN-XiaoxiaoNeural').trim();
  const rate = formatProsodyRate(options.rate !== undefined ? options.rate : 1.0);
  const pitch = formatProsodyPitch(options.pitch !== undefined ? options.pitch : 0);
  const volume = formatProsodyVolume(options.volume !== undefined ? options.volume : 0);
  const langMatch = /^([a-z]{2}-[A-Z]{2})/.exec(voice);
  const lang = langMatch ? langMatch[1] : 'zh-CN';
  const escaped = escapeXml(String(text || '').trim());
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'>`
    + `<voice name='${escapeXml(voice)}'>`
    + `<prosody pitch='${pitch}' rate='${rate}' volume='${volume}'>${escaped}</prosody>`
    + `</voice></speak>`;
}

function generateSecMsGec(nowMs = Date.now(), clockSkewSec = 0) {
  const unixSec = Math.floor(Number(nowMs) / 1000) + Math.round(Number(clockSkewSec) || 0);
  let ticks = unixSec + WIN_EPOCH;
  ticks -= ticks % 300;
  const ticks100ns = BigInt(ticks) * 10000000n;
  const strToHash = `${ticks100ns.toString()}${TRUSTED_CLIENT_TOKEN}`;
  return crypto.createHash('sha256').update(strToHash, 'ascii').digest('hex').toUpperCase();
}

function buildEdgeWssUrl(baseUrl = EDGE_WSS_BASE, clockSkewSec = globalClockSkewSec) {
  const connId = crypto.randomUUID().replace(/-/g, '');
  const gec = generateSecMsGec(Date.now(), clockSkewSec);
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}Ocp-Apim-Subscription-Key=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}&ConnectionId=${connId}`;
}

function parseHttpDateSkew(dateHeader, nowMs = Date.now()) {
  if (!dateHeader) return null;
  const parsed = Date.parse(dateHeader);
  if (Number.isNaN(parsed)) return null;
  return Math.round((parsed - nowMs) / 1000);
}

function encodeWsFrame(opcode, payloadBuf) {
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;

  const mask = crypto.randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  if (headerLen === 2) {
    frame[1] = 0x80 | len;
  } else if (headerLen === 4) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }

  mask.copy(frame, headerLen);
  for (let i = 0; i < len; i++) {
    frame[headerLen + 4 + i] = data[i] ^ mask[i & 3];
  }
  return frame;
}

function parseWsFrames(state, chunk, onMessage, onClose) {
  state.buffer = state.buffer.length ? Buffer.concat([state.buffer, chunk]) : chunk;

  while (state.buffer.length >= 2) {
    const b0 = state.buffer[0];
    const b1 = state.buffer[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (state.buffer.length < 4) return;
      payloadLen = state.buffer.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (state.buffer.length < 10) return;
      payloadLen = Number(state.buffer.readBigUInt64BE(2));
      offset = 10;
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = offset + maskLen + payloadLen;
    if (state.buffer.length < totalLen) return;

    const payload = Buffer.from(state.buffer.subarray(offset + maskLen, totalLen));
    if (masked) {
      const mask = state.buffer.subarray(offset, offset + 4);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    state.buffer = state.buffer.subarray(totalLen);

    if (opcode === 0x8) {
      onClose();
      return;
    }
    if (opcode === 0x9) {
      if (state.socket && !state.socket.destroyed) state.socket.write(encodeWsFrame(0x0a, payload));
      continue;
    }
    if (opcode === 0x0a) continue;

    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        onMessage(opcode, payload);
      } else {
        state.fragOpcode = opcode;
        state.fragChunks = [payload];
      }
    } else if (opcode === 0x0 && state.fragOpcode) {
      state.fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(state.fragChunks);
        const op = state.fragOpcode;
        state.fragOpcode = 0;
        state.fragChunks = [];
        onMessage(op, full);
      }
    }
  }
}

function connectWebSocket(urlStr, headers = {}, options = {}) {
  const u = new URL(urlStr);
  const isTls = u.protocol === 'wss:';
  const port = Number(u.port) || (isTls ? 443 : 80);
  const timeoutMs = Number(options.timeoutMs || 25000);
  const wsKey = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto
    .createHash('sha1')
    .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  return new Promise((resolve, reject) => {
    let upgraded = false;
    let settled = false;
    let handshakeBuf = Buffer.alloc(0);

    const socket = isTls
      ? tls.connect({ host: u.hostname, port, servername: u.hostname, rejectUnauthorized: options.rejectUnauthorized !== false })
      : net.connect({ host: u.hostname, port });

    const frameState = { socket, buffer: Buffer.alloc(0), fragOpcode: 0, fragChunks: [] };
    let messageCb = null;
    let closeCb = null;
    let errorCb = null;

    const timer = setTimeout(() => {
      const err = Object.assign(new Error('Edge TTS WebSocket 连接超时'), { code: 'TIMEOUT' });
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(err);
      } else if (errorCb) {
        errorCb(err);
      }
    }, timeoutMs);

    const cleanupTimer = () => clearTimeout(timer);

    const onAbort = () => {
      cleanupTimer();
      const err = Object.assign(new Error('TTS 合成已取消'), { code: 'ABORTED' });
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(err);
      } else {
        socket.destroy();
        if (errorCb) errorCb(err);
      }
    };
    if (options.signal) {
      if (options.signal.aborted) return onAbort();
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    socket.on('connect', () => {
      const reqHeaders = Object.assign({
        Host: u.host,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': wsKey,
        'Sec-WebSocket-Version': '13'
      }, headers);
      const lines = [`GET ${u.pathname}${u.search} HTTP/1.1`];
      for (const [k, v] of Object.entries(reqHeaders)) {
        if (v !== undefined && v !== '') lines.push(`${k}: ${v}`);
      }
      lines.push('', '');
      socket.write(lines.join('\r\n'));
    });

    socket.on('data', (chunk) => {
      if (upgraded) {
        parseWsFrames(
          frameState,
          chunk,
          (op, payload) => { if (messageCb) messageCb(op, payload); },
          () => {
            cleanupTimer();
            if (options.signal) options.signal.removeEventListener('abort', onAbort);
            socket.end();
            if (closeCb) closeCb();
          }
        );
        return;
      }

      handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
      const headerEnd = handshakeBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;

      const rawHeader = handshakeBuf.subarray(0, headerEnd).toString('utf8');
      const rest = handshakeBuf.subarray(headerEnd + 4);
      const lines = rawHeader.split('\r\n');
      const statusMatch = /^HTTP\/1\.[01]\s+(\d+)/i.exec(lines[0] || '');
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;

      const respHeaders = {};
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(':');
        if (idx > 0) {
          respHeaders[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
        }
      }

      if (statusCode !== 101) {
        cleanupTimer();
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
        settled = true;
        socket.destroy();
        return reject(Object.assign(new Error(`Edge TTS 握手失败: HTTP ${statusCode}`), {
          code: 'WS_HANDSHAKE',
          status: statusCode,
          serverDate: respHeaders.date || ''
        }));
      }

      if (respHeaders['sec-websocket-accept'] && respHeaders['sec-websocket-accept'] !== expectedAccept) {
        cleanupTimer();
        settled = true;
        socket.destroy();
        return reject(new Error('WebSocket Sec-WebSocket-Accept 校验失败'));
      }

      upgraded = true;
      settled = true;
      const client = {
        sendText(text) {
          if (!socket.destroyed) socket.write(encodeWsFrame(0x1, Buffer.from(String(text), 'utf8')));
        },
        close() {
          cleanupTimer();
          if (options.signal) options.signal.removeEventListener('abort', onAbort);
          if (!socket.destroyed) {
            try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch (_) { /* ignore */ }
            socket.end();
            setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 250).unref();
          }
        },
        onMessage(fn) { messageCb = fn; },
        onClose(fn) { closeCb = fn; },
        onError(fn) { errorCb = fn; }
      };
      resolve(client);

      if (rest.length) {
        parseWsFrames(
          frameState,
          rest,
          (op, payload) => { if (messageCb) messageCb(op, payload); },
          () => {
            cleanupTimer();
            socket.end();
            if (closeCb) closeCb();
          }
        );
      }
    });

    socket.on('error', (err) => {
      cleanupTimer();
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      } else if (errorCb) {
        errorCb(err);
      }
    });

    socket.on('close', () => {
      cleanupTimer();
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(new Error('WebSocket 连接在握手前关闭'));
      } else if (closeCb) {
        closeCb();
      }
    });
  });
}

function parseEdgeBinaryMessage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null;
  const headerLen = buf.readUInt16BE(0);
  if (2 + headerLen > buf.length) return null;
  const headerText = buf.subarray(2, 2 + headerLen).toString('utf8');
  if (!/Path:\s*audio\b/i.test(headerText)) return null;
  return buf.subarray(2 + headerLen);
}

function parseEdgeTextMessage(text) {
  const s = String(text || '');
  const sep = s.indexOf('\r\n\r\n');
  const header = sep >= 0 ? s.slice(0, sep) : s;
  const body = sep >= 0 ? s.slice(sep + 4) : '';
  const pathMatch = /Path:\s*([^\r\n]+)/i.exec(header);
  const pathName = pathMatch ? pathMatch[1].trim() : '';

  if (pathName === 'turn.end') {
    return { type: 'turn.end', boundaries: [] };
  }
  if (pathName === 'audio.metadata' && body) {
    try {
      const json = JSON.parse(body);
      const list = Array.isArray(json.Metadata) ? json.Metadata : [];
      const boundaries = [];
      for (const item of list) {
        if (!item || (item.Type !== 'WordBoundary' && item.Type !== 'SentenceBoundary')) continue;
        const d = item.Data || {};
        const txt = (d.text && d.text.Text) || '';
        if (!txt) continue;
        boundaries.push({
          type: item.Type,
          offsetMs: (Number(d.Offset) || 0) / 10000,
          durationMs: (Number(d.Duration) || 0) / 10000,
          text: String(txt)
        });
      }
      return { type: 'audio.metadata', boundaries };
    } catch (_) {
      return { type: 'audio.metadata', boundaries: [] };
    }
  }
  return { type: pathName || 'unknown', boundaries: [] };
}

async function synthesizeEdgeOnce(text, options = {}) {
  const endpoint = options.endpoint || EDGE_WSS_BASE;
  const skew = options.clockSkewSec !== undefined ? options.clockSkewSec : globalClockSkewSec;
  const wssUrl = buildEdgeWssUrl(endpoint, skew);
  const outputFormat = options.outputFormat || 'audio-24khz-48kbitrate-mono-mp3';
  const reqId = crypto.randomUUID().replace(/-/g, '');
  const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
  const timestamp = new Date().toUTCString();

  const ws = await connectWebSocket(wssUrl, {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Origin: EDGE_WSS_ORIGIN,
    'User-Agent': EDGE_UA,
    Cookie: `muid=${muid};`,
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
  }, {
    timeoutMs: options.timeoutMs || 25000,
    signal: options.signal,
    rejectUnauthorized: options.rejectUnauthorized
  });

  return new Promise((resolve, reject) => {
    const audioChunks = [];
    const boundaries = [];
    let finished = false;

    const finishOk = () => {
      if (finished) return;
      finished = true;
      ws.close();
      const audio = Buffer.concat(audioChunks);
      if (!audio.length) {
        return reject(new Error('Edge TTS 未返回音频数据（可能文本为空或网络受限）'));
      }
      resolve({ audio, format: 'mp3', boundaries });
    };

    const fail = (err) => {
      if (finished) return;
      finished = true;
      ws.close();
      reject(err);
    };

    ws.onMessage((opcode, payload) => {
      if (opcode === 0x2) {
        const audioSlice = parseEdgeBinaryMessage(payload);
        if (audioSlice && audioSlice.length) audioChunks.push(audioSlice);
      } else if (opcode === 0x1) {
        const ev = parseEdgeTextMessage(payload.toString('utf8'));
        if (ev.boundaries && ev.boundaries.length) boundaries.push(...ev.boundaries);
        if (ev.type === 'turn.end') finishOk();
      }
    });

    ws.onError((err) => fail(err));
    ws.onClose(() => {
      if (!finished) {
        if (audioChunks.length) finishOk();
        else fail(new Error('Edge TTS 连接意外关闭'));
      }
    });

    const configMsg =
      `X-Timestamp:${timestamp}\r\n` +
      `Content-Type:application/json; charset=utf-8\r\n` +
      `Path:speech.config\r\n\r\n` +
      JSON.stringify({
        context: {
          synthesis: {
            audio: {
              metadataoptions: {
                sentenceBoundaryEnabled: 'true',
                wordBoundaryEnabled: 'true'
              },
              outputFormat
            }
          }
        }
      });

    const ssml = buildSsml(text, options);
    const ssmlMsg =
      `X-RequestId:${reqId}\r\n` +
      `Content-Type:application/ssml+xml\r\n` +
      `X-Timestamp:${timestamp}Z\r\n` +
      `Path:ssml\r\n\r\n` +
      ssml;

    ws.sendText(configMsg);
    ws.sendText(ssmlMsg);
  });
}

async function synthesizeEdge(text, options = {}) {
  const clean = String(text || '').trim();
  if (!clean) throw new Error('待合成语音文本不能为空');
  let opts = options;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await synthesizeEdgeOnce(clean, opts);
    } catch (err) {
      if (err && err.status === 403 && err.serverDate && attempt === 0) {
        const skew = parseHttpDateSkew(err.serverDate);
        if (skew !== null) {
          globalClockSkewSec = skew;
          opts = Object.assign({}, opts, { clockSkewSec: skew });
          continue;
        }
      }
      if (err && (err.status === 429 || err.status === 503) && attempt < 2 && !(options.signal && options.signal.aborted)) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

// ---------------- OpenAI-Compatible & Custom HTTP TTS ----------------

function buildSpeechEndpoint(baseUrl) {
  const raw = String(baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  if (/\/audio\/speech$/i.test(raw)) return raw;
  if (/\/v1$/i.test(raw)) return `${raw}/audio/speech`;
  return `${raw}/v1/audio/speech`;
}

function httpPostBinary(urlStr, headers, bodyBuf, options = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (_) {
      return reject(new Error(`TTS 接口地址无效: ${urlStr}`));
    }
    if (options.signal && options.signal.aborted) {
      return reject(Object.assign(new Error('TTS 合成已取消'), { code: 'ABORTED' }));
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const reqHeaders = Object.assign({ 'Content-Length': bodyBuf.length }, headers);

    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (options.signal && onAbort) options.signal.removeEventListener('abort', onAbort);
      fn(val);
    };

    const req = client.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      headers: reqHeaders
    }, (res) => {
      const status = res.statusCode || 0;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (status < 200 || status >= 300) {
          return done(reject, Object.assign(
            new Error(`TTS 接口返回 HTTP ${status}: ${buf.toString('utf8').slice(0, 240)}`),
            { code: 'HTTP_ERROR', status }
          ));
        }
        done(resolve, { status, headers: res.headers, buffer: buf });
      });
      res.on('error', (e) => done(reject, e));
    });

    const onAbort = () => {
      try { req.destroy(); } catch (_) { /* ignore */ }
      done(reject, Object.assign(new Error('TTS 合成已取消'), { code: 'ABORTED' }));
    };
    if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true });

    const timeoutMs = Number(options.timeoutMs || 45000);
    const timer = timeoutMs > 0 ? setTimeout(() => {
      try { req.destroy(); } catch (_) { /* ignore */ }
      done(reject, Object.assign(new Error('TTS 请求超时'), { code: 'TIMEOUT' }));
    }, timeoutMs) : null;

    req.on('error', (e) => done(reject, new Error(`无法连接 TTS 接口: ${e.message}`)));
    req.write(bodyBuf);
    req.end();
  });
}

async function synthesizeOpenAi(text, options = {}) {
  const clean = String(text || '').trim();
  if (!clean) throw new Error('待合成语音文本不能为空');

  const endpoint = buildSpeechEndpoint(options.baseUrl);
  const apiKey = String(options.apiKey || '').trim();
  const model = String(options.model || 'tts-1').trim();
  const voice = String(options.voice || 'nova').trim();
  const speed = Math.max(0.25, Math.min(4.0, Number(options.speed !== undefined ? options.speed : (options.rate || 1.0)) || 1.0));
  const format = /^(mp3|wav|opus|aac|flac)$/i.test(String(options.responseFormat || ''))
    ? String(options.responseFormat).toLowerCase()
    : 'mp3';

  const payload = Buffer.from(JSON.stringify({
    model,
    input: clean,
    voice,
    response_format: format,
    speed
  }), 'utf8');

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await httpPostBinary(endpoint, headers, payload, options);
  if (!res.buffer.length) throw new Error('OpenAI TTS 返回空音频');
  return { audio: res.buffer, format, boundaries: [] };
}

/** Custom HTTP/HTTPS TTS endpoint (supports binary audio or JSON base64) */
async function synthesizeCustom(text, options = {}) {
  const clean = String(text || '').trim();
  if (!clean) throw new Error('待合成语音文本不能为空');
  const endpoint = String(options.endpoint || options.baseUrl || '').trim();
  if (!endpoint) throw new Error('请先配置自定义 TTS 接口地址');

  const voice = String(options.voice || 'default').trim();
  const rate = Number(options.rate || 1.0);
  const speaker = String(options.speaker || 'A');
  const apiKey = String(options.apiKey || '').trim();

  let bodyObj;
  const tpl = String(options.bodyTemplate || '').trim();
  if (tpl) {
    const rendered = tpl
      .replace(/\{\{text\}\}/g, JSON.stringify(clean).slice(1, -1))
      .replace(/\{\{voice\}\}/g, JSON.stringify(voice).slice(1, -1))
      .replace(/\{\{rate\}\}/g, String(rate))
      .replace(/\{\{speaker\}\}/g, JSON.stringify(speaker).slice(1, -1));
    try {
      bodyObj = JSON.parse(rendered);
    } catch (_) {
      throw new Error('自定义 TTS 请求体模板不是合法 JSON');
    }
  } else {
    bodyObj = { text: clean, voice, speed: rate, speaker, format: options.responseFormat || 'mp3' };
  }

  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  if (apiKey && !headers.Authorization) headers.Authorization = `Bearer ${apiKey}`;

  const res = await httpPostBinary(endpoint, headers, Buffer.from(JSON.stringify(bodyObj), 'utf8'), options);
  const ct = String(res.headers['content-type'] || '').toLowerCase();

  let audio = res.buffer;
  let format = String(options.responseFormat || 'mp3').toLowerCase();
  if (ct.includes('application/json') || (res.buffer[0] === 0x7b && res.buffer.length < 20 * 1024 * 1024)) {
    try {
      const json = JSON.parse(res.buffer.toString('utf8'));
      const b64 = json.audio_base64 || json.audio || json.data;
      if (typeof b64 === 'string' && b64.length > 16) {
        const pure = b64.replace(/^data:audio\/[a-z0-9+.-]+;base64,/i, '');
        audio = Buffer.from(pure, 'base64');
        if (json.format) format = String(json.format).toLowerCase();
      }
    } catch (_) { /* treat as binary */ }
  } else if (ct.includes('wav')) {
    format = 'wav';
  }

  if (!audio || !audio.length) throw new Error('自定义 TTS 返回空音频');
  return { audio, format, boundaries: [] };
}

/** Synthesize a single dialogue turn using configured dual-voice TTS settings */
async function synthesizeLine(line, ttsConfig = {}, signal = null) {
  const engine = String(ttsConfig.engine || 'edge').trim();
  const isB = line && line.speaker === 'B';
  const text = String((line && line.text) || '').trim();
  if (!text) throw new Error('台词文本不能为空');

  if (engine === 'openai') {
    const voice = isB ? (ttsConfig.openaiVoiceB || 'echo') : (ttsConfig.openaiVoiceA || 'nova');
    const speed = isB ? (ttsConfig.rateB || ttsConfig.openaiSpeed || 1.0) : (ttsConfig.rateA || ttsConfig.openaiSpeed || 1.0);
    return synthesizeOpenAi(text, {
      baseUrl: ttsConfig.openaiBaseUrl || 'https://api.openai.com/v1',
      apiKey: ttsConfig.openaiApiKey || '',
      model: ttsConfig.openaiModel || 'tts-1',
      voice,
      speed,
      responseFormat: 'mp3',
      signal
    });
  }

  if (engine === 'custom') {
    const voice = isB ? (ttsConfig.customVoiceB || 'speaker_b') : (ttsConfig.customVoiceA || 'speaker_a');
    return synthesizeCustom(text, {
      endpoint: ttsConfig.customEndpoint || '',
      apiKey: ttsConfig.customApiKey || '',
      bodyTemplate: ttsConfig.customBodyTemplate || '',
      voice,
      rate: isB ? (ttsConfig.rateB || 1.0) : (ttsConfig.rateA || 1.0),
      speaker: isB ? 'B' : 'A',
      signal
    });
  }

  // Default: Edge-TTS free dual voices
  const voice = isB ? (ttsConfig.edgeVoiceB || 'zh-CN-YunxiNeural') : (ttsConfig.edgeVoiceA || 'zh-CN-XiaoxiaoNeural');
  const rate = isB ? (ttsConfig.rateB !== undefined ? ttsConfig.rateB : 1.02) : (ttsConfig.rateA !== undefined ? ttsConfig.rateA : 1.02);
  const pitch = isB ? (ttsConfig.pitchB || 0) : (ttsConfig.pitchA || 0);
  return synthesizeEdge(text, { voice, rate, pitch, signal });
}

// ---------------- Timeline & Speaker-Labeled SRT / LRC Math ----------------

function parseDurationFromStderr(stderr) {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(stderr || ''));
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function probeDuration(ffmpegBin, filePath) {
  return new Promise((resolve) => {
    let stderr = '';
    const child = spawn(ffmpegBin, ['-hide_banner', '-i', filePath], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { if (stderr.length < 32768) stderr += c; });
    child.on('error', () => resolve(0));
    child.on('close', () => resolve(parseDurationFromStderr(stderr)));
  });
}

function formatSrtTimestamp(seconds) {
  const totalMs = Math.max(0, Math.round(Number(seconds || 0) * 1000));
  const hh = Math.floor(totalMs / 3600000);
  const mm = Math.floor((totalMs % 3600000) / 60000);
  const ss = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)},${pad3(ms)}`;
}

function formatLrcTimestamp(seconds) {
  const totalCs = Math.max(0, Math.round(Number(seconds || 0) * 100));
  const mm = Math.floor(totalCs / 6000);
  const ss = Math.floor((totalCs % 6000) / 100);
  const cs = totalCs % 100;
  const pad2 = (n) => String(n).padStart(2, '0');
  return `[${pad2(mm)}:${pad2(ss)}.${pad2(cs)}]`;
}

/**
 * Build exact time-aligned timeline for dialogue turns.
 * Each clip entry: { speaker, hostName, text, durationSec, pauseAfterMs }
 */
function buildPodcastTimeline(clips, options = {}) {
  const list = Array.isArray(clips) ? clips : [];
  const introLeadInSec = Math.max(0, Number(options.introLeadInSec || 0));
  const outroTailSec = Math.max(0, Number(options.outroTailSec || 0));
  const defaultPauseMs = Math.max(150, Math.min(1500, Number(options.defaultPauseMs || 340)));

  let cursor = introLeadInSec;
  const entries = [];

  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const dur = Math.max(0.1, Number(c.durationSec) || 0.1);
    const pauseMs = i === list.length - 1
      ? 0
      : Math.max(150, Math.min(1500, Number(c.pauseAfterMs !== undefined ? c.pauseAfterMs : defaultPauseMs)));
    const startSec = Math.round(cursor * 1000) / 1000;
    const endSec = Math.round((cursor + dur) * 1000) / 1000;
    entries.push({
      index: i + 1,
      id: c.id || `line_${i + 1}`,
      speaker: c.speaker === 'B' ? 'B' : 'A',
      hostName: c.hostName || (c.speaker === 'B' ? 'Host B' : 'Host A'),
      text: String(c.text || '').trim(),
      filePath: c.filePath || '',
      startSec,
      endSec,
      durationSec: Math.round(dur * 1000) / 1000,
      pauseAfterMs: pauseMs
    });
    cursor += dur + pauseMs / 1000;
  }

  const dialogueEndSec = Math.round(cursor * 1000) / 1000;
  const totalDurationSec = Math.round((cursor + outroTailSec) * 1000) / 1000;

  return {
    introLeadInSec,
    outroTailSec,
    dialogueEndSec,
    totalDurationSec,
    entries
  };
}

/** Generate speaker-labeled .srt transcript */
function generateSpeakerSrt(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const blocks = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const label = e.hostName || (e.speaker === 'B' ? 'Host B' : 'Host A');
    blocks.push(
      `${i + 1}\n` +
      `${formatSrtTimestamp(e.startSec)} --> ${formatSrtTimestamp(e.endSec)}\n` +
      `[${label}] ${e.text}`
    );
  }
  return blocks.join('\n\n') + (blocks.length ? '\n' : '');
}

/** Generate speaker-labeled .lrc lyric/transcript */
function generateSpeakerLrc(entries, meta = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const header = [];
  if (meta.title) header.push(`[ti:${meta.title}]`);
  if (meta.hostA || meta.hostB) header.push(`[ar:${[meta.hostA, meta.hostB].filter(Boolean).join(' & ')}]`);
  header.push('[al:本地NotebookLM双人AI播客工坊]');
  header.push('[by:111330.com AI Podcast Studio]');

  const body = list.map((e) => {
    const label = e.hostName || (e.speaker === 'B' ? 'Host B' : 'Host A');
    return `${formatLrcTimestamp(e.startSec)}${label}：${e.text}`;
  });
  return [...header, '', ...body].join('\n') + '\n';
}

// ---------------- FFmpeg Podcast Mastering Filter Graph Builder ----------------

/**
 * Build FFmpeg filter_complex graph for stitching alternating host clips,
 * conversational pause gaps (250–450ms), optional stereo placement,
 * intro/outro BGM bed with auto-ducking (`sidechaincompress`), and `loudnorm`.
 */
function buildPodcastFilterGraph(clips, options = {}) {
  const list = Array.isArray(clips) ? clips : [];
  if (!list.length) throw new Error('至少需要一条语音片段才能混音');

  const sampleRate = Number(options.sampleRate || 44100);
  const bgmMode = String(options.bgmMode || (options.bgmPath ? 'file' : 'none')).trim(); // 'none' | 'file' | 'builtin'
  const hasBgm = bgmMode === 'file' || bgmMode === 'builtin';
  const introLeadInSec = hasBgm ? Math.max(0, Number(options.introLeadInSec !== undefined ? options.introLeadInSec : 2.2)) : 0;
  const outroTailSec = hasBgm ? Math.max(0, Number(options.outroTailSec !== undefined ? options.outroTailSec : 3.0)) : 0;
  const bgmVolume = Math.max(0.03, Math.min(0.6, Number(options.bgmVolume !== undefined ? options.bgmVolume : 0.22)));
  const autoDucking = options.autoDucking !== false;
  const loudnorm = options.loudnorm !== false;
  const stereoSpread = options.stereoSpread !== false;

  const timeline = buildPodcastTimeline(list, {
    introLeadInSec,
    outroTailSec,
    defaultPauseMs: options.defaultPauseMs || 340
  });

  const filters = [];
  const concatInputs = [];

  if (introLeadInSec > 0) {
    filters.push(`anullsrc=r=${sampleRate}:cl=stereo,atrim=duration=${introLeadInSec.toFixed(3)}[lead_in]`);
    concatInputs.push('[lead_in]');
  }

  for (let i = 0; i < timeline.entries.length; i++) {
    const entry = timeline.entries[i];
    const panExpr = stereoSpread
      ? (entry.speaker === 'A'
        ? ',pan=stereo|c0=0.96*c0|c1=0.84*c1'
        : ',pan=stereo|c0=0.84*c0|c1=0.96*c1')
      : '';
    filters.push(`[${i}:a]aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo${panExpr}[c${i}]`);
    concatInputs.push(`[c${i}]`);

    if (i < timeline.entries.length - 1 && entry.pauseAfterMs > 0) {
      const gapSec = (entry.pauseAfterMs / 1000).toFixed(3);
      filters.push(`anullsrc=r=${sampleRate}:cl=stereo,atrim=duration=${gapSec}[g${i}]`);
      concatInputs.push(`[g${i}]`);
    }
  }

  if (outroTailSec > 0) {
    filters.push(`anullsrc=r=${sampleRate}:cl=stereo,atrim=duration=${outroTailSec.toFixed(3)}[tail_out]`);
    concatInputs.push('[tail_out]');
  }

  filters.push(`${concatInputs.join('')}concat=n=${concatInputs.length}:v=0:a=1[voice_bus]`);

  let finalLabel = 'voice_bus';
  const totalSec = Math.max(1, timeline.totalDurationSec);
  const fadeOutStart = Math.max(0, totalSec - Math.min(2.6, Math.max(1.0, outroTailSec || 2.0)));

  if (hasBgm) {
    if (bgmMode === 'file') {
      const bgmInputIdx = timeline.entries.length;
      filters.push(
        `[${bgmInputIdx}:a]aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
        `atrim=duration=${totalSec.toFixed(3)},asetpts=PTS-STARTPTS,` +
        `afade=t=in:st=0:d=1.4,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=2.2,` +
        `volume=${bgmVolume.toFixed(3)}[bgm_bed]`
      );
    } else {
      // Built-in warm studio ambient chord bed (C-major-9th gentle pad)
      const padVol = (bgmVolume * 0.35).toFixed(4);
      filters.push(
        `aevalsrc=exprs='${padVol}*(0.45*sin(2*PI*220*t)+0.32*sin(2*PI*277.18*t)+0.23*sin(2*PI*329.63*t)+0.16*sin(2*PI*493.88*t))':` +
        `s=${sampleRate}:c=stereo:d=${totalSec.toFixed(3)},` +
        `lowpass=f=1200,afade=t=in:st=0:d=1.6,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=2.4[bgm_bed]`
      );
    }

    if (autoDucking) {
      filters.push('[voice_bus]asplit=2[v_sc][v_mix]');
      filters.push('[bgm_bed][v_sc]sidechaincompress=threshold=0.02:ratio=8:attack=120:release=650:makeup=1[bgm_ducked]');
      filters.push('[v_mix][bgm_ducked]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0[mixed_bus]');
    } else {
      filters.push('[voice_bus][bgm_bed]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0[mixed_bus]');
    }
    finalLabel = 'mixed_bus';
  }

  if (loudnorm) {
    filters.push(`[${finalLabel}]loudnorm=I=-16:TP=-1.5:LRA=11[master_out]`);
    finalLabel = 'master_out';
  }

  return {
    filterGraph: filters.join(';\n'),
    outputLabel: `[${finalLabel}]`,
    timeline,
    hasBgm,
    bgmMode
  };
}

/** Build full FFmpeg CLI argument array for podcast mastering */
function buildPodcastMasterArgs(clips, outputPath, options = {}) {
  const built = buildPodcastFilterGraph(clips, options);
  const format = String(options.outputFormat || path.extname(outputPath).slice(1) || 'mp3').toLowerCase();
  const sampleRate = String(Number(options.sampleRate || 44100));
  const bitrate = String(options.bitrate || '192k');

  const args = ['-y', '-hide_banner', '-loglevel', 'warning'];
  for (const clip of clips) {
    args.push('-i', clip.filePath);
  }
  if (built.bgmMode === 'file' && options.bgmPath) {
    args.push('-stream_loop', '-1', '-i', options.bgmPath);
  }

  if (options.filterScriptPath) {
    args.push('-filter_complex_script', options.filterScriptPath);
  } else {
    args.push('-filter_complex', built.filterGraph);
  }

  args.push('-map', built.outputLabel, '-ar', sampleRate, '-ac', '2');

  if (format === 'wav') {
    args.push('-c:a', 'pcm_s16le');
  } else {
    args.push('-c:a', 'libmp3lame', '-b:a', bitrate, '-q:a', '2');
  }

  // Metadata tags
  if (options.title) args.push('-metadata', `title=${String(options.title)}`);
  if (options.artist) args.push('-metadata', `artist=${String(options.artist)}`);
  args.push('-metadata', 'album=本地NotebookLM双人AI播客工坊');
  args.push(outputPath);

  return {
    args,
    filterGraph: built.filterGraph,
    timeline: built.timeline,
    outputLabel: built.outputLabel
  };
}

/** Execute FFmpeg podcast mastering cleanly (writes filter script to temp dir for long podcasts) */
async function masterPodcastAudio(ffmpegBin, clips, outputPath, options = {}) {
  const tempDir = options.tempDir || path.dirname(outputPath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });

  const filterScriptPath = path.join(tempDir, `podcast_filter_${Date.now()}.txt`);
  const built = buildPodcastMasterArgs(clips, outputPath, Object.assign({}, options, { filterScriptPath }));
  fs.writeFileSync(filterScriptPath, built.filterGraph, 'utf8');

  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin, built.args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => {
      if (stderr.length < 32768) stderr += c;
    });

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch (_) {}
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return reject(Object.assign(new Error('播客混音已取消'), { code: 'ABORTED' }));
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      try { fs.unlinkSync(filterScriptPath); } catch (_) {}
      reject(new Error(`启动 FFmpeg 失败：${err.message}`));
    });

    child.on('close', (code) => {
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      try { fs.unlinkSync(filterScriptPath); } catch (_) {}
      if (options.signal && options.signal.aborted) {
        return reject(Object.assign(new Error('播客混音已取消'), { code: 'ABORTED' }));
      }
      if (code !== 0) {
        const tail = stderr.trim().split(/\r?\n/).slice(-4).join(' | ').slice(0, 380);
        return reject(new Error(`FFmpeg 播客混音失败（退出码 ${code}）：${tail || '未知错误'}`));
      }
      if (!fs.existsSync(outputPath)) {
        return reject(new Error('FFmpeg 未生成输出音频文件'));
      }
      resolve({
        outputPath,
        size: fs.statSync(outputPath).size,
        timeline: built.timeline
      });
    });
  });
}

module.exports = {
  EDGE_VOICES,
  OPENAI_VOICES,
  TRUSTED_CLIENT_TOKEN,
  SEC_MS_GEC_VERSION,
  escapeXml,
  formatProsodyRate,
  formatProsodyPitch,
  formatProsodyVolume,
  buildSsml,
  generateSecMsGec,
  buildEdgeWssUrl,
  parseHttpDateSkew,
  encodeWsFrame,
  parseWsFrames,
  parseEdgeBinaryMessage,
  parseEdgeTextMessage,
  connectWebSocket,
  synthesizeEdge,
  buildSpeechEndpoint,
  synthesizeOpenAi,
  synthesizeCustom,
  synthesizeLine,
  parseDurationFromStderr,
  probeDuration,
  formatSrtTimestamp,
  formatLrcTimestamp,
  buildPodcastTimeline,
  generateSpeakerSrt,
  generateSpeakerLrc,
  buildPodcastFilterGraph,
  buildPodcastMasterArgs,
  masterPodcastAudio
};
