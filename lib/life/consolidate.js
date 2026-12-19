/**
 * consolidate.js —— 入睡巩固批处理（低成本汇总当天事件、审查 open_loops 可行性、结转心境与双日记）。
 */
import { writeDualDiary } from './private.js';
import { recordNocturnalThought } from '../persona/inner-life.js';
import { getKv, setKv } from '../memory/db.js';
import { dateKeyOf } from '../models/router.js';
import { listActiveCapturesForReplay } from '../cognition/synaptic-tag.js';

export function runSleepConsolidation({
	db = null,
	now = Date.now(),
	dayKey = dateKeyOf(now),
	affectEngine = null,
	ownerId = 'user:master'
} = {}) {
	if (!db) return { ok: false, reason: 'no_db' };

	const guardKey = `life.consolidated.${dayKey}`;
	if (getKv(db, guardKey, false)) {
		return { ok: true, skipped: true, reason: 'already_consolidated', dayKey };
	}

	const events = db.prepare(`
		SELECT kind, title, detail, mood_delta FROM life_events
		WHERE day_key = ? AND witnessed = 1 AND created_at <= ?
		  AND source NOT GLOB 'db:open_loops:*' AND source NOT GLOB 'db:preference_ledger:*'
		  AND kind <> 'sleep' ORDER BY created_at ASC LIMIT 30
	`).all(String(dayKey), now);

	const expiredLoops = db.prepare(`
		UPDATE open_loops
		SET status = 'expired', updated_at = ?
		WHERE owner_id = ? AND scope = 'private' AND status = 'open' AND due_at > 0 AND due_at < ?
	`).run(now, ownerId, now - 14 * 86_400_000).changes;

	const summaryTitles = events.slice(0, 4).map((e) => e.title).filter(Boolean);
	const publicSummary = summaryTitles.length > 0
		? `今天零散做了这几件小事：${summaryTitles.join('、')}`
		: '今天安安静静窝着，没折腾太多事。';

	const openLoopSample = ownerId === 'user:master' && db.prepare("SELECT topic FROM open_loops WHERE owner_id = ? AND scope = 'private' AND status = 'open' ORDER BY updated_at DESC LIMIT 1").get(ownerId);
	const privThought = openLoopSample?.topic
		? `睡前还在心里惦记着「${openLoopSample.topic}」，明儿有空再接茬。`
		: '临睡前脑子慢慢安静下来，明天再慢慢晃。';

	const diary = writeDualDiary(db, {
		ownerId,
		dayKey,
		publicSummary,
		publicBody: `${publicSummary}。`,
		privateThought: privThought,
		moodTint: events.length > 0 ? '安稳归位' : '平静独处',
		now
	});

	if (openLoopSample?.topic) {
		recordNocturnalThought(db, { kind: 'sleep_review', content: privThought, now });
	}

	// 结转残余心境：适度向平稳回拉 20%，并真正持久化写回情绪状态
	let residualMoodPct = 60;
	let residualMoodApplied = false;
	if (affectEngine) {
		try {
			const cur = affectEngine.loadState(ownerId);
			residualMoodPct = Math.round(0.8 * Number(cur.moodPct ?? 60) + 0.2 * 60);
			const nextValence = Number(Math.max(-0.5, Math.min(0.92, (residualMoodPct - 50) / 52)).toFixed(3));
			if (typeof affectEngine.saveState === 'function') {
				affectEngine.saveState({
					...cur,
					moodPct: residualMoodPct,
					valence: nextValence,
					updatedAt: now
				}, ownerId);
				residualMoodApplied = true;
			}
		} catch { /* ignore */ }
	}

	// 睡眠期轻量重放：仅对两端原子均活跃且未撤销的 C1 捕获边更新次日简报优先级
	let replayedCaptures = [];
	try {
		replayedCaptures = listActiveCapturesForReplay(db, { ownerId, now, limit: 4 });
		if (replayedCaptures.length > 0) {
			setKv(db, `cognition.sleep_replay.${ownerId}`, replayedCaptures, now);
		} else {
			setKv(db, `cognition.sleep_replay.${ownerId}`, [], now);
		}
	} catch { /* ignore */ }

	setKv(db, guardKey, true, now);
	return {
		ok: true,
		dayKey,
		eventsCount: events.length,
		expiredLoops,
		residualMoodPct,
		residualMoodApplied,
		replayedCaptures: replayedCaptures.length,
		publicNoteId: diary.publicNote?.id ?? '',
		privateEventId: diary.privateEntry?.id ?? ''
	};
}
