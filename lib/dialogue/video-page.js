/** 仅在用户选定的可见播放器页内执行。此函数整体序列化给 Chrome，不能引用模块变量。 */
export function videoPageAction(request) {
	const { action, platform, expected, reply, text } = request;
	const fail = reason => ({ ok: false, reason });
	// 枚举和真正操作前采用同一白名单。不在个人页、通知、私信或登录页面查找视频。
	let page;
	try { page = new URL(action === 'classify' ? request.url : location.href); } catch { return fail('changed'); }
	if (page.protocol !== 'https:' || page.port || page.username || page.password) return fail('changed');
	const site = page.hostname.match(/^(?:www\.)?(bilibili|douyin)\.com$/)?.[1];
	if (!site || (action !== 'classify' && site !== platform)) return fail('changed');
	if (/\/(?:verify|captcha|passport|login)(?:[/?]|$)/i.test(page.pathname)) return fail('verify');
	const allowed = site === 'bilibili' ? /^\/video\/(?:BV[\w]{8,14}|av\d+)\/?$/ : /^\/(?:video\/\d+\/?|(?:jingxuan|recommend|discover)\/?)?$/;
	if (!allowed.test(page.pathname)) return fail('changed');
	if (action === 'classify') return { ok: true, platform: site };
	const clean = (s, max = 120) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
	const visible = el => {
		if (!el?.isConnected) return false;
		const r = el.getBoundingClientRect();
		return r.width > 1 && r.height > 1 && el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false;
	};
	const one = (root, selector) => [...root.querySelectorAll(selector)].find(visible);
	const bili = platform === 'bilibili';
	if (document.visibilityState !== 'visible') return fail('hidden');
	if (one(document, 'iframe[src*="captcha"], .geetest_panel, #captcha_container, .bili-mini-mask, [data-e2e="login-mask"]') ||
		/安全验证|拖动滑块|请完成验证|登录后继续/.test(one(document, '[role="dialog"], .verify-wrap, .login-panel')?.innerText || '')) return fail('verify');
	const players = [...document.querySelectorAll('video')].filter(v => {
		if (!visible(v)) return false;
		const r = v.getBoundingClientRect();
		return r.width >= 160 && r.height >= 90 && r.x + r.width / 2 > 0 && r.x + r.width / 2 < window.innerWidth && r.y + r.height / 2 > 0 && r.y + r.height / 2 < window.innerHeight;
	}).sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
	const player = players[0];
	if (players.length > 1 && players[1].clientWidth * players[1].clientHeight >= player.clientWidth * player.clientHeight * 0.8) return fail('player');
	if (!player || player.readyState < 2 || player.mediaKeys || player.seeking) return fail('player');
	const card = player.closest('[data-e2e="feed-active-video"], [data-e2e="feed-slide"], [data-e2e="video-detail"], [data-aweme-id]');
	const part = page.searchParams.get('p');
	const urlId = page.pathname.match(/^\/video\/([^/]+)/)?.[1] || page.searchParams.get('modal_id');
	const cardId = !bili && (card?.getAttribute('data-aweme-id') || card?.getAttribute('data-video-id'));
	if (cardId && urlId && cardId !== urlId) return fail('changed');
	const code = cardId || urlId || card?.querySelector('a[href*="/video/"]')?.href.match(/\/video\/(\d+)/)?.[1];
	if (!code || (!bili && !/^\d{3,25}$/.test(code))) return fail('no_video_id');
	const videoId = bili && /^\d+$/.test(part) && Number(part) > 1 ? `${code}:p${part}` : code;
	const accountKey = a => {
		if (!a?.href) return '';
		const url = new URL(a.href, location.href);
		if (url.protocol !== 'https:' || /^\/user\/(self|me)\/?$/.test(url.pathname)) return '';
		return bili ? (url.hostname === 'space.bilibili.com' ? url.pathname.match(/^\/(\d+)\/?$/)?.[1] : '')
			: (['www.douyin.com','douyin.com'].includes(url.hostname) ? url.pathname.match(/^\/user\/([\w-]{3,160})\/?$/)?.[1] : '');
	};
	// Only the signed-in profile in the site header, never the video author or a commenter.
	const profiles = [...document.querySelectorAll(bili ? 'a.header-entry-avatar[href], .header-entry-avatar a[href], .bili-header .avatar-container a[href*="space.bilibili.com/"]'
		: 'header [data-e2e="user-info"] a[href*="/user/"], header a[data-e2e="user-info"][href], [data-e2e="top-login-avatar"] a[href], a[data-e2e="top-login-avatar"][href]')].filter(visible);
	const accounts = new Set(profiles.map(accountKey).filter(Boolean));
	const account = accounts.size === 1 ? [...accounts][0] : '';
	const title = clean((bili ? document.querySelector('h1.video-title,h1') : (card || document).querySelector('[data-e2e="video-desc"],h1'))?.innerText || document.title);
	const base = { ok: true, account, videoId, title, time: player.currentTime, paused: player.paused };
	if (action === 'afterNext' && expected?.account && !account) return fail('player');
	if (expected && (expected.account !== account || (action !== 'afterNext' && expected.videoId !== videoId))) return fail('changed');
	if (action === 'frame') {
		// 直接画播放器自身的像素，不截网页、弹幕浮层或桌面；受保护或跨域限制时不尝试绕开。
		if (!player.videoWidth || !player.videoHeight) return fail('player');
		const scale = Math.min(1, 640 / Math.max(player.videoWidth, player.videoHeight));
		const c = document.createElement('canvas');
		c.width = Math.round(player.videoWidth * scale); c.height = Math.round(player.videoHeight * scale);
		try {
			c.getContext('2d').drawImage(player, 0, 0, c.width, c.height);
			return { ...base, frame: c.toDataURL('image/jpeg', 0.75).split(',')[1] };
		} catch { return fail('no_pixels'); }
	}
	if (bili && (action === 'inspect' || action === 'next')) {
		const recommendations = [...document.querySelectorAll('.video-page-card-small a[href],.rec-list a[href]')]
			.filter(a => visible(a) && a.origin === 'https://www.bilibili.com')
			.map(a => a.pathname.match(/^\/video\/(BV[\w]{8,14})\/?$/)?.[1]).filter(id => id && id !== code);
		base.recommendations = [...new Set(recommendations)].slice(0, 24);
	}
	const areaSelector = bili ? 'bili-comments,#comment,.comment-container' : '[data-e2e="video-comment"],[data-e2e="comment-list"],#comment-list';
	let focused = document.activeElement;
	while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
	if ((action === 'next' || action === 'reply') && focused?.matches('textarea,input,[contenteditable="true"]')) return fail('editing');
	if (action === 'next') {
		// 即使输入框已失焦，也不让自动换片丢掉用户未发出的草稿。
		const scopes = document.querySelectorAll(areaSelector + ',[data-e2e="comment-input"]');
		for (const scope of scopes) {
			if (deep(scope, 'textarea,[contenteditable="true"]').some(el => visible(el) && clean(el.value ?? el.innerText))) return fail('editing');
		}
		if (bili) {
			if (!base.recommendations.includes(request.nextId)) return fail('no_next');
			location.assign('https://www.bilibili.com/video/' + request.nextId + '/');
			return { ...base, nextId: request.nextId };
		}
		const arrow = one(document, '[data-e2e="video-switch-next-arrow"],.xgplayer-playswitch-next');
		if (!arrow) return fail('no_next');
		arrow.click();
		return base;
	}
	if (action === 'afterNext') return base;
	// B 站新版评论组件嵌套 open shadow roots；不在整个页面搜索输入框。
	function deep(root, selector) {
		const result = [...root.querySelectorAll(selector)];
		if (bili) {
			if (root.shadowRoot) result.push(...deep(root.shadowRoot, selector));
			for (const el of root.querySelectorAll('bili-comments,bili-comment-thread-renderer,bili-comment-renderer,bili-comment-replies-renderer,bili-comment-reply-renderer,bili-comment-action-buttons-renderer,bili-comment-box,bili-comment-send-button,bili-comment-textarea,bili-comment-user-info,bili-rich-text')) {
				if (el.shadowRoot) result.push(...deep(el.shadowRoot, selector));
			}
		}
		return result;
	}
	function closest(el, selector) {
		for (let node = el; node; node = node.getRootNode().host) {
			const match = node.closest(selector);
			if (match) return match;
		}
		return null;
	}
	const scopes = [...document.querySelectorAll(areaSelector)].filter(visible);
	const outer = scopes.filter(el => !scopes.some(other => other !== el && other.contains(el)));
	const area = (card && one(card, areaSelector)) || (outer.length === 1 ? outer[0] : null);
	if (!area) return action === 'inspect' ? { ...base, hasComments: false, comments: [] } : fail('no_editor');
	const itemSelector = bili ? 'bili-comment-renderer,bili-comment-reply-renderer,.reply-item,.sub-reply-item' : '[data-e2e="comment-item"]';
	const mainSelector = 'bili-comment-thread-renderer,.reply-item,[data-e2e="comment-item"]';
	const marker = '[data-reply-to],[data-reply-id]';
	const stableId = el => el?.dataset.rpid || el?.dataset.commentId || el?.dataset.cid || el?.id.match(/^(?:comment-|reply-)?(\d+)$/)?.[1];
	const candidates = [];
	for (const el of deep(area, itemSelector).slice(0, 60)) {
		if (!visible(el)) continue;
		const body = deep(el, 'bili-rich-text,.reply-content,.sub-reply-content,[data-e2e="comment-content"],.comment-mainContent').find(e => visible(e) && closest(e, itemSelector) === el);
		const content = clean(body?.shadowRoot?.querySelector('#contents')?.textContent || body?.innerText || body?.textContent, 181);
		if (!content || content.length > 180) continue;
		const author = accountKey(deep(el, 'a[href*="space.bilibili.com/"],a[href*="/user/"]').find(e => visible(e) && closest(e, itemSelector) === el));
		if (!author) continue;
		const parent = closest(el.parentElement || el.getRootNode().host, mainSelector);
		const explicit = [el.dataset.replyTo, el.dataset.parentId].find(id => id && id !== '0');
		const nested = el.matches('bili-comment-reply-renderer,.sub-reply-item') || Boolean(explicit || parent?.matches('[data-e2e="comment-item"],.reply-item'));
		const parentId = explicit || (nested && stableId(parent)) || '';
		// 部分页面不公开楼号，只接受唯一的公开作者 + 完整原文，绝不用排序或截断文本猜测。
		const id = stableId(el) || (!nested && stableId(parent)) || JSON.stringify([author, content]);
		candidates.push({ id, parentId, nested, content, own: author === account, author, el });
	}
	const comments = candidates.filter(c => !candidates.some(other => other !== c && other.id === c.id));
	if (action === 'inspect') return { ...base, hasComments: true, comments: comments.map(({ el, ...row }) => row) };
	if (!account || !expected) return fail('login');
	const row = reply && comments.find(c => c.id === reply.id && c.content === reply.content && c.author === reply.author && c.parentId === reply.parentId && !c.own);
	if (reply && !row) return fail('thread_changed');
	if (action === 'reply') {
		if (!row) return fail('thread_changed');
		const buttons = deep(row.el, '[data-e2e="comment-reply"],.reply-btn,#reply,button[aria-label="回复"]').filter(e => visible(e) && closest(e, itemSelector) === row.el);
		if (buttons.length !== 1) return fail('no_editor');
		buttons[0].click(); return base;
	}
	// 仅接受目标楼内或明确指向该楼的编辑器。主评和回评不能相互降级。
	// 抖音部分布局把主评输入区放在列表旁，仍只认唯一的评论组件。
	const sibling = !bili && area.parentElement?.querySelectorAll(':scope > [data-e2e="comment-input"]');
	const editorRoot = sibling?.length === 1 && !reply && !area.querySelector('[data-e2e="comment-input"]') ? sibling[0] : area;
	const inputs = deep(editorRoot, 'textarea, [contenteditable="true"][role="textbox"], [data-e2e="comment-input"] [contenteditable="true"], .brt-editor[contenteditable="true"]').filter(visible);
	const boxSelector = 'bili-comment-box,.reply-box,.comment-send,[data-e2e="comment-input"],'+marker;
	const matches = inputs.filter(input => {
		const box = closest(input, boxSelector);
		if (!box) return false;
		const marked = closest(input, marker);
		if (marked) return reply && (marked.dataset.replyTo || marked.dataset.replyId) === reply.id;
		const within = closest(input, itemSelector);
		if (reply) return within === row.el;
		return !within && !closest(input, 'bili-comment-thread-renderer') &&
			!/回复|reply to/i.test([input.placeholder,input.dataset.placeholder,box.dataset.placeholder].join(' '));
	});
	if (matches.length !== 1) return fail('no_editor');
	const input = matches[0];
	const box = closest(input, boxSelector);
	const value = clean(input.value ?? input.innerText, 500);
	if (action === 'fill') {
		if (value || input.disabled || input.readOnly || (focused !== input && focused?.matches('textarea,input,[contenteditable="true"]'))) return fail('editing');
		input.focus({ preventScroll: true });
		if (input.tagName === 'TEXTAREA') {
			Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(input, text);
			input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
		} else if (!document.execCommand('insertText', false, text)) return fail('no_editor');
		return base;
	}
	if (!['ready','submit'].includes(action) || !text || value !== text) return fail('editing');
	const buttons = deep(box, '.send-text,.send-btn,#pub,#submit,[data-e2e="comment-post"],button').filter(el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && /^(发送|发布|评论|回复)$/.test(clean(el.innerText || el.getAttribute('aria-label'))));
	if (buttons.length !== 1) return fail('no_editor');
	if (action === 'ready') return base;
	buttons[0].click();
	return base;
}
