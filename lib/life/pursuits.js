/**
 * pursuits.js —— 原创机制 #1：B-PACE 分叉式自主追求与双向共演化引擎。
 * (Bifurcating Personal-Pursuit & Co-Evolution Engine)
 *
 * 目标：
 * 1. 让兴趣不再停留在无状态重复抽签（如连续 14 天挑拼图直边），而是跨越数天至数周推进：
 *    spark -> prepare -> attempt -> friction -> attempt -> completed | pivoted | shelved；
 * 2. 严格区分 room_imaginal（房间内整理/琢磨/构思）与 verified_shared（用户真实参与/赠送），
 *    不虚构未发生的外部现实行为；
 * 3. 支持用户参与分叉（user_suggestion / gift / recipe / coplay）、双向特征发现（latent_traits）、
 *    防同化三层身份弹性锚（comprehension / situational_play / core_adoption），
 *    以及零 LLM 消耗的「小鱼的房间/鱼缸」环境投影与非数值成长里程碑。
 */
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../memory/db.js';
import { beijingDateParts } from './circadian.js';

const ACTIVE_STAGES = new Set(['spark', 'prepare', 'attempt', 'friction']);
const FINISHED_STAGES = new Set(['completed', 'pivoted', 'shelved']);
const MAX_ACTIVE_PURSUITS = 3;

const PURSUIT_FAMILIES = [
	{
		category: 'puzzle',
		match: /拼图|puzzle/i,
		titleFor: (t) => `拼完那幅「${t}」`,
		placement: 'desk',
		objectKind: 'craft',
		tasteLabel: '享受慢慢拼凑边缘和色块的过程',
		stages: [
			{ stage: 'spark', progress: 8, summary: '把盒子掀开看了眼总块数，决定先理出一块安静桌面' },
			{ stage: 'prepare', progress: 22, summary: '把带直边的轮廓块和明显色块按颜色分进了几个小盒' },
			{ stage: 'attempt', progress: 44, summary: '终于把四条外框严丝合缝合拢了，空出一整片中间区域' },
			{ stage: 'friction', progress: 60, summary: '遇到一大片几乎同色的渐变区，翻来覆去试了半天没对上，先搁着歇眼', frictionNote: '同色渐变区域容易眼花卡壳' },
			{ stage: 'attempt', progress: 84, summary: '换了个光线角度重新比对缺口纹路，一口气连上了十来块' },
			{ stage: 'completed', progress: 100, summary: '最后一块按下去发出一声轻响，整幅画面总算完整躺在桌上了' }
		]
	},
	{
		category: 'photo',
		match: /摄影|拍照|晚霞|光影|胶片|相机/i,
		titleFor: (t) => `整理一组「${t}」光影笔记`,
		placement: 'desk',
		objectKind: 'album',
		tasteLabel: '偏爱带点生活气息、自然不刻意摆拍的微糊光影',
		stages: [
			{ stage: 'spark', progress: 10, summary: '翻出之前收藏的几张光影参考图，突然想认真琢磨下明暗层次' },
			{ stage: 'prepare', progress: 24, summary: '按晴天、阴天和雨后反光把存下来的构图笔记归了三类' },
			{ stage: 'attempt', progress: 46, summary: '对比了几组三分法和前景遮挡的例子，记下自己更顺眼的站位' },
			{ stage: 'friction', progress: 62, summary: '纠结到底喜欢锐利干净的构图，还是有点晃动感但更有故事味的画面', frictionNote: '构图工整度与生活感之间的审美拉扯' },
			{ stage: 'attempt', progress: 82, summary: '把最打动自己的几张挑出来排成九宫格，顺手写下当时盯住的细节' },
			{ stage: 'completed', progress: 100, summary: '挑出了自己最偏爱的几张「小鱼精选」，总算理清了喜欢的光影味道' }
		]
	},
	{
		category: 'birdwatching',
		match: /观鸟|鸟类|羽翼|望远镜|飞鸟/i,
		titleFor: (t) => `攒一份「${t}」声音与剪影图鉴`,
		placement: 'shelf',
		objectKind: 'notebook',
		tasteLabel: '对清晨短促的鸟鸣节拍和剪影轮廓特别敏感',
		stages: [
			{ stage: 'spark', progress: 7, summary: '听见窗外传过一阵陌生的短促叫声，突然想认一认常见小鸟的习惯' },
			{ stage: 'prepare', progress: 20, summary: '建了一张小卡片清单，按叫声快慢和尾巴形状区分不同种类' },
			{ stage: 'attempt', progress: 41, summary: '顺着图鉴把麻雀、白头鹎和喜鹊的剪影特征划出了重点' },
			{ stage: 'friction', progress: 58, summary: '发现几种褐色小鸟远看长得几乎一样，光靠背图实在太容易认混', frictionNote: '小型羽色相近鸟类难以单靠轮廓区分' },
			{ stage: 'attempt', progress: 80, summary: '改从停枝动作和出现时段入手，总算记牢了几组不会搞混的线索' },
			{ stage: 'completed', progress: 100, summary: '手边多了一本歪歪扭扭但分类清楚的听音剪影册，下次听到就能对上号' }
		]
	},
	{
		category: 'music',
		match: /听歌|歌单|老歌|音乐|钢琴|唱片/i,
		titleFor: (t) => `编一份「${t}」私人歌单`,
		placement: 'desk',
		objectKind: 'playlist',
		tasteLabel: '习惯在安静夜晚循环带雨声前奏或克制编曲的歌',
		stages: [
			{ stage: 'spark', progress: 9, summary: '随机听到一段很戳心弦的前奏，顺手起了想理一份专属歌单的念头' },
			{ stage: 'prepare', progress: 23, summary: '把平时单曲循环过的几首歌先塞进草稿单，分出提神和发呆两档' },
			{ stage: 'attempt', progress: 45, summary: '仔细排了前五首的起承转合，试着让上一首的尾音顺滑接住下一首' },
			{ stage: 'friction', progress: 63, summary: '中段有两首歌风格撞车太吵，换了三次顺序还是觉得衔接有点跳', frictionNote: '歌单中段情绪过渡不够顺滑' },
			{ stage: 'attempt', progress: 85, summary: '抽掉那首太满的副歌，插进一段纯器乐间奏，整条线一下透气了' },
			{ stage: 'completed', progress: 100, summary: '歌单终于定稿存好，从头到尾听完刚好够自己安静放空一整晚' }
		]
	},
	{
		category: 'drawing',
		match: /画画|绘画|素描|插画|涂鸦|画鲸/i,
		titleFor: (t) => `试着画好「${t}」`,
		placement: 'desk',
		objectKind: 'sketch',
		tasteLabel: '比起完美线条更喜欢留一点歪歪扭扭的手感',
		stages: [
			{ stage: 'spark', progress: 8, summary: '顺手在纸角涂了两笔线条，忽然想认真把脑袋里的画面画出来' },
			{ stage: 'prepare', progress: 22, summary: '搜集了几张简单的轮廓参考，把比例草稿用轻线铺了一遍' },
			{ stage: 'attempt', progress: 43, summary: '磕磕绊绊勾完了主轮廓，盯着看了三秒自己先笑出了声' },
			{ stage: 'friction', progress: 60, summary: '尾巴和光影衔接的地方越修越僵，擦破了一小块草稿纸有点气馁', frictionNote: '线条反复涂改导致画面发僵' },
			{ stage: 'attempt', progress: 83, summary: '干脆放下追求工整的执念，留了几笔放松的粗细变化反而生动多了' },
			{ stage: 'completed', progress: 100, summary: '画好了第一张有点笨拙但越看越顺眼的小成品，压在桌角留念' }
		]
	},
	{
		category: 'recipe',
		match: /饮料|气泡水|蜂蜜|柠檬|热汤|夜宵|食谱|做饭|咖啡|茶/i,
		titleFor: (t) => `琢磨「${t}」的顺口配方`,
		placement: 'desk',
		objectKind: 'recipe_card',
		tasteLabel: '对甜酸比例很挑剔，稍微腻一点就会记住教训',
		stages: [
			{ stage: 'spark', progress: 10, summary: '想起之前聊到过的好味道，动了记一份自己顺口配方的心思' },
			{ stage: 'prepare', progress: 25, summary: '把手里记下的基础配比和手边喜欢的风味写在一张便签卡上' },
			{ stage: 'attempt', progress: 47, summary: '先记了第一版稳妥配比，想着下次按清淡口少放一点调料' },
			{ stage: 'friction', progress: 64, summary: '复盘时发现酸甜/咸淡很容易一不小心下手重了，拿不准恰好的比例', frictionNote: '调味比例失衡，容易偏甜或过酸' },
			{ stage: 'attempt', progress: 86, summary: '重新调整了先后顺序和减半用量，总算摸出了不出错的平衡点' },
			{ stage: 'completed', progress: 100, summary: '把终于满意的「顺口版」写正经抄在了配方卡上，夹进了桌边手账' }
		]
	},
	{
		category: 'watch',
		match: /追番|新番|番剧|电影|动画|剧集/i,
		titleFor: (t) => `梳理一份「${t}」片单笔记`,
		placement: 'shelf',
		objectKind: 'watchlist',
		tasteLabel: '偏爱节奏不赶、人物有真实小缺点的作品',
		stages: [
			{ stage: 'spark', progress: 10, summary: '翻到几句让人记挂的台词片段，把相关片名都划进了待看清单' },
			{ stage: 'prepare', progress: 24, summary: '按轻快下饭和需要安静整晚看分出两栏，免得挑花了眼' },
			{ stage: 'attempt', progress: 45, summary: '给排在前三的作品各写了一句「为什么想看」，避免跟风堆列表' },
			{ stage: 'friction', progress: 61, summary: '片单越积越长反而有点选择困难，怕开口味不对半路弃掉', frictionNote: '待看列表膨胀产生选择困难' },
			{ stage: 'attempt', progress: 82, summary: '果断划掉几部单纯热门但没心动感的名字，只留最对胃口的三部' },
			{ stage: 'completed', progress: 100, summary: '精简后的小片单清爽多了，以后只想慢吞吞挑真正喜欢的看' }
		]
	},
	{
		category: 'reading',
		match: /读书|看书|阅读|小说|散文|诗/i,
		titleFor: (t) => `整理「${t}」摘录与随想`,
		placement: 'shelf',
		objectKind: 'bookmark',
		tasteLabel: '喜欢记下简短却有画面感的普通句子，不爱堆大道理',
		stages: [
			{ stage: 'spark', progress: 9, summary: '瞄见一句写得很有余味的话，起了慢慢攒摘录卡片的念头' },
			{ stage: 'prepare', progress: 24, summary: '折了几张素色纸签，按心情给书摘标了轻重分类' },
			{ stage: 'attempt', progress: 46, summary: '把让人发呆半分钟的几个段落抄进了本子，顺手批了两句小感想' },
			{ stage: 'friction', progress: 62, summary: '有一段读着太绕没太进去，差点合上本子想直接跳过不看', frictionNote: '长段落晦涩容易失去阅读节奏' },
			{ stage: 'attempt', progress: 83, summary: '换到最舒服的慢速度重读了两遍，反而读出了以前漏掉的反讽' },
			{ stage: 'completed', progress: 100, summary: '折纸签刚好收尾，本子里留住了几句真觉得值得再翻回来的话' }
		]
	},
	{
		category: 'writing',
		match: /写故事|写作|随笔|深海|小说|童话|日记/i,
		titleFor: (t) => `写完那篇「${t}」短篇`,
		placement: 'desk',
		objectKind: 'story_draft',
		tasteLabel: '喜欢带一点荒诞童话感但落脚在温柔日常的小故事',
		stages: [
			{ stage: 'spark', progress: 8, summary: '脑袋里蹦出一个奇怪的小画面，赶紧记下两行开头怕转眼忘了' },
			{ stage: 'prepare', progress: 22, summary: '给故事里的主角想了个不靠谱的小毛病，顺手定了三个场景节点' },
			{ stage: 'attempt', progress: 45, summary: '顺顺当当写出了前两段，连自己都想知道后面会怎么圆回来' },
			{ stage: 'friction', progress: 61, summary: '卡在转折处怎么接都不太自然，删掉重写两遍还是觉得略显生硬', frictionNote: '中段情节转折卡壳' },
			{ stage: 'attempt', progress: 84, summary: '换了个更小更日常的切口推了一步，整个故事一下松弛了下来' },
			{ stage: 'completed', progress: 100, summary: '停在了一个带余韵的小结尾，收进手账盒里等着以后随时续下一章' }
		]
	},
	{
		category: 'room',
		match: /房间|布置|书桌|摆设|鱼缸|灯串/i,
		titleFor: (t) => `重新收拾「${t}」小角落`,
		placement: 'shelf',
		objectKind: 'decor',
		tasteLabel: '喜欢留一点空桌面和暖光，不想把所有角落塞得太满',
		stages: [
			{ stage: 'spark', progress: 10, summary: '盯着桌角看了两眼，忽然想换个更顺手也更舒服的摆法' },
			{ stage: 'prepare', progress: 25, summary: '把零碎小物件全挪到一边，先腾出一片干净的空白视野' },
			{ stage: 'attempt', progress: 48, summary: '试着把常翻的小东西挪到伸手就够到的位置，旧照片摆回了显眼处' },
			{ stage: 'friction', progress: 63, summary: '发现东西一摆整齐反而显得太冷清，来回移了三次还是差点味道', frictionNote: '整齐度与生活温度的取舍' },
			{ stage: 'attempt', progress: 85, summary: '故意把一枚歪歪扭扭的小卡片斜靠在杯子边，一下就有了住人的感觉' },
			{ stage: 'completed', progress: 100, summary: '小角落总算顺眼了，晚上坐着发呆也觉得挺踏实' }
		]
	}
];

function hashString(str) {
	let h = 2166136261;
	const s = String(str ?? '');
	for (let i = 0; i < s.length; i += 1) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

function buildGenericFamily(topic) {
	const h = hashString(topic);
	const variants = [
		{
			verbs: ['翻出一份旧清单', '拆成三个小步子', '挑了个安静时段动手', '在细节衔接上犯了迷糊', '删掉繁琐部分换了轻巧路子', '整理成一页能反复看的小成果'],
			taste: '更偏爱留出呼吸感、不急于求成的慢节奏'
		},
		{
			verbs: ['记下了最初心动的小由头', '备好了顺手的边角小笔记', '先拿最小的一段试了试水', '发现预期和手感有点对不上', '微调了顺序后终于找到了节奏', '留住了这次真正觉得顺心的做法'],
			taste: '愿意保留一点小瑕疵，只要过程是真的有趣'
		},
		{
			verbs: ['把模糊念头写成了具体一行', '对比了两种截然不同的路数', '沿着偏好的方向往前挪了一大截', '半路差点三分钟热度想搁置', '换成只做自己最在意的那一小块', '收尾贴了张小标签放在桌边备忘'],
			taste: '对具体细节比对宏大标签更上心'
		}
	];
	const picked = variants[h % variants.length];
	return {
		category: `general_${h % 997}`,
		titleFor: (t) => `慢慢琢磨「${t}」`,
		placement: h % 2 === 0 ? 'desk' : 'shelf',
		objectKind: 'note_card',
		tasteLabel: picked.taste,
		stages: [
			{ stage: 'spark', progress: 8 + (h % 5), summary: `围绕「${topic}」，${picked.verbs[0]}` },
			{ stage: 'prepare', progress: 22 + (h % 5), summary: `关于「${topic}」，${picked.verbs[1]}` },
			{ stage: 'attempt', progress: 44 + (h % 5), summary: `尝试「${topic}」时，${picked.verbs[2]}` },
			{ stage: 'friction', progress: 60 + (h % 5), summary: `推进「${topic}」时，${picked.verbs[3]}`, frictionNote: `${topic}推进中遇到手感卡壳` },
			{ stage: 'attempt', progress: 82 + (h % 5), summary: `重整「${topic}」后，${picked.verbs[4]}` },
			{ stage: 'completed', progress: 100, summary: `「${topic}」告一段落：${picked.verbs[5]}` }
		]
	};
}

export function resolvePursuitFamily(topic) {
	const t = String(topic ?? '').trim();
	for (const fam of PURSUIT_FAMILIES) {
		if (fam.match.test(t)) return fam;
	}
	return buildGenericFamily(t || '小爱好');
}

function stepIndexForArc(arc) {
	const p = Number(arc?.progress) || 0;
	if (arc?.stage === 'completed' || arc?.stage === 'pivoted' || arc?.stage === 'shelved') return 5;
	if (p < 14) return 1;
	if (p < 34) return 2;
	if (p < 54) return 3;
	if (p < 74) return 4;
	return 5;
}

export function recordGrowthMilestone(db, {
	ownerId = 'user:master',
	kind = 'moment',
	title = '',
	detail = '',
	refId = '',
	now = Date.now()
} = {}) {
	if (!db) return null;
	const cleanTitle = String(title ?? '').trim().slice(0, 80);
	if (!cleanTitle) return null;
	const owner = String(ownerId || 'user:master');
	const k = String(kind || 'moment').slice(0, 32);
	const ref = String(refId || '').slice(0, 120);
	try {
		if (ref) {
			const existing = db.prepare('SELECT id FROM growth_milestones WHERE owner_id = ? AND kind = ? AND ref_id = ? LIMIT 1')
				.get(owner, k, ref);
			if (existing) return { ok: true, id: existing.id, deduplicated: true };
		}
		const id = `ms_${randomUUID()}`;
		db.prepare(`
			INSERT INTO growth_milestones (id, owner_id, kind, title, detail, ref_id, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).run(id, owner, k, cleanTitle, String(detail ?? '').trim().slice(0, 240), ref, now);
		return { ok: true, id, kind: k, title: cleanTitle };
	} catch {
		return null;
	}
}

export function listGrowthMilestones(db, { ownerId = 'user:master', limit = 30 } = {}) {
	if (!db) return [];
	try {
		const lim = Math.max(1, Math.min(100, Number(limit) || 30));
		return db.prepare(`
			SELECT * FROM growth_milestones WHERE owner_id = ?
			ORDER BY created_at DESC LIMIT ?
		`).all(String(ownerId || 'user:master'), lim);
	} catch {
		return [];
	}
}

export function addRoomObject(db, {
	ownerId = 'user:master',
	kind = 'keepsake',
	title = '',
	detail = '',
	originRef = '',
	placement = 'desk',
	pinned = false,
	now = Date.now()
} = {}) {
	if (!db) return null;
	const cleanTitle = String(title ?? '').trim().slice(0, 80);
	if (!cleanTitle) return null;
	const owner = String(ownerId || 'user:master');
	try {
		if (originRef) {
			const hit = db.prepare('SELECT id FROM room_objects WHERE owner_id = ? AND origin_ref = ? AND kind = ? LIMIT 1')
				.get(owner, String(originRef), String(kind || 'keepsake'));
			if (hit) {
				db.prepare('UPDATE room_objects SET title = ?, detail = ?, updated_at = ? WHERE id = ?')
					.run(cleanTitle, String(detail ?? '').trim().slice(0, 240), now, hit.id);
				return { ok: true, id: hit.id, updated: true };
			}
		}
		const id = `obj_${randomUUID()}`;
		db.prepare(`
			INSERT INTO room_objects (id, owner_id, kind, title, detail, origin_ref, placement, pinned, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			id, owner, String(kind || 'keepsake').slice(0, 24), cleanTitle,
			String(detail ?? '').trim().slice(0, 240), String(originRef || '').slice(0, 120),
			String(placement || 'desk').slice(0, 24), pinned ? 1 : 0, now, now
		);
		return { ok: true, id, title: cleanTitle };
	} catch {
		return null;
	}
}

export function listRoomObjects(db, { ownerId = 'user:master', limit = 20 } = {}) {
	if (!db) return [];
	try {
		return db.prepare(`
			SELECT * FROM room_objects WHERE owner_id = ?
			ORDER BY pinned DESC, updated_at DESC LIMIT ?
		`).all(String(ownerId || 'user:master'), Math.max(1, Math.min(80, Number(limit) || 20)));
	} catch {
		return [];
	}
}

export function ensurePursuitForInterest(db, {
	ownerId = 'user:master',
	topic = '',
	reason = '',
	realityMode = 'room_imaginal',
	now = Date.now()
} = {}) {
	if (!db) return null;
	const cleanTopic = String(topic ?? '').trim().slice(0, 48);
	if (!cleanTopic) return null;
	const owner = String(ownerId || 'user:master');
	try {
		const existing = db.prepare(`
			SELECT * FROM pursuit_arcs
			WHERE owner_id = ? AND topic = ? AND stage IN ('spark','prepare','attempt','friction')
			ORDER BY updated_at DESC LIMIT 1
		`).get(owner, cleanTopic);
		if (existing) return existing;

		const activeCount = Number(db.prepare(`
			SELECT COUNT(*) AS c FROM pursuit_arcs
			WHERE owner_id = ? AND stage IN ('spark','prepare','attempt','friction')
		`).get(owner)?.c || 0);
		if (activeCount >= MAX_ACTIVE_PURSUITS) return null;

		const fam = resolvePursuitFamily(cleanTopic);
		const first = fam.stages[0];
		const id = `arc_${randomUUID()}`;
		const mode = realityMode === 'verified_shared' ? 'verified_shared' : 'room_imaginal';
		const title = fam.titleFor(cleanTopic);
		const dk = beijingDateParts(now).dayKey;

		withTransaction(db, () => {
			db.prepare(`
				INSERT INTO pursuit_arcs (
					id, owner_id, topic, title, category, stage, progress, reality_mode,
					friction_note, outcome_summary, crystallized_taste, room_object_id,
					started_at, last_step_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '', ?, ?, ?)
			`).run(id, owner, cleanTopic, title, fam.category, first.stage, first.progress, mode, now, now, now);

			db.prepare(`
				INSERT INTO pursuit_steps (
					id, arc_id, day_key, stage, progress_delta, progress_after, summary, fork_cause, user_input, witnessed, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, 'spark', ?, 1, ?)
			`).run(`pst_${randomUUID()}`, id, dk, first.stage, first.progress, first.progress,
				reason ? `${first.summary}（因为${String(reason).slice(0, 40)}）` : first.summary,
				String(reason ?? '').slice(0, 120), now);
		});
		return db.prepare('SELECT * FROM pursuit_arcs WHERE id = ?').get(id);
	} catch {
		return null;
	}
}

export function listPursuits(db, { ownerId = 'user:master', includeFinished = true, limit = 20 } = {}) {
	if (!db) return [];
	try {
		const sql = includeFinished
			? 'SELECT * FROM pursuit_arcs WHERE owner_id = ? ORDER BY updated_at DESC LIMIT ?'
			: "SELECT * FROM pursuit_arcs WHERE owner_id = ? AND stage IN ('spark','prepare','attempt','friction') ORDER BY updated_at DESC LIMIT ?";
		return db.prepare(sql).all(String(ownerId || 'user:master'), Math.max(1, Math.min(80, Number(limit) || 20)));
	} catch {
		return [];
	}
}

export function getPursuitWithSteps(db, arcId, { limit = 20 } = {}) {
	if (!db || !arcId) return null;
	try {
		const arc = db.prepare('SELECT * FROM pursuit_arcs WHERE id = ?').get(String(arcId));
		if (!arc) return null;
		const steps = db.prepare('SELECT * FROM pursuit_steps WHERE arc_id = ? ORDER BY created_at ASC LIMIT ?')
			.all(arc.id, Math.max(1, Math.min(60, Number(limit) || 20)));
		return { ...arc, steps };
	} catch {
		return null;
	}
}

export function previewNextPursuitStep(db, arc, { now = Date.now() } = {}) {
	if (!arc || FINISHED_STAGES.has(arc.stage)) return null;
	const fam = resolvePursuitFamily(arc.topic);
	const idx = stepIndexForArc(arc);
	const tpl = fam.stages[Math.min(fam.stages.length - 1, idx)];
	const nextProgress = Math.max(Number(arc.progress) || 0, tpl.progress);
	return {
		arcId: arc.id,
		topic: arc.topic,
		title: tpl.summary,
		stage: tpl.stage,
		progress: nextProgress,
		progressDelta: Math.max(0, nextProgress - (Number(arc.progress) || 0)),
		frictionNote: tpl.frictionNote || '',
		tasteLabel: fam.tasteLabel,
		objectKind: fam.objectKind,
		placement: fam.placement,
		category: fam.category,
		realityMode: arc.reality_mode || 'room_imaginal',
		now
	};
}

export function advancePursuitStep(db, {
	arcId,
	dayKey = '',
	now = Date.now(),
	forkCause = 'autonomous',
	userInput = '',
	forceOutcome = '',
	customSummary = '',
	customTaste = ''
} = {}) {
	if (!db || !arcId) return null;
	return withTransaction(db, () => {
		const arc = db.prepare('SELECT * FROM pursuit_arcs WHERE id = ?').get(String(arcId));
		if (!arc || FINISHED_STAGES.has(arc.stage)) return null;
		const preview = previewNextPursuitStep(db, arc, { now });
		if (!preview) return null;
		const dk = dayKey || beijingDateParts(now).dayKey;

		const nextStage = (forceOutcome === 'completed' || forceOutcome === 'pivoted' || forceOutcome === 'shelved')
			? forceOutcome
			: preview.stage;
		const nextProgress = nextStage === 'completed' ? 100
			: (nextStage === 'pivoted' || nextStage === 'shelved') ? Math.max(Number(arc.progress) || 0, preview.progress)
			: preview.progress;
		const delta = Math.max(0, Number((nextProgress - (Number(arc.progress) || 0)).toFixed(2)));
		const summary = String(customSummary || preview.title).slice(0, 180);
		const frictionNote = nextStage === 'friction'
			? (preview.frictionNote || String(arc.friction_note || ''))
			: String(arc.friction_note || '');
		const stepId = `pst_${randomUUID()}`;

		db.prepare(`
			INSERT INTO pursuit_steps (
				id, arc_id, day_key, stage, progress_delta, progress_after, summary, fork_cause, user_input, witnessed, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
		`).run(
			stepId, arc.id, dk, nextStage, delta, nextProgress, summary,
			String(forkCause || 'autonomous').slice(0, 40), String(userInput ?? '').slice(0, 160), now
		);

		let roomObjectId = arc.room_object_id || '';
		let crystallizedTaste = arc.crystallized_taste || '';
		let outcomeSummary = arc.outcome_summary || '';
		let milestone = null;

		if (FINISHED_STAGES.has(nextStage)) {
			outcomeSummary = nextStage === 'completed'
				? summary
				: (nextStage === 'pivoted' ? `中途换了方向：${summary}` : `先搁置啦：${summary}`);
			crystallizedTaste = String(customTaste || (
				nextStage === 'completed'
					? `做完「${arc.topic}」后发现自己${preview.tasteLabel}`
					: (nextStage === 'pivoted' ? `在「${arc.topic}」上转了念，不硬凹原本路数` : `对「${arc.topic}」暂时收手，留着以后心情对了再捡`)
			)).slice(0, 120);

			if (nextStage === 'completed') {
				const obj = addRoomObject(db, {
					ownerId: arc.owner_id,
					kind: preview.objectKind || 'craft',
					title: `${arc.topic} · 完成留念`,
					detail: summary,
					originRef: arc.id,
					placement: preview.placement || 'desk',
					pinned: false,
					now
				});
				if (obj?.id) roomObjectId = obj.id;
				try {
					db.prepare(`
						INSERT INTO preference_ledger (id, topic, polarity, strength, reason, origin, updated_at)
						VALUES (?, ?, 'like', 0.82, ?, 'pursuit_complete', ?)
						ON CONFLICT(topic) DO UPDATE SET
							strength = MIN(1.0, MAX(preference_ledger.strength, 0.82)),
							reason = excluded.reason,
							origin = 'pursuit_complete',
							updated_at = excluded.updated_at
					`).run(`pref_${randomUUID()}`, arc.topic, crystallizedTaste.slice(0, 96), now);
				} catch { /* ignore if table absent */ }
				milestone = recordGrowthMilestone(db, {
					ownerId: arc.owner_id,
					kind: 'pursuit_complete',
					title: `完成了「${arc.title}」`,
					detail: crystallizedTaste,
					refId: arc.id,
					now
				});
			}
		}

		db.prepare(`
			UPDATE pursuit_arcs
			SET stage = ?, progress = ?, friction_note = ?, outcome_summary = ?,
			    crystallized_taste = ?, room_object_id = ?, last_step_at = ?, updated_at = ?
			WHERE id = ?
		`).run(nextStage, nextProgress, frictionNote, outcomeSummary, crystallizedTaste, roomObjectId, now, now, arc.id);

		return {
			arc: db.prepare('SELECT * FROM pursuit_arcs WHERE id = ?').get(arc.id),
			step: { id: stepId, arc_id: arc.id, day_key: dk, stage: nextStage, progress_delta: delta, progress_after: nextProgress, summary, fork_cause: forkCause },
			roomObjectId,
			crystallizedTaste,
			milestone
		};
	});
}

/** 用户建议、送图、菜谱或共玩参与写入追求分叉事件，真实改变后续轨迹与房间物件。 */
export function applyUserInfluenceFork(db, {
	ownerId = 'user:master',
	topicHint = '',
	userText = '',
	forkCause = 'user_suggestion',
	giftTitle = '',
	giftKind = 'gift',
	now = Date.now()
} = {}) {
	if (!db) return null;
	const owner = String(ownerId || 'user:master');
	const hint = String(topicHint || userText || '').trim();
	if (!hint) return null;

	const active = listPursuits(db, { ownerId: owner, includeFinished: false, limit: 12 });
	let target = active.find((a) => hint.includes(a.topic) || a.topic.includes(hint.slice(0, 4)));
	if (!target) {
		const fam = resolvePursuitFamily(hint);
		target = active.find((a) => a.category === fam.category);
	}
	if (!target) {
		const shortTopic = String(topicHint || giftTitle || hint).replace(/[，。！？\s]+/g, ' ').trim().slice(0, 14);
		target = ensurePursuitForInterest(db, {
			ownerId: owner,
			topic: shortTopic,
			reason: String(userText || '').slice(0, 60),
			realityMode: 'verified_shared',
			now
		});
	}

	let roomObject = null;
	if (giftTitle) {
		roomObject = addRoomObject(db, {
			ownerId: owner,
			kind: giftKind || 'gift',
			title: giftTitle,
			detail: String(userText || '').slice(0, 180),
			originRef: target?.id || `gift:${now}`,
			placement: 'desk',
			pinned: true,
			now
		});
	}

	if (!target) {
		return { ok: true, forked: false, roomObject };
	}

	const cleanInput = String(userText || giftTitle || '').trim().slice(0, 140);
	const dk = beijingDateParts(now).dayKey;
	const bump = target.stage === 'friction' ? 18 : 12;
	const nextProgress = Math.min(92, Number(target.progress || 0) + bump);
	const nextStage = target.stage === 'friction' ? 'attempt' : (target.stage === 'spark' ? 'prepare' : target.stage);
	const forkedSummary = target.stage === 'friction'
		? `听进了你提的「${cleanInput.slice(0, 32)}」，卡住的地方一下有了新思路`
		: `因为你聊到「${cleanInput.slice(0, 32)}」，顺手把这个点子融进了「${target.topic}」里`;

	withTransaction(db, () => {
		db.prepare(`
			INSERT INTO pursuit_steps (
				id, arc_id, day_key, stage, progress_delta, progress_after, summary, fork_cause, user_input, witnessed, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
		`).run(`pst_${randomUUID()}`, target.id, dk, nextStage, nextProgress - Number(target.progress || 0), nextProgress, forkedSummary, forkCause, cleanInput, now);
		db.prepare(`
			UPDATE pursuit_arcs
			SET stage = ?, progress = ?, reality_mode = 'verified_shared',
			    room_object_id = COALESCE(NULLIF(?, ''), room_object_id),
			    last_step_at = ?, updated_at = ?
			WHERE id = ?
		`).run(nextStage, nextProgress, roomObject?.id || '', now, now, target.id);
	});

	return {
		ok: true,
		forked: true,
		arc: db.prepare('SELECT * FROM pursuit_arcs WHERE id = ?').get(target.id),
		summary: forkedSummary,
		roomObject
	};
}

// ---- 双向发现特征（Latent Traits）与防同化身份弹性锚 ----

export function upsertLatentTrait(db, {
	ownerId = 'user:master',
	topic = '',
	traitText = '',
	clueText = '',
	coreAnchor = false,
	visibility = 'unrevealed',
	now = Date.now()
} = {}) {
	if (!db) return null;
	const cleanTopic = String(topic ?? '').trim().slice(0, 48);
	const cleanTrait = String(traitText ?? '').trim().slice(0, 140);
	if (!cleanTopic || !cleanTrait) return null;
	const owner = String(ownerId || 'user:master');
	const vis = ['unrevealed', 'hinted', 'noticed_by_user', 'shared_canon'].includes(visibility) ? visibility : 'unrevealed';
	const id = `tr_${randomUUID()}`;
	db.prepare(`
		INSERT INTO latent_traits (id, owner_id, topic, trait_text, clue_text, visibility, core_anchor, hint_count, last_hinted_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
		ON CONFLICT(owner_id, topic) DO UPDATE SET
			trait_text = excluded.trait_text,
			clue_text = CASE WHEN excluded.clue_text <> '' THEN excluded.clue_text ELSE latent_traits.clue_text END,
			core_anchor = MAX(latent_traits.core_anchor, excluded.core_anchor),
			updated_at = excluded.updated_at
	`).run(id, owner, cleanTopic, cleanTrait, String(clueText ?? '').slice(0, 140), vis, coreAnchor ? 1 : 0, now, now);
	return db.prepare('SELECT * FROM latent_traits WHERE owner_id = ? AND topic = ?').get(owner, cleanTopic);
}

export function listLatentTraits(db, { ownerId = 'user:master', onlyDiscovered = false } = {}) {
	if (!db) return [];
	try {
		const sql = onlyDiscovered
			? "SELECT * FROM latent_traits WHERE owner_id = ? AND visibility IN ('noticed_by_user','shared_canon') ORDER BY updated_at DESC"
			: 'SELECT * FROM latent_traits WHERE owner_id = ? ORDER BY core_anchor DESC, updated_at DESC';
		return db.prepare(sql).all(String(ownerId || 'user:master'));
	} catch {
		return [];
	}
}

export function surfaceLatentHint(db, { ownerId = 'user:master', cooldownMs = 24 * 3600_000, now = Date.now() } = {}) {
	if (!db) return null;
	const owner = String(ownerId || 'user:master');
	try {
		const row = db.prepare(`
			SELECT * FROM latent_traits
			WHERE owner_id = ? AND visibility IN ('unrevealed','hinted') AND last_hinted_at <= ?
			ORDER BY hint_count ASC, created_at ASC LIMIT 1
		`).get(owner, now - Math.max(0, Number(cooldownMs) || 0));
		if (!row) return null;
		db.prepare(`
			UPDATE latent_traits
			SET visibility = CASE WHEN visibility = 'unrevealed' THEN 'hinted' ELSE visibility END,
			    hint_count = hint_count + 1, last_hinted_at = ?, updated_at = ?
			WHERE id = ?
		`).run(now, now, row.id);
		return { trait: db.prepare('SELECT * FROM latent_traits WHERE id = ?').get(row.id), clue: row.clue_text || row.trait_text };
	} catch {
		return null;
	}
}

export function acknowledgeTraitNoticed(db, { ownerId = 'user:master', userText = '', now = Date.now() } = {}) {
	if (!db) return [];
	const owner = String(ownerId || 'user:master');
	const text = String(userText ?? '').trim();
	if (!text) return [];
	const promoted = [];
	try {
		const rows = db.prepare("SELECT * FROM latent_traits WHERE owner_id = ? AND visibility IN ('unrevealed','hinted','noticed_by_user')").all(owner);
		for (const row of rows) {
			const keys = String(row.topic).split(/[/、,\s]+/).filter((w) => w.length >= 1);
			if (!keys.some((k) => text.includes(k))) continue;
			const nextVis = row.visibility === 'noticed_by_user' ? 'shared_canon' : 'noticed_by_user';
			db.prepare('UPDATE latent_traits SET visibility = ?, updated_at = ? WHERE id = ?').run(nextVis, now, row.id);
			const updated = db.prepare('SELECT * FROM latent_traits WHERE id = ?').get(row.id);
			promoted.push(updated);
			if (nextVis === 'noticed_by_user') {
				recordGrowthMilestone(db, {
					ownerId: owner,
					kind: 'trait_discovered',
					title: `发现了她的小习惯：${row.topic}`,
					detail: row.trait_text,
					refId: row.id,
					now
				});
			}
		}
	} catch { /* ignore */ }
	return promoted;
}

const OPPOSITE_POLARITY_RE = /(?:变|改成|爱上|天天|也喜欢|多吃|多喝|不许怕|必须喜欢)/;

/**
 * 防同化三层身份弹性锚：
 * - comprehension：理解新词/梗/观点，不改变自身品味；
 * - situational_play：可临时接梗玩一下，不写入长期偏好；
 * - core_adoption：对抗高惯性底色锚点（core_anchor=1 / 高权 value_nodes），仅允许有辨识度的妥协而非覆盖。
 */
export function evaluateInfluenceAdoption(db, {
	ownerId = 'user:master',
	topic = '',
	proposedDirection = '',
	layer = 'core_adoption',
	repeatedDays = 1
} = {}) {
	const cleanTopic = String(topic ?? '').trim();
	const dir = String(proposedDirection ?? '').trim();
	if (layer === 'comprehension') {
		return { adopted: true, layer, preservedAnchor: false, mode: 'comprehend_only', reason: 'understand_without_assimilation' };
	}
	if (!db || !cleanTopic) {
		return { adopted: false, layer, preservedAnchor: false, mode: 'insufficient_context', reason: 'missing_topic' };
	}
	const owner = String(ownerId || 'user:master');
	let coreConflict = null;
	try {
		const anchors = db.prepare('SELECT * FROM latent_traits WHERE owner_id = ? AND core_anchor = 1').all(owner);
		coreConflict = anchors.find((a) =>
			(cleanTopic.includes(a.topic) || a.topic.includes(cleanTopic) || dir.includes(a.topic))
			&& (OPPOSITE_POLARITY_RE.test(dir) || dir !== a.trait_text)
		) || null;
		if (!coreConflict) {
			const highValues = db.prepare('SELECT name FROM value_nodes WHERE weight >= 0.75').all();
			const hitVal = highValues.find((v) => v.name && (cleanTopic.includes(v.name) || dir.includes(v.name)) && /(?:放弃|改掉|别管|无所谓)/.test(dir));
			if (hitVal) coreConflict = { topic: hitVal.name, trait_text: `坚守「${hitVal.name}」` };
		}
	} catch { /* ignore */ }

	if (layer === 'situational_play') {
		return {
			adopted: !coreConflict,
			layer,
			preservedAnchor: Boolean(coreConflict),
			mode: coreConflict ? 'playful_decline' : 'temporary_play',
			cooldownHours: 12,
			compromiseNote: coreConflict ? `听懂了玩笑，但保留「${coreConflict.topic}」不违心硬迎合` : ''
		};
	}

	if (coreConflict) {
		return {
			adopted: false,
			layer,
			preservedAnchor: true,
			mode: 'nuanced_compromise',
			reason: 'core_anchor_protected',
			anchorTopic: coreConflict.topic,
			compromiseNote: `保留自身「${coreConflict.trait_text}」，最多出于相处情分小幅迁就但不被覆盖`
		};
	}
	const days = Number(repeatedDays) || 1;
	if (days < 3) {
		return {
			adopted: false,
			layer,
			preservedAnchor: false,
			mode: 'pending_repetition',
			reason: 'needs_multi_day_evidence',
			requiredDays: 3,
			currentDays: days
		};
	}
	return { adopted: true, layer, preservedAnchor: false, mode: 'gradual_adoption', reason: 'consistent_multi_day_interest' };
}

/** 零 LLM 调用的「小鱼的房间/鱼缸」环境投影：即使一句话不聊，打开也能看见她此刻的真实生活状态。 */
export function buildRoomSnapshot(db, { ownerId = 'user:master', lifeState = null, now = Date.now() } = {}) {
	const owner = String(ownerId || 'user:master');
	if (!db) {
		return {
			generatedAt: now,
			currentActivity: '正安静待在水里发呆。',
			activePursuits: [],
			deskObjects: [],
			todayMoments: [],
			pendingNote: null,
			milestones: [],
			statusExplanation: '还没有连接记忆库，随时可以打个招呼开始。',
			actions: ['看看纸条', '陪她一会儿', '聊天']
		};
	}
	const activePursuits = listPursuits(db, { ownerId: owner, includeFinished: false, limit: 4 });
	const deskObjects = listRoomObjects(db, { ownerId: owner, limit: 6 });
	const milestones = listGrowthMilestones(db, { ownerId: owner, limit: 6 });
	const dk = beijingDateParts(now).dayKey;

	let todayMoments = [];
	try {
		todayMoments = db.prepare(`
			SELECT id, kind, title, detail, created_at FROM life_events
			WHERE day_key = ? AND witnessed = 1 AND created_at <= ?
			ORDER BY created_at DESC LIMIT 6
		`).all(dk, now);
	} catch { todayMoments = []; }

	let pendingNote = null;
	try {
		pendingNote = db.prepare(`
			SELECT id, topic, draft_text, created_at FROM life_draftbox
			WHERE status IN ('ready', 'pending', 'queued') AND created_at <= ?
			ORDER BY created_at DESC LIMIT 1
		`).get(now) || null;
	} catch { pendingNote = null; }

	let asleep = false;
	try {
		const rawState = lifeState || JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'life.state'").get()?.value || 'null');
		asleep = Boolean(rawState?.isAsleep);
	} catch { asleep = false; }

	const primary = activePursuits[0] || null;
	const currentActivity = asleep
		? '趴在桌角打着小盹，呼吸轻轻的。'
		: (primary
			? `正在慢慢推进「${primary.title}」（约 ${Math.round(Number(primary.progress) || 0)}%）。`
			: (todayMoments[0]?.title || '正戴着耳机在房间里安静晃悠。'));

	const statusExplanation = asleep
		? '她现在在休息时段，没有主动打扰；想留句话随时放着就好。'
		: (primary?.stage === 'friction'
			? `她最近在「${primary.topic}」上有点卡壳（${primary.friction_note || '正在琢磨中'}），聊到时给她出个主意她会很开心。`
			: (pendingNote ? '她顺手留了一张小纸条，等你方便的时候看。' : '她今天状态平稳，安安静静待在房间里。'));

	return {
		generatedAt: now,
		asleep,
		currentActivity,
		activePursuits,
		deskObjects,
		todayMoments,
		pendingNote,
		milestones,
		statusExplanation,
		actions: pendingNote ? ['看看纸条', '陪她一会儿', '聊天'] : ['陪她一会儿', '聊天']
	};
}

export function isFinishedPursuitStage(stage) {
	return FINISHED_STAGES.has(stage);
}

export function isActivePursuitStage(stage) {
	return ACTIVE_STAGES.has(stage);
}
