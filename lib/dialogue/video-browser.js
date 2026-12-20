/** Bounded, local-only browser transport for an explicitly selected video tab. */
import { setTimeout as wait } from 'node:timers/promises';
import { isLoopbackHost } from './mentor-sparring.js';
import { videoPageAction } from './video-page.js';

const abort = reason => { throw new VideoPageError(reason); };
export class VideoPageError extends Error {}

function pageCommand(url, request, signal, wsFactory) {
	return new Promise((resolve, reject) => {
		const socket = wsFactory(url);
		let settled = false;
		function finish(result, error) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener('abort', cancelled);
			try { socket.close(); } catch { /* closed */ }
			if (error) reject(new VideoPageError(error));
			else resolve(result);
		}
		const cancelled = () => finish(null, 'stopped');
		const timer = setTimeout(() => finish(null, 'browser'), 5000);
		signal.addEventListener('abort', cancelled, { once: true });
		socket.addEventListener('error', () => finish(null, 'browser'));
		socket.addEventListener('close', () => finish(null, 'browser'));
		socket.addEventListener('message', e => {
			try {
				const msg = JSON.parse(String(e.data));
				if (msg.id !== 1) return;
				const value = msg.result?.result?.value;
				if (msg.error || msg.result?.exceptionDetails || !value) return finish(null, 'page');
				finish(value, value.ok === true ? '' : value.reason || 'page');
			} catch { finish(null, 'page'); }
		});
		const send = () => {
			if (signal.aborted || settled) return cancelled();
			try {
				socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
					expression: `(${videoPageAction.toString()})(${JSON.stringify(request)})`, returnByValue: true
				} }));
			} catch { finish(null, 'browser'); }
		};
		if (socket.readyState === 1) send();
		else socket.addEventListener('open', send, { once: true });
	});
}

export class VideoBrowser {
	constructor({ getConfig, fetchImpl = globalThis.fetch, wsFactory = url => new WebSocket(url), delay = wait }) {
		this.getConfig = getConfig;
		this.fetch = fetchImpl;
		this.wsFactory = wsFactory;
		this.delay = delay;
	}

	endpoint() {
		const config = this.getConfig();
		if (config.learning?.socialFeed?.enableChromeTabRead === false) abort('disabled');
		const host = config.mentor?.chromeHost || '127.0.0.1';
		const port = Number(config.mentor?.chromePort || 9222);
		if (!isLoopbackHost(host) || !Number.isInteger(port) || port < 1024 || port > 65535) abort('browser');
		return `http://${host.includes(':') ? '[::1]' : host}:${port}`;
	}

	async _list(signal) {
		const endpoint = this.endpoint();
		const res = await this.fetch(endpoint + '/json/list', { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
		if (!res.ok) abort('browser');
		const targets = await res.json();
		if (!Array.isArray(targets)) abort('browser');
		return targets.flatMap(t => {
			if (t?.type !== 'page' || !t.id) return [];
			const { platform } = videoPageAction({ action: 'classify', url: t.url });
			if (!platform) return [];
			return [{ id: t.id, platform, title: String(t.title || '').slice(0, 100), endpoint, socket: t.webSocketDebuggerUrl }];
		});
	}

	async list(signal) {
		return (await this._list(signal)).map(({ id, platform, title }) => ({ id, platform, title }));
	}

	async connect(id, signal) {
		const tab = (await this._list(signal)).find(t => t.id === id);
		if (!tab) abort('changed');
		const url = new URL(tab.socket);
		if (url.protocol !== 'ws:' || !isLoopbackHost(url.hostname) || url.port !== new URL(tab.endpoint).port ||
			url.username || url.password || url.pathname !== `/devtools/page/${id}`) abort('browser');
		const { platform } = tab;
		const call = async (action, expected, extra = {}, guard = () => {}) => {
			guard();
			if (signal.aborted || this.endpoint() !== tab.endpoint) abort('stopped');
			return pageCommand(tab.socket, { action, platform, expected: expected && { account: expected.account, videoId: expected.videoId }, ...extra }, signal, this.wsFactory);
		};
		const pause = ms => this.delay(ms, undefined, { signal });
		return {
			platform, id,
			inspect: expected => call('inspect', expected),
			async frames(expected, guard) {
				const result = [];
				let last = -1;
				for (let i = 0; i < 3; i++) {
					if (i) await pause(1100);
					const { frame, time, paused } = await call('frame', expected, {}, guard);
					if (!frame?.startsWith('/9j/') || frame.length > 650000 || !Number.isFinite(time)) abort('no_pixels');
					if (time < last) abort('changed');
					if (time > last) result.push({ data: frame, time: Math.round(time * 10) / 10 });
					last = time;
					if (paused) break;
				}
				return result;
			},
			async next(expected, guard, nextId) {
				const moved = await call('next', expected, { nextId }, guard);
				for (let i = 0; i < 8; i++) {
					await pause(600);
					let state;
					try { state = await call('afterNext', expected, {}, guard); }
					catch (err) { if (['page', 'player', 'no_video_id'].includes(err.message)) continue; throw err; }
					if (state.videoId === expected.videoId) continue;
					if (moved.nextId && state.videoId !== moved.nextId) abort('changed');
					await pause(500);
					return call('inspect', state, {}, guard);
				}
				abort('no_next');
			},
			async publish(expected, { reply, text }, guard, beforeClick) {
				const before = await call('inspect', expected, {}, guard);
				if (!expected.account) abort('login');
				if (before.comments.some(c => c.own && c.content === text)) abort('duplicate');
				if (reply) {
					await call('reply', expected, { reply }, guard);
					await pause(400);
				}
				await call('fill', expected, { reply, text }, guard);
				await pause(280);
				await call('ready', expected, { reply, text }, guard);
				guard();
				beforeClick(); // persisted once before dispatch; no retry on an ambiguous browser result
				await call('submit', expected, { reply, text }, guard);
				const previous = new Set(before.comments.map(c => c.id));
				for (let i = 0; i < 6; i++) {
					await pause(750);
					const state = await call('inspect', expected, {}, guard);
					const receipt = state.comments.find(c => c.own && c.content === text && !previous.has(c.id) &&
						(reply ? c.parentId === reply.id : !c.parentId && !c.nested));
					if (receipt) return { id: receipt.id };
				}
				return false;
			}
		};
	}
}
