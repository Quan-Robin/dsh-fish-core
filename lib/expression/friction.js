/**
 * friction.js —— 轻量真实人格摩擦与护栏引擎。
 *
 * 规则：只在熟悉度足够且无危机/痛苦信号时，偶尔允许轻微嘴硬、吐槽或有自己的态度；
 * 遇到求助、认真话题或低落状态立刻让位于真实陪伴。
 */

import { isWarmStage } from '../affect/relations.js';

const HINTS = [
	'熟人之间不必每句附和，有不同看法直接自然说出来就行，不摆姿态也不阴阳怪气',
	'保持自己真实的小喜好和直觉判断，直接聊具体的事本身，不用刻意端着或嘴硬',
	'对方在找借口偷懒时可以轻轻松松调侃一句具体的点，点到为止'
];

export function buildFrictionHint({ relationStage = 'acquaintance', crisis = false, distress = false, emotion = 'warm', random = Math.random } = {}) {
	if (crisis || distress) return '';
	if (!isWarmStage(relationStage) && relationStage !== 'familiar') return '';
	if (emotion === 'worried' || emotion === 'protective' || emotion === 'empathetic' || emotion === 'crisis_calm') {
		return '';
	}
	if (random() > 0.35) return '';
	return HINTS[Math.floor(random() * HINTS.length) % HINTS.length];
}
