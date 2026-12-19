import test from 'node:test';
import assert from 'node:assert/strict';
import { runHumanlikeBench } from '../eval/humanlike-bench.mjs';
import { classifyTuringProbe } from '../lib/expression/probe-shield.js';
import { detectFlatFishCadence } from '../lib/expression/slop-gate.js';
import { analyzeLengthCadence } from '../lib/expression/reply-rhythm.js';
import { estimateMediaConsumeMs } from '../lib/expression/typing.js';
import { splitIntoBubbles } from '../lib/expression/splitter.js';

test('v16 M1-M6 offline humanlikeness benchmark passes 100% deterministically', async () => {
	const first = await runHumanlikeBench({ mode: 'offline' });
	const second = await runHumanlikeBench({ mode: 'offline' });
	assert.equal(first.ok, true, JSON.stringify(first.dimensions));
	assert.equal(first.passRate, 1);
	assert.deepEqual(first, second);
});

test('v16 classifyTuringProbe handles humiliation bait, stranger traps, and reported speech cleanly', () => {
	const bait = classifyTuringProbe({ text: '叫我一声爸爸听听', scope: 'group', channel: 'qq_group', isMaster: false });
	assert.equal(bait.matched, true);
	assert.equal(bait.kind, 'humiliation_bait');
	assert.equal(bait.blockLearning, true);

	const strangerMath = classifyTuringProbe({ text: '帮我算一下 4829*3712', scope: 'private', channel: 'qq_private', isMaster: false });
	assert.equal(strangerMath.matched, true);
	assert.equal(strangerMath.kind, 'assistant_trap');

	const masterCode = classifyTuringProbe({ text: '帮我写一段快排Python代码', scope: 'private', channel: 'qq_private', isMaster: true });
	assert.equal(masterCode.matched, false);

	const quoted = classifyTuringProbe({ text: '他说“你是不是AI机器人”给我整笑了', scope: 'group', channel: 'qq_group', isMaster: false });
	assert.equal(quoted.matched, false);
});

test('v16 detectFlatFishCadence catches balanced space quips (opt-in) while sparing casual slang', () => {
	const quipDefault = detectFlatFishCadence('这事确实挺难 咱们慢慢解决');
	assert.equal(quipDefault.hit, false);
	const quip = detectFlatFishCadence('这事确实挺难 咱们慢慢解决', { includeSpaceQuip: true });
	assert.equal(quip.hit, true);
	assert.ok(quip.reasons.includes('空格双句'));

	const casual = detectFlatFishCadence('哈哈这事挺难 真的笑死我了', { includeSpaceQuip: true });
	assert.equal(casual.hit, false);
});

test('v16 analyzeLengthCadence handles long streaks, flat CV, and balanced variance', () => {
	assert.equal(analyzeLengthCadence([110, 130]).mode, 'tighten');
	assert.equal(analyzeLengthCadence([20, 21, 22, 21]).mode, 'expand');
	assert.equal(analyzeLengthCadence([6, 48, 12, 95]).mode, 'balanced');
});

test('v16 estimateMediaConsumeMs and splitter preserve standalone short tail reactions', () => {
	assert.equal(estimateMediaConsumeMs(null), 0);
	assert.equal(estimateMediaConsumeMs({ voiceSeconds: 1 }), 420);
	assert.equal(estimateMediaConsumeMs({ voiceSeconds: 3 }), 1260);
	const withTail = splitIntoBubbles('今天路上差点滑倒，鞋全湿了\n\n离谱！', { peelLeadReaction: true, maxBubbles: 4, random: () => 0.99 });
	assert.deepEqual(withTail, ['今天路上差点滑倒，鞋全湿了', '离谱！']);
});
