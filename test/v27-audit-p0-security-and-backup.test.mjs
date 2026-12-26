import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, ensureMasterPerson, getSchemaVersion, CURRENT_SCHEMA_VERSION } from '../lib/memory/db.js';
import { addMemory } from '../lib/memory/store.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../lib/memory/backup.js';
import { exportFullBackup, importFullBackup, inspectFullBackup } from '../lib/memory/full-backup.js';
import { CAPSULE_FORMAT, exportSoulCapsule, importSoulCapsule, inspectSoulCapsule } from '../lib/social/soul-capsule.js';
import { isHolidayTableCovered, isPeakBeijing, resolveModelPricing, UsageTracker } from '../lib/models/router.js';
import { DEFAULT_CONFIG, isHibernating, resolveRuntimeProfileFlags } from '../lib/host/config.js';
import { PERSONA_TEMPLATES, getPersonaTemplate } from '../lib/persona/presets.js';
import { buildSceneFrame, CRISIS_SUPPORT_DIRECTIVE } from '../lib/scene/compiler.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { WorldbookStore } from '../lib/memory/worldbook.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import { createRoutesHandler } from '../lib/routes.js';

const NOW = Date.UTC(2026, 11, 27, 4, 0, 0);

async function invokeRoute(handler, method, rawPath, body = null) {
	const req = Readable.from(body === null ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]);
	req.method = method;
	req.url = `/api/plugins/fish-core${rawPath}`;
	req.headers = { 'content-type': 'application/json' };
	let status = 200;
	let payload = '';
	const res = {
		headersSent: false,
		writeHead(code) { status = code; this.headersSent = true; },
		end(chunk) { if (chunk) payload += String(chunk); }
	};
	const cleanPath = rawPath.split('?')[0];
	await handler(req, res, cleanPath);
	return { status, json: payload ? JSON.parse(payload) : null };
}

test('v27.1: ensureMasterPerson merges all real tables (no silent loss), supports stranger start, and sets user_version', () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		assert.ok(getSchemaVersion(db) >= CURRENT_SCHEMA_VERSION);

		// 默认 stranger 起点
		const sDb = openDatabase({ filePath: ':memory:' });
		try {
			const m = ensureMasterPerson(sDb, NOW, { relationStartMode: 'stranger' });
			assert.equal(m.display_name, '你');
			assert.equal(m.relation_stage, 'stranger');
			assert.equal(m.trust_score, 0.2);
			assert.equal(m.intimacy_score, 0.15);
			const rl = sDb.prepare("SELECT stage, affinity, trust FROM relation_ledger WHERE owner_id = 'user:master'").get();
			assert.equal(rl.stage, 'stranger');
			assert.equal(rl.affinity, 0.15);
			assert.equal(rl.trust, 0.2);
		} finally {
			sDb.close();
		}

		// familiar 起点（兼容默认）+ 旧 QQ 账号合并全表迁移
		const master = ensureMasterPerson(db, NOW, { masterName: '阿明' });
		assert.equal(master.display_name, '阿明');
		assert.equal(master.relation_stage, 'close');

		const oldCid = 'qq_550011';
		const oldOwner = `user:${oldCid}`;
		db.prepare(`
			INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, trust_score, intimacy_score, created_at, updated_at)
			VALUES (?, '旧号', '550011', 0, 'friend', 0.6, 0.5, ?, ?)
		`).run(oldCid, NOW, NOW);

		db.prepare("INSERT INTO her_sessions (session_id, channel_id, owner_id, created_at, last_active_at) VALUES ('s_old', 'private:550011', ?, ?, ?)").run(oldOwner, NOW, NOW);
		db.prepare("INSERT INTO turn_memory_receipts (turn_id, owner_id, created_at) VALUES ('tr_old', ?, ?)").run(oldOwner, NOW);
		db.prepare("INSERT INTO private_thoughts (id, kind, content, created_at, owner_id) VALUES ('pt_old', 'dmn', '旧念头', ?, ?)").run(NOW, oldOwner);
		db.prepare("INSERT INTO insight_nodes (id, owner_id, statement, created_at, updated_at) VALUES ('ins_old', ?, '旧洞察', ?, ?)").run(oldOwner, NOW, NOW);
		db.prepare("INSERT INTO episode_rollups (id, owner_id, scope, group_id, level, period_key, text, created_at, updated_at) VALUES ('rl_old', ?, 'private', '', 'day', '2026-12-20', '旧日结', ?, ?)").run(oldOwner, NOW, NOW);
		db.prepare("INSERT INTO rituals (id, owner_id, pattern, last_seen_at, created_at) VALUES ('rit_old', ?, '晚安', ?, ?)").run(oldOwner, NOW, NOW);
		db.prepare("INSERT INTO dream_proposals (id, owner_id, scope, kind, summary, created_at, updated_at) VALUES ('drm_old', ?, 'private', 'insight_revise', '旧提案', ?, ?)").run(oldOwner, NOW, NOW);
		db.prepare("INSERT INTO inside_jokes (id, owner_id, phrase, created_at, updated_at) VALUES ('jk_dup', 'user:master', '暗号', ?, ?)").run(NOW, NOW);
		db.prepare("INSERT INTO inside_jokes (id, owner_id, phrase, created_at, updated_at) VALUES ('jk_old_dup', ?, '暗号', ?, ?)").run(oldOwner, NOW, NOW);
		db.prepare("INSERT INTO inside_jokes (id, owner_id, phrase, created_at, updated_at) VALUES ('jk_old_uniq', ?, '独家梗', ?, ?)").run(oldOwner, NOW, NOW);
		db.prepare("INSERT INTO person_edges (a, b, kind, weight, updated_at) VALUES (?, 'peer_1', 'knows', 0.6, ?)").run(oldCid, NOW);

		ensureMasterPerson(db, NOW + 1000, { masterName: '阿明', masterQqUin: '550011' });

		assert.equal(db.prepare("SELECT owner_id FROM her_sessions WHERE session_id = 's_old'").get().owner_id, 'user:master');
		assert.equal(db.prepare("SELECT owner_id FROM turn_memory_receipts WHERE turn_id = 'tr_old'").get().owner_id, 'user:master');
		assert.equal(db.prepare("SELECT owner_id FROM private_thoughts WHERE id = 'pt_old'").get().owner_id, 'user:master');
		assert.equal(db.prepare("SELECT owner_id FROM insight_nodes WHERE id = 'ins_old'").get().owner_id, 'user:master');
		assert.equal(db.prepare("SELECT owner_id FROM episode_rollups WHERE id = 'rl_old'").get().owner_id, 'user:master');
		assert.equal(db.prepare("SELECT owner_id FROM rituals WHERE id = 'rit_old'").get().owner_id, 'user:master');
		assert.equal(db.prepare("SELECT owner_id FROM dream_proposals WHERE id = 'drm_old'").get().owner_id, 'user:master');
		assert.equal(db.prepare("SELECT owner_id FROM inside_jokes WHERE id = 'jk_old_uniq'").get().owner_id, 'user:master');
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inside_jokes WHERE phrase = '暗号'").get().n, 1);
		assert.equal(db.prepare("SELECT a FROM person_edges WHERE b = 'peer_1'").get().a, 'master');
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM person WHERE canonical_id = ?").get(oldCid).n, 0);
	} finally {
		db.close();
	}
});

test('v27.2: backup.js preserves persona_note/speaker_role/source_origin and full-backup.js performs encrypted VACUUM INTO hot backup', () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-v27-backup-'));
	const srcPath = path.join(tmpDir, 'src.db');
	const dstPath = path.join(tmpDir, 'dst.db');
	const db1 = openDatabase({ filePath: srcPath });
	const db2 = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(db1, NOW, { masterName: '测试用户' });
		ensureMasterPerson(db2, NOW, { masterName: '测试用户' });

		const saved = addMemory(db1, {
			ownerId: 'user:master',
			scope: 'private',
			kind: 'preference',
			content: '讨厌香菜和太甜的奶茶',
			keywords: '香菜 奶茶',
			speakerRole: 'user',
			personaNote: '对方对甜度挺挑剔的',
			sourceOrigin: 'direct_user',
			importance: 0.8,
			now: NOW
		});
		assert.ok(saved.stored);

		const snap = exportBackupSnapshot(db1, { ownerId: 'user:master', now: NOW });
		const imp = importBackupSnapshot(db2, snap, { now: NOW });
		assert.equal(imp.ok, true);
		const restoredRow = db2.prepare('SELECT persona_note, speaker_role, source_origin FROM memory_atoms WHERE id = ?').get(saved.id);
		assert.equal(restoredRow.persona_note, '对方对甜度挺挑剔的');
		assert.equal(restoredRow.speaker_role, 'user');
		assert.equal(restoredRow.source_origin, 'direct_user');

		// Full encrypted backup via VACUUM INTO
		const fullEnc = exportFullBackup(db1, {
			config: {
				persona: { name: '小鱼' },
				qq: { accessToken: 'SUPER_SECRET_TOKEN' },
				models: { provider: 'deepseek', apiKey: 'sk-should-be-stripped' }
			},
			passphrase: 'strong-passphrase-2026',
			now: NOW
		});
		assert.equal(fullEnc.encrypted, true);
		assert.equal(fullEnc.sha256, undefined);
		assert.ok(fullEnc.kdfParams?.N >= 16384);
		assert.ok(fullEnc.tableCount >= 60);

		const tampered = { ...fullEnc, createdAt: NOW + 5 };
		assert.equal(inspectFullBackup(tampered, { passphrase: 'strong-passphrase-2026' }).ok, false);

		const inspected = inspectFullBackup(fullEnc, { passphrase: 'strong-passphrase-2026' });
		assert.equal(inspected.ok, true);
		assert.equal(inspected.tableCount, fullEnc.tableCount);
		assert.equal(inspected.payload.config.qq, undefined);
		assert.equal(inspected.payload.config.models.apiKey, undefined);

		// Restore onto real destination file with rollback copy
		fs.writeFileSync(dstPath, 'old-db-bytes');
		let savedCfg = null;
		const rest = importFullBackup(fullEnc, {
			targetDbPath: dstPath,
			passphrase: 'strong-passphrase-2026',
			dryRun: false,
			saveConfig: (c) => { savedCfg = c; },
			now: NOW
		});
		assert.equal(rest.ok, true);
		assert.ok(rest.rollbackPath && fs.existsSync(rest.rollbackPath));
		assert.equal(rest.restartRequired, true);
		assert.equal(savedCfg?.persona?.name, '小鱼');

		const verifyDb = new DatabaseSync(dstPath, { readOnly: true });
		try {
			const row = verifyDb.prepare('SELECT content, persona_note FROM memory_atoms WHERE id = ?').get(saved.id);
			assert.equal(row.content, '讨厌香菜和太甜的奶茶');
			assert.equal(row.persona_note, '对方对甜度挺挑剔的');
		} finally {
			verifyDb.close();
		}
	} finally {
		db1.close();
		db2.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('v27.3: soul-capsule v2 drops plaintext sha256, binds AAD, reads legacy v1, and restores relation', () => {
	const db1 = openDatabase({ filePath: ':memory:' });
	const db2 = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(db1, NOW, { masterName: '你' });
		db1.prepare("UPDATE relation_ledger SET stage = 'confidant', affinity = 0.88, trust = 0.91, dependence = 0.45, respect = 0.9, tension = 0.05 WHERE owner_id = 'user:master'").run();
		ensureMasterPerson(db2, NOW, { relationStartMode: 'stranger' });

		const id1 = new PersonaIdentityStore(db1, { now: () => NOW });
		const wb1 = new WorldbookStore(db1, { now: () => NOW });
		const sh1 = new SharedSpaceStore(db1, { now: () => NOW });
		const cap = exportSoulCapsule({
			db: db1, config: { persona: { name: '小鱼' } }, identityStore: id1, worldbookStore: wb1, sharedSpace: sh1,
			passphrase: 'capsule-password', now: NOW
		});
		assert.equal(cap.version, 2);
		assert.equal(cap.encrypted, true);
		assert.equal(cap.sha256, undefined);
		assert.ok(cap.kdfParams);

		// 修改信封头必须导致 AAD 校验失败
		assert.equal(inspectSoulCapsule({ ...cap, createdAt: NOW + 999 }, { passphrase: 'capsule-password' }).ok, false);

		const info = inspectSoulCapsule(cap, { passphrase: 'capsule-password' });
		assert.equal(info.ok, true);
		assert.equal(info.summary.includesMemories, false);
		assert.equal(info.summary.hasRelation, true);

		const imp = importSoulCapsule({
			capsule: cap, passphrase: 'capsule-password', dryRun: false, db: db2, restoreRelation: true
		});
		assert.equal(imp.ok, true);
		assert.equal(imp.imported.relationRestored, true);
		assert.equal(imp.imported.includesMemories, false);
		const rl2 = db2.prepare("SELECT stage, affinity, trust, dependence, respect, tension FROM relation_ledger WHERE owner_id = 'user:master'").get();
		assert.equal(rl2.stage, 'confidant');
		assert.equal(rl2.affinity, 0.88);
		assert.equal(rl2.trust, 0.91);
		const p2 = db2.prepare("SELECT relation_stage, trust_score, intimacy_score FROM person WHERE canonical_id = 'master'").get();
		assert.equal(p2.relation_stage, 'confidant');

		// Legacy v1 encrypted capsule compatibility
		const salt = randomBytes(16);
		const iv = randomBytes(12);
		const key = scryptSync('legacy-pwd', salt, 32);
		const cipher = createCipheriv('aes-256-gcm', key, iv);
		const legacyPayload = JSON.stringify({ persona: { name: '旧版胶囊' }, identity: { stances: [], quirks: [] }, worldbookEntries: [], sharedSpace: { insideJokes: [], artifacts: [] }, relation: null });
		const ct = Buffer.concat([cipher.update(legacyPayload, 'utf8'), cipher.final()]);
		const tag = cipher.getAuthTag();
		const v1Cap = {
			format: CAPSULE_FORMAT, version: 1, createdAt: NOW, encrypted: true, kdf: 'scrypt', cipher: 'aes-256-gcm',
			salt: salt.toString('base64'), iv: iv.toString('base64'), tag: tag.toString('base64'), ciphertext: ct.toString('base64')
		};
		const v1Check = inspectSoulCapsule(v1Cap, { passphrase: 'legacy-pwd' });
		assert.equal(v1Check.ok, true);
		assert.equal(v1Check.payload.persona.name, '旧版胶囊');
	} finally {
		db1.close();
		db2.close();
	}
});

test('v27.4: 2027 holiday pricing, overrides, estimated flag, and daily/monthly budget hard caps', () => {
	assert.equal(isPeakBeijing(Date.UTC(2027, 0, 1, 2, 0)), false); // 2027-01-01 10:00 BJT 元旦
	assert.equal(isPeakBeijing(Date.UTC(2027, 1, 8, 2, 0)), false); // 2027-02-08 10:00 BJT 春节
	assert.equal(isPeakBeijing(Date.UTC(2027, 9, 4, 2, 0)), false); // 2027-10-04 10:00 BJT 国庆
	assert.equal(isPeakBeijing(Date.UTC(2027, 0, 4, 2, 0)), true);  // 2027-01-04 10:00 BJT 周一工作日
	assert.equal(isPeakBeijing(Date.UTC(2027, 0, 4, 2, 0), { holidayOverrides: ['2027-01-04'] }), false);

	assert.equal(isHolidayTableCovered(Date.UTC(2027, 5, 1, 2, 0)), true);
	assert.equal(isHolidayTableCovered(Date.UTC(2030, 5, 1, 2, 0)), false);

	const p2027 = resolveModelPricing('deepseek-flash', { ts: Date.UTC(2027, 0, 4, 2, 0) });
	assert.equal(p2027.estimated, false);
	assert.equal(p2027.pricingSource, 'deepseek_official');

	const p2030 = resolveModelPricing('deepseek-flash', { ts: Date.UTC(2030, 0, 4, 2, 0) });
	assert.equal(p2030.estimated, true);
	assert.equal(p2030.pricingSource, 'estimated_fallback');

	const pOther = resolveModelPricing('gpt-5-mini', { ts: Date.UTC(2027, 0, 4, 2, 0) });
	assert.equal(pOther.estimated, true);

	const db = openDatabase({ filePath: ':memory:' });
	try {
		const tracker = new UsageTracker(db, {
			now: () => Date.UTC(2027, 0, 4, 2, 0),
			getConfig: () => ({ budget: { dailyCapRmb: 0.5, monthlyCapRmb: 1.0, pauseBackgroundOnCap: true } })
		});
		assert.equal(tracker.checkBudget().exceeded, false);
		tracker.record({ model: 'deepseek-flash', taskType: 'chat', usage: { inputTokens: 300_000, outputTokens: 10_000 } });
		const b = tracker.checkBudget();
		assert.equal(b.exceeded, true);
		assert.equal(b.scope, 'daily');
		assert.equal(b.pauseBackground, true);
		assert.equal(tracker.summary().budget.exceeded, true);
	} finally {
		db.close();
	}
});

test('v27.5: clean defaults, runtime profiles, hibernation, non-anime presets & crisis helpline directive', () => {
	assert.equal(DEFAULT_CONFIG.media.comfy.unet, '');
	assert.equal(DEFAULT_CONFIG.media.voice.ttsVoice, 'default');
	assert.equal(DEFAULT_CONFIG.memewiki.trollSwitch, false);
	assert.equal(DEFAULT_CONFIG.persona.masterName, '');
	assert.equal(DEFAULT_CONFIG.learning.socialFeed.enableChromeTabRead, false);
	assert.equal(DEFAULT_CONFIG.runtime.profile, 'core');

	const coreQuiet = resolveRuntimeProfileFlags(DEFAULT_CONFIG);
	assert.equal(coreQuiet.lifeClock, false);
	assert.equal(coreQuiet.ambientPresence, false);
	assert.equal(coreQuiet.diaryAutoCatchup, false);
	assert.equal(coreQuiet.deepLearningAuto, false);
	assert.equal(coreQuiet.socialFeedAuto, false);
	assert.equal(coreQuiet.chromeTabRead, false);

	const coreExplicit = resolveRuntimeProfileFlags(DEFAULT_CONFIG, { explicitConfig: { life: { enabled: true } } });
	assert.equal(coreExplicit.lifeClock, true);

	const living = resolveRuntimeProfileFlags({ ...DEFAULT_CONFIG, runtime: { profile: 'living' } });
	assert.equal(living.lifeClock, true);
	assert.equal(living.diaryAutoCatchup, true);
	assert.equal(living.socialFeedAuto, false);

	assert.equal(isHibernating({ hibernation: { enabled: true, until: NOW + 10_000 } }, NOW), true);
	assert.equal(isHibernating({ hibernation: { enabled: true, until: NOW - 1 } }, NOW), false);

	assert.ok(getPersonaTemplate('daily_buddy'));
	assert.ok(getPersonaTemplate('quiet_listener'));
	assert.ok(PERSONA_TEMPLATES.length >= 6);

	const frame = buildSceneFrame({ text: '我真的活不下去了', affectState: { crisis: true } });
	assert.equal(frame.scene, 'emotional_support');
	assert.equal(frame.shapeInstruction, CRISIS_SUPPORT_DIRECTIVE);
	assert.match(frame.shapeInstruction, /12356/);
	assert.match(frame.shapeInstruction, /400-161-9995/);
});

test('v27.6: routes expose full backup, hibernation, runtime profile, usage budget and capsule relation restore', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(db, NOW, { relationStartMode: 'stranger' });
		let cfg = structuredClone(DEFAULT_CONFIG);
		const tracker = new UsageTracker(db, { now: () => NOW, getConfig: () => cfg });
		const handler = createRoutesHandler({
			db,
			getConfig: () => cfg,
			saveConfig: async (patch) => {
				cfg = { ...cfg, ...patch };
				return cfg;
			},
			usage: tracker
		});

		const rt = await invokeRoute(handler, 'GET', '/system/runtime');
		assert.equal(rt.status, 200);
		assert.equal(rt.json.profile.profile, 'core');
		assert.equal(rt.json.hibernating, false);

		const hib = await invokeRoute(handler, 'POST', '/system/hibernation', { enabled: true, reason: '出差' });
		assert.equal(hib.status, 200);
		assert.equal(hib.json.hibernating, true);

		const u = await invokeRoute(handler, 'GET', '/usage');
		assert.equal(u.status, 200);
		assert.ok(u.json.budget);

		const exp = await invokeRoute(handler, 'POST', '/backup/full/export', { passphrase: 'route-backup-password' });
		assert.equal(exp.status, 200);
		assert.equal(exp.json.backup.encrypted, true);
		assert.equal(exp.json.backup.sha256, undefined);

		const dry = await invokeRoute(handler, 'POST', '/backup/full/import', {
			backup: exp.json.backup, passphrase: 'route-backup-password', dryRun: true
		});
		assert.equal(dry.status, 200);
		assert.equal(dry.json.dryRun, true);
		assert.ok(dry.json.tableCount >= 60);

		const srcDb = openDatabase({ filePath: ':memory:' });
		try {
			ensureMasterPerson(srcDb, NOW);
			const cap = exportSoulCapsule({ db: srcDb, config: cfg, passphrase: 'cap', now: NOW });
			const capImp = await invokeRoute(handler, 'POST', '/shared/capsule/import', {
				capsule: cap, passphrase: 'cap', dryRun: false
			});
			assert.equal(capImp.status, 200);
			assert.equal(capImp.json.imported.relationRestored, true);
		} finally {
			srcDb.close();
		}
	} finally {
		db.close();
	}
});
