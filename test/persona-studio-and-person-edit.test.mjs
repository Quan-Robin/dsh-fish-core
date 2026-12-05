import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensureMasterPerson, openDatabase } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { buildStaticPersona } from '../lib/scene/compiler.js';
import {
	DEFAULT_WHALE_GIRL_PERSONA,
	PERSONA_CREATOR_SYSTEM_PROMPT,
	PERSONA_TEMPLATES,
	forgePersonaFallback
} from '../lib/persona/presets.js';
import { createRoutesHandler } from '../lib/routes.js';
import { WorkingMemoryStore } from '../lib/memory/runtime.js';

function startTestServer(deps) {
	const handler = createRoutesHandler(deps);
	const server = http.createServer(async (req, res) => {
		const ok = await handler(req, res, new URL(req.url, 'http://127.0.0.1').pathname);
		if (ok === false || (!res.writableEnded && !ok)) {
			res.writeHead(404);
			res.end('not found');
		}
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
		});
	});
}

test('Default persona is Whale Girl (小鱼) and persona creator prompt / fallback work cleanly', () => {
	assert.equal(DEFAULT_CONFIG.persona.presetId, 'whale_girl');
	assert.equal(DEFAULT_CONFIG.persona.name, '小鱼');
	assert.match(DEFAULT_WHALE_GIRL_PERSONA.corePrompt, /鲸/);
	assert.ok(PERSONA_TEMPLATES.length >= 4);
	assert.match(PERSONA_CREATOR_SYSTEM_PROMPT, /人格模式/);

	const staticText = buildStaticPersona(DEFAULT_CONFIG.persona);
	assert.ok(staticText.length <= 1200);
	assert.match(staticText, /小鱼/);

	const forged = forgePersonaFallback({
		name: '阿雾',
		masterName: '船长',
		species: '灯塔水母少女',
		traits: '迷糊护短、夜猫子',
		habits: '半夜爱泡热可可',
		boundaries: '别提早起'
	});
	assert.equal(forged.name, '阿雾');
	assert.equal(forged.masterName, '船长');
	assert.match(forged.corePrompt, /灯塔水母少女/);
	assert.equal(forged.forbiddenTopics, '别提早起');
});

test('SQLite migration adds bio/aliases to legacy person table without data loss', () => {
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-person-mig-'));
	const dbPath = join(tmpDir, 'legacy.db');
	const raw = new DatabaseSync(dbPath);
	raw.exec(`
		CREATE TABLE person (
			canonical_id TEXT PRIMARY KEY,
			display_name TEXT NOT NULL DEFAULT '朋友',
			qq_uin TEXT UNIQUE,
			is_master INTEGER NOT NULL DEFAULT 0,
			relation_stage TEXT NOT NULL DEFAULT 'acquaintance',
			trust_score REAL NOT NULL DEFAULT 0.5,
			intimacy_score REAL NOT NULL DEFAULT 0.3,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		INSERT INTO person VALUES ('master', '老朋友', '10001', 1, 'close', 0.9, 0.9, 1000, 1000);
	`);
	raw.close();

	const db = openDatabase({ filePath: dbPath });
	const cols = db.prepare('PRAGMA table_info(person)').all().map((c) => c.name);
	assert.ok(cols.includes('bio'));
	assert.ok(cols.includes('aliases'));
	const masterRow = db.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
	assert.equal(masterRow.display_name, '老朋友');
	assert.equal(masterRow.bio, '');
	db.close();
	rmSync(tmpDir, { recursive: true, force: true });
});

test('Persona studio routes and person create/edit routes work end-to-end', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	let cfg = structuredClone(DEFAULT_CONFIG);
	const saveConfig = (patch) => {
		cfg = { ...cfg, persona: { ...cfg.persona, ...(patch.persona || {}) } };
		return cfg;
	};
	const wm = new WorkingMemoryStore(db);
	wm.mutate('user:master', { action: 'add', target: 'user', content: '喜欢喝乌龙茶', importance: 'normal' });

	const { server, baseUrl } = await startTestServer({
		db,
		getConfig: () => cfg,
		saveConfig,
		llmComplete: async () => ({
			ok: true,
			text: JSON.stringify({
				name: '星汐',
				masterName: '阿清',
				styleMode: 'natural',
				corePrompt: '你是「星汐」，浅海观测站的小鲸鱼，好奇又护短。',
				voiceRules: '短句口语，不用括号动作。',
				forbiddenTopics: '恐怖片',
				openingSample: '阿清，潮汐表刚翻过一页，你在看什么？'
			})
		})
	});

	try {
		const presetsRes = await fetch(`${baseUrl}/persona/presets`).then((r) => r.json());
		assert.equal(presetsRes.ok, true);
		assert.ok(Array.isArray(presetsRes.templates) && presetsRes.templates.length >= 4);

		const forgeRes = await fetch(`${baseUrl}/persona/forge`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: '星汐', masterName: '阿清' })
		}).then((r) => r.json());
		assert.equal(forgeRes.ok, true);
		assert.equal(forgeRes.usedLlm, true);
		assert.equal(forgeRes.draft.name, '星汐');

		const createRes = await fetch(`${baseUrl}/inspector/person/create`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ displayName: '小海', qqUin: '88881234', aliases: '海哥', bio: '写Rust的朋友' })
		}).then((r) => r.json());
		assert.equal(createRes.ok, true);
		assert.equal(createRes.qqUin, '88881234');

		const editRes = await fetch(`${baseUrl}/inspector/person`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				ownerId: createRes.ownerId,
				displayName: '小海同学',
				qqUin: '88889999',
				aliases: '海哥,大海',
				bio: '做音视频与Rust的朋友',
				relationStage: 'friend'
			})
		}).then((r) => r.json());
		assert.equal(editRes.ok, true);
		assert.equal(editRes.displayName, '小海同学');
		assert.equal(editRes.qqUin, '88889999');

		const personsRes = await fetch(`${baseUrl}/inspector/persons`).then((r) => r.json());
		assert.equal(personsRes.ok, true);
		const masterItem = personsRes.persons.find((p) => p.ownerId === 'user:master');
		assert.equal(masterItem.wmCount, 1);
		const createdItem = personsRes.persons.find((p) => p.ownerId === createRes.ownerId);
		assert.equal(createdItem.bio, '做音视频与Rust的朋友');
		assert.equal(createdItem.aliases, '海哥,大海');
	} finally {
		server.close();
		db.close();
	}
});

test('UI bundle & Bento stylesheet preserve classic ModuleLoader syntax and expose new features', () => {
	const clientCode = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	const cssCode = readFileSync(new URL('../lib/panel.css', import.meta.url), 'utf8');
	assert.ok(!/useMemo|useCallback/.test(clientCode));
	assert.ok(clientCode.includes('人格模式工坊'));
	assert.ok(clientCode.includes('快速修改人物信息'));
	assert.ok(clientCode.includes('重置今日统计'));
	assert.ok(clientCode.includes('纯 BM25 轻量模式'));
	assert.ok(cssCode.includes('.fc-bento-grid'));
	assert.ok(cssCode.includes('.fc-template-grid'));
	assert.ok(cssCode.includes('.fc-person-card'));

	let loadedSpec = null;
	vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(spec) { loadedSpec = spec; } } } });
	assert.equal(loadedSpec.id, 'dsh-fish-core');
});
