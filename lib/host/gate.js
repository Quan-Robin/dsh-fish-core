/**
 * gate.js —— 插件启动诊断路由闸门。
 *
 * 在任何数据库或网络初始化之前第一时间挂载到 /api/plugins/fish-core，
 * 确保即使后续某一步骤失败，设置页与诊断接口也不会 404，能明确看到卡在哪一步。
 */

export const ROUTE_PREFIX = '/api/plugins/fish-core';

export function mountApiGate(ctx, log = () => {}, hostDepsNotes = []) {
	const state = {
		phase: 'starting',
		step: 'init',
		index: 0,
		total: 0,
		error: null,
		startedAt: Date.now(),
		readyAt: null,
		hostDepsNotes: Array.isArray(hostDepsNotes) ? [...hostDepsNotes] : []
	};

	let downstreamHandler = null;

	const sendJson = (res, statusCode, body) => {
		const payload = JSON.stringify(body);
		res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
		res.end(payload);
	};

	const handler = async (req, res) => {
		const rawUrl = String(req?.url ?? '/');
		const pathOnly = rawUrl.split('?')[0];
		const subPath = pathOnly.startsWith(ROUTE_PREFIX)
			? (pathOnly.slice(ROUTE_PREFIX.length) || '/')
			: pathOnly;

		if (subPath === '/health' || subPath === '/gate') {
			return sendJson(res, state.phase === 'failed' ? 500 : 200, {
				ok: state.phase === 'ready',
				...state
			});
		}

		if (state.phase !== 'ready' || typeof downstreamHandler !== 'function') {
			return sendJson(res, state.phase === 'failed' ? 500 : 503, {
				ok: false,
				phase: state.phase,
				step: state.step,
				index: state.index,
				total: state.total,
				error: state.error,
				hostDepsNotes: state.hostDepsNotes
			});
		}

		try {
			return await downstreamHandler(req, res, subPath);
		} catch (err) {
			log('error', `[fish-core] 路由处理异常 (${subPath}): ${err?.stack ?? err}`);
			return sendJson(res, 500, {
				ok: false,
				error: String(err instanceof Error ? err.message : err)
			});
		}
	};

	if (ctx?.webServer && typeof ctx.webServer.register === 'function') {
		const doRegister = () => ctx.webServer.register({
			kind: 'prefix',
			path: ROUTE_PREFIX,
			handler
		});
		if (typeof ctx.effect === 'function') {
			ctx.effect(() => {
				const d = doRegister();
				return typeof d === 'function' ? d : (typeof d?.dispose === 'function' ? () => d.dispose() : undefined);
			}, 'dsh-fish-core: api-gate');
		} else {
			doRegister();
		}
	}

	return {
		state,
		handler,
		setTotal(n) {
			state.total = Number(n) || 0;
		},
		step(name) {
			state.index += 1;
			state.step = String(name);
		},
		ready(nextHandler) {
			downstreamHandler = nextHandler;
			state.phase = 'ready';
			state.readyAt = Date.now();
		},
		fail(err) {
			state.phase = 'failed';
			state.error = String(err instanceof Error ? (err.message || err.stack) : err);
		}
	};
}
