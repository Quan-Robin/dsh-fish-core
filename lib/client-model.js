/**
 * client-model.js —— dsh-fish-core 控制台状态卡片汇总纯逻辑（供服务端与单元测试复用）。
 */
const PREFIX = '/api/plugins/fish-core';

export function buildPanelHtmlSnapshot(statusData = {}, xrayData = null) {
	const qq = statusData.qq ?? {};
	const antiBan = qq.antiBan ?? {};
	const usage = statusData.usage ?? {};
	const emb = statusData.embedding ?? {};
	const proactive = statusData.proactive ?? {};
	const learning = statusData.learning ?? {};
	const sidecars = statusData.sidecars ?? {};
	const caps = statusData.qqCapabilities ?? {};
	const mw = statusData.memewiki ?? {};
	const media = statusData.media ?? {};

	return {
		title: 'dsh-fish-core · 控制台',
		lifeSummary: statusData.life ?? null,
		alertsCount: Number(statusData.alertsCount ?? 0),
		conservativeMode: Boolean(statusData.conservativeMode),
		cards: [
			{
				id: 's5',
				label: 'S5 模型路由与缓存',
				summary: `策略=${statusData.models?.strategy ?? 's5_hybrid'} | 缓存命中=${Math.round((usage.cacheHitRate ?? 0) * 100)}% | 今日花费=¥${usage.totalCostCny ?? 0}${statusData.life ? ` | ${statusData.life.isAsleep ? '睡眠中' : '清醒'}(困意${Math.round((statusData.life.sleepPressure ?? 0) * 100)}%)` : ''}`
			},
			{
				id: 'qq',
				label: 'QQ 私聊与防封风控',
				summary: `连接=${qq.connection?.connected ? '在线' : '离线'} | 风控熔断=${antiBan.tripped ? '已熔断冻结' : '正常'} | 近1h气泡=${antiBan.globalLastHourCount ?? 0}`
			},
			{
				id: 'qq_groups',
				label: 'QQ 群聊与屏蔽防火墙',
				summary: `群聊=${qq.groupsEnabled ? '开启' : '关闭'} | 允许群=${qq.groupAllowCount ?? 0} | 屏蔽群=${qq.groupBlockCount ?? 0} | 屏蔽人=${qq.userBlockCount ?? 0} | 禁言群=${(antiBan.mutedGroups ?? []).length}`
			},
			{
				id: 'embed',
				label: '本地 Vulkan 向量 (18082)',
				summary: `模型=${emb.model ?? '未配置'} | 端点=${emb.baseURL ?? ''} | 最近探测=${emb.lastProbe?.ok ? `正常(${emb.lastProbe.dim}维 ${emb.lastProbe.latencyMs}ms)` : (emb.lastProbe?.error ?? '未探测')}`
			},
			{
				id: 'media',
				label: '本地生图 (8188) 与语音 (9881/9882)',
				summary: `生图=${media.comfy?.enabled !== false ? media.comfy?.unet ?? 'Krea2' : '关闭'} | 语音=${media.voice?.enabled !== false ? `${media.voice?.ttsVoice ?? 'dayu'} (余${media.voice?.ttsLeft ?? 0}次)` : '关闭'}`
			},
			{
				id: 'memewiki',
				label: '集成梗维基 (7,142 词条)',
				summary: `词库=${mw.available ? `${mw.total}条` : '未加载'} | 自动预查=${mw.autoInject !== false ? '开启' : '关闭'} | 串子程度=${mw.trollLevel ?? 80}/100`
			},
			{
				id: 'ecosystem',
				label: '世界书 / 主动唤醒 / 归档库',
				summary: `活跃闹钟=${proactive.activeAlarms ?? 0} | 冷场暂停=${proactive.pausedAlarms ?? 0} | 今日主动=${proactive.dailySent ?? 0}`
			},
			{
				id: 'learning_shield',
				label: '群学习防污染与屏蔽其他鱼',
				summary: `学习主通道=${learning.groupPrimary !== false ? '群聊' : '群聊+私聊'} | 手动屏蔽鱼=${learning.manualShielded ?? 0} | 自动识别鱼=${learning.autoShielded ?? 0} | 拦截污染消息=${(learning.blockedBotMessages ?? 0) + (learning.blockedSlopLines ?? 0)} | 已采净语料=${learning.observedLines ?? 0}`
			},
			{
				id: 'sidecars',
				label: '边车管家与独立补丁 (18082 + 自有连接引擎)',
				summary: `向量进程=${sidecars.embedServer?.running ? `运行中(${sidecars.embedServer.pid})` : '未托管'} | 自有连接引擎=${qq.connection?.backend ?? 'onebot_ws'} | 可选补丁=${sidecars.patches?.count ?? 8}项 | QQ ${caps.targetQqVersion ?? '9.9.19.34740'} 能力=${caps.totalActions ?? 0}项`
			},
			{
				id: 'xray',
				label: '最近轮 Prompt X-Ray & Turn Memory Bar',
				summary: xrayData
					? `场景=${xrayData.sceneFrame?.scene} | 模型=${xrayData.route?.model} | 召回=${xrayData.recalledIds?.length ?? 0}条 (过滤低分${xrayData.droppedLowScoreCount ?? 0}条) | 世界书=${xrayData.worldbookHitIds?.length ?? 0} | 向量=${xrayData.vecStatus}`
					: '暂无对话轮次记录',
				receipt: xrayData?.receipt ?? null
			}
		]
	};
}

export async function fetchPanelState(fetchImpl = globalThis.fetch) {
	const [stRes, xrRes] = await Promise.all([
		fetchImpl(`${PREFIX}/status`),
		fetchImpl(`${PREFIX}/xray`)
	]);
	const status = await stRes.json();
	const xray = await xrRes.json();
	return buildPanelHtmlSnapshot(status, xray.xray);
}
