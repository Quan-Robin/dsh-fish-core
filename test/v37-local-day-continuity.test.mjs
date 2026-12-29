import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/memory/db.js';
import { recordEvent, addMemory, forgetMemory } from '../lib/memory/store.js';
import { DiaryWriter } from '../lib/dialogue/life-loop.js';
import { EpisodeRollupStore } from '../lib/memory/rollups.js';
import { runLegacyDataUpgrade } from '../lib/memory/legacy-upgrade.js';

// Node runs each suite in an isolated process. Restore TZ even on assertion failure.
function inZone(t, zone) {
	const original = process.env.TZ;
	process.env.TZ = zone;
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => {
		if (original === undefined) delete process.env.TZ;
		else process.env.TZ = original;
		db.close();
	});
	return db;
}

for (const [zone, dateKey, next, hours] of [
	['UTC', '2026-06-03', '2026-06-04', 24],
	['Asia/Shanghai', '2026-06-03', '2026-06-04', 24],
	['America/New_York', '2026-03-08', '2026-03-09', 23],
	['America/New_York', '2026-11-01', '2026-11-02', 25]
]) {
	test(`本地日界 ${zone} ${hours}h：日记、默认昨日日结与撤回保持原始归属`, async t => {
		const db = inZone(t, zone);
		const start = Date.parse(dateKey + 'T00:00:00');
		const end = Date.parse(next + 'T00:00:00');
		assert.equal(end - start, hours * 3_600_000);
		const now = () => end + 15 * 60_000;
		const say = (content, at) => recordEvent(db, { channelId: 'dsh:main', content, now: at });
		say('前一晚的纸鹤', start - 1);
		say('开门时的风铃', start);
		const sourceEventId = say('打烊时的蓝船', end - 1);
		const { id } = addMemory(db, { sourceEventId, content: '打烊时的蓝船', kind: 'episode', bypassGate: true, now: end - 1 });
		assert.ok(id);
		say('次日的新邮票', end);
		const diary = new DiaryWriter(db, { now });
		const book = new EpisodeRollupStore(db, { now });
		const out = await diary.ensureDailyDiaries({ lookbackDays: 1, includeQuietToday: false });
		assert.deepEqual(out.writtenDates, [dateKey]);
		const day = await book.rollupDayFromLedger();
		assert.equal(day.dateKey, dateKey);
		for (const text of [db.prepare('SELECT body FROM memory_notes').get().body, day.text]) {
			assert.match(text, /风铃/);
			assert.match(text, /蓝船/);
			assert.doesNotMatch(text, /纸鹤|邮票/);
		}
		const [row] = book.list();
		assert.deepEqual([row.from_ts, row.to_ts], [start, end - 1]);
		// A host timezone change must not drop the other source or import a new one.
		process.env.TZ = 'Pacific/Honolulu';
		forgetMemory(db, id, now());
		assert.match(book.renderSkeleton(), /风铃/);
		assert.doesNotMatch(book.renderSkeleton(), /蓝船|纸鹤|邮票/);
	});
}

test('回拨长日 23:30 补昨天，不重复今天；非法日期不写入安静日记', async t => {
	const db = inZone(t, 'America/New_York');
	const now = () => Date.parse('2026-11-01T23:30:00');
	recordEvent(db, { content: '昨天织的围巾', now: Date.parse('2026-10-31T23:59:00') });
	recordEvent(db, { content: '刚刚学会收针', now: now() });
	const diary = new DiaryWriter(db, { now });
	assert.deepEqual((await diary.ensureDailyDiaries({ lookbackDays: 1 })).writtenDates, ['2026-10-31', '2026-11-01']);
	const opts = { dateKey: '2026-02-30', allowQuietDay: true };
	assert.equal(diary.writeDailyDiary(opts).written, false);
	assert.equal((await diary.writeDailyDiaryAsync(opts)).written, false);
	assert.equal(db.prepare('SELECT count(*) n FROM memory_notes').get().n, 2);
});

test('离线旧库回填与在线日结使用同一天，私聊和群聊分别取材', async t => {
	const db = inZone(t, 'UTC');
	const at = Date.parse('2026-12-31T23:59:59Z');
	recordEvent(db, { channelId: 'dsh:main', content: '私聊等跨年', now: at });
	recordEvent(db, { channelId: 'group:synthetic', content: '群里在听钟声', now: at });
	await runLegacyDataUpgrade(db, { now: at + 2000 });
	const rows = db.prepare('SELECT period_key, text FROM episode_rollups ORDER BY scope').all();
	assert.deepEqual(rows.map(r => r.period_key), ['2026-12-31', '2026-12-31']);
	assert.match(rows[0].text, /钟声/);
	assert.doesNotMatch(rows[0].text, /跨年/);
	assert.match(rows[1].text, /跨年/);
	assert.doesNotMatch(rows[1].text, /钟声/);
});
