/**
 * ambient.js —— 低侵入实时共处感知引擎（Windows SMTC 零截屏共听 + DSH 开发工作流感知）。
 *
 * 设计原则：
 * 1. 严禁自动截屏、录屏或键鼠内容监控；媒体共听仅通过 Windows 原生 SMTC 只读提取歌曲/媒体标题；
 * 2. 严格区分“只知道标题/曲名”与“实际看过/听过旋律画面”，防编造亲历幻觉；
 * 3. 持续播放满 45s（或连续两次命中同一曲目）才以 6 小时冷却去重记入共享手账。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_SMTC_APPS = Object.freeze([
	'cloudmusic', 'qqmusic', 'spotify', 'bilibili', 'chrome', 'msedge', 'foobar2000', 'musicbee', 'potplayer', 'vlc'
]);

const SMTC_POWERSHELL_SCRIPT = [
	'$ErrorActionPreference = "Stop"',
	'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
	'$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq "IAsyncOperation`1" })[0]',
	'function Await($WinRtTask, $ResultType) { $asTask = $asTaskGeneric.MakeGenericMethod($ResultType); $netTask = $asTask.Invoke($null, @($WinRtTask)); $netTask.Wait(1500) | Out-Null; return $netTask.Result }',
	'[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null',
	'[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null',
	'$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])',
	'$s = $mgr.GetCurrentSession()',
	'if (-not $s) { Write-Output "{}"; exit 0 }',
	'$pb = $s.GetPlaybackInfo()',
	'$props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])',
	'@{ app = [string]$s.SourceAppUserModelId; title = [string]$props.Title; artist = [string]$props.Artist; album = [string]$props.AlbumTitle; status = [string]$pb.PlaybackStatus } | ConvertTo-Json -Compress'
].join('; ');

export function parseSmtcJson(raw) {
	if (!raw) return { ok: false, active: false, reason: 'empty_smtc' };
	let obj = raw;
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!trimmed) return { ok: false, active: false, reason: 'empty_smtc' };
		try {
			obj = JSON.parse(trimmed);
		} catch {
			return { ok: false, active: false, reason: 'invalid_json' };
		}
	}
	if (!obj || typeof obj !== 'object') return { ok: false, active: false, reason: 'empty_smtc' };
	const title = String(obj.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
	const artist = String(obj.artist || '').replace(/\s+/g, ' ').trim().slice(0, 80);
	const album = String(obj.album || '').replace(/\s+/g, ' ').trim().slice(0, 80);
	const appRaw = String(obj.app || '').replace(/\s+/g, ' ').trim().slice(0, 80);
	const app = appRaw.replace(/\.exe$/i, '').split(/[\\/!]/).pop() || appRaw;
	const status = String(obj.status || '').trim().toLowerCase();
	if (!title) return { ok: true, active: false, status: status || 'idle', app, title: '', artist: '' };
	const trackKey = `${artist}::${title}`.toLowerCase();
	const displayTitle = artist ? `${artist} - ${title}` : title;
	return {
		ok: true,
		active: status === '' || status === 'playing' || status === 'paused',
		playing: status === '' || status === 'playing',
		status: status || 'playing',
		app,
		appRaw,
		title,
		artist,
		album,
		trackKey,
		displayTitle
	};
}

export async function defaultProbeWindowsSmtc({ timeoutMs = 2500 } = {}) {
	if (process.platform !== 'win32') {
		return { ok: false, available: false, reason: 'non_windows_platform' };
	}
	try {
		const { stdout } = await execFileAsync(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SMTC_POWERSHELL_SCRIPT],
			{ timeout: Math.max(800, Number(timeoutMs) || 2500), windowsHide: true, maxBuffer: 64 * 1024 }
		);
		const parsed = parseSmtcJson(stdout);
		return { ...parsed, available: true };
	} catch (err) {
		return { ok: false, available: false, reason: String(err?.code || err?.message || 'smtc_probe_failed').slice(0, 100) };
	}
}

export class AmbientPresenceEngine {
	constructor({
		db = null,
		getConfig = () => ({}),
		probeSmtcFn = null,
		sharedSpace = null,
		eventBus = null,
		now = () => Date.now(),
		log = () => {}
	} = {}) {
		this.db = db;
		this.getConfig = getConfig;
		this.probeSmtcFn = typeof probeSmtcFn === 'function' ? probeSmtcFn : defaultProbeWindowsSmtc;
		this.sharedSpace = sharedSpace;
		this.eventBus = eventBus;
		this.now = now;
		this.log = log;
		this.timer = null;

		this.currentMedia = null;
		this.lastTrackFirstSeenAt = 0;
		this.lastTrackHitCount = 0;
		this.lastMediaProbeAt = 0;
		this.lastMediaError = '';

		this.workflowEvents = [];
		this.streakStartAt = 0;
		this.lastWorkflowAt = 0;
		this.lastWorkflowKind = 'idle';
		this.lastWorkflowDetail = '';
	}

	_cfg() {
		const p = this.getConfig?.()?.presence ?? {};
		const allowlist = Array.isArray(p.appAllowlist) && p.appAllowlist.length > 0
			? p.appAllowlist.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
			: [...DEFAULT_SMTC_APPS];
		return {
			enabled: p.enabled !== false,
			smtcEnabled: p.smtcEnabled === true,
			workflowEnabled: p.workflowEnabled !== false,
			pollIntervalSec: Math.max(15, Math.min(300, Math.floor(Number(p.pollIntervalSec) || 45))),
			autoRecordMusic: p.autoRecordMusic !== false,
			appAllowlist: allowlist
		};
	}

	_isAllowedApp(appName, appRaw, allowlist) {
		if (!allowlist || allowlist.length === 0) return true;
		const hay = `${appName || ''} ${appRaw || ''}`.toLowerCase();
		if (!hay.trim()) return true;
		return allowlist.some((token) => hay.includes(token));
	}

	async probeMedia({ force = false } = {}) {
		const cfg = this._cfg();
		const ts = this.now();
		if (!force && (!cfg.enabled || !cfg.smtcEnabled)) {
			return { ok: true, skipped: true, reason: 'smtc_disabled', media: this.currentMedia };
		}
		const res = await this.probeSmtcFn({ timeoutMs: 2500 });
		this.lastMediaProbeAt = ts;
		if (!res || res.ok === false) {
			this.lastMediaError = res?.reason || 'unavailable';
			return { ok: false, reason: this.lastMediaError, media: this.currentMedia };
		}
		this.lastMediaError = '';
		if (!res.active || !res.title) {
			this.currentMedia = null;
			this.lastTrackFirstSeenAt = 0;
			this.lastTrackHitCount = 0;
			return { ok: true, active: false, media: null };
		}
		if (!this._isAllowedApp(res.app, res.appRaw, cfg.appAllowlist)) {
			return { ok: true, filtered: true, app: res.app, media: this.currentMedia };
		}

		const sameTrack = this.currentMedia?.trackKey === res.trackKey;
		if (!sameTrack) {
			this.lastTrackFirstSeenAt = ts;
			this.lastTrackHitCount = 1;
			this.eventBus?.emit?.('ambient', {
				kind: 'media_track',
				ambientTitle: res.displayTitle,
				app: res.app,
				playing: Boolean(res.playing)
			});
		} else {
			this.lastTrackHitCount += 1;
		}
		this.currentMedia = {
			...res,
			observedAt: ts
		};

		const sustainedMs = Math.max(0, ts - (this.lastTrackFirstSeenAt || ts));
		if (cfg.autoRecordMusic && res.playing && this.sharedSpace && (sustainedMs >= 45_000 || this.lastTrackHitCount >= 2)) {
			try {
				this.sharedSpace.addArtifact({
					ownerId: 'user:master',
					kind: 'music',
					title: res.displayTitle,
					detail: res.album ? `共听记录 · 专辑《${res.album}》` : `共听记录 · ${res.app || '播放器'}`,
					dedupeKey: `smtc:${res.trackKey}`,
					dedupeWindowMs: 6 * 3600_000,
					now: ts
				});
			} catch { /* ignore */ }
		}
		return { ok: true, active: true, sustainedMs, media: this.currentMedia };
	}

	recordWorkflowEvent({ kind = 'turn_end', detail = '', app = 'dsh', now = this.now() } = {}) {
		const cfg = this._cfg();
		if (!cfg.enabled || !cfg.workflowEnabled) return { ok: false, skipped: 'disabled' };
		const cleanKind = String(kind || 'turn_end').trim().slice(0, 32);
		const cleanDetail = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 120);
		if (!this.streakStartAt || now - this.lastWorkflowAt > 25 * 60_000 || cleanKind === 'idle') {
			this.streakStartAt = cleanKind === 'idle' ? 0 : now;
		}
		this.lastWorkflowAt = now;
		this.lastWorkflowKind = cleanKind;
		this.lastWorkflowDetail = cleanDetail;

		this.workflowEvents.push({ kind: cleanKind, detail: cleanDetail, app: String(app || 'dsh'), at: now });
		const cutoff = now - 30 * 60_000;
		while (this.workflowEvents.length > 0 && (this.workflowEvents.length > 40 || this.workflowEvents[0].at < cutoff)) {
			this.workflowEvents.shift();
		}
		if (['tool_error', 'build_pass', 'approval_asked'].includes(cleanKind)) {
			this.eventBus?.emit?.('ambient', {
				kind: 'workflow',
				workflowKind: cleanKind,
				detail: cleanDetail
			});
		}
		return this.workflowSummary(now);
	}

	workflowSummary(now = this.now()) {
		const cutoff = now - 30 * 60_000;
		const recent = this.workflowEvents.filter((e) => e.at >= cutoff);
		const errorCount = recent.filter((e) => e.kind === 'tool_error').length;
		const streakMin = this.streakStartAt && now - this.lastWorkflowAt <= 25 * 60_000
			? Math.max(0, Math.round((now - this.streakStartAt) / 60_000))
			: 0;
		return {
			lastKind: this.lastWorkflowKind,
			lastDetail: this.lastWorkflowDetail,
			lastAt: this.lastWorkflowAt,
			streakMin,
			recentErrorCount: errorCount,
			recentCount: recent.length
		};
	}

	renderContextHint({ scope = 'private', ownerId = 'user:master', isFocused = false, now = this.now() } = {}) {
		if (scope !== 'private' || ownerId !== 'user:master' || isFocused) return '';
		const cfg = this._cfg();
		if (!cfg.enabled) return '';

		const hints = [];
		const m = this.currentMedia;
		if (cfg.smtcEnabled && m && m.playing && now - (m.observedAt || 0) <= 10 * 60_000) {
			hints.push(`对方播放器正放「${m.displayTitle}」（仅知道曲名标题，未听旋律/未看画面，不装听过整首）`);
		}
		const wf = this.workflowSummary(now);
		if (cfg.workflowEnabled && wf.lastAt > 0 && now - wf.lastAt <= 15 * 60_000) {
			if (wf.recentErrorCount >= 2 && wf.lastKind === 'tool_error') {
				hints.push(`对方刚在本地工具/编译流连续遇错 ${wf.recentErrorCount} 次，可能有点烦躁`);
			} else if (wf.lastKind === 'build_pass' && wf.streakMin >= 30) {
				hints.push(`对方连续折腾了约 ${wf.streakMin} 分钟后刚跑通一次测试`);
			} else if (wf.streakMin >= 60) {
				hints.push(`对方已经连续集中跑工作流 ${wf.streakMin} 分钟`);
			}
		}
		if (hints.length === 0) return '';
		return `[此刻共处感知] ${hints.join('；')}（背景线索，自然则提，不必每轮报道）`;
	}

	status() {
		const cfg = this._cfg();
		return {
			ok: true,
			platform: process.platform,
			enabled: cfg.enabled,
			smtcEnabled: cfg.smtcEnabled,
			workflowEnabled: cfg.workflowEnabled,
			pollIntervalSec: cfg.pollIntervalSec,
			media: this.currentMedia,
			lastMediaProbeAt: this.lastMediaProbeAt,
			lastMediaError: this.lastMediaError,
			workflow: this.workflowSummary(this.now())
		};
	}

	startLoop(allowed = () => true) {
		this.stopLoop();
		const cfg = this._cfg();
		if (!cfg.enabled || !cfg.smtcEnabled || process.env.FISH_CORE_NO_AUTOSPAWN === '1') return;
		const timer = this.timer = setInterval(() => {
			if (timer !== this.timer || !allowed()) return;
			void this.probeMedia().catch((err) => this.log('warn', `[fish-core][ambient] SMTC 轮询异常: ${err?.message ?? err}`));
		}, cfg.pollIntervalSec * 1000);
		this.timer.unref?.();
	}

	stopLoop() {
		if (this.timer !== null) clearInterval(this.timer);
		this.timer = null;
	}
}
