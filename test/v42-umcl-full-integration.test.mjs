import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';

const T0 = Date.UTC(2026, 6, 1, 10, 0, 0);
const DAY = 86_400_000;

function makeCtx(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, T0);
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq = { ...(cfg.qq || {}), enabled: true, masterUin: '100001' };
	const nowFn = () => T0;
	const router = new ModelRouter(() => cfg, { now: nowFn });
	const usage = new UsageTracker(db, { now: nowFn });
	const affect = new AffectEngine(db, { now: nowFn });
	const pipeline = new DialoguePipeline({ db, getConfig: () => cfg, now: nowFn, router, usage, affect, embedder: { enabled: false } });
	return { db, cfg, nowFn, router, usage, affect, pipeline };
}

test('v42.1: Track A pipeline.evaluateOutboundReply delegates live to Track B evaluateOutboundEpistemicGate (block/downgrade/allow)', async (t) => {
	const { db, pipeline } = makeCtx(t);

	// 1. Silent policy leak -> block + finishTurn reinforces 0 memories
	const silent = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '盐灯手稿先别主动提',
		keywords: '盐灯手稿',
		policy: { canUnderstand: true, canProactivelyMention: false, canAnswerDirectQuery: true, allowInGroup: false },
		now: T0 - DAY
	});
	const normal = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '周末喜欢去湖边走走',
		keywords: '湖边',
		now: T0 - DAY
	});
	const t1 = await pipeline.prepareTurn({
		sessionId: 'v42-block', channel: 'dsh', channelId: 'dsh:main', ownerId: 'user:master', scope: 'private', isMaster: true, text: '聊聊盐灯手稿和湖边'
	});
	// Explicitly treat as non-direct query on trace to verify hard outbound block
	const meta1 = pipeline.pendingTraceMeta.get(t1.turnId);
	meta1.isDirectQuery = false;
	const blocked = pipeline.evaluateOutboundReply({ turnId: t1.turnId, replyText: '对了，你的盐灯手稿写完了吗？' });
	assert.equal(blocked.ok, false);
	assert.equal(blocked.action, 'block');
	assert.equal(blocked.sanitizedText, '嗯');
	assert.equal(blocked.reason, 'silent_policy_leak');

	const reinforced = pipeline.finishTurn({
		turnId: t1.turnId,
		recalledIds: [silent.id, normal.id],
		replyText: '对了，你的盐灯手稿写完了吗？湖边挺舒服的。'
	});
	assert.deepEqual(reinforced, []);
	assert.equal(db.prepare('SELECT access_count FROM memory_atoms WHERE id = ?').get(normal.id).access_count, 0);

	// 2. Weak evidence (E4_assistant_inference) overclaim -> downgrade
	const t2 = await pipeline.prepareTurn({
		sessionId: 'v42-downgrade', channel: 'dsh', channelId: 'dsh:main', ownerId: 'user:master', scope: 'private', isMaster: true, text: '周末安排什么'
	});
	const meta2 = pipeline.pendingTraceMeta.get(t2.turnId);
	meta2.highestTier = 'E4_assistant_inference';
	const downgraded = pipeline.evaluateOutboundReply({ turnId: t2.turnId, replyText: '你上次亲口说过周末要去爬山呀。' });
	assert.equal(downgraded.ok, false);
	assert.equal(downgraded.action, 'downgrade');
	assert.equal(downgraded.overclaim.detected, true);
	assert.doesNotMatch(downgraded.sanitizedText, /亲口说过|置信度|我意识到/);
	assert.match(downgraded.sanitizedText, /爬山/);

	// 3. Verified E1_verbatim_user -> allow
	meta2.highestTier = 'E1_verbatim_user';
	const allowed = pipeline.evaluateOutboundReply({ turnId: t2.turnId, replyText: '你上次亲口说过周末要去爬山呀。' });
	assert.equal(allowed.ok, true);
	assert.equal(allowed.action, 'allow');
	assert.equal(allowed.sanitizedText, '你上次亲口说过周末要去爬山呀。');
});

test('v42.2: QqGateway._runFlushGenerate enforces UMCL M3 outbound gate before delivery', async (t) => {
	const { db, cfg, nowFn, pipeline } = makeCtx(t);
	addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '盐灯手稿先别主动提',
		keywords: '盐灯手稿',
		policy: { canUnderstand: true, canProactivelyMention: false, canAnswerDirectQuery: true, allowInGroup: false },
		now: T0 - DAY
	});
	const ev = recordEvent(db, { sessionId: 's1', channelId: 'dsh:main', ownerId: 'user:master', role: 'user', content: '周末去公园', now: T0 - DAY });
	const weak = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '猜测周末想去公园',
		keywords: '公园',
		sourceEventId: ev,
		now: T0 - DAY
	});
	db.prepare("UPDATE memory_atoms SET source_origin = 'assistant_inference', epistemic_tier = 'E4_assistant_inference' WHERE id = ?").run(weak.id);

	let nextReply = '你上次亲口说过盐灯手稿快写完了。';
	const gateway = new QqGateway({
		db,
		pipeline,
		getConfig: () => cfg,
		now: nowFn,
		generateReplyFn: async ({ turn }) => {
			if (turn?.turnId && pipeline.pendingTraceMeta.has(turn.turnId)) {
				const m = pipeline.pendingTraceMeta.get(turn.turnId);
				m.isDirectQuery = false;
				if (nextReply.includes('公园')) m.highestTier = 'E4_assistant_inference';
			}
			return nextReply;
		}
	});

	const makeEntry = (text, id) => ({
		chatType: 'private',
		groupId: '',
		userId: '100001',
		person: { canonical_id: 'master', display_name: '主人' },
		isMaster: true,
		hasMaster: true,
		cancelled: false,
		isInterjectReply: false,
		messages: [{ messageId: id, userId: '100001', senderName: '主人', nickname: '主人', text, rawText: text, ts: T0, isMaster: true }],
		cancel() { this.cancelled = true; }
	});

	// Case A: silent policy leak blocked before send
	const resBlock = await gateway._runFlushGenerate('private:100001', makeEntry('聊聊盐灯手稿', 'm1'), false);
	assert.equal(resBlock.gated.epistemicAction, 'block');
	assert.equal(resBlock.gated.text, '嗯');

	// Case B: weak E4 overclaim downgraded before send
	nextReply = '你上次亲口说过周末去公园呀。';
	const resDown = await gateway._runFlushGenerate('private:100001', makeEntry('去公园吗', 'm2'), false);
	assert.equal(resDown.gated.epistemicAction, 'downgrade');
	assert.doesNotMatch(resDown.gated.text, /亲口说过/);
	assert.match(resDown.gated.text, /公园/);
});

test('v42.3: addMemory allows distinct numeric revisions while still deduplicating identical repeats', (t) => {
	const { db } = makeCtx(t);
	const samples = [
		'更正，书签用第2号纸。',
		'更正，书签用第32号纸。',
		'更正，书签用第62号纸。',
		'集合时间改成8点',
		'集合时间改成9点'
	];
	for (const content of samples) {
		const res = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'correction', content, now: T0 });
		assert.equal(res.stored, true, `expected stored=true for: ${content}`);
	}
	const dup = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'correction', content: '更正，书签用第32号纸。', now: T0 + 1000 });
	assert.equal(dup.stored, false);
	assert.equal(dup.reason, 'duplicate');
});
