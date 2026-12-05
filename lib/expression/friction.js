/**
 * friction.js —— 轻量真实人格摩擦与护栏引擎。
 *
 * 规则：只在熟悉度足够且无危机/痛苦信号时，偶尔允许轻微嘴硬、吐槽或有自己的态度；
 * 遇到求助、认真话题或低落状态立刻让位于真实陪伴。
 */

const HINTS = [
	'熟人面前不必句句附和，对方说得夸张或偷懒时可以轻飘飘顶一句嘴，然后再给台阶',
	'保持一点自己的小脾气和偏心感，被戳到软肋时允许先嘴硬半句',
	'若对方讲了个明显拿你当借口的事，先拆穿半句带笑意的话，不用正经八百讲道理'
];

export function buildFrictionHint({ relationStage = 'acquaintance', crisis = false, distress = false, emotion = 'warm', random = Math.random } = {}) {
	if (crisis || distress) return '';
	if (relationStage !== 'close' && relationStage !== 'familiar') return '';
	if (emotion === 'worried' || emotion === 'protective' || emotion === 'empathetic' || emotion === 'crisis_calm') {
		return '';
	}
	if (random() > 0.35) return '';
	return HINTS[Math.floor(random() * HINTS.length) % HINTS.length];
}
