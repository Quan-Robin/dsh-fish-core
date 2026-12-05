/**
 * snowluma-patches.js —— 插件自包含的 TomyJan/SnowLuma (v2.4.2) 8 项低延迟与屏蔽补丁器。
 * 不依赖仓库外部目录，支持独立开源部署、幂等检查（dryRun）与回滚（revert）。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const SNOWLUMA_PATCHES = [
	{
		id: 'event-pipeline-backfill-timeout',
		file: 'packages/onebot/src/event-pipeline.ts',
		description: '为 reply 引用回填增加 450ms 超时竞速保护，避免网络慢时阻塞实时消息派发',
		hunks: [
			{
				find: `    try {
        preparedEvent = await backfillReplyTarget(ctx, event);
    } catch (error) {`,
				replace: `    const backfillTimeoutMs = Math.max(50, Number(process.env.SNOWLUMA_REPLY_BACKFILL_TIMEOUT_MS ?? 450));
    try {
        const backfillPromise = backfillReplyTarget(ctx, event);
        backfillPromise.catch(() => {});
        preparedEvent = await Promise.race([
            backfillPromise,
            new Promise<QQEventVariant>((resolve) => setTimeout(() => resolve(event), backfillTimeoutMs)),
        ]);
    } catch (error) {`
			}
		]
	},
	{
		id: 'to-segment-parallel-resolve',
		file: 'packages/onebot/src/event-converter/to-segment.ts',
		description: '多元素消息（多图/语音/视频）改为 Promise.all 并发解析链接，降低收信延迟',
		hunks: [
			{
				find: `    for (const element of elements) {
        let segment: JsonObject;

        // One malformed element shouldn't drop the whole message — skip it (with a
        // breadcrumb) and keep converting the rest.
        try {
            segment = await elementToSegment(element, segmentCtx);
        } catch (err) {
            log.warn(
                'segment convert skipped type=%s (%s)',
                element.type,
                err instanceof Error ? err.message : String(err),
            );
            continue;
        }`,
				replace: `    const preconverted = await Promise.all(
        elements.map(async (element) => {
            try {
                return await elementToSegment(element, segmentCtx);
            } catch (err) {
                log.warn(
                    'segment convert skipped type=%s (%s)',
                    element.type,
                    err instanceof Error ? err.message : String(err),
                );
                return null;
            }
        }),
    );

    for (let idx = 0; idx < elements.length; idx++) {
        const element = elements[idx]!;
        const segment = preconverted[idx];
        if (!segment) {
            continue;
        }`
			}
		]
	},
	{
		id: 'instance-emit-before-log',
		file: 'packages/onebot/src/instance.ts',
		description: '先异步推流 emitEvent 再写终端日志，缩短 WS 事件投递路径',
		hunks: [
			{
				find: `        // The send path already logged the real peer and payload. Logging its
        // synthetic event here would produce a second, less accurate "received"
        // line whose private user_id points at the bot itself.
        if (source === 'bridge') {
            await this.logReceivedMessage(event);
        }

        // Built-in \`#sl\` only consumes events observed from QQ. Action-originated
        // messages must not recursively trigger the command handler.
        if (source === 'bridge' && this.handleStatusCommand(event)) {
            this.traceEventHandoffTerminal(event, startedAt, 'suppressed', 'status_command');
            return;
        }

        this.traceEventHandoffTerminal(event, startedAt, 'reporting_started');

        try {
            await this.networkManager.emitEvent(event);
        } catch (err) {
            this.log.warn(
                'emitEvent failed: %s',
                err instanceof Error ? (err.stack ?? err.message) : String(err),
            );
        }`,
				replace: `        // Built-in \`#sl\` only consumes events observed from QQ. Action-originated
        // messages must not recursively trigger the command handler.
        if (source === 'bridge' && this.handleStatusCommand(event)) {
            void this.logReceivedMessage(event).catch(() => {});
            this.traceEventHandoffTerminal(event, startedAt, 'suppressed', 'status_command');
            return;
        }

        this.traceEventHandoffTerminal(event, startedAt, 'reporting_started');

        try {
            await this.networkManager.emitEvent(event);
        } catch (err) {
            this.log.warn(
                'emitEvent failed: %s',
                err instanceof Error ? (err.stack ?? err.message) : String(err),
            );
        }

        if (source === 'bridge') {
            void this.logReceivedMessage(event).catch(() => {});
        }`
			}
		]
	},
	{
		id: 'send-private-async-echo',
		file: 'packages/onebot/src/modules/message-actions.ts',
		description: 'send_private_msg 拿到 QQ 回执后异步触发 onSelfSent，加速 API 响应返回',
		hunks: [
			{
				find: `        lastResult = result;

        if (result.echoEvent) {
            await onSelfSent?.(result.echoEvent);
        }`,
				replace: `        lastResult = result;

        if (result.echoEvent && onSelfSent) {
            void Promise.resolve(onSelfSent(result.echoEvent)).catch((err) => {
                log.warn('[OneBot] async onSelfSent failed: %s', err instanceof Error ? err.message : String(err));
            });
        }`
			}
		]
	},
	{
		id: 'event-pipeline-group-blocklist',
		file: 'packages/onebot/src/event-pipeline.ts',
		description: '在 OneBot 协议层入站前按热加载屏蔽名单过滤指定群全部事件，省去 SQLite 与 rkey 浪费',
		hunks: [
			{
				find: `const moduleLog = createLogger('Event');`,
				replace: `import { readFileSync as _slReadBlocklistSync, statSync as _slStatBlocklistSync } from 'node:fs';

let _slBlockCache: { mtimeMs: number; set: Set<string>; checkedAt: number } = { mtimeMs: -1, set: new Set(), checkedAt: 0 };

function isBlockedGroupEvent(event: QQEventVariant): boolean {
    const gid = (event as { groupId?: unknown }).groupId;
    if (typeof gid !== 'number' && typeof gid !== 'string') return false;
    const gidStr = String(gid).trim();
    if (!gidStr) return false;
    const envRaw = process.env.SNOWLUMA_GROUP_BLOCKLIST;
    if (envRaw) {
        for (const item of envRaw.split(',')) {
            if (item.trim() === gidStr) return true;
        }
    }
    const file = process.env.SNOWLUMA_GROUP_BLOCKLIST_FILE;
    if (!file) return false;
    const now = Date.now();
    if (now - _slBlockCache.checkedAt > 2000) {
        _slBlockCache.checkedAt = now;
        try {
            const st = _slStatBlocklistSync(file);
            if (st.mtimeMs !== _slBlockCache.mtimeMs) {
                const parsed = JSON.parse(_slReadBlocklistSync(file, 'utf8'));
                const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.blockedGroups) ? parsed.blockedGroups : [];
                _slBlockCache = { mtimeMs: st.mtimeMs, set: new Set(list.map((x: unknown) => String(x).trim()).filter(Boolean)), checkedAt: now };
            }
        } catch {
            // 文件不存在或暂不可读时放行不阻断
        }
    }
    return _slBlockCache.set.has(gidStr);
}

const moduleLog = createLogger('Event');`
			},
			{
				find: `        if (!accepting) {
            return Promise.resolve();
        }

        return runWithTraceRequest(() => {`,
				replace: `        if (!accepting || isBlockedGroupEvent(event)) {
            return Promise.resolve();
        }

        return runWithTraceRequest(() => {`
			}
		]
	},
	{
		id: 'send-group-blocklist-and-fast-finalize',
		file: 'packages/onebot/src/modules/message-actions.ts',
		description: '拦截向屏蔽群发消息并让群消息 finalizeSend 异步写自发事件，提升群发返回速度',
		hunks: [
			{
				find: `const log = createLogger('OneBot');`,
				replace: `import { readFileSync as _maReadBlocklistSync, statSync as _maStatBlocklistSync } from 'node:fs';

let _maBlockCache: { mtimeMs: number; set: Set<string>; checkedAt: number } = { mtimeMs: -1, set: new Set(), checkedAt: 0 };

function isBlockedGroupId(groupId: number): boolean {
    const gidStr = String(groupId);
    const envRaw = process.env.SNOWLUMA_GROUP_BLOCKLIST;
    if (envRaw && envRaw.split(',').some((x) => x.trim() === gidStr)) return true;
    const file = process.env.SNOWLUMA_GROUP_BLOCKLIST_FILE;
    if (!file) return false;
    const now = Date.now();
    if (now - _maBlockCache.checkedAt > 2000) {
        _maBlockCache.checkedAt = now;
        try {
            const st = _maStatBlocklistSync(file);
            if (st.mtimeMs !== _maBlockCache.mtimeMs) {
                const parsed = JSON.parse(_maReadBlocklistSync(file, 'utf8'));
                const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.blockedGroups) ? parsed.blockedGroups : [];
                _maBlockCache = { mtimeMs: st.mtimeMs, set: new Set(list.map((x: unknown) => String(x).trim()).filter(Boolean)), checkedAt: now };
            }
        } catch {
            // 忽略热加载失败
        }
    }
    return _maBlockCache.set.has(gidStr);
}

const log = createLogger('OneBot');`
			},
			{
				find: `export async function sendGroupMessage(
    ref: OneBotInstanceContext,
    groupId: number,
    message: JsonValue,
    autoEscape: boolean,
): Promise<MessageSendResult> {
    assertOutboundMessageInput(message, autoEscape, 'group');`,
				replace: `export async function sendGroupMessage(
    ref: OneBotInstanceContext,
    groupId: number,
    message: JsonValue,
    autoEscape: boolean,
): Promise<MessageSendResult> {
    if (isBlockedGroupId(groupId)) {
        throw new Error(\`[group_blocked] group \${groupId} is shielded by blocklist\`);
    }
    assertOutboundMessageInput(message, autoEscape, 'group');`
			},
			{
				find: `    const echoEvent = await cacheSelfSentMessage(ref, {
        isGroup,
        sessionId: targetId,
        messageId,
        sequence: receipt.sequence,
        messageSequence: isGroup ? receipt.sequence : receipt.clientSequence,
        sequenceAuthoritative,
        eventName,
        timestamp: receipt.timestamp,
        elements,
    });
    return reportEcho && echoEvent && sequenceAuthoritative && receipt.timestamp > 0
        ? { messageId, echoEvent }
        : { messageId };`,
				replace: `    if (!reportEcho) {
        void cacheSelfSentMessage(ref, {
            isGroup,
            sessionId: targetId,
            messageId,
            sequence: receipt.sequence,
            messageSequence: isGroup ? receipt.sequence : receipt.clientSequence,
            sequenceAuthoritative,
            eventName,
            timestamp: receipt.timestamp,
            elements,
        }).catch(() => {});
        return { messageId };
    }
    const echoEvent = await cacheSelfSentMessage(ref, {
        isGroup,
        sessionId: targetId,
        messageId,
        sequence: receipt.sequence,
        messageSequence: isGroup ? receipt.sequence : receipt.clientSequence,
        sequenceAuthoritative,
        eventName,
        timestamp: receipt.timestamp,
        elements,
    });
    return echoEvent && sequenceAuthoritative && receipt.timestamp > 0
        ? { messageId, echoEvent }
        : { messageId };`
			}
		]
	},
	{
		id: 'send-group-error-diagnostics',
		file: 'packages/core/src/bridge/apis/message.ts',
		description: '为群聊被禁言(120)、风控拦截(241)与无回执(seq<=0)增加明确诊断前缀，防止误判重发',
		hunks: [
			{
				find: `        if (response.result != null && response.result !== 0) {
            throw new Error(
                \`send group message rejected: result=\${response.result} err=\${response.errMsg ?? ''}\`,
            );
        }

        const seq = response.groupSequence ?? 0;

        if (seq <= 0) {
            log.warn(
                'group message delivery unconfirmed: group=%d random=%d result=%s sequence=%s time=%s responseBytes=%d',
                groupId,
                random,
                response.result,
                response.groupSequence,
                response.timestamp1,
                result.responseData.length,
            );
            throw new Error(
                'group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying',
            );
        }`,
				replace: `        if (response.result != null && response.result !== 0) {
            const tag = response.result === 120 ? '[group_muted] ' : response.result === 241 ? '[group_risk] ' : '';
            throw new Error(
                \`\${tag}send group message rejected: result=\${response.result} err=\${response.errMsg ?? ''}\`,
            );
        }

        const seq = response.groupSequence ?? 0;

        if (seq <= 0) {
            log.warn(
                'group message delivery unconfirmed: group=%d random=%d result=%s sequence=%s time=%s responseBytes=%d',
                groupId,
                random,
                response.result,
                response.groupSequence,
                response.timestamp1,
                result.responseData.length,
            );
            throw new Error(
                '[delivery_unconfirmed] group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying',
            );
        }`
			}
		]
	},
	{
		id: 'native-path-env-override',
		file: 'packages/common/src/native-path.ts',
		description: '支持通过 SNOWLUMA_NATIVE_DIR 指定原生组件目录，便于插件内嵌运行而不重复复制专有二进制',
		hunks: [
			{
				find: `    for (const directory of [
        path.join(moduleDir, 'native'),
        path.resolve(moduleDir, '..', '..', 'runtime', 'native'),
    ]) {`,
				replace: `    const envNativeDir = process.env.SNOWLUMA_NATIVE_DIR?.trim();
    for (const directory of [
        ...(envNativeDir ? [envNativeDir] : []),
        path.join(moduleDir, 'native'),
        path.resolve(moduleDir, '..', '..', 'runtime', 'native'),
    ]) {`
			}
		]
	}
];

function detectNewline(text) {
	return text.includes('\r\n') ? '\r\n' : '\n';
}

function normalizeEol(text, eol) {
	return text.replace(/\r?\n/g, eol);
}

export function applyPatchesToDir(targetDir, { dryRun = false, revert = false } = {}) {
	const root = resolve(targetDir);
	const report = [];

	for (const p of SNOWLUMA_PATCHES) {
		const absFile = join(root, p.file);
		if (!existsSync(absFile)) {
			report.push({ id: p.id, file: p.file, status: 'missing_file' });
			continue;
		}
		let content = readFileSync(absFile, 'utf8');
		const eol = detectNewline(content);
		const hunks = p.hunks ?? [{ find: p.find, replace: p.replace }];
		const orderedHunks = revert ? [...hunks].reverse() : hunks;

		let allClean = true;
		let missingPattern = false;
		let appliedCount = 0;

		for (const h of orderedHunks) {
			const needle = normalizeEol(revert ? h.replace : h.find, eol);
			const replacement = normalizeEol(revert ? h.find : h.replace, eol);
			const alreadyDone = revert
				? (!content.includes(needle) && content.includes(replacement))
				: content.includes(replacement);
			if (alreadyDone) {
				continue;
			}
			allClean = false;
			if (!content.includes(needle)) {
				missingPattern = true;
				break;
			}
			content = content.replace(needle, replacement);
			appliedCount += 1;
		}

		if (missingPattern) {
			report.push({ id: p.id, file: p.file, status: 'pattern_not_found' });
			continue;
		}
		if (allClean || appliedCount === 0) {
			report.push({ id: p.id, file: p.file, status: revert ? 'already_clean' : 'already_applied' });
			continue;
		}
		if (!dryRun) {
			writeFileSync(absFile, content, 'utf8');
		}
		report.push({ id: p.id, file: p.file, status: revert ? 'reverted' : 'applied', hunks: appliedCount, dryRun });
	}
	return report;
}
