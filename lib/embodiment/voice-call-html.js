/**
 * voice-call-html.js —— 零外部依赖浏览器实时语音通话舱 (GET /overlay/voice-call)：
 * - Web Audio API 自适应底噪静音门 (VAD) + 实时麦克风声波绘制 + WAV 编码直传 STT；
 * - Barge-In 随时打断：模型语音播放途中检测到人声立即淡出停播并上报 /media/voice/call-barge-in；
 * - 兼容无麦文本/副语言试测模式与移动端 420×840 响应式布局，同步 /events/stream SSE 鲸鱼娘状态。
 */
import { EMOTION_TO_STICKER_ID } from './overlay-html.js';

// Keep the original VAD cadence (six quiet 2048-sample frames), not six render quanta.
const CAPTURE_WORKLET = `
class FishMicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(2048);
    this.offset = 0;
  }
  process(inputs) {
    const mono = inputs[0] && inputs[0][0];
    if (!mono) return true;
    for (let i = 0; i < mono.length; i++) {
      this.frame[this.offset++] = mono[i];
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Float32Array(2048);
        this.offset = 0;
      }
    }
    // Do not copy microphone input into the speaker output.
    return true;
  }
}
registerProcessor('fish-mic-capture', FishMicCapture);`;

function escHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

export function renderVoiceCallHtml({
	apiBase = '/api/plugins/fish-core',
	personaName = '小鱼',
	initialSnapshot = {},
	vadThreshold = 0.035,
	bargeInEnabled = true
} = {}) {
	const safeApi = String(apiBase || '/api/plugins/fish-core').replace(/\/+$/, '');
	const safeName = escHtml(personaName || '小鱼');
	const bootJson = JSON.stringify(initialSnapshot && typeof initialSnapshot === 'object' ? initialSnapshot : {})
		.replace(/</g, '\\u003c');
	const initThresh = Number.isFinite(Number(vadThreshold)) ? Number(vadThreshold) : 0.035;

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${safeName} · 实时语音通话舱</title>
<style>
  :root {
    --bg: radial-gradient(circle at 22% 18%, #16294a 0%, #09101d 76%);
    --card: rgba(15, 24, 42, 0.9);
    --border: rgba(125, 211, 252, 0.25);
    --text: #f1f5f9;
    --mute: #94a3b8;
    --accent: #38bdf8;
    --ring: 0;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    min-height: 100%;
    background: var(--bg);
    color: var(--text);
    font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
  }
  .shell {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .call-card {
    width: min(520px, 100%);
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 24px;
    padding: 20px;
    box-shadow: 0 22px 54px rgba(2, 6, 23, 0.52);
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .top-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    background: rgba(56, 189, 248, 0.14);
    border: 1px solid rgba(56, 189, 248, 0.28);
    color: #bae6fd;
  }
  .stage {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 8px 0;
  }
  .avatar-ring {
    width: 138px;
    height: 138px;
    border-radius: 999px;
    padding: 6px;
    background: radial-gradient(circle, rgba(56,189,248,0.22), rgba(14,165,233,0.04));
    box-shadow: 0 0 0 calc(var(--ring) * 16px) rgba(56, 189, 248, 0.3);
    transition: box-shadow 70ms linear, transform 150ms ease;
  }
  .avatar-ring.speaking { animation: floaty 0.8s ease-in-out infinite; }
  .avatar-img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    border-radius: 999px;
    display: block;
    background: rgba(15, 23, 42, 0.45);
  }
  .bubble {
    width: 100%;
    min-height: 52px;
    border-radius: 14px;
    background: rgba(30, 41, 59, 0.72);
    border: 1px solid rgba(148, 163, 184, 0.22);
    padding: 10px 14px;
    font-size: 13.5px;
    line-height: 1.5;
    text-align: center;
    word-break: break-word;
  }
  .wave {
    width: 100%;
    height: 52px;
    border-radius: 12px;
    background: rgba(15, 23, 42, 0.75);
    border: 1px solid rgba(148, 163, 184, 0.18);
  }
  .ctrl-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .btn {
    appearance: none;
    border: 1px solid rgba(125, 211, 252, 0.34);
    background: rgba(30, 58, 138, 0.35);
    color: #e0f2fe;
    border-radius: 10px;
    padding: 8px 14px;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
  }
  .btn.primary {
    background: linear-gradient(135deg, #0284c7, #2563eb);
    border-color: rgba(186, 230, 253, 0.5);
    color: #fff;
  }
  .btn.danger {
    background: rgba(190, 24, 93, 0.38);
    border-color: rgba(244, 114, 182, 0.45);
  }
  .input {
    flex: 1 1 200px;
    min-width: 0;
    background: rgba(15, 23, 42, 0.85);
    color: #f8fafc;
    border: 1px solid rgba(148, 163, 184, 0.32);
    border-radius: 10px;
    padding: 8px 11px;
    font-size: 13px;
  }
  .meter-note {
    font-size: 12px;
    color: var(--mute);
    display: flex;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  @keyframes floaty {
    0%, 100% { transform: translateY(0); }
    50% { transform: translateY(-3px); }
  }
  @media (prefers-reduced-motion: reduce) {
    .avatar-ring.speaking { animation: none !important; }
  }
</style>
</head>
<body>
<main class="shell">
  <section class="call-card" aria-label="${safeName} 实时语音通话">
    <div class="top-bar">
      <strong>${safeName} · 语音通话舱</strong>
      <span class="pill" id="call-status" role="status">待机 · 点击连麦或用下方试测框</span>
    </div>
    <div class="stage">
      <div class="avatar-ring" id="avatar-ring">
        <img class="avatar-img" id="avatar-img" src="${safeApi}/stickers/image/whale-happy" alt="${safeName}" />
      </div>
      <div class="bubble" id="reply-bubble">点「开始自动 VAD 连麦」或用下方文本/副语言试测一轮通话～</div>
    </div>
    <canvas class="wave" id="wave-canvas" width="460" height="52"></canvas>
    <div class="meter-note">
      <span id="vad-stat">VAD 阈值 ${initThresh} · 打断次数 0</span>
      <label>灵敏度 <input id="vad-slider" type="range" min="0.01" max="0.15" step="0.005" value="${initThresh}" /></label>
    </div>
    <div class="ctrl-row">
      <button class="btn primary" id="btn-mic" type="button">开始自动 VAD 连麦</button>
      <button class="btn danger" id="btn-barge" type="button">立即打断 (Barge-In)</button>
    </div>
    <div class="ctrl-row">
      <input class="input" id="sim-text" type="text" value="<|zh|><|SAD|><|Sigh|>没事，挺好的" placeholder="输入试测话语（支持 <|SAD|><|Sigh|> 标签）…" />
      <button class="btn" id="btn-sim-send" type="button">发送本轮通话</button>
    </div>
    <audio id="reply-audio" hidden></audio>
  </section>
</main>
<script>
(function () {
  var API_BASE = ${JSON.stringify(safeApi)};
  var EMOTION_MAP = ${JSON.stringify(EMOTION_TO_STICKER_ID)};
  var state = ${bootJson};
  var vadThreshold = ${initThresh};
  var bargeIns = 0;
  var autoBarge = ${bargeInEnabled !== false};

  var statusEl = document.getElementById('call-status');
  var bubbleEl = document.getElementById('reply-bubble');
  var avatarImg = document.getElementById('avatar-img');
  var avatarRing = document.getElementById('avatar-ring');
  var vadStatEl = document.getElementById('vad-stat');
  var sliderEl = document.getElementById('vad-slider');
  var micBtn = document.getElementById('btn-mic');
  var bargeBtn = document.getElementById('btn-barge');
  var simInput = document.getElementById('sim-text');
  var simSendBtn = document.getElementById('btn-sim-send');
  var audioEl = document.getElementById('reply-audio');
  var canvas = document.getElementById('wave-canvas');
  var ctx2d = canvas.getContext('2d');

  var audioCtx = null;
  var micStream = null;
  var micSource = null;
  var captureNode = null;
  var moduleUrl = null;
  var micActive = false;
  var speaking = false;
  var speechSamples = [];
  var silenceFrames = 0;
  var sampleRate = 16000;
  var lipTimer = null;
  var callId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  var sequence = 0;
  var pendingTurn = null;
  var micGeneration = 0;
  var requestingMic = false;

  function renderState(s) {
    if (!s) return;
    state = Object.assign({}, state, s);
    if (state.bubbleText) bubbleEl.textContent = state.bubbleText;
    var emo = String(state.emotion || 'happy').toLowerCase();
    var sid = state.stickerId || EMOTION_MAP[emo] || 'whale-happy';
    if (avatarImg.getAttribute('data-sid') !== sid) {
      avatarImg.setAttribute('data-sid', sid);
      avatarImg.src = API_BASE + '/stickers/image/' + encodeURIComponent(sid);
    }
    if (state.phase === 'speaking') avatarRing.classList.add('speaking');
    else avatarRing.classList.remove('speaking');
  }

  function updateStatLine() {
    vadStatEl.textContent = 'VAD 阈值 ' + vadThreshold.toFixed(3) + ' · 打断次数 ' + bargeIns;
  }

  function playLipSync(frames, hopMs) {
    if (lipTimer) { clearInterval(lipTimer); lipTimer = null; }
    if (!Array.isArray(frames) || frames.length === 0) return;
    var i = 0;
    avatarRing.classList.add('speaking');
    lipTimer = setInterval(function () {
      if (i >= frames.length) {
        clearInterval(lipTimer);
        lipTimer = null;
        document.documentElement.style.setProperty('--ring', '0');
        avatarRing.classList.remove('speaking');
        return;
      }
      document.documentElement.style.setProperty('--ring', String(frames[i++] || 0));
    }, Math.max(25, Number(hopMs) || 50));
  }

  function invalidateTurn() {
    sequence++;
    if (pendingTurn) pendingTurn.abort();
    pendingTurn = null;
    try {
      audioEl.pause();
      audioEl.currentTime = 0;
    } catch (_) {}
    if (lipTimer) {
      clearInterval(lipTimer);
      lipTimer = null;
      document.documentElement.style.setProperty('--ring', '0');
    }
    avatarRing.classList.remove('speaking');
    state.phase = 'listening';
    return sequence;
  }

  function triggerBargeIn(reason) {
    var ticket = invalidateTurn();
    var leaving = reason === 'pagehide' || reason === 'hangup';
    statusEl.textContent = leaving ? '已静音断开' : '已打断 · 正在倾听你说话';
    fetch(API_BASE + '/media/voice/call-barge-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      keepalive: leaving,
      body: JSON.stringify({ reason: reason || 'user_barge_in', callId: callId, sequence: ticket })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.ok && !leaving && !d.stale) {
        bargeIns = Math.max(bargeIns, d.bargeInCount || 0);
        updateStatLine();
      }
    }).catch(function () {});
  }

  function sendTurn(payload) {
    var ticket = invalidateTurn();
    pendingTurn = new AbortController();
    payload.callId = callId;
    payload.sequence = ticket;
    statusEl.textContent = '对方思考回话中…';
    fetch(API_BASE + '/media/voice/call-turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: pendingTurn.signal,
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (ticket !== sequence) return;
      pendingTurn = null;
      if (!d || !d.ok) {
        statusEl.textContent = (d && d.error) || '通话回合失败';
        return;
      }
      statusEl.textContent = '已回复 · ' + (d.emotion || 'warm') + ' · ' + (d.latencyMs || 0) + 'ms';
      renderState({ bubbleText: d.replyText, emotion: d.emotion, moodPct: d.moodPct, phase: 'speaking' });
      if (d.lipsync && Array.isArray(d.lipsync.frames)) {
        playLipSync(d.lipsync.frames, d.lipsync.hopMs);
      }
      if (d.audioBase64) {
        audioEl.src = 'data:' + (d.audioMime || 'audio/mpeg') + ';base64,' + d.audioBase64;
        audioEl.play().catch(function () {});
      }
    }).catch(function () {
      if (ticket !== sequence) return;
      pendingTurn = null;
      statusEl.textContent = '网络请求失败';
    });
  }

  function encodeWavPcm16(chunks, sr) {
    var totalLen = 0;
    for (var i = 0; i < chunks.length; i++) totalLen += chunks[i].length;
    var buf = new ArrayBuffer(44 + totalLen * 2);
    var view = new DataView(buf);
    function writeStr(off, s) { for (var k = 0; k < s.length; k++) view.setUint8(off + k, s.charCodeAt(k)); }
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + totalLen * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sr, true);
    view.setUint32(28, sr * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, totalLen * 2, true);
    var offset = 44;
    for (var c = 0; c < chunks.length; c++) {
      var arr = chunks[c];
      for (var j = 0; j < arr.length; j++, offset += 2) {
        var s = Math.max(-1, Math.min(1, arr[j]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      }
    }
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var b = 0; b < bytes.length; b++) bin += String.fromCharCode(bytes[b]);
    return btoa(bin);
  }

  function drawWave(samples, rms) {
    ctx2d.clearRect(0, 0, canvas.width, canvas.height);
    ctx2d.fillStyle = 'rgba(15, 23, 42, 0.7)';
    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
    ctx2d.strokeStyle = rms >= vadThreshold ? '#38bdf8' : '#64748b';
    ctx2d.lineWidth = 2;
    ctx2d.beginPath();
    var step = Math.max(1, Math.floor(samples.length / canvas.width));
    for (var x = 0; x < canvas.width; x++) {
      var v = samples[x * step] || 0;
      var y = (0.5 + v * 0.45) * canvas.height;
      if (x === 0) ctx2d.moveTo(x, y);
      else ctx2d.lineTo(x, y);
    }
    ctx2d.stroke();
  }

  function stopMic(reason) {
    micGeneration++;
    requestingMic = false;
    micActive = false;
    speaking = false;
    speechSamples = [];
    silenceFrames = 0;
    if (reason !== 'pagehide' || sequence) triggerBargeIn(reason || 'hangup');
    micBtn.textContent = '开始自动 VAD 连麦';
    if (captureNode) {
      if (captureNode.port) {
        captureNode.port.onmessage = null;
        captureNode.port.close();
        captureNode.onprocessorerror = null;
      } else {
        captureNode.onaudioprocess = null;
      }
      try { captureNode.disconnect(); } catch (_) {}
    }
    if (moduleUrl) URL.revokeObjectURL(moduleUrl);
    try { micSource && micSource.disconnect(); } catch (_) {}
    try { micStream && micStream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) {}
    try { audioCtx && audioCtx.close().catch(function () {}); } catch (_) {}
    moduleUrl = captureNode = micSource = micStream = audioCtx = null;
    statusEl.textContent = '已静音断开';
  }

  function handleSamples(input, generation) {
    if (!micActive || generation !== micGeneration || !input.length) return;
    var sumSq = 0;
    for (var i = 0; i < input.length; i++) sumSq += input[i] * input[i];
    var rms = Math.sqrt(sumSq / input.length);
    drawWave(input, rms);

    if (rms >= vadThreshold) {
      if (autoBarge && !speaking && (pendingTurn || !audioEl.paused || lipTimer)) triggerBargeIn('vad_speech_barge_in');
      speaking = true;
      silenceFrames = 0;
      speechSamples.push(new Float32Array(input));
      statusEl.textContent = '听你说话中…';
    } else if (speaking) {
      speechSamples.push(new Float32Array(input));
      silenceFrames += 1;
      if (silenceFrames >= 6) {
        speaking = false;
        silenceFrames = 0;
        var segs = speechSamples.slice();
        speechSamples = [];
        if (segs.length >= 2) {
          sendTurn({ audioBase64: encodeWavPcm16(segs, sampleRate) });
        }
      }
    }
  }

  async function connectCapture(ctx, generation) {
    if (ctx.audioWorklet && typeof window.AudioWorkletNode === 'function') {
      var url = URL.createObjectURL(new Blob([${JSON.stringify(CAPTURE_WORKLET)}], { type: 'text/javascript' }));
      moduleUrl = url;
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        if (moduleUrl === url) {
          URL.revokeObjectURL(url);
          moduleUrl = null;
        }
      }
      if (generation !== micGeneration) return;
      captureNode = new window.AudioWorkletNode(ctx, 'fish-mic-capture', {
        channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1]
      });
      captureNode.port.onmessage = function (ev) { handleSamples(ev.data, generation); };
      captureNode.onprocessorerror = function () {
        if (generation !== micGeneration) return;
        stopMic();
        statusEl.textContent = '音频采集意外中断，请重新连麦或使用文字试测框';
      };
    } else if (typeof ctx.createScriptProcessor === 'function') {
      // Legacy WebViews only; modern browsers never require this API.
      captureNode = ctx.createScriptProcessor(2048, 1, 1);
      captureNode.onaudioprocess = function (ev) { handleSamples(ev.inputBuffer.getChannelData(0), generation); };
    } else {
      throw new Error('audio capture unavailable');
    }
    micSource.connect(captureNode);
    captureNode.connect(ctx.destination);
  }

  async function startMic() {
    if (window.isSecureContext === false) {
      statusEl.textContent = '浏览器在非 HTTPS 局域网地址下禁用麦克风。请通过 HTTPS 反代（如 Caddy / Tailscale）访问，或直接使用下方文字试测框。';
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      statusEl.textContent = '当前浏览器不支持麦克风，可用下方文字试测框';
      return;
    }
    var generation = ++micGeneration;
    requestingMic = true;
    micBtn.textContent = '取消连接';
    try {
      var stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      if (generation !== micGeneration) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        return;
      }
      micStream = stream;
      var ctx = audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      sampleRate = ctx.sampleRate || 16000;
      micSource = ctx.createMediaStreamSource(stream);
      if (ctx.state === 'suspended') await ctx.resume();
      if (generation !== micGeneration) return;
      await connectCapture(ctx, generation);
      if (generation !== micGeneration) return;
      requestingMic = false;
      micActive = true;
      micBtn.textContent = '挂断麦克风';
      statusEl.textContent = '连麦中 · 自动监听人声与打断';
    } catch (err) {
      if (generation !== micGeneration) return;
      stopMic();
      statusEl.textContent = err.name === 'NotAllowedError' ? '未授予麦克风权限 · 可用下方文字试测框体验' :
        '无法初始化音频采集，请检查麦克风和浏览器设置，或使用下方文字试测框';
    }
  }

  sliderEl.addEventListener('input', function () {
    vadThreshold = Number(sliderEl.value) || 0.035;
    updateStatLine();
  });
  micBtn.addEventListener('click', function () {
    if (micActive || requestingMic) stopMic();
    else startMic();
  });
  bargeBtn.addEventListener('click', function () { triggerBargeIn('manual_button'); });
  simSendBtn.addEventListener('click', function () {
    var txt = String(simInput.value || '').trim();
    if (!txt) return;
    sendTurn({ textOverride: txt });
  });

  window.addEventListener('pagehide', function () { stopMic('pagehide'); });
  renderState(state);
  updateStatLine();
  if (typeof EventSource !== 'undefined') {
    var es = new EventSource(API_BASE + '/events/stream');
    ['snapshot', 'state', 'phase', 'reply', 'interact'].forEach(function (evName) {
      es.addEventListener(evName, function (ev) {
        try {
          var p = JSON.parse(ev.data || '{}');
          // 本页发起通话后只用带序号的 HTTP 回执更新气泡和口型，防止 SSE 重放旧快照。
          if (!sequence && p.state) renderState(p.state);
        } catch (_) {}
      });
    });
    es.addEventListener('lipsync', function (ev) {
      try {
        var p = JSON.parse(ev.data || '{}');
        if (!sequence) playLipSync(p.frames, p.hopMs);
      } catch (_) {}
    });
  }
})();
</script>
</body>
</html>`;
}
