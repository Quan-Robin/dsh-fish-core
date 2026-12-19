/**
 * addressee.js —— 群聊说话对象与接话判断器（先判“对谁说”，再决定是否接话，抑制抢话/串台）。
 */
import { withoutReportedSpeech } from '../retrieval/segment.js';

export const TERMINAL_REACTION_RE = /^(?:哈哈+|hhh+|草|艹|笑死|笑死我了|确实|确|对对对|嗯嗯|嗯|哦哦|哦|好滴|好的|行吧|好吧|收到|了解|牛逼|nb|666|绝了|典|急了|太对了|是的|是啊|真的假的|我靠|卧槽|woc|\[(?:表情包|图片|动画表情)[^\]]*\])[！!。.~～…啊呀啦嘛哈\s]*$/iu;

function callsName(text, name) {
	// 呼语要有边界。小鱼干、别人转述的“小鱼，在吗”不是在喊我。
	const own = withoutReportedSpeech(text).split('【合并转发')[0].trim();
	const start = own.startsWith('@') ? own.slice(1) : own;
	if (start.startsWith(name) && /^(?:$|[\s，,。.!！?？：:、~～]|在吗|在不在|你|帮我|来一下|出来|听我说|快看|别再)/u.test(start.slice(name.length))) return true;
	const end = own.replace(/[。.!！?？~～]+$/u, '').trimEnd();
	return end.endsWith(name) && /[，,！!？?、]\s*$/u.test(end.slice(0, -name.length));
}

export function detectGroupAddressee({
	msg = {},
	selfId = '',
	personaName = '小鱼',
	aliases = [],
	quotedBot = false,
	quotedOther = false,
	lastBotReply = null,
	now = Date.now()
} = {}) {
	const text = String(msg?.text ?? '').trim();
	const mentionedUsers = Array.isArray(msg?.mentionedUsers) ? msg.mentionedUsers.map(String).filter(Boolean) : [];
	const cleanSelf = String(selfId || '');
	const nonSelfMentions = cleanSelf ? mentionedUsers.filter((u) => u !== cleanSelf) : mentionedUsers;
	const nameList = [String(personaName || '').trim(), ...(Array.isArray(aliases) ? aliases : []).map((a) => String(a || '').trim())]
		.filter((n) => n.length >= 1);
	const nameCalled = Boolean(text && !nonSelfMentions.length && !quotedOther && nameList.some(n => callsName(text, n)));

	// 1. 明确 @ 我、引用我的消息、或直接喊名字
	if (msg?.mentioned === true || quotedBot || nameCalled) {
		return {
			target: 'bot',
			confidence: 0.95,
			reason: msg?.mentioned ? 'at_self' : (quotedBot ? 'quoted_bot' : 'name_called')
		};
	}

	// 2. 明确 @ 别人 或 引用别人的消息（且未点我名）→ 绝不抢话
	if (nonSelfMentions.length > 0 || quotedOther) {
		return {
			target: 'peer',
			confidence: 0.92,
			reason: nonSelfMentions.length > 0 ? 'at_other' : 'quoted_other'
		};
	}

	// 3. 刚跟我聊过 45 秒内、且无其他人 @，视作上下文延续（终结反应词主动收尾不硬接）
	const lastAt = Number(lastBotReply?.at) || 0;
	const senderId = String(msg?.userId || '');
	if (lastAt > 0 && now >= lastAt && now - lastAt <= 45_000 && senderId && String(lastBotReply.targetUserId || '') === senderId) {
		if (!msg?.replyId && text && !/[?？]/.test(text) && TERMINAL_REACTION_RE.test(text)) {
			return {
				target: 'broadcast',
				confidence: 0.35,
				reason: 'terminal_reaction_yield',
				terminalReaction: true
			};
		}
		return {
			target: 'bot',
			confidence: 0.78,
			reason: 'followup_continuity'
		};
	}

	// 4. 其余视为公开群聊公屏发言，交由插话控制器按窗口决定
	return {
		target: 'broadcast',
		confidence: 0.4,
		reason: 'open_floor'
	};
}
