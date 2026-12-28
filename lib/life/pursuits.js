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
import { cardCategoryFor, currentCardSource, prepareCardSheet, readCardEdition, queueCardTrial, runCardTrial, withdrawCardSource } from './card-edition.js';
import { readyDraft } from './draftbox.js';
import { declinesMemory } from '../memory/write-gate.js';
import { withoutReportedSpeech } from '../retrieval/segment.js';
import { getKv, withTransaction } from '../memory/db.js';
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
			{ stage: 'spark', progress: 10, summary: '把六条灰阶纸样摊开，想给这一页挑三条' },
			{ stage: 'prepare', progress: 24, summary: '每条都抄了四格亮度，数字越大越亮' },
			{ stage: 'attempt', progress: 46, summary: '发现 1288 从第二格到第三格，一口气亮了六级' },
			{ stage: 'friction', progress: 62, summary: '想留明暗分界锐利的，又舍不得过渡柔和的', frictionNote: '转折鲜明和渐变柔和的色带只能选一组' },
			{ stage: 'attempt', progress: 82, summary: '比了比每条最陡的那一格，试着选出三条放在一起' },
			{ stage: 'completed', progress: 100, summary: '把三条明暗小样贴在同一页，留作构图参考' }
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
			{ stage: 'spark', progress: 7, summary: '想给房间里六张虚构的小鸟卡片分个组' },
			{ stage: 'prepare', progress: 20, summary: '每张卡有两个记号：尾巴形状和叫声长短' },
			{ stage: 'attempt', progress: 41, summary: '先把两张尖尾的卡片挑出来，一张标短，一张标长' },
			{ stage: 'friction', progress: 58, summary: '尖尾和圆尾都能配短音，究竟按哪个线索分呢', frictionNote: '叫声和轮廓分出来的对子不同' },
			{ stage: 'attempt', progress: 80, summary: '拿六张卡试着配对，逐张对了对上面的记号' },
			{ stage: 'completed', progress: 100, summary: '三对小鸟卡片夹进了房间里的剪影册' }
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
		match: /读书|看书|阅读|小说|散文|诗|摘录|散卡|读书卡|书摘/i,
		titleFor: (t) => `整理「${t}」摘录与随想`,
		placement: 'shelf',
		objectKind: 'bookmark',
		tasteLabel: '喜欢记下简短却有画面感的普通句子，不爱堆大道理',
		stages: [
			{ stage: 'spark', progress: 9, summary: '想把桥、船和灯写成六张散卡，排成一页' },
			{ stage: 'prepare', progress: 24, summary: '从清晨到第二天破晓，给每张卡补了时刻' },
			{ stage: 'attempt', progress: 46, summary: '照时刻摊开，桥下拾叶和桥上听雨隔着两张卡' },
			{ stage: 'friction', progress: 62, summary: '想让两张桥卡挨着，又想保留从早到晚的次序', frictionNote: '同一景物放一起，还是顺着时间读' },
			{ stage: 'attempt', progress: 83, summary: '把六张卡试排了一遍，留着原来的顺序作对照' },
			{ stage: 'completed', progress: 100, summary: '散卡排好了，最后一张是破晓时熄掉的灯' }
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
			const hit = db.prepare('SELECT id FROM room_objects WHERE owner_id = ? AND origin_ref = ? AND kind = ? AND pinned = ? LIMIT 1')
				.get(owner, String(originRef), String(kind || 'keepsake'), pinned ? 1 : 0);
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

export function listRoomObjects(db, { ownerId = 'user:master', limit = 20, now = Date.now() } = {}) {
	if (!db) return [];
	try {
		const items = [], seen = new Set();
		const arcById = db.prepare('SELECT * FROM pursuit_arcs WHERE id = ? AND owner_id = ?');
		const rows = db.prepare(`SELECT * FROM room_objects WHERE owner_id = ? AND created_at <= ?
			ORDER BY pinned DESC, updated_at DESC, rowid DESC`).iterate(String(ownerId), now);
		for (const row of rows) {
			const arc = arcById.get(row.origin_ref, ownerId);
			if (arc && arc.room_object_id === row.id && !row.pinned) {
				const edition = readCardEdition(db, arc, now);
				if (edition) row.detail = edition.detail;
				const fingerprint = JSON.stringify([arc.topic, row.kind, row.title, row.detail]);
				if (seen.has(fingerprint)) continue;
				seen.add(fingerprint);
			}
			items.push(row);
			if (items.length >= Math.min(80, Math.max(1, Number(limit) || 20))) break;
		}
		return items;
	} catch {
		return [];
	}
}

export function ensurePursuitForInterest(db, {
	ownerId = 'user:master',
	topic = '',
	category = '',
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

		const fam = PURSUIT_FAMILIES.find(f => f.category === category) || resolvePursuitFamily(cleanTopic);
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
			prepareCardSheet(db, { id, owner_id: owner, category: fam.category }, now);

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

export function getPursuitWithSteps(db, arcId, { limit = 20, now = Date.now() } = {}) {
	if (!db || !arcId) return null;
	try {
		const arc = db.prepare('SELECT * FROM pursuit_arcs WHERE id = ?').get(String(arcId));
		if (!arc) return null;
		const steps = db.prepare('SELECT * FROM pursuit_steps WHERE arc_id = ? ORDER BY created_at ASC LIMIT ?')
			.all(arc.id, Math.max(1, Math.min(60, Number(limit) || 20)));
		return { ...arc, steps, edition: readCardEdition(db, arc, now) };
	} catch {
		return null;
	}
}

export function previewNextPursuitStep(db, arc, { now = Date.now() } = {}) {
	if (!arc || FINISHED_STAGES.has(arc.stage)) return null;
	const fam = PURSUIT_FAMILIES.find(f => f.category === arc.category) || resolvePursuitFamily(arc.topic);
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

		if (forkCause === 'autonomous') runCardTrial(db, arc, nextStage, now);
		const edition = readCardEdition(db, arc, now);
		if (edition && nextStage === 'attempt') {
			const draft = addRoomObject(db, {
				ownerId: arc.owner_id, kind: preview.objectKind, originRef: arc.id, title: `${arc.topic} · 试排`,
				detail: edition.original, placement: 'desk', now
			});
			if (draft) roomObjectId = draft.id;
		}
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
					detail: edition?.original || summary,
					originRef: arc.id,
					placement: preview.placement || 'desk',
					pinned: false,
					now
				});
				if (obj?.id) roomObjectId = obj.id;
				if (arc.owner_id === 'user:master') try {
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

// 参与框可按步骤 ID 精确收回；按题名操作时只改唯一一版，不跨人、跨作品或跨版本猜测。
export function withdrawPursuitSuggestion(db, { ownerId = 'user:master', topic = '', arcId = '', stepId = '', now = Date.now() } = {}) {
	return withTransaction(db, () => {
		const rows = db.prepare(`SELECT a.*, min(s.id) AS source_id, count(*) AS candidates
			FROM pursuit_arcs a JOIN pursuit_steps s ON a.id = s.arc_id
			WHERE a.owner_id = ? AND s.fork_cause = 'user_suggestion' AND s.user_input <> ''
				AND (? = '' OR s.id = ?) AND (? = '' OR a.id = ?) AND (? = '' OR a.topic = ?)
			GROUP BY a.id LIMIT 2`)
			.all(ownerId, stepId, stepId, arcId, arcId, topic, topic);
		const arc = rows[0];
		if ((!topic && !arcId && !stepId) || !arc || rows.length !== 1) {
			return { ok: false, error: '找不到唯一的作品版本，请指定建议记录。' };
		}
		if (arc.candidates > 1) {
			arc.source_id = currentCardSource(db, arc);
			if (!arc.source_id) return { ok:false, error:'这一版有多条建议，请指定建议记录。' };
		}
		withdrawCardSource(db, arc, arc.source_id, now);
		db.prepare("DELETE FROM pursuit_steps WHERE id = ? AND arc_id = ? AND fork_cause = 'user_suggestion'")
			.run(arc.source_id, arc.id);
		return { ok: true, withdrawn: arc.source_id, summary: '收回了这条建议，原来的稿子还在。' };
	});
}

export function applyUserInfluenceFork(db, {
	ownerId = 'user:master', topicHint = '', userText = '', forkCause = 'user_suggestion',
	giftTitle = '', giftKind = 'gift', arcId = '', stepId = '', scope = 'private', until = 0, enabled = true, now = Date.now()
} = {}) {
	if (!db || scope !== 'private') return null;
	const owner = String(ownerId || 'user:master');
	const hint = String(topicHint || '').trim().replace(/^《(.+)》$/u, '$1');
	const cleanInput = String(userText || giftTitle || '').trim().slice(0, 140);
	if (forkCause === 'withdraw' || /^(?:今晚|今夜|这次|这版)就算了[。！!]?$/u.test(cleanInput) ||
		/^(?:撤回|收回|取消)(?:这版|这一版|这条|这次|上次|刚才的)?(?:的)?(?:建议|意见|主意)[。！!]?$/u.test(cleanInput)) {
		return withdrawPursuitSuggestion(db, { ownerId: owner, topic: hint, arcId, stepId, now });
	}
	if (!enabled) return { ok:false, error:'生活时钟已停用，这次没有安排试做。' };
	if (!cleanInput || declinesMemory(userText) || declinesMemory(hint) || declinesMemory(giftTitle) ||
		/别主动提|只准理解|不要主动提|别拿来用|算了|[?？]/u.test(userText) || withoutReportedSpeech(userText) !== userText) return { ok: false, error: '这次没有保存或使用建议。' };
	if (until !== 0 && (!Number.isFinite(until) || until <= now)) return { ok: false, error: '截止时间无效或已过，没留下这条建议。' };
	const gift = String(giftTitle).trim();
	const titles = [...cleanInput.matchAll(/《([^《》]+)》/gu)].map(m => m[1]);
	if (titles.length > 1 || (titles.length && hint && titles[0] !== hint) || /同名|重名/u.test(cleanInput)) {
		return { ok: false, error: '请只指定一个作品。' };
	}
	return withTransaction(db, () => {
		const active = listPursuits(db, { ownerId: owner, includeFinished: false });
		const named = hint || titles[0];
		const matches = active.filter(a => (!arcId || a.id === arcId) &&
			(named ? a.topic === named : arcId || cleanInput.startsWith(a.topic)));
		let target = matches.length === 1 ? matches[0] : null;
		if (!target && !arcId && (hint || gift)) {
			const topic = hint || gift;
			const prior = db.prepare('SELECT 1 FROM pursuit_arcs WHERE owner_id = ? AND topic = ?').get(owner, topic);
			if (prior && !gift && !/新一版|另开一版|重新开/u.test(cleanInput)) {
				return { ok: false, error: '这一版已收尾。想重做时请明确说「新一版」。' };
			}
			const family = PURSUIT_FAMILIES.find(f => f.match.test(topic));
			const category = cardCategoryFor(cleanInput.replace(/《[^》]*》/gu, '')) || family?.category;
			if (topic.length <= 48) target = ensurePursuitForInterest(db, { ownerId: owner, topic, category, now });
		}
		if (!target || target.started_at > now) return { ok: false, error: '请填入准确的话题，或等有空位再开新题。' };
		const roomObject = gift ? addRoomObject(db, {
			ownerId: owner, kind: giftKind, title: gift, detail: '', originRef: target.id, placement: 'desk', pinned: true, now
		}) : null;
		const stepId = `pst_${randomUUID()}`;
		const progress = Number(target.progress);
		// 收到一份新材料可以省一点准备工夫，不能跨过下一步。普通意见不消耗生活时间。
		const cap = target.stage === 'spark' ? 13 : target.stage === 'prepare' ? 33 : progress;
		const bump = roomObject && !roomObject.updated ? Math.min(3, Math.max(0, cap - progress)) : 0;
		const queued = queueCardTrial(db, target, stepId, cleanInput, now, Number(until));
		const summary = queued ? '先夹在这一版里，等下次整理时试试。想收回可填「收回这版建议」。' :
			gift ? '材料放到桌角了。' : '意见记下了，这一步还没改。';
		db.prepare(`INSERT INTO pursuit_steps (
			id, arc_id, day_key, stage, progress_delta, progress_after, summary, fork_cause, user_input, witnessed, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, 'user_suggestion', ?, 1, ?)`).run(
			stepId, target.id, beijingDateParts(now).dayKey, target.stage, bump, progress + bump, summary, cleanInput, now);
		if (roomObject) db.prepare(`UPDATE pursuit_arcs SET progress = ?, reality_mode = 'verified_shared',
			updated_at = ? WHERE id = ?`).run(progress + bump, now, target.id);
		return { ok: true, forked: true, queued, stepId, arc: db.prepare('SELECT * FROM pursuit_arcs WHERE id = ?').get(target.id),
			summary, roomObject };
	});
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
	const text = withoutReportedSpeech(String(userText ?? '')).trim();
	if (!text || declinesMemory(userText)) return [];
	const promoted = [];
	try {
		const rows = db.prepare("SELECT * FROM latent_traits WHERE owner_id = ? AND hint_count > 0 AND last_hinted_at <= ? AND visibility IN ('hinted','noticed_by_user')").all(owner, now);
		for (const row of rows) {
			const keys = String(row.topic).split(/[/、,\s]+/).filter((w) => w.length >= 1);
			const directed = text.split(/[，。？！；,?!\n]/u).some(clause => keys.some(k => {
				const at = clause.indexOf(k);
				if (at < 0) return false;
				const prefix = clause.slice(0, at);
				return /(?:^|发现|记得|知道|原来|觉得|看得出|看来|果然)(?:你|小鱼)(?:好像|一直|总是|其实|也|挺|很|有点|真的|特别|还)*$/u.test(prefix)
					&& !/(?:没|别|不|莫非不是|转述|他说|她说)/u.test(prefix);
			}));
			if (!directed || row.updated_at >= now) continue;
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
	const deskObjects = listRoomObjects(db, { ownerId: owner, limit: 6, now });
	const milestones = listGrowthMilestones(db, { ownerId: owner, limit: 6 });
	const dk = beijingDateParts(now).dayKey;

	let todayMoments = [];
	try {
		if (owner === 'user:master') todayMoments = db.prepare(`
			SELECT id, kind, title, detail, created_at FROM life_events
			WHERE day_key = ? AND witnessed = 1 AND created_at <= ?
			  AND (source NOT GLOB 'db:open_loops:*' OR EXISTS (
			    SELECT 1 FROM open_loops l WHERE source = 'db:open_loops:' || l.id AND l.status = 'open'
			      AND l.scope = 'private' AND l.owner_id = 'user:master' AND l.due_at <= ?))
			ORDER BY created_at DESC LIMIT 6
		`).all(dk, now, now);
	} catch { todayMoments = []; }

	let pendingNote = null;
	try {
		const row = readyDraft(db, { ownerId: owner, now });
		if (row) pendingNote = { id: row.id, topic: row.topic, draft_text: row.draft_text, created_at: row.created_at };
	} catch { pendingNote = null; }

	let asleep = false;
	try {
		const rawState = lifeState || JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'life.state'").get()?.value || 'null');
		asleep = Boolean(rawState?.isAsleep);
	} catch { asleep = false; }

	const primary = activePursuits[0] || null;
	const visit = owner === 'user:master' ? Number(getKv(db, 'room.last_accompanied_at', 0)) : 0;
	const together = visit > 0 && now >= visit && now - visit < 10 * 60_000;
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
		together,
		currentActivity: together ? currentActivity + (asleep ? ' 灯光很暗，安静陪着就好。' : ' 旁边留着你的位置。') : currentActivity,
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
