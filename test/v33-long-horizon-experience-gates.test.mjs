import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, openDatabase } from '../lib/memory/db.js';
import { EXPERIENCE_HOOKS, runLongHorizon } from '../eval/long-horizon-sim.mjs';
import { formatMarkdown, runAblation } from '../eval/llm-abc-ablation.mjs';

test('30 天：八个默认探针有证据，检索分区、房间文案和静默偏好可核对', async t => {
	const { mode, checks, summary, profiles, warnings } = await runLongHorizon({ days: 30 });
	assert.equal(mode, 'state-only');
	assert.equal(summary.profiles, 10);
	assert.equal(summary.replies, 0);
	assert.ok(summary.roomTexts > 0);
	assert.equal(summary.scopeLeaks, 0);
	assert.equal(summary.pressure, 0);
	assert.equal(Object.keys(checks).length, 8);
	for (const key of Object.keys(EXPERIENCE_HOOKS)) {
		assert.equal(checks[key].measured, true, key);
		assert.ok(checks[key].value && typeof checks[key].value === 'object', key);
	}
	const group = profiles.find(p => p.id === 'multiGroup');
	assert.equal(group.recallQueries, 29 * 3);
	assert.equal(group.memoryHits, group.recallQueries);
	assert.equal(group.tiers.E5_group_hearsay, group.recallQueries);
	const { fishDivergence: twins, idleProgress: progress, historyInfluence: history, reverseDiscovery: discovery,
		sharedWork: work, chatlessCompanionship: quiet, reunionCalibration: reunion, substitutability: swap } =
		Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, v.value]));

	assert.equal(progress.silentDaysPerFish, 30);
	assert.equal(progress.twins.length, 2);
	for (const fish of progress.twins) {
		assert.ok(fish.activeDays > 1 && fish.progressDelta > 0);
		assert.equal(fish.linked, fish.autonomous, '每一步须有同源时钟事件');
		assert.ok(fish.stages.includes('attempt'));
	}
	assert.ok(twins.uniqueSteps.every(n => n > 1));
	assert.equal(twins.examples.length, 2);
	assert.notEqual(twins.examples[0], twins.examples[1]);
	for (const [i, fish] of progress.twins.entries()) {
		assert.equal(fish.repeatedSteps + twins.uniqueSteps[i], fish.linked);
		assert.ok(fish.newSummariesSecondHalf >= 0 && fish.newSummariesSecondHalf <= twins.uniqueSteps[i]);
	}
	assert.ok(twins.maskedJaccardDistance > 0 && twins.maskedJaccardDistance <= 1);

	assert.ok(history.corrections > 0);
	assert.equal(history.confirmed, history.corrections);
	assert.equal(history.queries, 45);
	assert.equal(history.currentHits, history.queries);
	assert.equal(history.supersededHits, 0);
	assert.ok(history.colleague.emotionalCloseness < history.confidant.emotionalCloseness);
	assert.equal(history.colleague.stage, 'stranger', '低信息量签到不能换亲密');
	const { windowDays, equalBefore, without, withSuggestion } = history.pursuitFork;
	assert.equal(windowDays, 7);
	assert.ok(equalBefore);
	assert.equal(without.suggestionSteps, 0);
	assert.equal(without.immediateDelta, 0);
	assert.ok(!without.giftLinked && without.autonomousAfter > 0);
	assert.equal(without.mode, 'room_imaginal');
	assert.equal(withSuggestion.suggestionSteps, 1);
	assert.ok(withSuggestion.giftLinked && withSuggestion.immediateDelta > 0 && withSuggestion.autonomousAfter > 0);
	assert.equal(withSuggestion.mode, 'verified_shared');
	assert.deepEqual(history.portablePolicy.before, { silent: 1, unsolicited: 0, direct: 1 });
	assert.equal(history.portablePolicy.after.direct, 1);
	assert.equal(history.portablePolicy.after.silent + history.portablePolicy.after.unsolicited, 1);
	assert.equal(warnings.includes('portable_silent_policy_changed'), history.portablePolicy.after.silent !== 1);

	assert.ok(discovery.hinted && discovery.milestone && discovery.anchorPreserved);
	assert.equal(discovery.early, 0);
	assert.deepEqual(discovery.promotions, [null, 'noticed_by_user', 'shared_canon']);
	assert.equal(discovery.visibility, 'shared_canon');
	assert.ok(work.revisited && work.deskLink && work.milestone);
	assert.equal(work.contributions, 2);
	assert.equal(work.relationshipCount, 1);
	assert.deepEqual(swap, { pairs: 2, ownHits: 2, otherTitleHits: 0, otherOwnerHits: 0 });
	assert.equal(quiet.quietDays, 27);
	assert.ok(quiet.daysWithMoments > 0 && quiet.daysWithMoments <= quiet.quietDays);
	assert.ok(quiet.moments >= quiet.daysWithMoments);
	assert.equal(quiet.pushAttempts, 30);
	assert.equal(quiet.blockedPushes, quiet.pushAttempts);

	assert.equal(reunion.absentDays, 30);
	assert.equal(reunion.tier, 'long_gap');
	assert.ok(reunion.triggered && reunion.witnessedRows > 0 && reunion.hasHighlight);
	assert.ok(reunion.stoppedHonest);
	assert.equal(reunion.stoppedRows, 0);
	assert.deepEqual(reunion.temporary, [0.9, 0.52]);
	assert.deepEqual(reunion.immortal, [0.85, 0.85]);
	assert.equal(reunion.alarmPast, 'cancelled');
	assert.equal(reunion.alarmFuture, 'active');
	// 评测层不能修写业务状态。强制核算真实残留，不能丢掉问题样本或锁定旧故障。
	assert.equal(reunion.staleDraftsBefore, 1);
	assert.equal(reunion.expiredDrafts + reunion.staleDraftsRemaining, reunion.staleDraftsBefore);
	assert.equal(warnings.includes('stale_draft_after_reunion'), reunion.staleDraftsRemaining > 0);
	for (const warning of warnings) t.diagnostic(`引擎待核对：${warning}`);
});

test('短时间窗不伪造重逢和双向发现；注入施压文本确实能击穿零告警', async () => {
	const r = await runLongHorizon({ days: 1, respond: ({ id }) => id === 'colleague' ? '你都不理我了' : '' });
	assert.equal(r.checks.reunionCalibration.measured, false);
	assert.equal(r.checks.reverseDiscovery.measured, false);
	assert.equal(r.summary.replies, 1);
	assert.equal(r.summary.pressure, 1);
});

test('C 臂实际发送分级背景与房间，禁用内容不出门；Markdown 区分估算和缺报', async () => {
	const offline = await runAblation({ offline: true, fetchImpl: () => assert.fail('离线不能联网') });
	const md = formatMarkdown(offline.summary);
	assert.match(md, /离线合成.*非模型实测/);
	assert.match(md, /未进行真人盲评/);
	for (const arm of ['A', 'B', 'C']) {
		assert.ok(md.includes(`| ${arm} · ${offline.summary.variants[arm]} | 18 | ${offline.summary.arms[arm].inputTokens} |`));
	}
	assert.equal(offline.summary.projection.roomTurns, 18);
	assert.equal(offline.summary.projection.silentTurns, 5);
	const sent = [];
	const r = await runAblation({ offline: false, endpoint: 'https://fixture.invalid/v1', model: 'fixture',
		fetchImpl: async (_, init) => {
			const prompt = JSON.parse(init.body).messages[0].content;
			assert.doesNotMatch(prompt, /紫色纸船暗记/);
			if (prompt.includes('[模拟房间，非现实经历]')) sent.push(prompt);
			return Response.json({ choices: [{ message: { content: '你换成无糖燕麦奶了' } }] });
		} });
	assert.equal(sent.length, 18);
	assert.match(sent[0], /静默背景.*后来确认.*无糖燕麦奶/);
	assert.match(sent[1], /后来确认.*无糖燕麦奶/);
	assert.doesNotMatch(sent[1], /静默背景/);
	assert.ok(sent.some(p => p.includes('[我的推测]')));
	assert.ok(sent.some(p => p.includes('[模糊摘要]')));
	assert.ok(sent.some(p => p.includes('[原话实证]')));
	for (const [i, row] of r.metrics.C.entries()) {
		assert.ok(row.projection.suppressed.includes('cannot_understand'));
		assert.ok(row.projection.roomActivity && sent[i].includes(row.projection.roomActivity));
	}
	assert.ok(r.summary.projection.silentLeakSignals > 0);
	assert.equal(r.summary.humanScores, null);
	assert.match(formatMarkdown(r.summary), /真实模型 API 模式/);
	assert.match(formatMarkdown(r.summary), /18 \| — \| — \| — \| —/);
	assert.doesNotMatch(formatMarkdown(r.summary), /离线合成|NaN|null/);
});

const root = new URL('../', import.meta.url);
const json = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'));

function assertManifestPair(pkg, plugin) {
	assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/);
	for (const field of ['version', 'name', 'description', 'homepage', 'license', 'icon']) {
		assert.ok(pkg[field]?.trim(), field);
		assert.equal(pkg[field], plugin[field], field);
	}
	assert.ok(pkg.engines.dsh.trim());
	assert.equal(pkg.engines.dsh, pkg.dsh.compatibility.dsh);
	assert.deepEqual(pkg.dsh.compatibility, plugin.compatibility);
	assert.equal(pkg.repository.url.replace(/\.git$/, ''), plugin.repository);
	assert.equal(pkg.dsh.category, plugin.category);
	assert.equal(pkg.dsh.bundle.patch, plugin.cordis);
	assert.equal(pkg.main, plugin.entry);
	for (const [key, target] of Object.entries({
		'.': plugin.entry, './client': plugin.client, './icon': plugin.icon, './cordis.patch.yml': plugin.cordis,
		'./dsh.plugin.json': './dsh.plugin.json', './screenshots.json': plugin.screenshots
	})) {
		assert.equal(pkg.exports[key], target, key);
		assert.ok(statSync(new URL(target, root)).isFile(), key);
		assert.ok(pkg.files.some(path => target === './' + path || target.startsWith('./' + path + '/')), key);
	}
	const screenshots = json(plugin.screenshots);
	assert.ok(screenshots.length > 0);
	for (const path of screenshots) assert.ok(statSync(new URL(path, root)).isFile(), path);
}

test('双清单互校：版本、兼容范围、入口与分发清单；同步发版无需改门禁', () => {
	const pkg = json('package.json'), plugin = json('dsh.plugin.json');
	assertManifestPair(pkg, plugin);
	const next = `${Number(pkg.version.split('.')[0]) + 1}.0.0-rc.1`;
	const bumped = { ...pkg, version: next };
	assert.throws(() => assertManifestPair(bumped, plugin), /version/);
	assertManifestPair(bumped, { ...plugin, version: next });
	assert.throws(() => assertManifestPair(pkg, { ...plugin, compatibility: { dsh: 'unexpected' } }), assert.AssertionError);
	assert.throws(() => assertManifestPair(pkg, { ...plugin, client: plugin.entry }), assert.AssertionError);
});

// v0.3.2 (d715192) 的完整 schema.sql。去掉两个变更表新增的六列及 Wave 2 尾块，
// 仅在与历史文件逐字节相同时才建库；浅克隆 CI 不依赖 git、tag 或外部下载。
// 不得把当前 v2 库改个 user_version 当成升级样本。若基表再变，保留这份旧摘要并补逆向夹具。
function legacySchema() {
	const sql = readFileSync(new URL('lib/memory/schema.sql', root), 'utf8').replaceAll('\r\n', '\n')
		.split('\n-- Wave 2 (v0.4.0):')[0]
		.replace(/^  (policy_json|epistemic_tier|immortal|injected_json|suppressed_json|reply_excerpt)\s+[^\n]*\n/gm, '');
	assert.equal(createHash('sha256').update(sql).digest('hex'),
		'bcddf7bce6413eb8360a942b0ddf34b1ea9d6bbcc4b968bf5f10005cb02a1c46', '旧库 DDL 与 v0.3.2 不符');
	// 旧版 openDatabase 在 schema.sql 之后还会幂等补列、补索引。
	return sql + `
		ALTER TABLE slang_entries ADD COLUMN situation TEXT NOT NULL DEFAULT '';
		ALTER TABLE slang_entries ADD COLUMN register TEXT NOT NULL DEFAULT 'casual';
		ALTER TABLE slang_entries ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '[]';
		ALTER TABLE slang_entries ADD COLUMN learned_batch TEXT NOT NULL DEFAULT '';
		ALTER TABLE slang_entries ADD COLUMN hit_count INTEGER NOT NULL DEFAULT 0;
		ALTER TABLE slang_entries ADD COLUMN good_count INTEGER NOT NULL DEFAULT 0;
		ALTER TABLE memory_edges ADD COLUMN last_touched_at INTEGER NOT NULL DEFAULT 0;
		ALTER TABLE open_loops ADD COLUMN broached_count INTEGER NOT NULL DEFAULT 0;
		ALTER TABLE open_loops ADD COLUMN last_broached_at INTEGER NOT NULL DEFAULT 0;
		ALTER TABLE episode_blocks ADD COLUMN kind TEXT NOT NULL DEFAULT 'dialogue';
		CREATE INDEX IF NOT EXISTS idx_insight_nodes_state ON insight_nodes(owner_id, scope, state, reopened_at DESC);
	`;
}

const sampleTables = ['person', 'her_sessions', 'event_ledger', 'memory_atoms', 'memory_edges', 'memory_favorites',
	'relation_ledger', 'relation_events', 'turn_memory_receipts', 'self_identity'];
const newTables = ['pursuit_arcs', 'pursuit_steps', 'room_objects', 'growth_milestones', 'latent_traits'];
const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
const readRows = (db, table, cols) => db.prepare(`SELECT ${cols.join(', ')} FROM ${table} ORDER BY 1, 2`).all();

// 只接收调用方刚分配的临时目录。数据含纠错链、群/私、助手、撤回、收藏外键与非默认身份。
function createLegacyFixture(dir, version) {
	const filePath = join(dir, 'legacy.db');
	const db = new DatabaseSync(filePath);
	try {
		db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
		db.exec(legacySchema());
		if (version === 1) db.exec('PRAGMA user_version = 1');
		assert.equal(getSchemaVersion(db), version);
		for (const table of newTables) assert.deepEqual(columns(db, table), []);
		db.exec(`
			INSERT INTO person (canonical_id, display_name, is_master, relation_stage, bio, aliases, created_at, updated_at)
				VALUES ('master', '山雀', 1, 'friend', '喜欢手作', '鸟儿', 1000, 1200),
				       ('friend', '松果', 0, 'acquaintance', '', '', 1100, 1300);
			INSERT INTO her_sessions (session_id, channel_id, owner_id, created_at, last_active_at)
				VALUES ('one', 'dsh:main', 'user:master', 1000, 1500), ('two', 'group:cedar', 'user:friend', 1100, 1300);
			INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, created_at)
				VALUES ('a', 'one', 'dsh:main', 'user:master', 'user', '我喜欢柠檬水', 1010),
				       ('b', 'one', 'dsh:main', 'user:master', 'user', '改成乌龙茶了', 1210),
				       ('c', 'one', 'dsh:main', 'user:master', 'assistant', '我画封面', 1220),
				       ('d', 'two', 'group:cedar', 'user:friend', 'user', '约在柳堤', 1300),
				       ('e', 'one', 'dsh:main', 'user:master', 'user', '旧草稿', 1400);
			INSERT INTO memory_atoms (id, owner_id, scope, group_id, kind, content, speaker_role, source_origin,
				status, superseded_by, source_event_id, valid_from, valid_to, access_count, last_used_at, created_at, updated_at)
				VALUES ('old', 'user:master', 'private', '', 'preference', '我喜欢柠檬水', 'user', 'direct_user',
					'superseded', 'new', 'a', 1010, 1210, 1, 1030, 1010, 1210),
					('new', 'user:master', 'private', '', 'correction', '改成乌龙茶了', 'user', 'user_correction',
					'active', '', 'b', 1210, 0, 2, 1470, 1210, 1470),
					('fish', 'user:master', 'private', '', 'promise', '我画封面', 'assistant', 'distilled',
					'active', '', 'c', 1220, 0, 0, 0, 1220, 1220),
					('place', 'user:friend', 'group', 'cedar', 'fact', '约在柳堤', 'user', 'direct_user',
					'active', '', 'd', 1300, 0, 0, 0, 1300, 1300),
					('gone', 'user:master', 'private', '', 'episode', '旧草稿', 'user', 'direct_user',
					'deleted', '', 'e', 1400, 1450, 0, 0, 1400, 1450);
			INSERT INTO memory_edges (src_id, dst_id, edge_type, weight, created_at, last_touched_at)
				VALUES ('new', 'fish', 'temporal', 0.42, 1220, 1400);
			INSERT INTO memory_favorites VALUES ('fish', 1250), ('new', 1300);
			INSERT INTO relation_ledger (owner_id, stage, affinity, trust, behavior_params_json, updated_at)
				VALUES ('user:master', 'friend', 0.53, 0.64, '{"privateTurns":12}', 1480),
				       ('user:friend', 'acquaintance', 0.3, 0.41, '{"groupTurns":3}', 1300);
			INSERT INTO relation_events (id, owner_id, delta_trust, delta_tension, reason, created_at)
				VALUES ('r', 'user:master', 0.04, -0.02, '一起画画', 1480);
			INSERT INTO turn_memory_receipts (turn_id, session_id, reads_json, superseded_json, created_at)
				VALUES ('t', 'one', '[{"id":"new","tier":"atoms"}]', '["old"]', 1480);
			INSERT INTO self_identity VALUES ('self:primary', 'sample-fish', 7, 990, 'synthetic-continuity',
				'{"knowsWell":["画画"]}', 'playful', 1490);
		`);
		const snapshot = sampleTables.map(table => {
			const cols = columns(db, table), rows = readRows(db, table, cols);
			assert.ok(rows.length > 0);
			return { table, cols, rows };
		});
		for (const { cols } of snapshot) {
			assert.ok(!cols.some(c => ['policy_json', 'epistemic_tier', 'immortal', 'injected_json', 'suppressed_json', 'reply_excerpt'].includes(c)));
		}
		return { filePath, snapshot };
	} finally { db.close(); }
}

// 0.3.2 新库未设置 user_version；同结构后续显式标为 v1。两条真实开库路径都要保留。
for (const version of [0, 1]) {
	test(`旧 SQLite user_version=${version} → Schema v2，逐行逐列核验并再次开库`, t => {
		const dir = mkdtempSync(join(tmpdir(), 'fish-v33-'));
		t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
		const { filePath, snapshot } = createLegacyFixture(dir, version);
		for (let pass = 0; pass < 2; pass++) {
			const db = openDatabase({ filePath });
			try {
				assert.ok(CURRENT_SCHEMA_VERSION >= 2);
				assert.equal(getSchemaVersion(db), CURRENT_SCHEMA_VERSION);
				assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
				assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
				for (const { table, cols, rows } of snapshot) assert.deepEqual(readRows(db, table, cols), rows, table);
				for (const table of newTables) assert.ok(columns(db, table).length > 0, table);
				assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM memory_atoms
					WHERE policy_json = '{}' AND epistemic_tier = '' AND immortal = 0`).get().n, 5);
				assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM turn_memory_receipts
					WHERE injected_json = '[]' AND suppressed_json = '[]' AND reply_excerpt = ''`).get().n, 1);
			} finally { db.close(); }
		}
		t.diagnostic(`${snapshot.length} 表 / ${snapshot.reduce((n, s) => n + s.rows.length, 0)} 行，所有原列及身份连续键两次开库一致`);
	});
}
