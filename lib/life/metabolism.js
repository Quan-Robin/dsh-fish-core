/**
 * metabolism.js —— Token 血糖代谢模型（4 档资源态势，过耗透支直接触发休息/睡眠）。
 */
import { dateKeyOf } from '../models/router.js';

export function evaluateTokenMetabolism({
	db = null,
	dayKey = dateKeyOf(Date.now()),
	dailyBudgetTokens = 1_200_000,
	spentTokens = null
} = {}) {
	let usedTokens = Number.isFinite(Number(spentTokens)) && spentTokens !== null ? Number(spentTokens) : 0;
	if ((spentTokens === null || spentTokens === undefined) && db) {
		try {
			const row = db.prepare(`
				SELECT COALESCE(SUM(uncached_input_tokens + output_tokens + cache_read_tokens * 0.15), 0) AS weighted_tokens
				FROM usage_daily
				WHERE date_key = ?
			`).get(String(dayKey));
			usedTokens = Number(row?.weighted_tokens ?? 0);
		} catch {
			usedTokens = 0;
		}
	}

	const budget = Math.max(10_000, Number(dailyBudgetTokens) || 1_200_000);
	const remainingRatio = Math.max(0, 1 - usedTokens / budget);

	let tier = 'abundant';
	let forceSleep = false;
	if (remainingRatio <= 0) {
		tier = 'overdraft';
		forceSleep = true;
	} else if (remainingRatio < 0.30) {
		tier = 'low';
	} else if (remainingRatio <= 0.70) {
		tier = 'tight';
	}

	return {
		dayKey,
		usedTokens: Math.round(usedTokens),
		budgetTokens: budget,
		remainingRatio: Number(remainingRatio.toFixed(4)),
		tier,
		forceSleep
	};
}
