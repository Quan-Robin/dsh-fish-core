/**
 * sleep.js —— 睡压单调积累与睡眠清除模型（醒着单调升高，仅靠睡眠清零）。
 *
 * 规则：
 * - sleepPressure >= 1.0 强制触发入睡；
 * - 睡眠中持续清除，sleepPressure <= 0.15 且过起床窗则自然醒来。
 */
import { isInScheduledSleepWindow } from './circadian.js';

const clampSleep = (v) => Math.max(0, Math.min(1.4, Number(v) || 0));

export function stepSleepPressure(state = {}, {
	dtMinutes = 15,
	minutesOfDay = 720,
	schedule = null,
	overdraftSleep = false
} = {}) {
	const dtH = Math.max(0, Number(dtMinutes) || 0) / 60;
	let pressure = clampSleep(state.sleepPressure ?? 0.12);
	let asleep = Boolean(state.isAsleep);
	const inSleepWin = schedule ? isInScheduledSleepWindow(minutesOfDay, schedule) : (minutesOfDay < 450 || minutesOfDay >= 1410);

	let wokeUp = false;
	let fellAsleep = false;

	if (asleep) {
		// 睡眠清除睡压（约 7.5 小时从 1.0 清到 <= 0.15）
		pressure = clampSleep(pressure - dtH * 0.13);
		const wakeTarget = Number(schedule?.wakeMinute ?? 495);
		const pastWake = minutesOfDay >= wakeTarget && minutesOfDay < 1320;
		if (pressure <= 0.15 && (pastWake || !inSleepWin)) {
			asleep = false;
			wokeUp = true;
		}
	} else {
		// 清醒期间绝对单调升高，不因任何空闲回血伪降低
		pressure = clampSleep(pressure + dtH * 0.0625);
		if (overdraftSleep || pressure >= 1.0 || (inSleepWin && pressure >= 0.72)) {
			asleep = true;
			fellAsleep = true;
		}
	}

	return {
		sleepPressure: Number(pressure.toFixed(4)),
		isAsleep: asleep,
		fellAsleep,
		wokeUp,
		sleepDebt: Number(Math.max(0, pressure - 0.85).toFixed(4))
	};
}
