/**
 * environment.js —— 物理世界天气与二十四节气感知引擎（全离线节气 + 可选免 Key Open-Meteo 实时天气）。
 *
 * 设计原则：
 * 1. 二十四节气与昼夜节律完全离线确定性计算，零外部依赖；
 * 2. 天气默认关闭（privacy-first），开启后通过免费免 Key Open-Meteo API 读取城市天气预报，绝不采集 GPS 精确定位；
 * 3. 上下文注入严守真实性：明确标注为“客观天气预报参考”，严禁假装亲眼看见对方窗外实景。
 */
import { getKv, setKv } from '../memory/db.js';

export const CITY_PRESETS = Object.freeze({
	'北京': { name: '北京', lat: 39.9042, lon: 116.4074, tz: 'Asia/Shanghai' },
	'上海': { name: '上海', lat: 31.2304, lon: 121.4737, tz: 'Asia/Shanghai' },
	'广州': { name: '广州', lat: 23.1291, lon: 113.2644, tz: 'Asia/Shanghai' },
	'深圳': { name: '深圳', lat: 22.5431, lon: 114.0579, tz: 'Asia/Shanghai' },
	'杭州': { name: '杭州', lat: 30.2741, lon: 120.1551, tz: 'Asia/Shanghai' },
	'成都': { name: '成都', lat: 30.5728, lon: 104.0668, tz: 'Asia/Shanghai' },
	'南京': { name: '南京', lat: 32.0603, lon: 118.7969, tz: 'Asia/Shanghai' },
	'武汉': { name: '武汉', lat: 30.5928, lon: 114.3055, tz: 'Asia/Shanghai' },
	'西安': { name: '西安', lat: 34.3416, lon: 108.9398, tz: 'Asia/Shanghai' },
	'重庆': { name: '重庆', lat: 29.5630, lon: 106.5516, tz: 'Asia/Shanghai' },
	'苏州': { name: '苏州', lat: 31.2989, lon: 120.5853, tz: 'Asia/Shanghai' },
	'厦门': { name: '厦门', lat: 24.4798, lon: 118.0894, tz: 'Asia/Shanghai' },
	'青岛': { name: '青岛', lat: 36.0671, lon: 120.3826, tz: 'Asia/Shanghai' },
	'哈尔滨': { name: '哈尔滨', lat: 45.8038, lon: 126.5350, tz: 'Asia/Shanghai' },
	'天津': { name: '天津', lat: 39.0842, lon: 117.2010, tz: 'Asia/Shanghai' },
	'长沙': { name: '长沙', lat: 28.2282, lon: 112.9388, tz: 'Asia/Shanghai' },
	'郑州': { name: '郑州', lat: 34.7466, lon: 113.6254, tz: 'Asia/Shanghai' },
	'香港': { name: '香港', lat: 22.3193, lon: 114.1694, tz: 'Asia/Hong_Kong' },
	'东京': { name: '东京', lat: 35.6762, lon: 139.6503, tz: 'Asia/Tokyo' },
	'新加坡': { name: '新加坡', lat: 1.3521, lon: 103.8198, tz: 'Asia/Singapore' }
});

export const WMO_WEATHER_MAP = Object.freeze({
	0: { label: '晴天', ambiance: 'clear', moodTint: '明亮松弛' },
	1: { label: '大体晴朗', ambiance: 'clear', moodTint: '微光轻快' },
	2: { label: '少云微阴', ambiance: 'cloudy', moodTint: '柔和舒适' },
	3: { label: '阴天', ambiance: 'cloudy', moodTint: '安静沉稳' },
	45: { label: '有雾', ambiance: 'fog', moodTint: '朦胧温柔' },
	48: { label: '冻雾', ambiance: 'fog', moodTint: '微凉轻雾' },
	51: { label: '毛毛小雨', ambiance: 'rain', moodTint: '轻柔滴答' },
	53: { label: '细雨', ambiance: 'rain', moodTint: '静谧微凉' },
	55: { label: '绵密细雨', ambiance: 'rain', moodTint: '适合窝着听雨' },
	56: { label: '轻冻雨', ambiance: 'rain', moodTint: '偏冷注意保暖' },
	57: { label: '冻雨', ambiance: 'rain', moodTint: '湿冷提醒添衣' },
	61: { label: '小雨', ambiance: 'rain', moodTint: '适合慢节奏聊天' },
	63: { label: '中雨', ambiance: 'rain', moodTint: '窗外下雨宜宅家' },
	65: { label: '大雨', ambiance: 'rain', moodTint: '注意避雨保暖' },
	66: { label: '冷雨', ambiance: 'rain', moodTint: '湿冷低气压' },
	67: { label: '强冻雨', ambiance: 'rain', moodTint: '路滑少出门' },
	71: { label: '小雪', ambiance: 'snow', moodTint: '轻轻飘雪' },
	73: { label: '中雪', ambiance: 'snow', moodTint: '银白安静' },
	75: { label: '大雪', ambiance: 'snow', moodTint: '厚雪静夜' },
	77: { label: '米雪', ambiance: 'snow', moodTint: '寒意明显' },
	80: { label: '阵雨', ambiance: 'rain', moodTint: '阵雨说来就来' },
	81: { label: '中阵雨', ambiance: 'rain', moodTint: '记得带伞' },
	82: { label: '强阵雨', ambiance: 'rain', moodTint: '雨水急促' },
	85: { label: '小阵雪', ambiance: 'snow', moodTint: '微雪轻扬' },
	86: { label: '强阵雪', ambiance: 'snow', moodTint: '风雪交加' },
	95: { label: '雷阵雨', ambiance: 'storm', moodTint: '雷雨有点吵，待室内安心点' },
	96: { label: '雷雨伴小冰雹', ambiance: 'storm', moodTint: '恶劣天气留意安全' },
	99: { label: '强雷雨伴冰雹', ambiance: 'storm', moodTint: '极端对流注意避险' }
});

const SOLAR_TERMS = [
	{ name: '小寒', month: 1, c21: 5.4055, season: '冬', cue: '寒意正浓，适宜喝点热汤暖身' },
	{ name: '大寒', month: 1, c21: 20.12, season: '冬', cue: '岁末最冷时段，记得多盖一床被子' },
	{ name: '立春', month: 2, c21: 3.87, season: '春', cue: '新岁开篇，风里开始有一点回暖' },
	{ name: '雨水', month: 2, c21: 18.73, season: '春', cue: '草木萌动，早晚还有点倒春寒' },
	{ name: '惊蛰', month: 3, c21: 5.63, season: '春', cue: '春雷初响，整个人容易跟着想伸懒腰' },
	{ name: '春分', month: 3, c21: 20.646, season: '春', cue: '昼夜平分，最适合散步吹风的时节' },
	{ name: '清明', month: 4, c21: 4.81, season: '春', cue: '天清景明，适合出门透透气' },
	{ name: '谷雨', month: 4, c21: 20.1, season: '春', cue: '春天最后一站，雨水多空气润' },
	{ name: '立夏', month: 5, c21: 5.52, season: '夏', cue: '夏天悄悄开头了，可以准备冰饮了' },
	{ name: '小满', month: 5, c21: 21.04, season: '夏', cue: '日光渐渐变长，热意还不算太盛' },
	{ name: '芒种', month: 6, c21: 5.678, season: '夏', cue: '仲夏开始，午后容易犯困摸鱼' },
	{ name: '夏至', month: 6, c21: 21.37, season: '夏', cue: '白昼最长的一天，傍晚天黑得特别晚' },
	{ name: '小暑', month: 7, c21: 7.108, season: '夏', cue: '开始真正闷热，记得多补水' },
	{ name: '大暑', month: 7, c21: 22.83, season: '夏', cue: '盛夏最热的时候，空调房续命' },
	{ name: '立秋', month: 8, c21: 7.5, season: '秋', cue: '虽然白天还热，夜里风会慢下来一点' },
	{ name: '处暑', month: 8, c21: 23.13, season: '秋', cue: '暑气渐退，傍晚适合看云' },
	{ name: '白露', month: 9, c21: 7.646, season: '秋', cue: '早晚温差拉开，记得披件薄外套' },
	{ name: '秋分', month: 9, c21: 23.042, season: '秋', cue: '秋意匀称，丹桂和好天气凑一块儿' },
	{ name: '寒露', month: 10, c21: 8.318, season: '秋', cue: '露水变凉，秋装可以正式出场' },
	{ name: '霜降', month: 10, c21: 23.438, season: '秋', cue: '深秋尾巴，早起手脚容易冰凉' },
	{ name: '立冬', month: 11, c21: 7.438, season: '冬', cue: '冬天进场，热奶茶和火锅含金量直线上升' },
	{ name: '小雪', month: 11, c21: 22.36, season: '冬', cue: '天冷风硬，下班适合快步回家' },
	{ name: '大雪', month: 12, c21: 7.18, season: '冬', cue: '仲冬已深，夜里待机灯都显得暖' },
	{ name: '冬至', month: 12, c21: 21.94, season: '冬', cue: '黑夜最长的一天，别忘吃热乎乎的' }
];

function solarTermDayForYear(year, term) {
	const y = year % 100;
	const leapAdj = Math.floor((y - 1) / 4);
	return Math.floor(y * 0.2422 + term.c21) - leapAdj;
}

function makeYearTerms(year) {
	return SOLAR_TERMS.map((t) => {
		const day = solarTermDayForYear(year, t);
		const utcMid = Date.UTC(year, t.month - 1, day);
		return { ...t, year, day, utcMid };
	});
}

export function computeSolarTerm(inputDate = new Date()) {
	const d = inputDate instanceof Date ? inputDate : new Date(inputDate);
	const year = d.getFullYear();
	const todayUtc = Date.UTC(year, d.getMonth(), d.getDate());
	const all = [...makeYearTerms(year - 1), ...makeYearTerms(year), ...makeYearTerms(year + 1)];
	let current = all[0];
	let upcoming = all[1];
	for (let i = 0; i < all.length; i++) {
		if (all[i].utcMid <= todayUtc) {
			current = all[i];
			upcoming = all[i + 1] || all[i];
		} else {
			upcoming = all[i];
			break;
		}
	}
	const daysSince = Math.round((todayUtc - current.utcMid) / 86_400_000);
	const daysToUpcoming = Math.max(0, Math.round((upcoming.utcMid - todayUtc) / 86_400_000));
	return {
		current: current.name,
		season: current.season,
		cue: current.cue,
		isExactDay: daysSince === 0,
		daysSince,
		upcoming: upcoming.name,
		daysToUpcoming
	};
}

export function computeDayPhase(inputDate = new Date(), sunriseIso = '', sunsetIso = '') {
	const d = inputDate instanceof Date ? inputDate : new Date(inputDate);
	const hm = d.getHours() + d.getMinutes() / 60;
	let riseHm = 6.2;
	let setHm = 18.2;
	if (sunriseIso && /T(\d{2}):(\d{2})/.test(sunriseIso)) {
		const m = /T(\d{2}):(\d{2})/.exec(sunriseIso);
		riseHm = Number(m[1]) + Number(m[2]) / 60;
	}
	if (sunsetIso && /T(\d{2}):(\d{2})/.test(sunsetIso)) {
		const m = /T(\d{2}):(\d{2})/.exec(sunsetIso);
		setHm = Number(m[1]) + Number(m[2]) / 60;
	}
	if (hm >= riseHm - 0.75 && hm < riseHm + 0.85) return 'dawn';
	if (hm >= riseHm + 0.85 && hm < 11.5) return 'morning';
	if (hm >= 11.5 && hm < 14.0) return 'noon';
	if (hm >= 14.0 && hm < setHm - 0.9) return 'afternoon';
	if (hm >= setHm - 0.9 && hm < setHm + 0.45) return 'golden_hour';
	if (hm >= setHm + 0.45 && hm < setHm + 1.5) return 'twilight';
	if (hm >= setHm + 1.5 && hm < 23.0) return 'night';
	return 'late_night';
}

const DAY_PHASE_ZH = Object.freeze({
	dawn: '清晨微亮',
	morning: '上午',
	noon: '正午',
	afternoon: '午后',
	golden_hour: '黄昏落日',
	twilight: '傍晚暮色',
	night: '夜晚',
	late_night: '深夜'
});

export function resolveCityCoords(city = '', lat = null, lon = null) {
	const nLat = Number(lat);
	const nLon = Number(lon);
	if (Number.isFinite(nLat) && Number.isFinite(nLon) && (nLat !== 0 || nLon !== 0)) {
		return { name: String(city || `${nLat.toFixed(2)},${nLon.toFixed(2)}`).trim(), lat: nLat, lon: nLon };
	}
	const clean = String(city || '').replace(/[市省区县\s]/g, '').trim();
	if (!clean) return null;
	if (CITY_PRESETS[clean]) return CITY_PRESETS[clean];
	for (const [k, v] of Object.entries(CITY_PRESETS)) {
		if (clean.includes(k) || k.includes(clean)) return v;
	}
	return null;
}

const ENV_CACHE_KV_KEY = 'presence.environment.cache';

export class EnvironmentSenseEngine {
	constructor({ db = null, getConfig = () => ({}), fetchImpl = globalThis.fetch, eventBus = null, now = () => Date.now(), log = () => {} } = {}) {
		this.db = db;
		this.getConfig = getConfig;
		this.fetchImpl = fetchImpl;
		this.eventBus = eventBus;
		this.now = now;
		this.log = log;
		this.cachedWeather = this.db ? getKv(this.db, ENV_CACHE_KV_KEY, null) : null;
		this.lastFetchedAt = Number(this.cachedWeather?.fetchedAt || 0);
		this.lastError = '';
	}

	_cfg() {
		const p = this.getConfig?.()?.presence ?? {};
		return {
			enabled: p.enabled !== false,
			weatherEnabled: p.weatherEnabled === true,
			weatherCity: String(p.weatherCity || '').trim(),
			weatherLat: p.weatherLat ?? null,
			weatherLon: p.weatherLon ?? null,
			weatherCacheMin: Math.max(5, Math.min(180, Math.floor(Number(p.weatherCacheMin) || 30))),
			solarTermsEnabled: p.solarTermsEnabled !== false
		};
	}

	async refreshWeather({ force = false, city = '', lat = null, lon = null } = {}) {
		const cfg = this._cfg();
		const ts = this.now();
		const d = new Date(ts);
		const solarTerm = computeSolarTerm(d);
		const dayPhase = computeDayPhase(d, this.cachedWeather?.sunrise || '', this.cachedWeather?.sunset || '');
		if (!force && (!cfg.enabled || !cfg.weatherEnabled)) {
			return { ok: true, skipped: true, reason: 'weather_disabled', solarTerm, dayPhase, weather: this.cachedWeather };
		}
		const loc = resolveCityCoords(city || cfg.weatherCity, lat ?? cfg.weatherLat, lon ?? cfg.weatherLon);
		if (!loc) {
			return { ok: false, reason: 'missing_location', solarTerm, dayPhase, weather: this.cachedWeather };
		}
		const ttlMs = cfg.weatherCacheMin * 60_000;
		if (!force && this.cachedWeather && this.cachedWeather.city === loc.name && (ts - this.lastFetchedAt) < ttlMs) {
			return { ok: true, cached: true, solarTerm, dayPhase, weather: this.cachedWeather };
		}
		if (typeof this.fetchImpl !== 'function') {
			return { ok: false, reason: 'fetch_unavailable', solarTerm, dayPhase, weather: this.cachedWeather };
		}
		const prevTemp = Number.isFinite(Number(this.cachedWeather?.tempC)) && this.cachedWeather?.city === loc.name
			? Number(this.cachedWeather.tempC)
			: null;
		try {
			const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(loc.lat)}&longitude=${encodeURIComponent(loc.lon)}&current=temperature_2m,apparent_temperature,weather_code,precipitation,wind_speed_10m&daily=sunrise,sunset&timezone=auto`;
			const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(5000) });
			if (!res || !res.ok) {
				throw new Error(`HTTP ${res?.status ?? 0}`);
			}
			const json = await res.json();
			const cur = json?.current ?? {};
			const code = Number(cur.weather_code ?? -1);
			const meta = WMO_WEATHER_MAP[code] ?? { label: '多云/未知', ambiance: 'cloudy', moodTint: '平常' };
			const tempC = Number.isFinite(Number(cur.temperature_2m)) ? Number(Number(cur.temperature_2m).toFixed(1)) : null;
			const apparentC = Number.isFinite(Number(cur.apparent_temperature)) ? Number(Number(cur.apparent_temperature).toFixed(1)) : null;
			const tempDropC = (prevTemp !== null && tempC !== null) ? Number((prevTemp - tempC).toFixed(1)) : 0;
			const sunrise = Array.isArray(json?.daily?.sunrise) ? String(json.daily.sunrise[0] || '') : '';
			const sunset = Array.isArray(json?.daily?.sunset) ? String(json.daily.sunset[0] || '') : '';
			const nextDayPhase = computeDayPhase(d, sunrise, sunset);

			const snapshot = {
				city: loc.name,
				lat: loc.lat,
				lon: loc.lon,
				weatherCode: code,
				label: meta.label,
				ambiance: meta.ambiance,
				moodTint: meta.moodTint,
				tempC,
				apparentC,
				precipitationMm: Number(cur.precipitation || 0),
				windSpeedKmh: Number(cur.wind_speed_10m || 0),
				sunrise,
				sunset,
				tempDropC,
				tempDropAlert: tempDropC >= 5,
				fetchedAt: ts
			};
			this.cachedWeather = snapshot;
			this.lastFetchedAt = ts;
			this.lastError = '';
			if (this.db) {
				try { setKv(this.db, ENV_CACHE_KV_KEY, snapshot, ts); } catch { /* ignore */ }
			}
			this.eventBus?.emit?.('environment', {
				city: snapshot.city,
				label: snapshot.label,
				ambiance: snapshot.ambiance,
				tempC: snapshot.tempC,
				apparentC: snapshot.apparentC,
				tempDropAlert: snapshot.tempDropAlert,
				solarTerm: solarTerm.current,
				dayPhase: nextDayPhase
			});
			return { ok: true, solarTerm, dayPhase: nextDayPhase, weather: snapshot };
		} catch (err) {
			this.lastError = String(err?.message || err || 'weather_fetch_failed').slice(0, 100);
			this.log('warn', `[fish-core][environment] 天气刷新失败: ${this.lastError}`);
			return { ok: false, reason: this.lastError, solarTerm, dayPhase, weather: this.cachedWeather };
		}
	}

	status({ now = this.now() } = {}) {
		const cfg = this._cfg();
		const d = new Date(now);
		const solarTerm = computeSolarTerm(d);
		const dayPhase = computeDayPhase(d, this.cachedWeather?.sunrise || '', this.cachedWeather?.sunset || '');
		return {
			ok: true,
			enabled: cfg.enabled,
			weatherEnabled: cfg.weatherEnabled,
			solarTermsEnabled: cfg.solarTermsEnabled,
			city: this.cachedWeather?.city || cfg.weatherCity || '',
			solarTerm,
			dayPhase,
			dayPhaseZh: DAY_PHASE_ZH[dayPhase] || dayPhase,
			weather: this.cachedWeather,
			lastFetchedAt: this.lastFetchedAt,
			lastError: this.lastError,
			presets: Object.keys(CITY_PRESETS)
		};
	}

	renderContextHint({ scope = 'private', ownerId = 'user:master', isFocused = false, now = this.now() } = {}) {
		const cfg = this._cfg();
		if (!cfg.enabled || scope !== 'private' || ownerId !== 'user:master' || isFocused) return '';
		const d = new Date(now);
		const solarTerm = computeSolarTerm(d);
		const dayPhase = computeDayPhase(d, this.cachedWeather?.sunrise || '', this.cachedWeather?.sunset || '');
		const freshWeather = cfg.weatherEnabled && this.cachedWeather && (now - (this.cachedWeather.fetchedAt || this.lastFetchedAt)) <= 6 * 3600_000
			? this.cachedWeather
			: null;
		const showSolar = cfg.solarTermsEnabled && solarTerm.isExactDay;
		if (!freshWeather && !showSolar) return '';

		const segs = [];
		segs.push(`时段「${DAY_PHASE_ZH[dayPhase] || dayPhase}」`);
		if (cfg.solarTermsEnabled) {
			segs.push(solarTerm.isExactDay ? `今天是二十四节气「${solarTerm.current}」（${solarTerm.cue}）` : `节气「${solarTerm.current}」期`);
		}
		if (freshWeather) {
			const tempPart = freshWeather.tempC !== null ? ` ${freshWeather.tempC}°C（体感 ${freshWeather.apparentC ?? freshWeather.tempC}°C）` : '';
			const dropPart = freshWeather.tempDropAlert ? ` · 较上次降温 ${freshWeather.tempDropC}°C（可顺口提醒添衣）` : '';
			segs.push(`${freshWeather.city}天气预报：${freshWeather.label}${tempPart}${dropPart}`);
		}
		return `[客观气象与节气感知 · 仅可作客观天气/节气关心，严禁假装自己亲眼看见窗外实景] ${segs.join(' · ')}。`;
	}
}
