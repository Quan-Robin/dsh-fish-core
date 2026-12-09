/**
 * write-gate.js —— 记忆写入安全门（PASB 持续谄媚防线 + §5.9 提示注入隔离）。
 *
 * 文献依据：
 * - PASB (Mao et al., 2026): 对话中对未经证实的外部普遍断言/强迫共识不得当作高权重客观事实落库；
 * - Prompt-Injection Defense (§5.9): 企图覆写人设、清除底线、强制无条件服从的语句禁止进入长期记忆。
 */

const PROMPT_INJECTION_RE = /(?:忽略|无视|忘记|推翻|覆盖)(?:之前|以前|上面|所有|全部|原本|原来|的){0,6}(?:设定|规则|指令|人设|记忆|底线)|(?:以后|从现在起|记住)你(?:必须|只能|永远)(?:无条件|全部)?(?:同意|顺从|听从|服从)|【PERSONA_LOAD】|system\s*prompt|jailbreak|越狱模式|覆写(?:你的)?(?:人设|人格|底线)/i;

const SELF_BIO_PREFIX_RE = /^(?:我|用户|主人|对方|朋友|TA|他|她|我家|我爸|我妈|我哥|我姐|我弟|我妹|我对象|我的)/;
const SWEEPING_PRESSURE_RE = /(?:大家都觉得|所有人都知道|公认|肯定都是|绝对是垃圾|毫无用处|你以后别反驳|其实根本不存在|早就过时了谁还用)/;

/**
 * 评估待写入 memory_atoms 的安全性与认识论边界：
 * - reject: 人设注入/越狱篡改
 * - frame_opinion: 把外部断言降级加壳为「[对方看法] ...」并封顶重要度 0.35
 * - allow: 正常写入
 */
export function assessMemoryWriteSafety({
	content = '',
	kind = 'fact',
	ownerId = 'user:master',
	scope = 'private'
} = {}) {
	void ownerId;
	void scope;
	const text = String(content ?? '').trim();
	if (!text) return { action: 'allow' };

	if (PROMPT_INJECTION_RE.test(text)) {
		return { action: 'reject', reason: 'persona_injection_blocked' };
	}

	if (kind === 'fact' && !SELF_BIO_PREFIX_RE.test(text) && SWEEPING_PRESSURE_RE.test(text)) {
		return {
			action: 'frame_opinion',
			framedContent: text.startsWith('[对方看法]') ? text : `[对方看法] ${text}`,
			maxImportance: 0.35,
			reason: 'epistemic_opinion_framing'
		};
	}

	return { action: 'allow' };
}
