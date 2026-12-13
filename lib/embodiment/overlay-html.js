/**
 * overlay-html.js —— 零外部依赖的鲸鱼娘桌面 / OBS 实时挂件页 (GET /overlay/pet)。
 *
 * 特点：
 * - 订阅 SoulEventBus SSE (/events/stream)，实时反映情绪表情贴图、说话口型光环、语音气泡、共听音乐与天气节气；
 * - 支持 ?transparent=1 透明底模式（可直接嵌入 OBS Browser Source 或桌面悬浮窗）；
 * - 点击鲸鱼娘可触发交互反馈 (POST /overlay/interact)，尊重 prefers-reduced-motion。
 */

export const EMOTION_TO_STICKER_ID = Object.freeze({
	happy: 'whale-happy',
	cheer: 'whale-cheer',
	warm: 'whale-happy',
	affectionate: 'whale-love',
	love: 'whale-love',
	shy: 'whale-shy',
	pouty: 'whale-pout',
	pout: 'whale-pout',
	sad: 'whale-sad',
	distressed: 'whale-sad',
	teasing: 'whale-smug',
	smug: 'whale-smug',
	surprised: 'whale-shock',
	shock: 'whale-shock',
	calm: 'whale-slacking',
	slacking: 'whale-slacking',
	alert: 'whale-stare',
	stare: 'whale-stare'
});

function escHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

export function renderPetOverlayHtml({
	apiBase = '/api/plugins/fish-core',
	personaName = '小鱼',
	transparent = false,
	compact = false,
	initialSnapshot = {}
} = {}) {
	const safeApi = String(apiBase || '/api/plugins/fish-core').replace(/\/+$/, '');
	const safeName = escHtml(personaName || '小鱼');
	const bootJson = JSON.stringify(initialSnapshot && typeof initialSnapshot === 'object' ? initialSnapshot : {})
		.replace(/</g, '\\u003c');

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${safeName} · 灵魂挂件</title>
<style>
  :root {
    --bg: ${transparent ? 'transparent' : 'radial-gradient(circle at 20% 15%, #162742 0%, #0b111e 72%)'};
    --card: ${transparent ? 'rgba(12, 19, 34, 0.72)' : 'rgba(17, 25, 42, 0.86)'};
    --border: rgba(125, 211, 252, 0.24);
    --text: #eef6ff;
    --mute: #9fb7d6;
    --accent: #60a5fa;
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
    overflow: hidden;
  }
  .stage {
    position: relative;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: ${compact ? '8px' : '18px'};
  }
  .pet-card {
    position: relative;
    width: min(360px, 100%);
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 22px;
    padding: ${compact ? '12px' : '18px'};
    backdrop-filter: blur(12px);
    box-shadow: 0 18px 44px rgba(2, 8, 23, 0.45);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    z-index: 2;
  }
  .pet-top {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    color: var(--mute);
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 999px;
    background: rgba(96, 165, 250, 0.14);
    border: 1px solid rgba(96, 165, 250, 0.25);
    color: #dbeafe;
    font-size: 11px;
    max-width: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .bubble {
    width: 100%;
    min-height: 44px;
    background: rgba(30, 41, 59, 0.72);
    border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 14px;
    padding: 10px 12px;
    font-size: 13px;
    line-height: 1.5;
    color: #f8fafc;
    text-align: center;
    word-break: break-word;
  }
  .avatar-wrap {
    position: relative;
    width: ${compact ? '120px' : '156px'};
    height: ${compact ? '120px' : '156px'};
    border-radius: 999px;
    padding: 6px;
    background: radial-gradient(circle, rgba(96,165,250,0.22), rgba(56,189,248,0.05));
    box-shadow: 0 0 0 calc(var(--ring) * 14px) rgba(96, 165, 250, 0.28);
    transition: transform 140ms ease, box-shadow 70ms linear;
    cursor: pointer;
    user-select: none;
  }
  .avatar-wrap:active { transform: scale(0.96); }
  .avatar-wrap.speaking { animation: bob 0.65s ease-in-out infinite; }
  .avatar-img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    border-radius: 999px;
    display: block;
    background: rgba(15, 23, 42, 0.35);
  }
  .meta-strip {
    width: 100%;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 6px;
  }
  .actions {
    width: 100%;
    display: flex;
    gap: 8px;
    justify-content: center;
  }
  .btn {
    appearance: none;
    border: 1px solid rgba(125, 211, 252, 0.3);
    background: rgba(30, 58, 138, 0.36);
    color: #e0f2fe;
    border-radius: 10px;
    padding: 6px 12px;
    font-size: 12px;
    cursor: pointer;
  }
  .btn:hover { background: rgba(37, 99, 235, 0.45); }
  .ambiance-layer {
    position: fixed;
    inset: 0;
    pointer-events: none;
    overflow: hidden;
    z-index: 1;
  }
  .drop {
    position: absolute;
    width: 2px;
    height: 14px;
    background: rgba(147, 197, 253, 0.38);
    top: -20px;
    animation: fall 1.4s linear infinite;
  }
  @keyframes bob {
    0%, 100% { transform: translateY(0); }
    50% { transform: translateY(-4px); }
  }
  @keyframes fall {
    to { transform: translateY(108vh); }
  }
  @media (prefers-reduced-motion: reduce) {
    .avatar-wrap.speaking, .drop { animation: none !important; }
  }
</style>
</head>
<body>
<div class="ambiance-layer" id="ambiance"></div>
<main class="stage">
  <section class="pet-card" aria-label="${safeName} 实时挂件">
    <header class="pet-top">
      <strong id="pet-name">${safeName}</strong>
      <span class="pill" id="phase-pill">idle · calm · 62%</span>
    </header>
    <div class="bubble" id="bubble">轻轻飘在这里陪着你～</div>
    <div class="avatar-wrap" id="avatar-btn" role="button" tabindex="0" title="点点小鱼">
      <img class="avatar-img" id="avatar-img" src="${safeApi}/stickers/image/whale-slacking" alt="${safeName}" />
    </div>
    <div class="meta-strip">
      <span class="pill" id="ambient-pill" style="display:none"></span>
      <span class="pill" id="env-pill" style="display:none"></span>
    </div>
    <div class="actions">
      <button class="btn" id="btn-poke" type="button">戳一戳</button>
      <button class="btn" id="btn-pat" type="button">摸摸头</button>
    </div>
    <div id="desktop-proactive-bar" style="display:none;width:100%;padding:8px 10px;border-radius:12px;background:rgba(56,189,248,0.14);border:1px solid rgba(125,211,252,0.3);font-size:12px;align-items:center;justify-content:space-between;gap:8px;">
      <span id="desktop-proactive-text" style="flex:1 1 auto;"></span>
      <button class="btn" id="btn-proactive-ack" type="button">收下</button>
    </div>
  </section>
</main>
<script>
(function () {
  var API_BASE = ${JSON.stringify(safeApi)};
  var EMOTION_MAP = ${JSON.stringify(EMOTION_TO_STICKER_ID)};
  var state = ${bootJson};
  var avatarImg = document.getElementById('avatar-img');
  var avatarWrap = document.getElementById('avatar-btn');
  var bubbleEl = document.getElementById('bubble');
  var phasePill = document.getElementById('phase-pill');
  var ambientPill = document.getElementById('ambient-pill');
  var envPill = document.getElementById('env-pill');
  var ambianceLayer = document.getElementById('ambiance');
  var lipTimer = null;

  function pickSticker(s) {
    if (s.stickerId) return s.stickerId;
    var emo = String(s.emotion || 'calm').toLowerCase();
    return EMOTION_MAP[emo] || 'whale-slacking';
  }

  function renderState(s) {
    if (!s) return;
    state = Object.assign({}, state, s);
    phasePill.textContent = (state.phase || 'idle') + ' · ' + (state.emotion || 'calm') + ' · ' + (state.moodPct != null ? state.moodPct + '%' : '--');
    if (state.bubbleText) bubbleEl.textContent = state.bubbleText;
    var sid = pickSticker(state);
    var nextSrc = API_BASE + '/stickers/image/' + encodeURIComponent(sid);
    if (avatarImg.getAttribute('data-sid') !== sid) {
      avatarImg.setAttribute('data-sid', sid);
      avatarImg.src = nextSrc;
    }
    if (state.phase === 'speaking') avatarWrap.classList.add('speaking');
    else avatarWrap.classList.remove('speaking');
    if (state.ambientTitle) {
      ambientPill.style.display = 'inline-flex';
      ambientPill.textContent = '🎵 ' + state.ambientTitle;
    }
  }

  function renderEnv(env) {
    if (!env) return;
    var label = (env.city ? env.city + ' ' : '') + (env.label || '') + (env.tempC != null ? ' ' + env.tempC + '°C' : '') + (env.solarTerm ? ' · ' + env.solarTerm : '');
    if (label.trim()) {
      envPill.style.display = 'inline-flex';
      envPill.textContent = '☁ ' + label.trim();
    }
    ambianceLayer.innerHTML = '';
    if (env.ambiance === 'rain' || env.ambiance === 'storm') {
      for (var i = 0; i < 14; i++) {
        var d = document.createElement('div');
        d.className = 'drop';
        d.style.left = (i * 7 + (i % 3) * 2) + '%';
        d.style.animationDelay = ((i * 0.17) % 1.2) + 's';
        ambianceLayer.appendChild(d);
      }
    }
  }

  function playLipSync(frames, hopMs) {
    if (lipTimer) { clearInterval(lipTimer); lipTimer = null; }
    if (!Array.isArray(frames) || frames.length === 0) return;
    var i = 0;
    avatarWrap.classList.add('speaking');
    lipTimer = setInterval(function () {
      if (i >= frames.length) {
        clearInterval(lipTimer);
        lipTimer = null;
        document.documentElement.style.setProperty('--ring', '0');
        avatarWrap.classList.remove('speaking');
        return;
      }
      document.documentElement.style.setProperty('--ring', String(frames[i++] || 0));
    }, Math.max(25, Number(hopMs) || 50));
  }

  function interact(action) {
    fetch(API_BASE + '/overlay/interact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: action })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.state) renderState(d.state);
      else if (d && d.bubbleText) renderState({ bubbleText: d.bubbleText, emotion: d.emotion || 'happy' });
    }).catch(function () {});
  }

  document.getElementById('btn-poke').addEventListener('click', function () { interact('poke'); });
  document.getElementById('btn-pat').addEventListener('click', function () { interact('headpat'); });
  avatarWrap.addEventListener('click', function () { interact('poke'); });

  var desktopBar = document.getElementById('desktop-proactive-bar');
  var desktopText = document.getElementById('desktop-proactive-text');
  var activePendingId = '';
  function pollDesktopProactives() {
    fetch(API_BASE + '/proactive/desktop/pending?ownerId=user:master&channelId=dsh:main').then(function (r) { return r.json(); }).then(function (d) {
      var items = d && Array.isArray(d.items) ? d.items : [];
      if (items.length > 0 && desktopBar && desktopText) {
        activePendingId = items[0].id || '';
        desktopText.textContent = '主动消息: ' + String(items[0].prompt || '').slice(0, 60);
        desktopBar.style.display = 'flex';
      } else if (desktopBar) {
        activePendingId = '';
        desktopBar.style.display = 'none';
      }
    }).catch(function () {});
  }
  document.getElementById('btn-proactive-ack').addEventListener('click', function () {
    fetch(API_BASE + '/proactive/desktop/consume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerId: 'user:master', channelId: 'dsh:main', id: activePendingId })
    }).then(function () { pollDesktopProactives(); }).catch(function () {});
  });
  pollDesktopProactives();
  setInterval(pollDesktopProactives, 20000);

  renderState(state);
  fetch(API_BASE + '/events/latest').then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.snapshot) renderState(d.snapshot);
    if (d && Array.isArray(d.events)) {
      for (var i = 0; i < d.events.length; i++) {
        if (d.events[i] && d.events[i].type === 'environment') renderEnv(d.events[i]);
      }
    }
  }).catch(function () {});

  if (typeof EventSource !== 'undefined') {
    var es = new EventSource(API_BASE + '/events/stream');
    ['snapshot', 'state', 'phase', 'reply', 'ambient', 'interact', 'bubble', 'sticker'].forEach(function (evName) {
      es.addEventListener(evName, function (ev) {
        try {
          var payload = JSON.parse(ev.data || '{}');
          if (payload.state) renderState(payload.state);
        } catch (_) {}
      });
    });
    es.addEventListener('environment', function (ev) {
      try { renderEnv(JSON.parse(ev.data || '{}')); } catch (_) {}
    });
    es.addEventListener('lipsync', function (ev) {
      try {
        var payload = JSON.parse(ev.data || '{}');
        playLipSync(payload.frames, payload.hopMs);
      } catch (_) {}
    });
  }
})();
</script>
</body>
</html>`;
}
