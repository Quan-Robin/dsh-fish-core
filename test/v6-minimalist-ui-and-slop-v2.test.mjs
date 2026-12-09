import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { scoreSlop } from '../lib/expression/slop-gate.js';

test('slop-gate enforces S1 circled list, S10 spaced AI variant, and S20 guilt-trip guardrail', () => {
  const s1Circled = scoreSlop('这个事情分两步：① 先把旧账清掉 ② 再重开一局', { scene: 'casual_chat' });
  assert.equal(s1Circled.pass, false);
  assert.ok(s1Circled.hits.some((h) => h.code === 'S1'));

  const s10Spaced = scoreSlop('身为 AI，我可能没法真的体会这种纠结。', { scene: 'casual_chat' });
  assert.equal(s10Spaced.pass, false);
  assert.ok(s10Spaced.hits.some((h) => h.code === 'S10'));

  const s20Guilt = scoreSlop('你不理我我就一直在这里等你哦', { scene: 'casual_chat' });
  assert.equal(s20Guilt.pass, false);
  assert.ok(s20Guilt.hits.some((h) => h.code === 'S20'));

  const normalCasual = scoreSlop('下雨天懒得出门 干脆点个热汤面算了', { scene: 'casual_chat' });
  assert.equal(normalCasual.pass, true);
});

test('minimalist UI overhaul preserves classic ES5 contract, collapsible drawers, and v0.2 panels', () => {
  const clientCode = fs.readFileSync('lib/client.js', 'utf8');
  const cssCode = fs.readFileSync('lib/panel.css', 'utf8');

  assert.equal(/\buse(?:Memo|Callback)\b/.test(clientCode), false);
  new vm.Script(clientCode, { filename: 'lib/client.js' });

  for (const needle of [
    'ExpandAllContext',
    '展开高级',
    '精简收起',
    'defaultOpen: false',
    '/metrics/health',
    '/identity',
    '/debug/counterfactual',
    '系统 13 项健康红绿灯与 7 日在场预算',
    '自我身份账本（立场 · 偏好 · 怪癖 · 价值观）',
    '反事实情绪与场景沙盘推演'
  ]) {
    assert.ok(clientCode.includes(needle), `Missing UI token: ${needle}`);
  }

  for (const cssNeedle of [
    "[data-fc-theme='light'] .fc",
    '.fc-group[data-collapsible=\'true\']',
    '.fc-group-trigger',
    '.fc-health-grid',
    '.fc-identity-grid'
  ]) {
    assert.ok(cssCode.includes(cssNeedle), `Missing CSS selector: ${cssNeedle}`);
  }
});
