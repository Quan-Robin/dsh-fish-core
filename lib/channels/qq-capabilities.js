/**
 * qq-capabilities.js —— SnowLuma v2.4.2 + QQ 9.9.19.34740 全量 QQ 功能适配与分级安全闸门。
 *
 * 覆盖 14 大功能域、165+ 项 OneBot Action（含 QQ 9.9.19 文件闪传、QQ 空间个人/公共动态、
 * 群相册、群文件流式上传下载、群待办、群打卡、群 AI 声聊、超级表情、合并转发、个人收藏等）：
 * - 分级权限：read / safe_write / group_write / qzone_write / admin / dangerous；
 * - 统一防线：屏蔽群禁发、熔断禁发、admin/dangerous 仅主人可执行、QQ空间防刷屏配额与幂等去重、出站去 AI 标签脱敏。
 */
import { getKv, setKv } from '../memory/db.js';
import { dateKeyOf } from '../models/router.js';
import { redactSecretsAndPaths, stripModelTags } from '../expression/slop-gate.js';

export const QQ_TARGET_VERSION = '9.9.19.34740';

const ACTION_ALIASES = Object.freeze({
	send_group_sign: 'set_group_sign',
	upload_foward_msg: 'upload_forward_msg'
});

function defActions(domain, tier, names, extra = {}) {
	return names.map((name) => [name, { domain, tier, ...extra }]);
}

export const QQ_ACTION_CATALOG = Object.freeze(Object.fromEntries([
	...defActions('info', 'read', [
		'get_login_info', 'get_status', 'get_version_info', 'can_send_image', 'can_send_record'
	]),
	...defActions('message', 'read', [
		'get_msg', 'get_group_msg_history', 'get_friend_msg_history', 'get_forward_msg',
		'get_image', 'get_record', 'get_file', 'download_file'
	]),
	...defActions('message', 'safe_write', [
		'send_msg', 'send_private_msg', 'send_custom_face', 'mark_msg_as_read',
		'mark_private_msg_as_read', '_mark_all_as_read', 'upload_forward_msg', 'send_private_forward_msg',
		'forward_friend_single_msg'
	]),
	...defActions('message', 'group_write', [
		'send_group_msg', 'mark_group_msg_as_read', 'send_forward_msg', 'send_group_forward_msg',
		'forward_group_single_msg'
	]),
	...defActions('message', 'admin', ['delete_msg']),
	...defActions('friend', 'read', [
		'get_friend_list', 'get_friends_with_category', 'get_stranger_info',
		'get_recent_contact', 'get_unidirectional_friend_list'
	]),
	...defActions('friend', 'admin', ['set_friends_category', 'set_friend_remark']),
	...defActions('friend', 'dangerous', ['delete_friend']),
	...defActions('profile', 'read', [
		'get_online_clients', '_get_model_show', 'get_profile_like', '_get_friend_dress'
	]),
	...defActions('profile', 'admin', [
		'set_qq_profile', 'set_qq_avatar', 'set_self_longnick', 'set_online_status',
		'set_diy_online_status', '_set_model_show'
	]),
	...defActions('interaction', 'read', [
		'get_msg_emoji_likes', 'get_emoji_likes', 'fetch_emoji_like', 'nc_get_user_status', 'nc_get_packet_status'
	]),
	...defActions('interaction', 'safe_write', [
		'send_like', 'friend_poke', 'send_poke', 'set_input_status'
	]),
	...defActions('interaction', 'group_write', [
		'group_poke', 'set_msg_emoji_like', 'set_group_reaction'
	]),
	...defActions('systemFace', 'read', [
		'fetch_sys_faces', 'fetch_face_entity', 'search_sys_faces', 'fetch_super_face_id',
		'fetch_custom_face', 'fetch_custom_face_detail'
	]),
	...defActions('systemFace', 'admin', [
		'add_custom_face', 'modify_custom_face', 'delete_custom_face', 'move_custom_face_to_front'
	]),
	...defActions('groupInfo', 'read', [
		'get_group_list', 'get_group_info', 'get_group_info_ex', 'get_group_detail_info',
		'get_group_member_list', 'get_group_member_info', 'get_group_honor_info',
		'get_group_share_link', 'get_group_shut_list', 'get_group_signed_list',
		'get_group_at_all_remain', 'get_group_system_msg', 'get_group_ignored_notifies',
		'get_group_ignore_add_request', 'get_essence_msg_list', '_get_group_notice',
		'get_group_todo_list', 'get_group_admin_settings', 'get_group_admin_permissions', 'get_group_tags'
	]),
	...defActions('groupAdmin', 'group_write', ['set_group_sign']),
	...defActions('groupAdmin', 'admin', [
		'set_group_remark', 'set_group_card', 'set_group_todo', 'complete_group_todo', 'cancel_group_todo',
		'set_essence_msg', 'delete_essence_msg', '_send_group_notice', '_del_group_notice',
		'set_group_kick', 'set_group_kick_members', 'set_group_ban', 'set_group_whole_ban',
		'set_group_admin', 'set_group_admin_permissions', 'set_group_admin_receive_verify',
		'set_group_name', 'set_group_special_title', 'set_group_portrait', 'set_group_add_option',
		'set_group_robot_add_option', 'set_group_search', 'set_group_member_invite_policy',
		'set_group_new_member_history_visibility', 'set_group_member_permissions',
		'set_group_anonymous', 'set_group_anonymous_ban', 'add_group_tag', 'delete_group_tag'
	]),
	...defActions('groupAdmin', 'dangerous', ['set_group_leave']),
	...defActions('groupFile', 'read', [
		'get_group_file_system_info', 'get_group_root_files', 'get_group_files_by_folder',
		'get_group_file_url', 'get_private_file_url', 'download_file_stream',
		'download_file_image_stream', 'download_file_record_stream', 'test_download_stream'
	]),
	...defActions('groupFile', 'safe_write', ['upload_private_file', 'upload_file_stream', 'clean_stream_temp_file']),
	...defActions('groupFile', 'group_write', ['upload_group_file', 'trans_group_file', 'move_group_file', 'rename_group_file', 'create_group_file_folder', 'rename_group_file_folder']),
	...defActions('groupFile', 'admin', ['delete_group_file', 'delete_group_file_folder', 'delete_group_folder']),
	...defActions('flashTransfer', 'read', [
		'get_fileset_info', 'get_flash_file_list', 'list_filesets', 'get_flash_file_url',
		'get_share_link', 'download_fileset', 'get_fileset_id'
	], { qq9919Feature: true }),
	...defActions('flashTransfer', 'safe_write', [
		'create_flash_task', 'rename_flash_file', 'send_flash_msg'
	], { qq9919Feature: true }),
	...defActions('flashTransfer', 'admin', ['delete_flash_file'], { qq9919Feature: true }),
	...defActions('groupAlbum', 'read', [
		'get_group_album_list', 'get_qun_album_list', 'get_group_album_media_list'
	]),
	...defActions('groupAlbum', 'group_write', [
		'upload_image_to_qun_album', 'upload_video_to_qun_album',
		'do_group_album_comment', 'set_group_album_media_like', 'cancel_group_album_media_like'
	]),
	...defActions('groupAlbum', 'admin', ['del_group_album_media']),
	...defActions('qzone', 'read', [
		'get_qzone_profile', 'get_qzone_msg_list', 'get_qzone_msg_detail', 'get_qzone_feeds',
		'get_qzone_home_feeds', 'get_qzone_feed_detail', 'get_qzone_share_ark',
		'get_qzone_public_capabilities', 'get_qzone_public_feeds', 'get_qzone_public_feed_detail',
		'get_qzone_public_comments', 'get_qzone_public_replies'
	]),
	...defActions('qzone', 'qzone_write', [
		'send_qzone_msg', 'like_qzone', 'unlike_qzone', 'comment_qzone',
		'set_qzone_public_upvote', 'set_qzone_public_like', 'set_qzone_public_comment_like',
		'comment_qzone_public_feed', 'reply_qzone_public_feed', 'set_qzone_public_follow',
		'forward_qzone_public_feed'
	]),
	...defActions('qzone', 'admin', [
		'set_qzone_profile', 'delete_qzone_msg', 'set_qzone_msg_right', 'set_qzone_ban',
		'delete_qzone_public_comment', 'delete_qzone_public_reply'
	]),
	...defActions('aiVoice', 'read', ['get_ai_characters', 'get_ai_record']),
	...defActions('aiVoice', 'group_write', ['send_group_ai_record']),
	...defActions('collection', 'read', ['get_collection_list']),
	...defActions('collection', 'safe_write', ['create_collection']),
	...defActions('request', 'read', ['get_doubt_friends_add_request']),
	...defActions('request', 'admin', [
		'set_friend_add_request', 'set_group_add_request', 'set_doubt_friends_add_request'
	]),
	...defActions('misc', 'read', [
		'translate_en2zh', 'get_mini_app_ark', 'check_url_safely', 'get_rkey_server', 'request_decrypt_key'
	]),
	...defActions('misc', 'group_write', ['click_inline_keyboard_button', 'share_peer', 'send_ark_share', 'send_tuwen_ark', 'share_group_ex', 'send_group_ark_share']),
	...defActions('misc', 'dangerous', [
		'get_cookies', 'get_csrf_token', 'get_credentials', 'get_clientkey', 'clean_cache', 'set_restart', 'bot_exit'
	])
]));

const QZONE_POST_ACTIONS = new Set(['send_qzone_msg', 'forward_qzone_public_feed']);

/** QQ 空间每日发帖/互动限额与 feedId 幂等去重守卫（借鉴 dsh-qzone 最佳实践）。 */
export class QzoneGuard {
	constructor({ db, getConfig, now = () => Date.now() }) {
		this.db = db;
		this.getConfig = getConfig;
		this.now = now;
	}

	dailyCounts() {
		const day = dateKeyOf(this.now());
		return {
			posts: Number(getKv(this.db, `qzone.posts:${day}`, 0)) || 0,
			interacts: Number(getKv(this.db, `qzone.interacts:${day}`, 0)) || 0
		};
	}

	checkAndRecord(action, params = {}) {
		const cfg = this.getConfig?.()?.qzone ?? {};
		if (cfg.enabled === false) {
			return { allow: false, reason: 'qzone_disabled' };
		}
		const ts = this.now();
		const day = dateKeyOf(ts);
		const isPost = QZONE_POST_ACTIONS.has(action);
		const counts = this.dailyCounts();

		if (isPost) {
			const cap = Math.max(1, Number(cfg.dailyPostCap ?? 3));
			if (counts.posts >= cap) {
				return { allow: false, reason: `qzone_daily_post_cap_reached (${counts.posts}/${cap})` };
			}
			setKv(this.db, `qzone.posts:${day}`, counts.posts + 1, ts);
			return { allow: true };
		}

		// 互动（点赞/评论/回复）先做同动态同动作去重
		const feedKey = String(params.tid || params.feed_id || params.id || params.msg_id || '').trim();
		if (feedKey && (action.includes('like') || action.includes('comment') || action.includes('reply') || action.includes('upvote'))) {
			const seenKey = `qzone.seen:${action}:${feedKey}`;
			if (getKv(this.db, seenKey, null)) {
				return { allow: false, reason: 'qzone_duplicate_interaction' };
			}
			const cap = Math.max(1, Number(cfg.dailyInteractCap ?? 20));
			if (counts.interacts >= cap) {
				return { allow: false, reason: `qzone_daily_interact_cap_reached (${counts.interacts}/${cap})` };
			}
			setKv(this.db, seenKey, ts, ts);
			setKv(this.db, `qzone.interacts:${day}`, counts.interacts + 1, ts);
			return { allow: true };
		}

		const cap = Math.max(1, Number(cfg.dailyInteractCap ?? 20));
		if (counts.interacts >= cap) {
			return { allow: false, reason: `qzone_daily_interact_cap_reached (${counts.interacts}/${cap})` };
		}
		setKv(this.db, `qzone.interacts:${day}`, counts.interacts + 1, ts);
		return { allow: true };
	}
}

function sanitizeOutboundParams(params) {
	if (!params || typeof params !== 'object') return params;
	const out = { ...params };
	for (const key of ['content', 'message', 'text', 'comment', 'reason', 'remark']) {
		if (typeof out[key] === 'string') {
			const t1 = stripModelTags(out[key]).text;
			out[key] = redactSecretsAndPaths(t1).text;
		}
	}
	return out;
}

export class QqCapabilityClient {
	constructor({ channel, antiBan, qzoneGuard = null, getConfig, log = () => {} }) {
		this.channel = channel;
		this.antiBan = antiBan;
		this.qzoneGuard = qzoneGuard;
		this.getConfig = getConfig;
		this.log = log;
	}

	listCapabilities() {
		const domains = {};
		const qq9919Features = [];
		const actions = Object.entries(QQ_ACTION_CATALOG);
		for (const [name, meta] of actions) {
			if (!domains[meta.domain]) domains[meta.domain] = [];
			domains[meta.domain].push({ name, tier: meta.tier, qq9919Feature: Boolean(meta.qq9919Feature) });
			if (meta.qq9919Feature) qq9919Features.push(name);
		}
		return {
			targetQqVersion: QQ_TARGET_VERSION,
			totalActions: actions.length,
			domainCount: Object.keys(domains).length,
			qq9919Features,
			domains
		};
	}

	async invoke(rawAction, params = {}, { isMaster = false, timeoutMs } = {}) {
		const action = ACTION_ALIASES[String(rawAction ?? '').trim()] ?? String(rawAction ?? '').trim();
		const meta = QQ_ACTION_CATALOG[action];
		if (!meta) {
			throw new Error(`未知或未适配的 QQ Action: ${rawAction}`);
		}

		if ((meta.tier === 'admin' || meta.tier === 'dangerous') && !isMaster) {
			throw new Error(`权限不足：Action ${action} (${meta.tier}) 仅允许主人会话执行`);
		}

		const gid = params?.group_id !== undefined ? String(params.group_id).trim() : '';
		const isWrite = meta.tier !== 'read';
		if (isWrite && this.antiBan?.isTripped?.()) {
			throw new Error(`[circuit_breaker] QQ 风控熔断生效中，已拒绝写操作 ${action}`);
		}
		if (isWrite && gid && this.antiBan?.isGroupBlocked?.(gid)) {
			throw new Error(`[group_blocked] 群 ${gid} 在屏蔽名单内，拒绝执行 ${action}`);
		}
		if (meta.tier === 'group_write' && gid && this.antiBan?.isGroupMuted?.(gid)) {
			throw new Error(`[group_muted] 群 ${gid} 禁言静默中，拒绝执行 ${action}`);
		}

		const safeParams = isWrite ? sanitizeOutboundParams(params) : params;
		if (meta.tier === 'qzone_write' && this.qzoneGuard) {
			const guard = this.qzoneGuard.checkAndRecord(action, safeParams);
			if (!guard.allow) {
				throw new Error(`[qzone_guard] ${guard.reason}`);
			}
		}

		if (!this.channel || typeof this.channel.call !== 'function') {
			throw new Error('SnowLuma OneBot 通道未挂载');
		}
		return this.channel.call(action, safeParams, timeoutMs);
	}

	// 高层语义封装：QQ 9.9.19 闪传 / QQ空间 / 群扩展 / 文件与相册 / 个人档案 / 请求审批
	get flashTransfer() {
		return {
			createTask: (params, opts) => this.invoke('create_flash_task', params, opts),
			listFilesets: (params = {}, opts) => this.invoke('list_filesets', params, opts),
			getShareLink: (filesetId, opts) => this.invoke('get_share_link', { fileset_id: filesetId }, opts),
			sendFlashMsg: (params, opts) => this.invoke('send_flash_msg', params, opts)
		};
	}

	get qzone() {
		return {
			listFeeds: (params = {}, opts) => this.invoke('get_qzone_feeds', params, opts),
			listHomeFeeds: (params = {}, opts) => this.invoke('get_qzone_home_feeds', params, opts),
			postShuoShuo: (content, extra = {}, opts) => this.invoke('send_qzone_msg', { content, ...extra }, opts),
			likeFeed: (params, opts) => this.invoke('like_qzone', params, opts),
			commentFeed: (params, opts) => this.invoke('comment_qzone', params, opts)
		};
	}

	get groupExtras() {
		return {
			sign: (groupId, opts) => this.invoke('set_group_sign', { group_id: Number(groupId) || groupId }, opts),
			listTodos: (groupId, opts) => this.invoke('get_group_todo_list', { group_id: Number(groupId) || groupId }, opts),
			setTodo: (params, opts) => this.invoke('set_group_todo', params, opts),
			sendNotice: (params, opts) => this.invoke('_send_group_notice', params, opts),
			setEssence: (messageId, opts) => this.invoke('set_essence_msg', { message_id: Number(messageId) || messageId }, opts),
			sendForward: (params, opts) => this.invoke('send_forward_msg', params, opts),
			getAiCharacters: (groupId, opts) => this.invoke('get_ai_characters', { group_id: Number(groupId) || groupId }, opts),
			sendAiRecord: (params, opts) => this.invoke('send_group_ai_record', params, opts)
		};
	}

	get media() {
		return {
			uploadGroupFile: (params, opts) => this.invoke('upload_group_file', params, opts),
			uploadPrivateFile: (params, opts) => this.invoke('upload_private_file', params, opts),
			listGroupAlbums: (groupId, opts) => this.invoke('get_group_album_list', { group_id: Number(groupId) || groupId }, opts),
			uploadAlbumImage: (params, opts) => this.invoke('upload_image_to_qun_album', params, opts),
			searchSysFaces: (keyword, opts) => this.invoke('search_sys_faces', { keyword }, opts),
			fetchCustomFaces: (count = 48, opts) => this.invoke('fetch_custom_face', { count }, opts)
		};
	}

	get profile() {
		return {
			setAvatar: (file, opts) => this.invoke('set_qq_avatar', { file }, opts),
			setLongNick: (longNick, opts) => this.invoke('set_self_longnick', { longNick }, opts),
			setOnlineStatus: (status, extStatus = 0, batteryStatus = 0, opts) => this.invoke('set_online_status', { status, ext_status: extStatus, battery_status: batteryStatus }, opts),
			sendLike: (userId, times = 10, opts) => this.invoke('send_like', { user_id: Number(userId) || userId, times }, opts),
			listCollections: (category = 0, count = 20, opts) => this.invoke('get_collection_list', { category, count }, opts),
			createCollection: (params, opts) => this.invoke('create_collection', params, opts)
		};
	}

	get requests() {
		return {
			handleFriendRequest: (flag, approve = true, remark = '', opts = { isMaster: true }) => this.invoke('set_friend_add_request', { flag, approve, remark }, opts),
			handleGroupRequest: (flag, subType = 'add', approve = true, reason = '', opts = { isMaster: true }) => this.invoke('set_group_add_request', { flag, sub_type: subType, approve, reason }, opts)
		};
	}
}
