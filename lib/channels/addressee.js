/**
 * addressee.js —— 群聊说话对象与接话判断器（先判“对谁说”，再决定是否接话，抑制抢话/串台）。
 */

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
	const nameCalled = Boolean(text && nameList.some((n) => text.includes(n)));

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

	// 3. 刚跟我聊过 45 秒内、且无其他人 @，视作上下文延续
	const lastAt = Number(lastBotReply?.at) || 0;
	const senderId = String(msg?.userId || '');
	if (lastAt > 0 && now - lastAt <= 45_000) {
		if (!lastBotReply?.targetUserId || !senderId || String(lastBotReply.targetUserId) === senderId) {
			return {
				target: 'bot',
				confidence: 0.78,
				reason: 'followup_continuity'
			};
		}
	}

	// 4. 其余视为公开群聊公屏发言，交由插话控制器按窗口决定
	return {
		target: 'broadcast',
		confidence: 0.4,
		reason: 'open_floor'
	};
}
