import test from 'node:test';
import assert from 'node:assert/strict';
import {
	cleanOutboundText, dedupeParagraphs, redactSecretsAndPaths, runSlopGate, scoreSlop, softenPunctuation, stripModelTags
} from '../lib/expression/slop-gate.js';
import { splitIntoBubbles } from '../lib/expression/splitter.js';

test('Level-1 sanitizer strips model tags, secrets/local paths, action parens, and deduplicates paragraphs', () => {
	const openT = ['<', 'think', '>'].join('');
	const closeT = ['</', 'think', '>'].join('');
	const t = stripModelTags(`前面${openT}内心戏${closeT}后面<json>{"action":"completion"}</json>`);
	assert.equal(t.text, '前面后面');
	assert.equal(t.changed, true);

	const unclosed = stripModelTags(`正经话${openT}半截思考`);
	assert.equal(unclosed.text, '正经话');

	const leaked = redactSecretsAndPaths('钥匙是 sk-1234567890abcdef123456，文件在 C:\\Users\\demo\\secret.json');
	assert.equal(leaked.redacted, true);
	assert.ok(!leaked.text.includes('sk-1234567890'));
	assert.ok(!leaked.text.includes('C:\\Users\\demo'));

	const leakedDraft = stripModelTags('哦 要我回这条\n\n试试瞪回去');
	assert.equal(leakedDraft.text, '试试瞪回去');
	assert.equal(leakedDraft.changed, true);

	const normalMultiPara = stripModelTags('我刚才去买了奶茶\n\n你要不要喝一点');
	assert.equal(normalMultiPara.text, '我刚才去买了奶茶\n\n你要不要喝一点');
	assert.equal(normalMultiPara.changed, false);

	const clean = cleanOutboundText('小鱼：（微微一笑）**放心吧**，没问题', { soften: false });
	assert.equal(clean.text, '放心吧，没问题');

	const ded = dedupeParagraphs('行 那就这么定了\n\n行 那就这么定了');
	assert.equal(ded.dropped, 1);
	assert.equal(ded.text, '行 那就这么定了');
});

test('softenPunctuation protects quotes, parens, URLs, and multiline strings deterministically', () => {
	const always = () => 0;
	const never = () => 0.99;

	const s = '今天去买菜，顺便拿快递，晚上煮面条';
	assert.equal(softenPunctuation(s, { random: never }).text, s);
	assert.equal(softenPunctuation(s, { random: always }).text, '今天去买菜 顺便拿快递 晚上煮面条');

	const guarded = '他说“今天买菜，拿快递，煮面条”还带了个链接 https://a.b/x,y，再加一句，收工';
	const out = softenPunctuation(guarded, { random: always }).text;
	assert.ok(out.includes('“今天买菜，拿快递，煮面条”'));
	assert.ok(out.includes('https://a.b/x,y'));
});

test('Level-2 SlopGate scores structural slop S1-S10 and caps targeted retry at 1', async () => {
	const sloppy = '我完全理解你的感受。这不是懒惰，而是能量耗竭。如果你愿意的话，我可以陪你整理思路：\n1. 先休息\n2. 喝口水';
	const sc = scoreSlop(sloppy, { scene: 'casual_chat', userLength: 10 });
	assert.equal(sc.pass, false);
	assert.ok(sc.hits.some((h) => h.code === 'S2'));
	assert.ok(sc.hits.some((h) => h.code === 'S4'));

	let retryCalls = 0;
	const gated = await runSlopGate({
		text: sloppy,
		scene: 'casual_chat',
		userLength: 10,
		regenerateFn: async () => {
			retryCalls += 1;
			return '听着就累坏了 先喝口热水歇会儿 别的明天再说';
		},
		random: () => 0.99
	});
	assert.equal(retryCalls, 1);
	assert.equal(gated.retried, true);
	assert.equal(gated.passed, true);
});

test('Bubble splitter protects code blocks, splits long Chinese walls, and strips trailing period', () => {
	const code = '```js\nconsole.log(1)\n```';
	assert.deepEqual(splitIntoBubbles(code), [code]);

	const longWall = '快去忙你的工作和学习吧 别一直盯着屏幕揉眼睛了 昨晚又熬夜那么晚 今晚记着十一点之前一定躺平休息 明天早上醒了记得给我发个消息说一声啊';
	const bubbles = splitIntoBubbles(longWall, { maxBubbles: 4 });
	assert.ok(bubbles.length >= 2 && bubbles.length <= 4);

	const punct = splitIntoBubbles('好嘞。\n\n记得吃午饭！');
	assert.deepEqual(punct, ['好嘞', '记得吃午饭！']);
});
