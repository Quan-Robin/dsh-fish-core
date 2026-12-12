/**
 * flow.js —— 心流沉浸度（engagement）与饱腹度（satiety）自然收手双曲线。
 */

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

export function stepFlowState(prevFlow = null, {
	dtMinutes = 15,
	sleepPressure = 0.2,
	newAction = null
} = {}) {
	if (newAction) {
		return {
			active: true,
			eventId: newAction.id,
			title: newAction.title,
			slot: newAction.slot || '',
			kind: newAction.kind || 'routine',
			source: newAction.source || 'tick',
			elapsedMin: dtMinutes,
			fatigueCapMin: newAction.kind === 'social' ? 60 : 75,
			engagement: 0.62,
			satiety: 0.18,
			stoppedReason: ''
		};
	}

	if (!prevFlow || !prevFlow.active) {
		return {
			active: false,
			eventId: '',
			title: '',
			slot: '',
			kind: '',
			source: '',
			elapsedMin: 0,
			fatigueCapMin: 75,
			engagement: 0,
			satiety: 0,
			stoppedReason: prevFlow?.stoppedReason || ''
		};
	}

	const nextElapsed = Number(prevFlow.elapsedMin || 0) + Math.max(1, Number(dtMinutes) || 15);
	const dtH = Math.max(1, Number(dtMinutes) || 15) / 60;
	// 沉浸度呈拱形（前半段略升后回落），饱腹度随时间累积上升
	const engagement = clamp01((prevFlow.engagement ?? 0.6) + (nextElapsed <= 30 ? 0.08 : -0.14 * dtH * 4));
	const satiety = clamp01((prevFlow.satiety ?? 0.18) + dtH * 0.85);

	if (Number(sleepPressure) > 0.90) {
		return { ...prevFlow, active: false, elapsedMin: nextElapsed, engagement, satiety, stoppedReason: 'sleep_pressure_high' };
	}
	if (satiety >= 0.85 || nextElapsed >= Number(prevFlow.fatigueCapMin || 75)) {
		return { ...prevFlow, active: false, elapsedMin: nextElapsed, engagement, satiety, stoppedReason: 'satiated_naturally' };
	}

	return {
		...prevFlow,
		active: true,
		elapsedMin: nextElapsed,
		engagement: Number(engagement.toFixed(4)),
		satiety: Number(satiety.toFixed(4)),
		stoppedReason: ''
	};
}
