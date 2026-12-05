/**
 * comfy-image.js —— 本地 ComfyUI (RX 7700 XT, 127.0.0.1:8188) 生图与显存协同。
 *
 * 本地 TTS/生图显存协同约束：
 * 1. 全机唯一生图实例为 127.0.0.1:8188（绝不另起 8199 等第二个实例）；
 * 2. 生图前自动 POST http://127.0.0.1:9881/unload 释放语音 Worker WDDM 显存；
 * 3. 正比 / 半身 / 自拍 / 全身照一律走 krea2（Wild_Krea-2-turbo + xiaoyu_krea2_v2, style_lora_weight=0）；
 *    仅在 Q版 / chibi / sticker / 表情包时走 chibi（animagine-xl-4.0 优先、NoobAI-XL 回落 + xiaoyu_chibi_v2）；
 * 4. 特写/头像/肩部构图省略 whale tail 锚点，避免画面强行拉远。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { buildSidecarProxyEnv } from '../channels/media-fetch.js';

export const DEFAULT_COMFY_URL = 'http://127.0.0.1:8188';
export const DEFAULT_TTS_UNLOAD_URL = 'http://127.0.0.1:9881/unload';
export const DEFAULT_COMFY_DIR = String(process.env.FISH_CORE_COMFY_DIR ?? '').trim();
export const DEFAULT_PYTHON_EXE = String(process.env.FISH_CORE_COMFY_PYTHON ?? '').trim();
export const DEFAULT_ROCM_BIN = String(process.env.FISH_CORE_COMFY_ROCM_BIN ?? '').trim();
export const DEFAULT_SHARED_MODELS_YAML = String(process.env.FISH_CORE_COMFY_MODELS_YAML ?? '').trim();

export const DEFAULT_KREA2_UNET = 'Wild_Krea-2-turbo_NSFW-w4a8_int8.safetensors';
export const DEFAULT_KREA2_CLIP = 'qwen3vl_4b_fp8_scaled.safetensors';
export const DEFAULT_KREA2_VAE = 'ae_krea2.safetensors';
export const DEFAULT_KREA2_CHAR_LORA = 'xiaoyu_krea2_v2.safetensors';
export const DEFAULT_KREA2_STYLE_LORA = 'krea2_softwatercolor.safetensors';

export const CHIBI_CKPT_PREF = ['animagine-xl-4.0.safetensors', 'NoobAI-XL-v1.1.safetensors'];
export const DEFAULT_CHIBI_LORA = 'xiaoyu_chibi_v2.safetensors';
export const CHIBI_NEG_PROMPT = 'nsfw, explicit, photorealistic, 3d, western comics, watermark, signature, blurry, bad anatomy, bad hands, extra fingers, extra tail';

export const XIAOYU_FULL_ANCHOR = 'Xiaoyu, a girl with long gradient-blue hair (navy roots to pale cyan tips), ahoge, blue eyes, white whale-ear fins and a whale tail, white dress with navy ribbon';
export const XIAOYU_CLOSEUP_ANCHOR = 'Xiaoyu, a girl with long gradient-blue hair (navy roots to pale cyan tips), ahoge, blue eyes, white whale-ear fins, white dress with navy ribbon';
export const KREA2_WATERCOLOR_TAGS = 'Soft watercolor illustration, delicate thin lineart, soft watercolor washes, painterly shading';
export const KREA2_CEL_TAGS = 'anime illustration, clean crisp lineart, cel shading, flat colors';
export const CHIBI_STYLE_PREFIX = 'chibi, super deformed, 2-head-tall, cute, full body, single character, simple background, anime coloring, high contrast';

const CHIBI_HINT_RE = /\b(chibi|q-version|sd|sticker|emoji)\b|q版|Q版|表情包|大头/i;
const XIAOYU_HINT_RE = /\bXiaoyu\b|小鱼|鲸鱼娘/i;
const CLOSEUP_RE = /\b(portrait|close[- ]?up|headshot|avatar|upper body|bust)\b|头像|特写|半身|大头/i;
const FULL_BODY_RE = /\bfull body\b|全身/i;

export function detectVariant(prompt = '', explicitVariant = '') {
	const v = String(explicitVariant ?? '').trim().toLowerCase();
	if (v === 'chibi' || v === 'krea2') return v;
	return CHIBI_HINT_RE.test(String(prompt ?? '')) ? 'chibi' : 'krea2';
}

export function detectUseXiaoyuLora(prompt = '', explicitVal) {
	if (typeof explicitVal === 'boolean') return explicitVal;
	return XIAOYU_HINT_RE.test(String(prompt ?? ''));
}

export function isCloseupPrompt(prompt = '') {
	return CLOSEUP_RE.test(String(prompt ?? ''));
}

export function withXiaoyuAnchor(prompt = '', variant = 'krea2') {
	const raw = String(prompt ?? '').trim();
	const lower = raw.toLowerCase();
	const closeup = isCloseupPrompt(raw);
	if (variant === 'chibi') {
		if (lower.includes('xiaoyu') && lower.includes('whale')) {
			return `${CHIBI_STYLE_PREFIX}, ${raw}`;
		}
		const base = raw ? `${CHIBI_STYLE_PREFIX}, ${XIAOYU_FULL_ANCHOR}, ${raw}` : `${CHIBI_STYLE_PREFIX}, ${XIAOYU_FULL_ANCHOR}`;
		return base;
	}
	const add = [];
	if (!lower.includes('xiaoyu')) add.push('Xiaoyu');
	if (!lower.includes('navy roots') && !lower.includes('gradient-blue') && !lower.includes('gradient blue')) {
		add.push('long gradient-blue hair (navy roots to pale cyan tips)');
	}
	if (!lower.includes('ahoge')) add.push('ahoge');
	if (!lower.includes('blue eyes')) add.push('blue eyes');
	if (!lower.includes('whale-ear')) add.push('white whale-ear fins');
	if (!closeup && !lower.includes('whale tail') && !lower.includes('whale-tail')) {
		add.push('whale tail');
	}
	if (!lower.includes('white dress')) add.push('white dress with navy ribbon');
	if (add.length === 0) return raw;
	return `${add.join(', ')}${raw ? `, ${raw}` : ''}`;
}

export function buildKrea2Workflow({
	prompt,
	seed,
	width = 832,
	height = 1248,
	steps = 8,
	unet = DEFAULT_KREA2_UNET,
	clip = DEFAULT_KREA2_CLIP,
	vae = DEFAULT_KREA2_VAE,
	charLora = DEFAULT_KREA2_CHAR_LORA,
	styleLora = DEFAULT_KREA2_STYLE_LORA,
	charStrength = 0.9,
	styleStrength = 0,
	prefix = 'krea2'
}) {
	const w = {
		'1': { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'default' } },
		'2': { class_type: 'CLIPLoader', inputs: { clip_name: clip, type: 'krea2', device: 'cpu' } },
		'3': { class_type: 'VAELoader', inputs: { vae_name: vae } },
		'4': { class_type: 'CLIPTextEncode', inputs: { clip: ['13', 1], text: prompt } },
		'5': { class_type: 'EmptySD3LatentImage', inputs: { width, height, batch_size: 1 } },
		'6': { class_type: 'KSampler', inputs: {
			seed, steps, cfg: 1.0, sampler_name: 'euler', scheduler: 'simple', denoise: 1.0,
			model: ['13', 0], positive: ['4', 0], negative: ['10', 0], latent_image: ['5', 0]
		} },
		'7': { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['3', 0] } },
		'8': { class_type: 'SaveImage', inputs: { filename_prefix: prefix, images: ['7', 0] } },
		'10': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } },
		'11': { class_type: 'LoraLoader', inputs: {
			lora_name: charLora, strength_model: charStrength, strength_clip: charStrength,
			model: ['12', 0], clip: ['2', 0]
		} },
		'12': { class_type: 'ModelSamplingFlux', inputs: { max_shift: 1.15, base_shift: 0.5, width, height, model: ['1', 0] } },
		'13': { class_type: 'LoraLoader', inputs: {
			lora_name: styleLora, strength_model: styleStrength, strength_clip: styleStrength,
			model: ['11', 0], clip: ['11', 1]
		} }
	};
	return w;
}

export function buildChibiWorkflow({
	prompt,
	seed,
	ckpt = CHIBI_CKPT_PREF[0],
	charLora = DEFAULT_CHIBI_LORA,
	charStrength = 0.95,
	width = 832,
	height = 832,
	steps = 26,
	cfg = 5.5,
	prefix = 'chibi'
}) {
	return {
		'1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
		'2': { class_type: 'LoraLoader', inputs: {
			lora_name: charLora, strength_model: charStrength, strength_clip: charStrength,
			model: ['1', 0], clip: ['1', 1]
		} },
		'3': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 1], text: prompt } },
		'4': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 1], text: CHIBI_NEG_PROMPT } },
		'5': { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
		'6': { class_type: 'KSampler', inputs: {
			seed, steps, cfg, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: 1.0,
			model: ['2', 0], positive: ['3', 0], negative: ['4', 0], latent_image: ['5', 0]
		} },
		'7': { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] } },
		'8': { class_type: 'SaveImage', inputs: { filename_prefix: prefix, images: ['7', 0] } }
	};
}

export class ComfyImageClient {
	constructor({
		getConfig,
		outputDir,
		fetchImpl = globalThis.fetch,
		spawnImpl = spawn,
		existsSyncImpl = existsSync,
		log = () => {}
	}) {
		this.getConfig = getConfig;
		this.outputDir = outputDir;
		this.fetchImpl = fetchImpl;
		this.spawnImpl = spawnImpl;
		this.existsSyncImpl = existsSyncImpl;
		this.log = log;
		this._lastSeed = null;
		this._comfyProc = null;
		this._lastGeneratedAt = 0;
		this._lastError = '';
		this._maxStoredImages = 60;
	}

	cfg() {
		const raw = this.getConfig?.()?.media?.comfy ?? {};
		const baseURL = String(raw.baseURL || DEFAULT_COMFY_URL).replace(/\/+$/, '');
		const ttsURL = String(this.getConfig?.()?.media?.voice?.ttsBaseURL || 'http://127.0.0.1:9881').replace(/\/+$/, '');
		return {
			enabled: raw.enabled !== false,
			baseURL,
			ttsUnloadURL: String(raw.ttsUnloadURL || `${ttsURL}/unload`),
			autoStart: raw.autoStart !== false,
			comfyDir: String(raw.comfyDir || DEFAULT_COMFY_DIR),
			pythonExe: String(raw.pythonExe || DEFAULT_PYTHON_EXE),
			rocmBin: String(raw.rocmBin || DEFAULT_ROCM_BIN),
			sharedModelsYaml: String(raw.sharedModelsYaml || DEFAULT_SHARED_MODELS_YAML),
			unet: String(raw.unet || process.env.KREA2_UNET || DEFAULT_KREA2_UNET),
			clip: String(raw.clip || DEFAULT_KREA2_CLIP),
			vae: String(raw.vae || DEFAULT_KREA2_VAE),
			charLora: String(raw.charLora || DEFAULT_KREA2_CHAR_LORA),
			styleLora: String(raw.styleLora || DEFAULT_KREA2_STYLE_LORA),
			chibiLora: String(raw.chibiLora || DEFAULT_CHIBI_LORA)
		};
	}

	async probe() {
		const c = this.cfg();
		try {
			const res = await this.fetchImpl(`${c.baseURL}/system_stats`, { signal: AbortSignal.timeout(2000) });
			if (!res.ok) return { ok: false, baseURL: c.baseURL, error: `HTTP ${res.status}` };
			const data = await res.json().catch(() => ({}));
			return { ok: true, baseURL: c.baseURL, stats: data };
		} catch (err) {
			return { ok: false, baseURL: c.baseURL, error: String(err?.cause?.code || err?.message || err) };
		}
	}

	async unloadTtsVram() {
		const c = this.cfg();
		if (!c.ttsUnloadURL) return { ok: false, skipped: true };
		try {
			const res = await this.fetchImpl(c.ttsUnloadURL, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}',
				signal: AbortSignal.timeout(15_000)
			});
			const body = await res.json().catch(() => ({}));
			return { ok: res.ok, status: res.status, body };
		} catch (err) {
			return { ok: false, error: String(err?.message ?? err) };
		}
	}

	async freeComfyVram() {
		const c = this.cfg();
		try {
			const res = await this.fetchImpl(`${c.baseURL}/free`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ unload_models: true, free_memory: true }),
				signal: AbortSignal.timeout(4000)
			});
			return { ok: res.ok, status: res.status };
		} catch (err) {
			return { ok: false, error: String(err?.message ?? err) };
		}
	}

	pickChibiCkpt(comfyDir = this.cfg().comfyDir) {
		for (const name of CHIBI_CKPT_PREF) {
			const candidate = join(comfyDir, 'models', 'checkpoints', name);
			if (this.existsSyncImpl(candidate)) return name;
		}
		return CHIBI_CKPT_PREF[1];
	}

	async ensureComfyRunning() {
		const probeRes = await this.probe();
		if (probeRes.ok) return { ready: true, started: false };
		const c = this.cfg();
		if (!c.autoStart) {
			throw new Error(`ComfyUI (${c.baseURL}) 未运行且 autoStart 已关闭`);
		}
		if (!this.existsSyncImpl(c.pythonExe) || !this.existsSyncImpl(join(c.comfyDir, 'main.py'))) {
			throw new Error(`ComfyUI 启动路径不可用: ${c.pythonExe} / ${c.comfyDir}`);
		}
		const args = ['main.py', '--listen', '127.0.0.1', '--port', '8188', '--use-split-cross-attention'];
		if (this.existsSyncImpl(c.sharedModelsYaml)) {
			args.push('--extra-model-paths-config', c.sharedModelsYaml);
		}
		const netCfg = this.getConfig?.()?.network ?? {};
		const env = buildSidecarProxyEnv({ ...process.env, KMP_DUPLICATE_LIB_OK: 'TRUE', PYTORCH_MIOPEN_SUGGEST_NHWC: '1' }, netCfg);
		if (this.existsSyncImpl(c.rocmBin)) {
			env.PATH = `${c.rocmBin};${env.PATH || ''}`;
		}
		this.log('info', `[fish-core][comfy] 正在规范拉起 127.0.0.1:8188...`);
		this._comfyProc = this.spawnImpl(c.pythonExe, args, {
			cwd: c.comfyDir,
			env,
			windowsHide: true,
			detached: false,
			stdio: 'ignore'
		});
		const deadline = Date.now() + 90_000;
		while (Date.now() < deadline) {
			await wait(1500);
			const check = await this.probe();
			if (check.ok) return { ready: true, started: true };
		}
		throw new Error('ComfyUI 8188 启动超时（90s）');
	}

	pruneGenerated() {
		try {
			if (!this.outputDir || !this.existsSyncImpl(this.outputDir)) return;
			const files = readdirSync(this.outputDir)
				.filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
				.map((f) => {
					const full = join(this.outputDir, f);
					return { full, mtime: statSync(full).mtimeMs };
				})
				.sort((a, b) => b.mtime - a.mtime);
			for (const stale of files.slice(this._maxStoredImages)) {
				try { unlinkSync(stale.full); } catch { /* ignore */ }
			}
		} catch { /* ignore */ }
	}

	async generate(args = {}) {
		const c = this.cfg();
		if (!c.enabled) return { ok: false, error: '本地生图已在配置中关闭' };
		const rawPrompt = String(args.prompt ?? '').trim();
		if (!rawPrompt) return { ok: false, error: '缺少生图提示词 prompt' };

		// 1) 生图前强制先卸 TTS 显存，避免 12GB 显存争抢掉速到 332s
		const ttsUnload = await this.unloadTtsVram();
		// 2) 检查或规范拉起 8188
		await this.ensureComfyRunning();

		const variant = detectVariant(rawPrompt, args.variant);
		const useXiaoyu = detectUseXiaoyuLora(rawPrompt, args.use_xiaoyu_lora);
		const style = String(args.style ?? 'watercolor').trim().toLowerCase() === 'cel' ? 'cel' : 'watercolor';
		const isFull = FULL_BODY_RE.test(rawPrompt);
		const width = Number(args.width) || (variant === 'chibi' ? 832 : (useXiaoyu ? 832 : 1024));
		const height = Number(args.height) || (variant === 'chibi' ? 832 : (useXiaoyu ? (isFull ? 1344 : 1248) : 1024));
		const steps = Number(args.steps) || (variant === 'chibi' ? 26 : 8);

		let seed = Number.isFinite(Number(args.seed)) ? Math.floor(Number(args.seed)) : null;
		if (seed === null) {
			seed = this._lastSeed !== null ? this._lastSeed : (Math.floor(Math.random() * 2_000_000_000) + 1);
		}
		this._lastSeed = seed;

		let finalPrompt = rawPrompt;
		if (useXiaoyu) {
			finalPrompt = withXiaoyuAnchor(rawPrompt, variant);
		}
		if (variant === 'krea2') {
			const styleTags = style === 'cel' ? KREA2_CEL_TAGS : KREA2_WATERCOLOR_TAGS;
			if (!finalPrompt.toLowerCase().includes(style === 'cel' ? 'cel shading' : 'watercolor')) {
				finalPrompt = `${finalPrompt}, ${styleTags}`;
			}
		}

		// 红线 #4：小鱼正比叠 krea2 LoRA 时 style_lora_weight 必须保持 0
		const charStrength = Number.isFinite(Number(args.char_lora_weight))
			? Number(args.char_lora_weight)
			: (variant === 'chibi' ? (useXiaoyu ? 0.95 : 0) : (useXiaoyu ? 0.9 : 0));
		const styleStrength = variant === 'krea2'
			? (useXiaoyu ? 0 : (Number.isFinite(Number(args.style_lora_weight)) ? Number(args.style_lora_weight) : 0.6))
			: 0;

		const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
		const prefix = `${variant}_${ts}_${Math.floor(Math.random() * 10000)}`;
		const workflow = variant === 'chibi'
			? buildChibiWorkflow({
				prompt: finalPrompt,
				seed,
				ckpt: this.pickChibiCkpt(c.comfyDir),
				charLora: c.chibiLora,
				charStrength,
				width,
				height,
				steps
			})
			: buildKrea2Workflow({
				prompt: finalPrompt,
				seed,
				width,
				height,
				steps,
				unet: c.unet,
				clip: c.clip,
				vae: c.vae,
				charLora: c.charLora,
				styleLora: c.styleLora,
				charStrength,
				styleStrength,
				prefix
			});

		const queueRes = await this.fetchImpl(`${c.baseURL}/prompt`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ prompt: workflow }),
			signal: AbortSignal.timeout(15_000)
		});
		if (!queueRes.ok) {
			const detail = await queueRes.text().catch(() => '');
			throw new Error(`提交 ComfyUI 任务失败 HTTP ${queueRes.status}: ${detail.slice(0, 160)}`);
		}
		const { prompt_id: promptId } = await queueRes.json();
		if (!promptId) throw new Error('ComfyUI 未返回 prompt_id');

		const timeoutMs = Math.max(60_000, Number(args.timeoutMs) || 360_000);
		const pollStart = Date.now();
		let imageMeta = null;
		while (Date.now() - pollStart < timeoutMs) {
			await wait(1200);
			const hRes = await this.fetchImpl(`${c.baseURL}/history/${encodeURIComponent(promptId)}`, {
				signal: AbortSignal.timeout(5000)
			});
			if (!hRes.ok) continue;
			const hist = await hRes.json().catch(() => ({}));
			const item = hist?.[promptId];
			if (!item) continue;
			if (item.status?.status_str === 'error') {
				throw new Error(`ComfyUI 执行失败: ${JSON.stringify(item.status?.messages || {}).slice(0, 180)}`);
			}
			const imgs = item.outputs?.['8']?.images;
			if (Array.isArray(imgs) && imgs.length > 0) {
				imageMeta = imgs[0];
				break;
			}
		}
		if (!imageMeta) throw new Error('ComfyUI 生图轮询超时');

		const viewUrl = `${c.baseURL}/view?filename=${encodeURIComponent(imageMeta.filename)}&subfolder=${encodeURIComponent(imageMeta.subfolder || '')}&type=${encodeURIComponent(imageMeta.type || 'output')}`;
		const imgRes = await this.fetchImpl(viewUrl, { signal: AbortSignal.timeout(20_000) });
		if (!imgRes.ok) throw new Error(`下载生成图失败 HTTP ${imgRes.status}`);
		const bytes = Buffer.from(await imgRes.arrayBuffer());

		let savedPath = '';
		if (this.outputDir) {
			mkdirSync(this.outputDir, { recursive: true });
			const fileName = `${prefix}_${imageMeta.filename || 'out.png'}`.replace(/[^\w.\-]+/g, '_');
			savedPath = join(this.outputDir, fileName);
			writeFileSync(savedPath, bytes);
			this.pruneGenerated();
		}
		this._lastGeneratedAt = Date.now();
		this._lastError = '';
		return {
			ok: true,
			variant,
			useXiaoyu,
			style,
			seed,
			width,
			height,
			steps,
			promptId,
			filePath: savedPath,
			fileName: imageMeta.filename,
			bytesLength: bytes.length,
			base64: bytes.toString('base64'),
			ttsUnloaded: ttsUnload.ok
		};
	}

	state() {
		const c = this.cfg();
		return {
			enabled: c.enabled,
			baseURL: c.baseURL,
			autoStart: c.autoStart,
			unet: c.unet,
			lastSeed: this._lastSeed,
			lastGeneratedAt: this._lastGeneratedAt,
			lastError: this._lastError
		};
	}
}
