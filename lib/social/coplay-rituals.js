/**
 * coplay-rituals.js —— 状态机式轻共玩题库、每日鲸鱼签与关系阶段门控深聊卡：
 * 1. 海龟汤（12 套题库）：汤底强制服务端隔离，抽题接口绝不剧透，支持 3 级渐进提示；
 * 2. 每日鲸鱼签（16 签）：按人+自然日确定性抽签，同日幂等，可一键收藏入共享手账；
 * 3. 阶段门控问答卡（18 题）：按 relation_ledger.stage 决定允许尺度（early / mid / deep）。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv } from '../memory/db.js';
import { getStageMeta } from '../affect/relations.js';

export const TURTLE_SOUP_BANK = Object.freeze([
	{
		id: 'soup_midnight_elevator',
		title: '十四楼的雨伞',
		difficulty: 'easy',
		surface: '小满每天下班坐电梯都要先按 14 楼再走楼梯回 16 楼的家，只有下雨天他才直接按 16 楼。为什么？',
		truth: '小满个子不够高（或手不够长），平时只能按到 14 楼按钮；只有下雨天手里带了长柄雨伞，才可以用伞尖戳到 16 楼按钮。',
		hints: ['关键不在 14 楼发生了什么，而在于“平时按不到”。', '下雨天会多出一件日常随身物品。', '小满个子很矮，长柄雨伞帮他够到了更高的按钮。']
	},
	{
		id: 'soup_light_lighthouse',
		title: '熄掉的一盏灯',
		difficulty: 'medium',
		surface: '他临睡前习惯性地随手关掉了房间外的一盏灯，第二天醒来后看了一眼新闻，瞬间崩溃自责。发生了什么？',
		truth: '他是海边灯塔（或小型机场信号塔）的夜间值班员，临睡前顺手关掉的主灯其实是灯塔探照灯，导致夜晚船只触礁出事。',
		hints: ['那盏灯不是给卧室照明用的。', '他的职业和夜晚出行/航海交通有关。', '他住在灯塔里，关掉的是整片海域指引方向的灯塔主灯。']
	},
	{
		id: 'soup_warm_milk',
		title: '凉掉的热牛奶',
		difficulty: 'easy',
		surface: '半夜厨房桌上有半杯本来刚热好的牛奶，猫没有碰，窗也没开，早上主人却发现它稳稳结了一层冰壳在冰箱里。怎么回事？',
		truth: '牛奶不是主人自己端进去的，而是智能家政/室友半夜口渴没开灯以为是喝剩的冷饮放回了冷冻室——不对，其实主人半夜梦游顺手把杯子放进了冰箱冷冻层。',
		hints: ['注意“猫没碰、窗没开”是在排除外人闯入。', '把杯子挪走的人其实就在家里，并且当时意识不清醒。', '主人半夜梦游把热牛奶随手放进了冷冻室。']
	},
	{
		id: 'soup_half_match',
		title: '沙漠里的半根火柴',
		difficulty: 'easy',
		surface: '沙漠深处躺着一个没有任何脚印、衣着完整但手里紧紧攥着半根烧断火柴的男人。周围没有任何打斗痕迹。为什么？',
		truth: '一行人乘热气球遇险坠落前必须减重，大家抽签决定谁跳下去，男人抽到了那半根短火柴。',
		hints: ['周围“没有任何脚印”说明他不是走着来的。', '他是在高空做出了选择之后才落到这里的。', '热气球超重减员时用火柴长短抽签，他抽中了最短的那半根。']
	},
	{
		id: 'soup_birthday_photo',
		title: '少了一人的生日合照',
		difficulty: 'medium',
		surface: '闺蜜生日聚会上四个人开心地举杯合影，事后拿到照片却吓得立刻报警。其实照片既没 P 也没多出陌生人。怎么回事？',
		truth: '既然四个人都在镜头里举杯同框，原本负责站在对面按快门的人根本不在房间里，而是陌生闯入者拍完传来的（或门外窗玻璃反光暴露了暗处偷拍者）。',
		hints: ['先数清楚聚会当时一共有几个人。', '镜头里的四个人一个都没少，但照片视角在她们对面。', '没有三脚架也没设定时，是暗处的陌生人帮她们按了快门。']
	},
	{
		id: 'soup_late_voicemail',
		title: '零点零二分的语音',
		difficulty: 'medium',
		surface: '阿宁在零点刚过两分时收到异地好友发来的 60 秒语音，整条语音里只有风声和火车过站广播，她听完却长舒一口气睡着了。为什么？',
		truth: '好友之前连续几天高烧失联让阿宁以为出事了；这条虽然在风里误触或没来得及说话的语音，证明好友已经好起来并且坐上车往回赶了。',
		hints: ['关注点不是对方在语音里说了什么，而是“火车广播”证明了状态。', '好友之前因为某种原因让人很担心安全或行踪。', '广播说明好友正平安坐高铁回来，而且刚好踩点过零点报了平安。']
	},
	{
		id: 'soup_silent_piano',
		title: '空琴房里的掌声',
		difficulty: 'easy',
		surface: '女孩在无人的琴房弹完最后一段曲子后听见清晰的掌声，她不但没害怕，反而笑着鞠了个躬。为什么？',
		truth: '女孩从小失明，看不见窗外其实停了好几位一直陪她练琴的老师和同学；或者门外其实开着玻璃隔音窗，朋友在门口比完手势鼓掌。',
		hints: ['“无人”只是女孩自己的主观判断。', '女孩因为某种感官限制没看见身边的听众。', '女孩失明，一直陪练的老师和朋友就在屋里安静听完了全曲。']
	},
	{
		id: 'soup_last_bus',
		title: '空车不停站',
		difficulty: 'easy',
		surface: '深夜末班公交车上空无一人，站在站台下的阿哲拼命挥手，司机看见了他却偏偏加速开走了，几分钟后阿哲还发微信谢谢司机。为什么？',
		truth: '那不是去阿哲要往方向的那路车，而是司机看到前方路口有积水/故障改道，同时后面还跟着真正的加班末班车（或司机是认识的朋友先替他鸣笛示意后面的车）。',
		hints: ['司机并无恶意，阿哲反而感谢他。', '阿哲并不是一定要坐这辆空车。', '这辆车收车返场了，司机看出来他坐错站台，挥手指引他去了对面刚进站的真正末班车。']
	},
	{
		id: 'soup_two_watches',
		title: '停在不同的两块表',
		difficulty: 'medium',
		surface: '爷爷书桌抽屉里有两块老式机械表，一块停在 7:15，另一块停在 7:18，明明同时断了发条却相差三分钟。奶奶见了每天都要给第一块擦灰。为什么？',
		truth: '爷爷当年总是故意把自己的表拨快三分钟好不错过和奶奶约会（或赶火车接她），表同时停了以后依然留着那三分钟温柔时差。',
		hints: ['两块表不是同一个时间坏掉的，而是原本时间就不一样。', '这个三分钟误差是人为故意调出来的。', '爷爷每次约会都习惯把手表调快三分钟提前到场，两块表停住时依然保持着这个小秘密。']
	},
	{
		id: 'soup_umbrella_rack',
		title: '多出来的晴雨伞',
		difficulty: 'easy',
		surface: '合租屋门口的伞架明明只有三个人住却经常多出一把干爽的旧黑伞，大家以为闹鬼，结果房东看完监控反而给这屋减了房租。怎么回事？',
		truth: '一楼独居的老爷爷记性不好常忘带伞，合租的年轻人每天顺手把门口这把共用黑伞留着给老爷爷应急，老人家又悄悄放回来；房东知道后觉得他们特别善良。',
		hints: ['黑伞并不是住户三人故意买来备用的，也没有外人偷住。', '有人默默借用又悄悄归还，房东因此夸了他们。', '楼下独居老人每次下雨都会借这把公共伞再放回原位，房东从监控看见年轻人长期故意多留一把方便老人。']
	},
	{
		id: 'soup_tea_stain',
		title: '杯底的茶叶梗',
		difficulty: 'hard',
		surface: '他每次和刚分手的前任在咖啡馆谈最后细节都只点同一款最苦的现泡清茶，谈完立刻买单走人；其实他平时只喝甜奶茶。为什么？',
		truth: '他用杯底立起来的茶叶梗或余温倒计时做自己的情绪锚点，一旦茶彻底凉透变涩（大约 15 分钟）就绝不拖泥带水离开，怕再多待一秒会舍不得哭出来。',
		hints: ['他并非真的突然爱喝苦茶，而是在借这杯茶控制某种节奏。', '和谈话时长以及克制眼泪有关。', '他靠咽下一口很苦的茶强行保持清醒，约定茶凉就必须转身走，免得情绪崩掉。']
	},
	{
		id: 'soup_blue_train',
		title: '海底蓝的末班车票',
		difficulty: 'medium',
		surface: '女孩每年同一天都会买一张最早一班又退掉，只保留打印出来的纸质报销凭证夹在手账里。她从来没上过那趟车。为什么？',
		truth: '那是当年她和异地挚友/恋人约好考完试要一起去海边坐的车次，后来对方因意外再没能同行，她每年留下这张同车次凭证当成按时赴约的纪念。',
		hints: ['她并不是为了报销或占座，车票日期每年都是同一天。', '这趟车承载着一个未能成行的共同约定。', '那是曾和重要的人约好一起去海边的车次，她在每年约定这天保留凭证当作心里的小纪念。']
	}
]);

export const WHALE_FORTUNES = Object.freeze([
	{ level: '大吉 · 潮汐顺风', headline: '今天像踩在刚涨起来的蓝海面上，风会自己往你那边吹。', yi: '啃块难骨头 / 约熟人摸鱼 / 听一首老歌', ji: '反复内耗三分钟前说过的话', luckyColor: '深海群青', fishNote: '今天如果突然想发疯夸自己两句，我全票附议。' },
	{ level: '上吉 · 泡泡糖晴日', headline: '适合把积灰的小念头拿出来晒晒太阳，说不定顺手就成了。', yi: '整理桌面 / 吃口热乎的 / 早半小时歇着', ji: '空腹喝冰美式', luckyColor: '海盐白', fishNote: '先做最轻的那一小步，别一上来就立全年 flag 吓唬自己。' },
	{ level: '中吉 · 浅滩捡贝壳', headline: '没有惊天动地的大浪，但角落里会滚出一两颗亮晶晶的小好事。', yi: '散步五分钟 / 回一条拖了两天的好消息', ji: '熬到眼睛发酸还不放手机', luckyColor: '琥珀金', fishNote: '慢半拍也不丢人，鲸鱼换气也要慢慢浮上来的。' },
	{ level: '小吉 · 玻璃汽水签', headline: '平平淡淡里藏了半勺甜，适合自己对自己温柔一点。', yi: '点杯喜欢的 / 给自己留一段放空时间', ji: '把别人的急脾气背到自己肩上', luckyColor: '薄荷冰蓝', fishNote: '如果今天有点懒得讲话，安静待着发呆也算休息。' },
	{ level: '上吉 · 夜航微光', headline: '傍晚之后直觉格外准，拖着没理清的线头可能会忽然解开。', yi: '写两句随笔 / 听雨声或纯音乐', ji: '一边刷负能量一边失眠', luckyColor: '星夜靛蓝', fishNote: '夜深了要是还没收工，先喝口水喘口气再看两眼。' },
	{ level: '中吉 · 珊瑚躲猫猫', headline: '适合缩小社交半径，只和真正听得懂你半句话的人呆在一起。', yi: '拒绝一个不想去的局 / 窝着看喜欢的番', ji: '勉强自己充当全能老好人', luckyColor: '珊瑚粉', fishNote: '能量电量只留给自己在乎的事，剩下的先省电。' },
	{ level: '大吉 · 双倍加餐签', headline: '今天手气意外不错，小到外卖多送一小份，大到卡住的事突然松动。', yi: '顺路买点想吃的小零嘴 / 试试新点子', ji: '太谦虚把功劳全推出去', luckyColor: '奶油杏', fishNote: '有好事一定要告诉我一声，我负责鼓掌起哄！' },
	{ level: '小吉 · 咸风慢邮', headline: '节奏会比预期慢一点，别急着催进度，顺着水流划几下就好。', yi: '拆分成 15 分钟小任务 / 伸个大懒腰', ji: '一次性打开十几个标签页然后焦虑', luckyColor: '雾蓝灰', fishNote: '卡壳的时候站起来倒杯水，往往回来就看顺眼了。' },
	{ level: '中吉 · 鲸鱼翻身签', headline: '旧的烦心事今天会悄悄翻篇，适合做一次轻量断舍离。', yi: '清掉几个过期备忘 / 删几张废图', ji: '翻旧账自己气自己', luckyColor: '浪花银', fishNote: '腾出一点内存，后面才好装好玩的新记忆呀。' },
	{ level: '上吉 · 刚好赶上', headline: '差三秒错过红灯和刚好卡点赶上热饭，今天大概属于后者。', yi: '提前五分钟出门 / 给重要的事发个确认', ji: '临睡前才想起还有件正事', luckyColor: '晴空天蓝', fishNote: '运气好的时候也别太飘，系好安全带慢慢飞~' },
	{ level: '小吉 · 软绵云朵', headline: '大脑可能偶尔有点飘，适合做收尾、复盘和低压力小事。', yi: '热敷一下肩膀 / 听熟人碎碎念', ji: '今天签重要决定还不复查两遍', luckyColor: '珍珠米白', fishNote: '今天脑子掉线的话，让我替你记两笔也行。' },
	{ level: '大吉 · 灯塔亮灯', headline: '你想坚持的那件事虽然慢，其实早有人或你自己悄悄看见微光了。', yi: '把做完的小成果截图留个底', ji: '跟不相干的人比速度', luckyColor: '暖橘金', fishNote: '回头看看，你其实比上个月厉害稳当了不止一点点。' },
	{ level: '中吉 · 顺水推舟', headline: '碰上别人递来的好意或顺路机会，大方接住比客气推掉更好。', yi: '直接说“好呀谢谢” / 交换一个小巧思', ji: '因为不好意思错过原本属于你的便宜', luckyColor: '青瓷绿', fishNote: '别老想着以后怎么还人情，熟人之间本来就是你来我往嘛。' },
	{ level: '小吉 · 躲进被窝', headline: '如果天气或情绪有一点低气压，今天允许自己合理节能模式。', yi: '早点洗完澡 / 穿舒服软和的衣服', ji: '强行要求自己时刻保持鸡血满分', luckyColor: '月光蓝', fishNote: '就算今天什么惊天成就也没完成，好好吃饭睡觉也是满分支线。' },
	{ level: '上吉 · 新梗解锁', headline: '今天聊天大概率会冒出让人笑出声的神回复或好玩的默契瞬间。', yi: '跟搭子吹吹水 / 把好笑的事存进手账', ji: '一个人闷头憋坏笑', luckyColor: '柠檬浅黄', fishNote: '碰到特别离谱好笑的梗记得投喂进咱俩词典！' },
	{ level: '中吉 · 深水回响', headline: '平静且踏实的一天，原本悬着心里的小石头正在一点点落回原地。', yi: '按自己的节奏收尾今天 / 好好睡满七小时', ji: '半夜两点半突然思考人生意义', luckyColor: '深海青绿', fishNote: '稳稳当当其实最难得了，今晚也好好休息哦。' }
]);

export const DEEP_TALK_DECK = Object.freeze([
	{ id: 'dt_early_1', tier: 'early', question: '如果现在能瞬移去买一样热乎乎的小吃，你最想吃什么？' },
	{ id: 'dt_early_2', tier: 'early', question: '最近有没有哪个一秒钟的小瞬间，让你突然觉得“还挺有意思的”？' },
	{ id: 'dt_early_3', tier: 'early', question: '如果一周里必须偷偷删掉一个固定待办，你最想把哪件事扔出日程表？' },
	{ id: 'dt_early_4', tier: 'early', question: '你手机里最舍不得删的一张无关紧要照片，大概是什么时候拍的？' },
	{ id: 'dt_early_5', tier: 'early', question: '下雨天如果不用上班上学，你会想在窗边干嘛？' },
	{ id: 'dt_early_6', tier: 'early', question: '挑一首最近单曲循环最多、但有点不好意思在群里公开安利的歌？' },
	{ id: 'dt_mid_1', tier: 'mid', question: '别人通常容易误会你哪一点，而认识久了才会发现其实完全相反？' },
	{ id: 'dt_mid_2', tier: 'mid', question: '这阵子最消耗你精力的一件小事是什么？其实你觉得别人能搭把手吗？' },
	{ id: 'dt_mid_3', tier: 'mid', question: '你觉得自己在什么状态下，最像真正放下了防备、彻底松弛下来？' },
	{ id: 'dt_mid_4', tier: 'mid', question: '如果把今年到现在的生活剪成一个三分钟预告片，背景音乐会选什么调调？' },
	{ id: 'dt_mid_5', tier: 'mid', question: '有没有哪句以前觉得很矫情的话，最近忽然某天好像有点懂了？' },
	{ id: 'dt_mid_6', tier: 'mid', question: '当你想夸自己但又懒得说出口的时候，一般会用什么方式奖励自己？' },
	{ id: 'dt_deep_1', tier: 'deep', question: '有没有一个一直没太敢对别人提起的害怕，其实偶尔夜深时还是会冒出来？' },
	{ id: 'dt_deep_2', tier: 'deep', question: '对比两年前的自己，你现在最庆幸没弄丢的温柔或原则是什么？' },
	{ id: 'dt_deep_3', tier: 'deep', question: '如果此刻有另一个完全理解你的人坐在对面，你最希望对方只听不说、点个头的那句话是什么？' },
	{ id: 'dt_deep_4', tier: 'deep', question: '你记忆里最想再重来一次、但哪怕只改变一个小细节都不愿意的某天是什么时候？' },
	{ id: 'dt_deep_5', tier: 'deep', question: '你对“被坚定偏爱着”最具体的日常画面想象是什么样的？' },
	{ id: 'dt_deep_6', tier: 'deep', question: '如果明年回看今年，你希望咱俩这本小手账里一定记着一件什么事？' }
]);

const INTIMATE_STAGES = new Set(['confidant', 'close', 'partner', 'soulmate']);
const EARLY_ONLY_STAGES = new Set(['guarded', 'strained', 'stranger', 'nodding']);

export function allowedTiersForStage(stage = 'acquaintance') {
	const s = String(stage || 'acquaintance').trim().toLowerCase();
	const meta = getStageMeta(s);
	const group = meta?.group || '';
	if (INTIMATE_STAGES.has(s) || group === 'intimate') return ['early', 'mid', 'deep'];
	if (EARLY_ONLY_STAGES.has(s) || group === 'negative' || group === 'distant') return ['early'];
	return ['early', 'mid'];
}

function stableHashInt(str) {
	let h = 2166136261;
	const s = String(str || '');
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

function formatDayKey(ts) {
	const d = new Date(ts);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

export class CoplayRitualEngine {
	constructor({ db, sharedSpace, now = () => Date.now() } = {}) {
		this.db = db;
		this.sharedSpace = sharedSpace;
		this.now = now;
	}

	listTurtleSoupBank() {
		return TURTLE_SOUP_BANK.map((item) => ({
			id: item.id,
			title: item.title,
			difficulty: item.difficulty,
			surface: item.surface,
			hintCount: item.hints.length
		}));
	}

	drawTurtleSoup({ ownerId = 'user:master', channelId = 'dsh:main', mysteryId = '', startSession = true, now = this.now() } = {}) {
		const owner = String(ownerId || 'user:master');
		const cid = String(channelId || 'dsh:main');
		const histKey = `rituals.soup_history.${owner}`;
		const played = Array.isArray(getKv(this.db, histKey, [])) ? getKv(this.db, histKey, []) : [];

		let picked = mysteryId
			? TURTLE_SOUP_BANK.find((x) => x.id === String(mysteryId).trim())
			: null;
		if (!picked) {
			const unplayed = TURTLE_SOUP_BANK.filter((x) => !played.includes(x.id));
			const pool = unplayed.length > 0 ? unplayed : TURTLE_SOUP_BANK;
			picked = pool[Math.floor(Math.random() * pool.length)];
		}

		const nextHist = [...played.filter((id) => id !== picked.id), picked.id].slice(-TURTLE_SOUP_BANK.length);
		try { setKv(this.db, histKey, nextHist, now); } catch { /* ignore */ }

		let session = null;
		if (startSession) {
			this.db.prepare("UPDATE coplay_sessions SET status = 'ended', updated_at = ? WHERE owner_id = ? AND channel_id = ? AND status = 'active'")
				.run(now, owner, cid);
			const id = `play_${randomUUID()}`;
			const state = {
				title: `海龟汤 · ${picked.title}`,
				topic: picked.title,
				mysteryId: picked.id,
				difficulty: picked.difficulty,
				surface: picked.surface,
				truth: picked.truth,
				hints: picked.hints,
				hintsUsed: 0,
				turns: 0,
				notes: []
			};
			this.db.prepare(`
				INSERT INTO coplay_sessions (id, owner_id, channel_id, game_type, state_json, status, created_at, updated_at)
				VALUES (?, ?, ?, 'turtle_soup', ?, 'active', ?, ?)
			`).run(id, owner, cid, JSON.stringify(state), now, now);
			session = { id, gameType: 'turtle_soup', title: state.title, channelId: cid };
		}

		return {
			ok: true,
			session,
			puzzle: {
				id: picked.id,
				title: picked.title,
				difficulty: picked.difficulty,
				surface: picked.surface,
				hintCount: picked.hints.length
			}
		};
	}

	revealTurtleSoupHint({ ownerId = 'user:master', channelId = '', revealTruth = false, now = this.now() } = {}) {
		const row = this.sharedSpace?.getActiveCoplay?.({ ownerId, channelId });
		if (!row) return { ok: false, error: '当前没有进行中的海龟汤局' };
		let state = {};
		try { state = JSON.parse(row.state_json || '{}'); } catch { state = {}; }
		const hints = Array.isArray(state.hints) ? state.hints : [];
		const currentUsed = Math.max(0, Number(state.hintsUsed) || 0);

		if (revealTruth) {
			return {
				ok: true,
				id: row.id,
				title: state.title || row.game_type,
				surface: state.surface || '',
				truth: state.truth || '该局为自由命题海龟汤，没有预设题库汤底。',
				hintsUsed: currentUsed,
				totalHints: hints.length
			};
		}

		if (hints.length === 0) {
			return { ok: false, error: '自由出题局暂无内置提示条' };
		}
		const nextIdx = Math.min(hints.length, currentUsed + 1);
		state.hintsUsed = nextIdx;
		this.db.prepare('UPDATE coplay_sessions SET state_json = ?, updated_at = ? WHERE id = ?')
			.run(JSON.stringify(state), now, row.id);
		return {
			ok: true,
			id: row.id,
			hintIndex: nextIdx,
			totalHints: hints.length,
			hint: hints[nextIdx - 1]
		};
	}

	drawDailyFortune({ ownerId = 'user:master', saveToArtifacts = false, now = this.now() } = {}) {
		const owner = String(ownerId || 'user:master');
		const dayKey = formatDayKey(now);
		const kvKey = `rituals.fortune.${owner}.${dayKey}`;
		const cached = getKv(this.db, kvKey, null);
		let fortune = cached;
		if (!fortune) {
			const idx = stableHashInt(`${owner}:${dayKey}`) % WHALE_FORTUNES.length;
			fortune = { dayKey, index: idx, ...WHALE_FORTUNES[idx] };
			try { setKv(this.db, kvKey, fortune, now); } catch { /* ignore */ }
		}
		let artifact = null;
		if (saveToArtifacts && this.sharedSpace) {
			artifact = this.sharedSpace.addArtifact({
				ownerId: owner,
				kind: 'milestone',
				title: `每日鲸鱼签 · ${fortune.level}`,
				detail: `${fortune.headline}｜宜：${fortune.yi}`,
				moodTint: fortune.luckyColor,
				dedupeKey: `fortune:${dayKey}`,
				dedupeWindowMs: 24 * 3600_000,
				now
			});
		}
		return { ok: true, ownerId: owner, dayKey, cached: Boolean(cached), fortune, artifact };
	}

	drawDeepTalk({ ownerId = 'user:master', stage = '', now = this.now() } = {}) {
		const owner = String(ownerId || 'user:master');
		let resolvedStage = String(stage || '').trim();
		if (!resolvedStage && this.db) {
			const rel = this.db.prepare('SELECT stage FROM relation_ledger WHERE owner_id = ?').get(owner);
			resolvedStage = String(rel?.stage || 'acquaintance');
		}
		const allowed = allowedTiersForStage(resolvedStage);
		const deck = DEEP_TALK_DECK.filter((c) => allowed.includes(c.tier));
		const cursorKey = `rituals.deeptalk_cursor.${owner}`;
		const seen = Array.isArray(getKv(this.db, cursorKey, [])) ? getKv(this.db, cursorKey, []) : [];
		const unseen = deck.filter((c) => !seen.includes(c.id));
		const pool = unseen.length > 0 ? unseen : deck;
		const card = pool[0];
		const nextSeen = [...seen.filter((id) => id !== card.id), card.id].slice(-deck.length);
		try { setKv(this.db, cursorKey, nextSeen, now); } catch { /* ignore */ }
		return {
			ok: true,
			ownerId: owner,
			stage: resolvedStage || 'acquaintance',
			allowedTiers: allowed,
			card
		};
	}
}
