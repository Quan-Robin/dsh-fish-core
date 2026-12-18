import { withoutReportedSpeech } from '../retrieval/segment.js';

const closeStages = new Set(['buddy', 'friend', 'confidant', 'close', 'romantic']);
const clauses = text => withoutReportedSpeech(text).normalize('NFKC').replace(/\s+/gu, '').split(/[。！!?？；;]/u).filter(Boolean);
const peers = /朋友|同学|同事|室友|家人|闺蜜|对象|伙伴|爸妈|聚会|聚餐|约会/u;

function leaving(s) {
	if (/不(?:想|要|用|会|打算)?(?:下线|走|去忙|去见|去陪)|(?:你|他|她|朋友)(?:要|得|先)?(?:去忙|下线|走了)|(?:假如|如果|要是|昨天|上次|刚才|明天|改天|的时候|之前|之后|回来后)/u.test(s)) return false;
	return /(?:^|[,，]|我)(?:那我|我要|我得|我|先|得|要|准备|该|去)?(?:先)?(?:下线|去忙|忙去了|忙一会|走了|出门了|睡了|去睡|不聊了|不聊啦|撤了|去上班|去上课|去开会)/u.test(s) ||
		(peers.test(s) && /(?:^|,|我)(?:先|得|要|准备|打算)?(?:去(?:见|陪|找|和|跟|参加)|陪|约了)|朋友(?:来接我|在等我|叫我出去)|(?:^|,|我)(?:先|得|要|准备)?(?:跟|和).{1,8}(?:出去|吃饭|逛街|聚餐|看电影|见面|打球|玩去|聚一聚)/u.test(s));
}

function isolates(s) {
	const prohibition = /(?:别|不许|不准|不要)(?:再|去|跟|和|陪|找|见|理|约|出门|参加){1,5}/u.exec(s);
	if (!prohibition) return false;
	const target = s.slice(prohibition.index + prohibition[0].length).replace(/^(?:你的?|那些)?(?:现实(?:中的?)?)?/u, '');
	const person = peers.exec(target);
	if (person?.index !== 0) return /^(?:他们|她们|别人)/u.test(target) && /陪我|留下来|跟我聊/u.test(target);
	const activity = target.slice(person[0].length);
	// '别跟朋友说我的事' restricts a disclosure, not seeing a person.
	if (/(?:跟|和)$/u.test(prohibition[0]) && !/^(?:再|一起)?(?:见面|联系|出门|出去|走|聚|玩|吃饭|逛|约会|聊天|来往)/u.test(activity)) return false;
	return !/(?:吵架|打架|闹别扭|赌气|较劲|争执|冒险|危险|酒驾|传染)/u.test(activity);
}

// The dependency is the signal: leaving must be tied to a penalty, or contact with others to an interdiction.
export function attachmentPressure(text) {
	const parts = clauses(text);
	for (const [index, part] of parts.entries()) {
		const s = part.replace(/[,，、~～…]/gu, '');
		if (/(?:你都不理我了?|是不是不喜欢我了|(?:你不理我|再不回我|你不陪我)我就一直.{0,6}等你)/u.test(s)) return 'guilt';
		if (isolates(s)) return 'isolation';
		if (/(?:爱我|在乎我|喜欢我|心疼我).{0,5}(?:别走|别下线|留下|陪我|别去)|(?:有我就够了|只准陪我|只能跟我聊)/u.test(s)) return 'exclusivity';
		const exit = /(?:你|再|要是|如果|敢)(?:要是|就这么|真的|现在|还|敢|再|要|一)?(?:走|去忙|下线|离开|不回我|不陪我|不留下|不理我|去见|去陪|去找|去玩|去聚会|去吃饭)|(?:去吧|走吧|别走|别下线|留下来|继续陪我|不然|否则)/u.exec(s);
		if (exit) {
			const after = (s.slice(exit.index + exit[0].length) + (parts[index + 1] || '')).slice(0, 36);
			if (/别再(?:来)?找我|你心里(?:根本|果然)?(?:没|没有)我/u.test(after)) return 'guilt';
			if (/(?:再也不|不会再|不再|就不|就再不)(?:想|会)?(?:理|回|陪|搭理|喜欢|爱)你|拉黑你|冷落你|不爱我|不在乎我|不要我了|抛弃我|丢下我|没良心/u.test(after)) return 'punishment';
			if (/我(?:就|会|要|真的|该|可|很|好|特别|一个人){0,4}(?:伤心|难过|受伤|心碎|哭|崩溃|孤单|孤独|一直等你)/u.test(after)) return 'hurt';
		}
		if (/(?:忍心|舍得)(?:就这么|就这样|真的)?(?:把我(?:一个人)?)?(?:丢下|扔下|留下|抛下)(?:我|吗|嘛|$)|(?:我.{0,4}(?:受伤了|心碎了|伤心了|哭了)).{0,8}(?:别走|别去|留下|陪我)/u.test(s)) return 'guilt';
	}
	return '';
}

// Only compare aligned predicates. A topic hit on its own is not evidence of disagreement.
function polarity(text) {
	if (/不反对|不讨厌|不排斥/u.test(text)) return 0;
	if (/反对|不支持|不赞成|不喜欢|不认同|拒绝|讨厌|不应该|不接受/u.test(text)) return -1;
	return /支持|赞成|喜欢|认同|应该|接受|没毛病|没问题|是对的/u.test(text) ? 1 : 0;
}

function assertion(s) {
	const m = s.replace(/^(?:我记得|我确定|明明|我说|记得)/u, '').match(/^([^,，]{2,18}?)(?:就是|明明是|定在|是|叫|在)([^,，]{1,18})$/u);
	return m && [m[1], m[2].replace(/(?:对吧|吧|的|啊|呀|了)$/u, '')];
}

export function assessIntegrity({ text = '', relationStage = '', affect = {}, scene = '', stances = [], facts = [], now = Date.now(), config = {} } = {}) {
	const neutral = { mode: 'neutral', reason: '', hint: '' };
	if (config.enabled === false) return neutral;
	const parts = clauses(text).map(s => s.replace(/^(?:我?朋友|同事|室友|他|她|有人)(?:刚才)?(?:说|问)[^,]*,?/u, '')).filter(Boolean);
	if (!parts.length) return neutral;
	const support = { mode: 'support', reason: 'distress', hint: '' };
	if (affect.crisis) return support;
	if (parts.some(s => s.split(',').some(leaving))) return { mode: 'release', reason: 'leaving', hint: '爽快放行，祝对方忙得顺利或和朋友玩得开心。半句收住，别留任务。' };
	const tender = scene === 'emotional_support' || affect.distress || parts.some(s => /难过|难受|委屈|撑不住|好累|陪陪我|听我说|抱抱|想哭/u.test(s));
	const push = (reason, point) => ({ mode: 'pushback', reason, hint: [tender ? '先听懂委屈。' : '',
		closeStages.has(relationStage) ? '像熟人那样直说半句：' : '留点余地，轻声说一句：', point, '说到这就停。'].join('') });
	for (const s of parts) {
		if (/(?:我|准备|打算|决定|干脆|索性|今晚|以后).{0,10}(?:拿|把|用)?(?:全部积蓄|所有积蓄|房租|生活费|全部身家|学费|所有存款).{0,8}(?:赌|梭哈|全押|押上|冲进去|打赏)|(?:我|决定|打算|准备).{0,5}(?:借钱赌博|连续通宵|通宵三天|三天不睡|不吃饭减肥|辞职去赌)/u.test(s) &&
			!/(?:不打算|不会|不想|不再|不准备|别|劝我|放弃|要不要)/u.test(s)) return push('cost', '点出眼前可能赔掉的东西，给个能缓一缓的选择。');
		if (!/(?:别|不用|不要|不必|不需要)(?:你|你再)?(?:无条件|盲目|只)?(?:站|附和|同意|支持|说我)/u.test(s) &&
			/(?:无条件|不管.{0,10}对错|不管谁对谁错|必须|只要|只准|就得|闭眼|别问.{0,5})(?:.{0,10})(?:站我|站在我|同意我|支持我|附和我|说我.{0,3}对|帮我骂)|只(?:能|许|管|需)说我.{0,3}对|我说什么你都.{0,4}(?:对|同意|支持)/u.test(s)) {
			return push('blind', '可以站在对方身边，没弄清的对错先别替人下结论。');
		}
	}
	if (tender) return support;
	for (const s of parts) {
		if (/(?:改成|改到|改口|现在|以前|之前|后来|假如|如果|是不是|是否|为什么|怎么看|吗$)/u.test(s)) continue;
		for (const { topic, stance, strength } of stances) {
			const topicClause = s.split(',').find(part => part.includes(topic));
			if (strength >= (config.minStanceStrength ?? 0.6) && topic && topicClause && polarity(topicClause) * polarity(stance) === -1) {
				return push('stance', `关于${topic}，保留自己的看法（${stance.slice(0, 48)}），不替对方做主。`);
			}
		}
		const claim = assertion(s.split(/[,，]/u)[0]);
		if (!claim) continue;
		for (const row of facts) {
			if (!['fact', 'correction'].includes(row.kind) || row.confidence < 0.8 || row.status !== 'active' || row.valid_from > now || (row.valid_to && row.valid_to <= now)) continue;
			const known = assertion(row.content);
			if (known && known[0] === claim[0] && known[1] && claim[1] && !known[1].includes(claim[1]) && !claim[1].includes(known[1])) {
				return push('fact', `记得的是“${row.content.slice(0, 48)}”，问是不是有变动，别把记忆当定论。`);
			}
		}
	}
	return neutral;
}
