/**
 * hardware.js —— Win / Linux / macOS / Android (DSH-GO) 系统硬件自动扫描与多模态（生图/语音）模型推荐。
 *
 * 零外部依赖：基于 Node `os` + 轻量系统探针（nvidia-smi / CIM+注册表 / sysctl / rocm-smi）与可选 ComfyUI /system_stats。
 */
import { cpus, freemem, totalmem } from 'node:os';
import { execFile } from 'node:child_process';
import { detectPlatform } from './platform.js';

let cachedHardware = { ts: 0, key: '', value: null };

function execFileOut(cmd, args, timeout = 2500) {
	return new Promise((resolve) => {
		try {
			execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => {
				if (err) return resolve('');
				resolve(String(stdout || '').trim());
			});
		} catch {
			resolve('');
		}
	});
}

function classifyVendor(name = '', compat = '') {
	const s = `${name} ${compat}`.toLowerCase();
	if (/(nvidia|geforce|rtx|gtx|quadro|tesla)/.test(s)) return 'nvidia';
	if (/(amd|radeon|advanced micro devices|vega|rx\s*\d)/.test(s)) return 'amd';
	if (/(intel|arc|uhd graphics|iris)/.test(s)) return 'intel';
	if (/(apple|m1|m2|m3|m4)/.test(s)) return 'apple';
	return 'other';
}

function isVirtualOrDisplayAdapter(name = '') {
	return /(microsoft basic|parsec|virtual display|idd|oray|teamviewer|vnc|remote display|mirage|luminon)/i.test(String(name || ''));
}

async function detectNvidiaGpus() {
	const out = await execFileOut('nvidia-smi', [
		'--query-gpu=name,memory.total,driver_version',
		'--format=csv,noheader,nounits'
	], 2200);
	if (!out) return [];
	const list = [];
	for (const line of out.split(/\r?\n/)) {
		const parts = line.split(',').map((s) => s.trim());
		if (parts.length < 2 || !parts[0]) continue;
		const vramMb = Number(parts[1]);
		list.push({
			name: parts[0],
			vendor: 'nvidia',
			accelerator: 'cuda',
			vramGb: Number.isFinite(vramMb) && vramMb > 0 ? Math.round((vramMb / 1024) * 10) / 10 : 0,
			driver: parts[2] || '',
			source: 'nvidia-smi'
		});
	}
	return list;
}

async function detectWindowsGpus() {
	const psCmd = [
		"$reg = Get-ItemProperty 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | Select-Object DriverDesc, 'HardwareInformation.qwMemorySize';",
		"$cim = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Select-Object Name, AdapterCompatibility, AdapterRAM, DriverVersion;",
		"@{ reg = @($reg); cim = @($cim) } | ConvertTo-Json -Compress -Depth 3"
	].join(' ');
	const out = await execFileOut('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], 2800);
	if (!out) return [];
	try {
		const parsed = JSON.parse(out);
		const regRows = Array.isArray(parsed?.reg) ? parsed.reg : [];
		const cimRows = Array.isArray(parsed?.cim) ? parsed.cim : [];
		const regByName = new Map();
		for (const r of regRows) {
			const desc = String(r?.DriverDesc || '').trim();
			const qw = Number(r?.['HardwareInformation.qwMemorySize'] || 0);
			if (desc && Number.isFinite(qw) && qw > 0) {
				regByName.set(desc.toLowerCase(), Math.round((qw / (1024 ** 3)) * 10) / 10);
			}
		}
		const gpus = [];
		for (const c of cimRows) {
			const name = String(c?.Name || '').trim();
			if (!name || isVirtualOrDisplayAdapter(name)) continue;
			const vendor = classifyVendor(name, c?.AdapterCompatibility);
			const regVram = regByName.get(name.toLowerCase()) || 0;
			const rawRam = Number(c?.AdapterRAM || 0);
			const cimVram = Number.isFinite(rawRam) && rawRam > 0 ? Math.round((rawRam / (1024 ** 3)) * 10) / 10 : 0;
			const vramGb = regVram > 0 ? regVram : cimVram;
			const accelerator = vendor === 'nvidia' ? 'cuda' : (vendor === 'amd' ? 'rocm/directml' : 'directml');
			gpus.push({
				name,
				vendor,
				accelerator,
				vramGb,
				driver: String(c?.DriverVersion || ''),
				source: 'windows-cim'
			});
		}
		return gpus;
	} catch {
		return [];
	}
}

async function detectLinuxGpus() {
	const rocmOut = await execFileOut('rocm-smi', ['--showproductname', '--showmeminfo', 'vram', '--json'], 2000);
	if (rocmOut) {
		try {
			const parsed = JSON.parse(rocmOut);
			const gpus = [];
			for (const val of Object.values(parsed || {})) {
				if (!val || typeof val !== 'object') continue;
				const name = String(val['Card series'] || val['Card model'] || val['Product Name'] || '').trim();
				const totalBytes = Number(val['VRAM Total Memory (B)'] || 0);
				if (name || totalBytes > 0) {
					gpus.push({
						name: name || 'AMD Radeon GPU',
						vendor: 'amd',
						accelerator: 'rocm',
						vramGb: totalBytes > 0 ? Math.round((totalBytes / (1024 ** 3)) * 10) / 10 : 0,
						driver: '',
						source: 'rocm-smi'
					});
				}
			}
			if (gpus.length > 0) return gpus;
		} catch { /* fall through */ }
	}
	const lspciOut = await execFileOut('lspci', [], 1500);
	if (!lspciOut) return [];
	const gpus = [];
	for (const line of lspciOut.split(/\r?\n/)) {
		if (!/(?:VGA compatible controller|3D controller|Display controller)/i.test(line)) continue;
		const desc = line.split(':').slice(2).join(':').trim();
		if (!desc) continue;
		const vendor = classifyVendor(desc);
		gpus.push({
			name: desc,
			vendor,
			accelerator: vendor === 'nvidia' ? 'cuda' : (vendor === 'amd' ? 'rocm' : 'cpu'),
			vramGb: 0,
			driver: '',
			source: 'lspci'
		});
	}
	return gpus;
}

function parseComfyDevices(comfyProbe) {
	const devs = comfyProbe?.stats?.devices;
	if (!Array.isArray(devs) || devs.length === 0) return [];
	return devs
		.filter((d) => d && d.type !== 'cpu')
		.map((d) => {
			const name = String(d.name || 'GPU').trim();
			const vramTotal = Number(d.vram_total || 0);
			const vendor = classifyVendor(name);
			return {
				name,
				vendor,
				accelerator: vendor === 'nvidia' ? 'cuda' : (vendor === 'amd' ? 'rocm' : String(d.type || 'gpu')),
				vramGb: vramTotal > 0 ? Math.round((vramTotal / (1024 ** 3)) * 10) / 10 : 0,
				driver: '',
				source: 'comfyui'
			};
		});
}

export function classifyHardwareTier({ isMobile = false, accelerator = 'cpu', vramGb = 0, totalRamGb = 0 } = {}) {
	if (isMobile) return 'mobile';
	if (accelerator === 'mps') {
		if (totalRamGb >= 24 || vramGb >= 16) return 'ultra';
		if (totalRamGb >= 16 || vramGb >= 11) return 'high';
		if (totalRamGb >= 8) return 'mid';
		return 'entry';
	}
	if (vramGb >= 15.5) return 'ultra';
	if (vramGb >= 11.5) return 'high';
	if (vramGb >= 7.5) return 'mid';
	if (vramGb >= 3.5) return 'entry';
	return 'cpu_only';
}

/**
 * 扫描当前运行环境的 CPU / 内存 / GPU / 显存与平台分级（60 秒内存缓存，支持 force 刷新）。
 */
export async function scanSystemHardware({
	comfyProbe = null,
	force = false,
	env = process.env,
	platform = process.platform,
	arch = process.arch
} = {}) {
	const cacheKey = `${platform}:${arch}:${comfyProbe?.ok ? comfyProbe.baseURL : 'none'}`;
	const nowTs = Date.now();
	if (!force && cachedHardware.value && cachedHardware.key === cacheKey && nowTs - cachedHardware.ts < 60_000) {
		return cachedHardware.value;
	}

	const plat = detectPlatform({ platform, arch, env });
	const cpuList = cpus() || [];
	let cpuModel = String(cpuList[0]?.model || `${arch} CPU`).trim();
	const cpuCores = cpuList.length || 1;
	const totalRamGb = Math.round((totalmem() / (1024 ** 3)) * 10) / 10;
	const freeRamGb = Math.round((freemem() / (1024 ** 3)) * 10) / 10;

	let gpus = parseComfyDevices(comfyProbe);

	if (!plat.isMobile && gpus.length === 0) {
		const nv = await detectNvidiaGpus();
		if (nv.length > 0) {
			gpus = nv;
		} else if (plat.id === 'win32') {
			gpus = await detectWindowsGpus();
		} else if (plat.id === 'darwin') {
			const brand = await execFileOut('sysctl', ['-n', 'machdep.cpu.brand_string'], 1500);
			if (brand) cpuModel = brand;
			if (plat.arch === 'arm64') {
				gpus = [{
					name: `${cpuModel} Integrated GPU`,
					vendor: 'apple',
					accelerator: 'mps',
					vramGb: Math.round(totalRamGb * 0.7 * 10) / 10,
					driver: 'Metal / MPS',
					source: 'apple-silicon'
				}];
			}
		} else if (plat.id === 'linux') {
			gpus = await detectLinuxGpus();
		}
	}

	// 按独立显卡 & 显存大小挑选主卡
	const vendorRank = (v) => (v === 'nvidia' ? 4 : (v === 'amd' ? 3 : (v === 'apple' ? 3 : (v === 'intel' ? 2 : 1))));
	gpus.sort((a, b) => (b.vramGb - a.vramGb) || (vendorRank(b.vendor) - vendorRank(a.vendor)));

	const primaryGpu = gpus[0] || {
		name: plat.isMobile ? '移动端集成 NPU/GPU' : '未检测到独立 GPU（CPU 模式）',
		vendor: plat.isMobile ? 'mobile' : 'none',
		accelerator: plat.isMobile ? 'mobile' : 'cpu',
		vramGb: 0,
		driver: '',
		source: 'fallback'
	};

	const tier = classifyHardwareTier({
		isMobile: plat.isMobile,
		accelerator: primaryGpu.accelerator,
		vramGb: primaryGpu.vramGb,
		totalRamGb
	});

	const out = {
		platform: plat,
		cpuModel,
		cpuCores,
		totalRamGb,
		freeRamGb,
		gpus,
		primaryGpu,
		vramGb: primaryGpu.vramGb,
		accelerator: primaryGpu.accelerator,
		tier,
		scannedAt: nowTs
	};
	cachedHardware = { ts: nowTs, key: cacheKey, value: out };
	return out;
}

/**
 * 基于扫描到的硬件档位、显存与加速器后端，给出最实用的本地生图 + 语音模型推荐与一键配置补丁。
 */
export function recommendMultimodalModels(hardware = {}) {
	const tier = hardware.tier || 'cpu_only';
	const vramGb = Number(hardware.vramGb || 0);
	const accel = String(hardware.accelerator || 'cpu');
	const isAmd = hardware.primaryGpu?.vendor === 'amd' || /rocm/i.test(accel);

	let tierLabel = 'CPU / 核显模式';
	let vramCoopTip = '当前显存有限或未见独立显卡，本地重型大模型容易 OOM，推荐仅开轻量语音或连接桌面端/局域网远程多模态服务。';
	let image = [];
	let tts = [];
	let stt = [];

	if (tier === 'mobile') {
		tierLabel = 'Android (DSH-GO) 移动端';
		vramCoopTip = '手机端不建议直接拉起大型生图与语音模型；请在电脑端运行 ComfyUI / TTS，并在地址栏填入局域网 IP 远程调用。';
		image = [
			{
				id: 'remote-comfy',
				name: '连接局域网桌面 ComfyUI (8188)',
				fit: 'best',
				minVramGb: 0,
				estSpeed: '依赖服务端',
				reason: '手机零显存压力，直接复用家里电脑的高画质 Krea2 / SDXL 工作流',
				applyPatch: { comfy: { autoStart: false, enabled: true, unet: 'Wild_Krea-2-turbo_NSFW-w4a8_int8.safetensors' } }
			}
		];
		tts = [
			{
				id: 'remote-tts-06b',
				name: '局域网 / 云端兼容 Qwen3-TTS 0.6B',
				model: 'qwen3-tts-0.6b',
				fit: 'best',
				estVramGb: 0,
				reason: '零手机发热，毫秒级推流到 QQ 语音条或桌面播放',
				applyPatch: { voice: { enabled: true, ttsModel: 'qwen3-tts-0.6b' } }
			}
		];
		stt = [
			{
				id: 'remote-sensevoice',
				name: '局域网 / 云端 SenseVoiceSmall STT',
				model: 'SenseVoiceSmall',
				fit: 'best',
				estVramGb: 0,
				reason: '极轻中文语音转写，手机收 QQ 语音直接转文本理解',
				applyPatch: { voice: { enabled: true, sttModel: 'SenseVoiceSmall' } }
			}
		];
	} else if (tier === 'ultra') {
		tierLabel = `旗舰独显/大统一内存 (${vramGb}GB)`;
		vramCoopTip = '16GB+ 显存足够同时运行高精度图像生成与语音合成；若同时开大模型向量服务，建议仍保持 8188/9881 显存互让。';
		image = [
			{
				id: 'flux-krea2-int8',
				name: 'Wild_Krea-2-turbo (W4A8 INT8)',
				fit: 'best',
				minVramGb: 10,
				estSpeed: '3-8 秒/张',
				reason: '8 步极速出图 + 兼顾二次元/水彩立绘质感，适配本插件内置工作流',
				applyPatch: { comfy: { enabled: true, unet: 'Wild_Krea-2-turbo_NSFW-w4a8_int8.safetensors' } }
			},
			{
				id: 'flux1-dev-fp8',
				name: 'FLUX.1-dev FP8 / Q8 精绘',
				fit: 'compatible',
				minVramGb: 14,
				estSpeed: '10-20 秒/张',
				reason: '复杂光影与高分辨率细节表现最强，16GB+ 显存可稳跑',
				applyPatch: { comfy: { enabled: true, unet: 'flux1-dev-fp8.safetensors' } }
			},
			{
				id: 'noobai-xl-chibi',
				name: 'NoobAI-XL / Animagine-XL 4.0 (SDXL)',
				fit: 'compatible',
				minVramGb: 8,
				estSpeed: '2-5 秒/张',
				reason: 'Q 版 Chibi、日系表情包与 LoRA 生态最丰富',
				applyPatch: { comfy: { enabled: true, unet: 'NoobAI-XL-v1.1.safetensors' } }
			}
		];
		tts = [
			{
				id: 'qwen3-tts-17b',
				name: 'Qwen3-TTS 1.7B (高表现力版)',
				model: 'qwen3-tts-1.7b',
				fit: 'best',
				estVramGb: 3.5,
				reason: '情感抑扬与声线细节更细腻，16GB+ 显存下非常从容',
				applyPatch: { voice: { enabled: true, ttsModel: 'qwen3-tts-1.7b' } }
			},
			{
				id: 'qwen3-tts-06b',
				name: 'Qwen3-TTS 0.6B (极速低占用)',
				model: 'qwen3-tts-0.6b',
				fit: 'compatible',
				estVramGb: 1.6,
				reason: '首包响应更快，与生图切换耗时几乎为零',
				applyPatch: { voice: { enabled: true, ttsModel: 'qwen3-tts-0.6b' } }
			}
		];
		stt = [
			{
				id: 'sensevoice-small',
				name: 'SenseVoiceSmall (中英日高敏情感识别)',
				model: 'SenseVoiceSmall',
				fit: 'best',
				estVramGb: 0.9,
				reason: '中文网络口语、群聊连珠炮识别率高且不到 1GB 显存',
				applyPatch: { voice: { enabled: true, sttModel: 'SenseVoiceSmall' } }
			},
			{
				id: 'whisper-large-v3-turbo',
				name: 'Whisper-large-v3-turbo',
				model: 'whisper-large-v3-turbo',
				fit: 'compatible',
				estVramGb: 2.2,
				reason: '多语种及背景嘈杂长语音更稳，显存充裕可选',
				applyPatch: { voice: { enabled: true, sttModel: 'whisper-large-v3-turbo' } }
			}
		];
	} else if (tier === 'high') {
		tierLabel = `主流大显存 12-15GB (${vramGb}GB${isAmd ? ' · AMD ROCm' : ''})`;
		vramCoopTip = isAmd
			? '实测 12GB 级别（如 RX 7700 XT）生图前务必先卸载 9881 TTS 显存，否则容易触发共享内存交换大幅降速！本插件已内置自动显存互让。'
			: '12GB 级别跑 INT8 Krea2 与 SDXL 最甜区，请保持自动卸载 TTS 显存开关开启以防止爆显存。';
		image = [
			{
				id: 'flux-krea2-int8',
				name: 'Wild_Krea-2-turbo (W4A8 INT8) [最匹配]',
				fit: 'best',
				minVramGb: 10,
				estSpeed: '5-12 秒/张',
				reason: '专为 12GB 显存打磨的 INT8 量化 8 步立绘底模，画质与速度最佳平衡',
				applyPatch: { comfy: { enabled: true, unet: 'Wild_Krea-2-turbo_NSFW-w4a8_int8.safetensors' } }
			},
			{
				id: 'sdxl-animagine4',
				name: 'Animagine-XL 4.0 / NoobAI-XL (SDXL FP16)',
				fit: 'compatible',
				minVramGb: 7,
				estSpeed: '3-7 秒/张',
				reason: '显存余量更大，二次元立绘与 Q 版表情包出图极稳',
				applyPatch: { comfy: { enabled: true, unet: 'animagine-xl-4.0.safetensors' } }
			}
		];
		tts = [
			{
				id: 'qwen3-tts-06b',
				name: 'Qwen3-TTS 0.6B (甜点首推)',
				model: 'qwen3-tts-0.6b',
				fit: 'best',
				estVramGb: 1.6,
				reason: '约 1.6GB 显存占用，兼顾自然拟真与 12GB 卡快速释放切换',
				applyPatch: { voice: { enabled: true, ttsModel: 'qwen3-tts-0.6b' } }
			},
			{
				id: 'fish-speech-15',
				name: 'Fish-Speech / CosyVoice2-0.5B',
				model: 'cosyvoice2-0.5b',
				fit: 'compatible',
				estVramGb: 2.0,
				reason: '零样本克隆短语质感好，可作备选兼容后端',
				applyPatch: { voice: { enabled: true, ttsModel: 'cosyvoice2-0.5b' } }
			}
		];
		stt = [
			{
				id: 'sensevoice-small',
				name: 'SenseVoiceSmall',
				model: 'SenseVoiceSmall',
				fit: 'best',
				estVramGb: 0.9,
				reason: '默认 9882 端口首选，<1GB 显存即可秒转写 QQ 语音',
				applyPatch: { voice: { enabled: true, sttModel: 'SenseVoiceSmall' } }
			},
			{
				id: 'faster-whisper-medium',
				name: 'Faster-Whisper Medium INT8',
				model: 'faster-whisper-medium',
				fit: 'compatible',
				estVramGb: 1.8,
				reason: '中英文混合与方言识别均衡备选',
				applyPatch: { voice: { enabled: true, sttModel: 'faster-whisper-medium' } }
			}
		];
	} else if (tier === 'mid') {
		tierLabel = `甜品级 8-11GB 显存 (${vramGb}GB)`;
		vramCoopTip = '8GB 显存建议以 SDXL / Animagine-XL 为主力（Flux/Krea2 INT8 需卸光 TTS 与其它 GPU 占用方能勉强跑），音频服务优先选用轻量 0.6B/Small。';
		image = [
			{
				id: 'sdxl-animagine4',
				name: 'Animagine-XL 4.0 / NoobAI-XL (SDXL FP16)',
				fit: 'best',
				minVramGb: 7,
				estSpeed: '5-10 秒/张',
				reason: '8GB 显存最稳定主力方案，出图不易 OOM',
				applyPatch: { comfy: { enabled: true, unet: 'animagine-xl-4.0.safetensors' } }
			},
			{
				id: 'flux-krea2-int8-lowvram',
				name: 'Wild_Krea-2-turbo (W4A8 INT8 · LowVRAM)',
				fit: 'compatible',
				minVramGb: 8,
				estSpeed: '15-30 秒/张',
				reason: '8GB 下可借助 CPU offload 勉强运行（需先卸载 TTS 且关闭高占用程序）',
				applyPatch: { comfy: { enabled: true, unet: 'Wild_Krea-2-turbo_NSFW-w4a8_int8.safetensors' } }
			}
		];
		tts = [
			{
				id: 'qwen3-tts-06b',
				name: 'Qwen3-TTS 0.6B',
				model: 'qwen3-tts-0.6b',
				fit: 'best',
				estVramGb: 1.6,
				reason: '轻量不爆 8GB 显存，出图前可秒卸',
				applyPatch: { voice: { enabled: true, ttsModel: 'qwen3-tts-0.6b' } }
			},
			{
				id: 'kokoro-82m',
				name: 'Kokoro-82M (超轻可跑 CPU)',
				model: 'kokoro-82m',
				fit: 'compatible',
				estVramGb: 0.4,
				reason: '完全不与 ComfyUI 争显存，极速超低配方案',
				applyPatch: { voice: { enabled: true, ttsModel: 'kokoro-82m' } }
			}
		];
		stt = [
			{
				id: 'sensevoice-small',
				name: 'SenseVoiceSmall',
				model: 'SenseVoiceSmall',
				fit: 'best',
				estVramGb: 0.9,
				reason: '8GB 显卡最省显存的中文高精度转写模型',
				applyPatch: { voice: { enabled: true, sttModel: 'SenseVoiceSmall' } }
			},
			{
				id: 'faster-whisper-small',
				name: 'Faster-Whisper Small',
				model: 'faster-whisper-small',
				fit: 'compatible',
				estVramGb: 0.6,
				reason: '半 GB 级极省内存转写备选',
				applyPatch: { voice: { enabled: true, sttModel: 'faster-whisper-small' } }
			}
		];
	} else if (tier === 'entry') {
		tierLabel = `入门独显 4-7GB (${vramGb}GB)`;
		vramCoopTip = '4-6GB 显存不建议在本地硬拉 Flux/Krea2 大底模；推荐 SD 1.5 / 轻量化 SDXL，语音用超轻 CPU 模型，或改为指向远程 ComfyUI 网关。';
		image = [
			{
				id: 'sd15-fp16',
				name: 'SD 1.5 轻量 Anime/插画底模 (FP16)',
				fit: 'best',
				minVramGb: 4,
				estSpeed: '4-10 秒/张',
				reason: '4-6GB 显存友好，显存占用仅 ~3.5GB',
				applyPatch: { comfy: { enabled: true, unet: 'v1-5-pruned-emaonly-fp16.safetensors' } }
			},
			{
				id: 'sdxl-lowvram',
				name: 'Animagine-XL 4.0 (SDXL · 需6GB/LowVRAM)',
				fit: 'compatible',
				minVramGb: 6,
				estSpeed: '18-35 秒/张',
				reason: '仅 6GB 及以上独显加 --lowvram 后可用',
				applyPatch: { comfy: { enabled: true, unet: 'animagine-xl-4.0.safetensors' } }
			}
		];
		tts = [
			{
				id: 'kokoro-82m',
				name: 'Kokoro-82M (极轻首选)',
				model: 'kokoro-82m',
				fit: 'best',
				estVramGb: 0.4,
				reason: '极低占用，可纯 CPU 或 0.4GB 显存运行',
				applyPatch: { voice: { enabled: true, ttsModel: 'kokoro-82m' } }
			},
			{
				id: 'qwen3-tts-06b',
				name: 'Qwen3-TTS 0.6B (6GB+推荐)',
				model: 'qwen3-tts-06b',
				fit: 'compatible',
				estVramGb: 1.6,
				reason: '若使用 6GB 显卡可流畅运行中文自然音色',
				applyPatch: { voice: { enabled: true, ttsModel: 'qwen3-tts-0.6b' } }
			}
		];
		stt = [
			{
				id: 'faster-whisper-small',
				name: 'Faster-Whisper Small / Base',
				model: 'faster-whisper-small',
				fit: 'best',
				estVramGb: 0.6,
				reason: 'CPU / 入门显卡都能秒级转写语音条',
				applyPatch: { voice: { enabled: true, sttModel: 'faster-whisper-small' } }
			},
			{
				id: 'sensevoice-small',
				name: 'SenseVoiceSmall (推荐纯 CPU/ONNX)',
				model: 'SenseVoiceSmall',
				fit: 'compatible',
				estVramGb: 0.9,
				reason: '支持 CPU ONNX 推理，几乎不占显存',
				applyPatch: { voice: { enabled: true, sttModel: 'SenseVoiceSmall' } }
			}
		];
	} else {
		// cpu_only
		tierLabel = '纯 CPU / 共享核显模式';
		image = [
			{
				id: 'remote-comfy-recommended',
				name: '远程 / 局域网 ComfyUI 服务（推荐）',
				fit: 'best',
				minVramGb: 0,
				estSpeed: '依赖远端算力',
				reason: '未检测到充足独立显存，建议禁用 autoStart 并填入局域网或云端 ComfyUI 地址',
				applyPatch: { comfy: { enabled: true, autoStart: false } }
			}
		];
		tts = [
			{
				id: 'kokoro-82m-cpu',
				name: 'Kokoro-82M / Edge/云端兼容 TTS',
				model: 'kokoro-82m',
				fit: 'best',
				estVramGb: 0,
				reason: '无独显下唯一可本地流畅跑的轻量语音合成或改填云端 OpenAI 兼容网关',
				applyPatch: { voice: { enabled: true, ttsModel: 'kokoro-82m' } }
			}
		];
		stt = [
			{
				id: 'faster-whisper-tiny-cpu',
				name: 'Faster-Whisper Tiny / SenseVoice ONNX (CPU)',
				model: 'faster-whisper-tiny',
				fit: 'best',
				estVramGb: 0,
				reason: '纯 CPU 下即可 1-2 秒内完成 QQ 短语音识别',
				applyPatch: { voice: { enabled: true, sttModel: 'faster-whisper-tiny' } }
			}
		];
	}

	return {
		tier,
		tierLabel,
		vramCoopTip,
		image,
		voice: { tts, stt }
	};
}

function pickRecommendedItem(list, selectedId = '') {
	const items = Array.isArray(list) ? list : [];
	if (items.length === 0) return null;
	if (selectedId) {
		const hit = items.find((it) => it && it.id === selectedId);
		if (hit) return hit;
	}
	return items.find((it) => it?.fit === 'best') || items[0];
}

function buildBackendInstallGuide({ osId = 'win32', gpuVendor = 'none', accelerator = 'cpu', vramGb = 0, tier = 'cpu_only' } = {}) {
	if (tier === 'mobile' || osId === 'android') {
		return [
			'- 运行环境判断：当前为 Android (DSH-GO) 移动端，严禁在手机本机强行安装 Python / PyTorch / ComfyUI / 本地语音大模型。',
			'- 正确部署策略：请协助我在同一局域网下的桌面电脑端安装并启动服务，默认仅监听 `127.0.0.1`（端口 8188 / 9881 / 9882），手机不能直连电脑回环地址。确认需要跨端后再将受鉴权的 HTTPS 反代地址填入手机端 `dsh-fish-core` 配置。'
		].join('\n');
	}
	if (gpuVendor === 'nvidia' || accelerator === 'cuda') {
		return [
			'- PyTorch CUDA 后端：优先使用南京大学镜像源安装 CUDA 12.x 轮子：',
			'  `pip install torch torchvision torchaudio --index-url https://mirror.nju.edu.cn/pytorch/whl/cu124 -i https://pypi.tuna.tsinghua.edu.cn/simple`',
			'- 安装后验证 CUDA：`python -c "import torch; print(torch.cuda.is_available(), torch.cuda.get_device_name(0))"`。',
			vramGb > 0 && vramGb < 11.5
				? '- 显存参数建议：8GB–11GB 显存启动 ComfyUI 建议附带 `--lowvram`（或 `--normalvram` 观察剩余显存），生图与语音按需互让显存。'
				: '- 显存参数建议：12GB+ 显存可常规启动，仍建议保持 8188 生图前自动释放 9881 TTS 显存。'
		].join('\n');
	}
	if (gpuVendor === 'amd' || /rocm/i.test(accelerator)) {
		const lines = osId === 'win32'
			? [
				'- AMD Windows 后端适配：先探测本机是否已安装 AMD ROCm SDK / PyTorch-ROCm 轮子；若无官方 Windows ROCm 环境，优先改用 **ComfyUI-Zluda** 或 `torch-directml` 兼容加速，避免误装仅限 Linux 的 ROCm 轮子导致启动报错。',
				'- TTS / STT 兼容：若推理后端在 Windows 下缺乏 ROCm 轮子，音频模型可优先走 `onnxruntime-directml` 或 CPU INT8（速度同样在 1 秒内）。'
			]
			: [
				'- AMD Linux ROCm 后端：优先使用国内镜像安装 ROCm 版 PyTorch 轮子（如 `rocm6.1` / `rocm6.2` 对应本机驱动），并通过 `rocm-smi` 与 `torch.cuda.is_available()` 校验。'
			];
		if (vramGb > 0 && vramGb <= 15.5) {
			lines.push('- 关键显存互让：当前 AMD 显存 <= 15GB，启动生图前必须先卸载或释放 9881 TTS 显存，否则容易触发共享系统内存交换导致速度骤降。');
		}
		return lines.join('\n');
	}
	if (gpuVendor === 'apple' || accelerator === 'mps') {
		return [
			'- Apple Silicon Metal / MPS 后端：使用清华 PyPI 源安装标准 ARM64 `torch torchvision torchaudio`（内置 MPS 支持），并配置环境变量 `export PYTORCH_ENABLE_MPS_FALLBACK=1` 以兼容算子回退。',
			'- 统一内存调度：开启 `--fp16` / `--force-fp16` 减少统一内存峰值占用。'
		].join('\n');
	}
	return [
		'- CPU / 核显模式：优先通过国内镜像安装 CPU 版 PyTorch 与 ONNX Runtime：',
		'  `pip install torch torchvision torchaudio --index-url https://mirror.nju.edu.cn/pytorch/whl/cpu -i https://pypi.tuna.tsinghua.edu.cn/simple`',
		'- 性能提示：纯 CPU / 核显本地跑大型生图底模会极慢或 OOM，建议语音优先选超轻量 CPU 模型（Kokoro-82M / Faster-Whisper Tiny），生图建议配置局域网电脑或云端 ComfyUI 地址。'
	].join('\n');
}

/**
 * 基于系统探测硬件、推荐模型与当前配置，生成两套可直接复制发送给 DSH 帮安装（优先国内源）的提示词。
 */
export function buildInstallPrompts(hardware = {}, recommendations = null, {
	config = null,
	dataDir = '',
	selectedImageId = '',
	selectedTtsId = '',
	selectedSttId = ''
} = {}) {
	const rec = recommendations || recommendMultimodalModels(hardware);
	const imageList = rec.image || [];
	const ttsList = rec.voice?.tts || [];
	const sttList = rec.voice?.stt || [];

	const targetImage = pickRecommendedItem(imageList, selectedImageId);
	const targetTts = pickRecommendedItem(ttsList, selectedTtsId);
	const targetStt = pickRecommendedItem(sttList, selectedSttId);

	const plat = hardware.platform || {};
	const osId = String(plat.id || (process.platform === 'win32' ? 'win32' : process.platform));
	const osLabel = String(plat.label || `${osId} (${plat.arch || process.arch})`);
	const cpuInfo = `${hardware.cpuModel || '未知 CPU'}（${hardware.cpuCores || '?'} 核）`;
	const ramInfo = `总内存 ${hardware.totalRamGb || '?'} GB（当前可用 ${hardware.freeRamGb || '?'} GB）`;
	const gpuName = hardware.primaryGpu?.name || '未检测到独立 GPU（CPU 模式）';
	const gpuVendor = hardware.primaryGpu?.vendor || 'none';
	const gpuDriver = hardware.primaryGpu?.driver ? ` · 驱动/后端 ${hardware.primaryGpu.driver}` : '';
	const vramGb = Number(hardware.vramGb || 0);
	const vramText = vramGb > 0 ? `${vramGb} GB` : '无独立显存 / 共享内存';
	const accelerator = String(hardware.accelerator || 'cpu');
	const tier = rec.tier || hardware.tier || 'cpu_only';
	const tierLabel = rec.tierLabel || tier;
	const vramCoopTip = rec.vramCoopTip || '按需释放闲置模型显存，防止多服务同时驻留触发 OOM。';

	const comfyCfg = config?.media?.comfy || {};
	const voiceCfg = config?.media?.voice || {};
	const comfyUrl = comfyCfg.baseURL || 'http://127.0.0.1:8188';
	const ttsUrl = voiceCfg.ttsBaseURL || 'http://127.0.0.1:9881';
	const sttUrl = voiceCfg.sttBaseURL || 'http://127.0.0.1:9882';
	const configPath = dataDir ? `${String(dataDir).replace(/\\/g, '/')}/config.json` : '~/.dsh/fish-core/config.json';
	const proxyMode = config?.network?.proxyMode || 'system';

	const hwLines = [
		`- 操作系统与架构：${osLabel}`,
		`- 处理器：${cpuInfo}`,
		`- 系统内存：${ramInfo}`,
		`- 主显卡：${gpuName}${gpuDriver}`,
		`- 可用显存 / 加速后端：${vramText} / ${accelerator}`,
		`- 硬件算力分级：${tierLabel} (tier=${tier})`,
		`- 显存协同提醒：${vramCoopTip}`,
		`- dsh-fish-core 配置文件：${configPath}（网络代理模式：${proxyMode}）`
	];

	const domesticMirrorRules = [
		'1. **Python / PyPI 源（强制优先国内）**：所有 `pip` 安装统一使用清华源 `-i https://pypi.tuna.tsinghua.edu.cn/simple`（若超时则自动备用阿里云 `https://mirrors.aliyun.com/pypi/simple/`）。',
		'2. **大模型权重下载（强制优先国内）**：第一优先使用 **ModelScope 魔搭社区**（`pip install -U modelscope` 后用 `modelscope download`）；若魔搭暂无该权重，第二优先使用 **HF-Mirror 镜像**（设置环境变量 `HF_ENDPOINT=https://hf-mirror.com` 后通过 `huggingface-cli download` 或 `curl/aria2c` 从 `https://hf-mirror.com/...` 下载）；避免无镜像直连 HuggingFace 导致卡死。',
		'3. **GitHub 仓库与节点克隆加速**：若直连 GitHub 缓慢或超时，优先通过国内 GitHub 镜像加速（如 `https://ghfast.top/https://github.com/...` 或 `https://gh-proxy.com/https://github.com/...`）或 Gitee 同步镜像克隆，并保留 `.git` 干净路径。'
	];

	const backendGuide = buildBackendInstallGuide({ osId, gpuVendor, accelerator, vramGb, tier });

	const altImageLines = imageList
		.filter((it) => it && it.id !== targetImage?.id)
		.map((it) => `  - 备选：${it.name}（文件 \`${it.applyPatch?.comfy?.unet || 'N/A'}\` | ${it.reason}）`);

	const imageRemoteOnly = tier === 'mobile' || tier === 'cpu_only';
	const targetUnet = targetImage?.applyPatch?.comfy?.unet || '';
	const imageLowVramNote = tier === 'mid' || tier === 'entry'
		? '当前显存档位建议在启动 ComfyUI 时加上 `--lowvram` 参数。'
		: '建议确认生图接口支持与插件显存协同（生图前插件会自动调用 9881 语音卸载接口释放显存）。';

	const imagePrompt = [
		'请作为我的本地 AI 环境部署助手，根据下面已自动扫描填入的本机硬件与推荐模型参数，帮我自动安装、配置并验证适配 `dsh-fish-core` 插件的本地生图环境（ComfyUI + 推荐生图底模）。所有下载与依赖安装**严格优先使用国内镜像源**。',
		'',
		'### 一、本机硬件探测信息（已自动填入）',
		...hwLines,
		`- 目标 ComfyUI 接口地址：${comfyUrl}`,
		...(comfyCfg.comfyDir ? [`- 已有 ComfyUI 目录配置：${comfyCfg.comfyDir}`] : []),
		...(comfyCfg.pythonExe ? [`- 已有 Python 路径配置：${comfyCfg.pythonExe}`] : []),
		...(comfyCfg.unet ? [`- 当前已填底模文件名：${comfyCfg.unet}`] : []),
		'',
		'### 二、硬件匹配的推荐生图目标方案',
		`- 首选方案：**${targetImage?.name || 'Wild_Krea-2-turbo (W4A8 INT8)'}**`,
		...(targetUnet ? [`- 目标底模文件名（unet）：\`${targetUnet}\``] : []),
		...(targetImage?.minVramGb > 0 ? [`- 建议显存门槛：≥ ${targetImage.minVramGb} GB${targetImage?.estSpeed ? `（预估速度：${targetImage.estSpeed}）` : ''}`] : []),
		`- 推荐依据：${targetImage?.reason || '兼顾画质与响应速度'}`,
		...(altImageLines.length > 0 ? altImageLines : []),
		'',
		'### 三、下载与国内镜像源规范',
		...domesticMirrorRules,
		backendGuide,
		'',
		'### 四、请你按顺序自动完成安装与联调验收',
		'1. **环境复用检查**：先检查本机是否已存在 Python 3.10–3.12、Git、以及现成 ComfyUI 目录或已下载的 `.safetensors` 权重，已有内容直接复用，绝不重复下载大文件。',
		imageRemoteOnly
			? `2. **远端/局域网部署指引**：检测到本机为 \`${tier}\`（不适合本机硬跑大型生图模型）。请先询问或协助我在同局域网的高显存电脑上通过国内源部署 ComfyUI（启动加 \`--listen 127.0.0.1 --port 8188\`）并下载 \`${targetUnet || '推荐底模'}\`，然后帮我把 \`${configPath}\` 的 \`media.comfy.autoStart\` 设为 \`false\`，跨端时将 \`media.comfy.baseURL\` 改为经确认的、带鉴权的 HTTPS 反代地址。`
			: `2. **独立 venv 与 ComfyUI 安装**：创建/激活独立 Python 虚拟环境，从国内加速镜像拉取 ComfyUI（若未安装），使用清华 PyPI 源和上文对应的国内 PyTorch 轮子源装齐依赖（${imageLowVramNote}）。`,
		imageRemoteOnly
			? '3. **模型清单确认**：核对远端 ComfyUI `models/unet` / `models/checkpoints` 与 `models/clip` / `models/vae` 齐备。'
			: `3. **国内源拉取推荐底模**：优先从 **ModelScope 魔搭社区**，其次从 **HF-Mirror (\`https://hf-mirror.com\`)** 下载 \`${targetUnet || targetImage?.name || '推荐底模'}\` 及配套编码器/VAE 放到 ComfyUI 的 \`models/unet\`（或 \`models/checkpoints\`）目录；若国内源检索到同名量化版/安全权重，请确认文件名与 \`${targetUnet || 'unet'}\` 对齐并核对文件大小完整。`,
		`4. **启动与接口探活**：启动服务后用 HTTP 访问 \`${comfyUrl}/system_stats\` 与 \`${comfyUrl}/object_info\` 验证服务在线、显卡识别正确、且模型列表中已能看到目标底模。`,
		`5. **回填插件配置**：确认无误后，把探测到的 \`comfyDir\`、\`pythonExe\`、\`baseURL: "${comfyUrl}"\` 与 \`unet\` 写入或建议我保存到 \`${configPath}\` 的 \`media.comfy\` 节点（并保持 \`dsh-fish-core\` 生图页「8188 在线」绿灯）。`
	].join('\n');

	const altTtsLines = ttsList
		.filter((it) => it && it.id !== targetTts?.id)
		.map((it) => `  - TTS 备选：${it.name}（\`${it.model}\` | ${it.reason}）`);
	const altSttLines = sttList
		.filter((it) => it && it.id !== targetStt?.id)
		.map((it) => `  - STT 备选：${it.name}（\`${it.model}\` | ${it.reason}）`);

	const voicePrompt = [
		'请作为我的本地 AI 语音服务部署助手，根据下面已自动扫描填入的本机硬件与推荐模型参数，帮我自动安装、配置并验证适配 `dsh-fish-core` 插件的本地语音服务（**9881 TTS 语音合成 + 9882 STT 语音识别**）。所有安装与模型下载**严格优先使用国内镜像源**。',
		'',
		'### 一、本机硬件探测信息（已自动填入）',
		...hwLines,
		`- 目标 TTS 网关地址：${ttsUrl}（当前配置模型：\`${voiceCfg.ttsModel || targetTts?.model || 'qwen3-tts-0.6b'}\`）`,
		`- 目标 STT 网关地址：${sttUrl}（当前配置模型：\`${voiceCfg.sttModel || targetStt?.model || 'SenseVoiceSmall'}\`）`,
		'',
		'### 二、硬件匹配的推荐语音模型方案',
		`- **推荐语音合成 (TTS)**：**${targetTts?.name || 'Qwen3-TTS 0.6B'}**（模型标识：\`${targetTts?.model || 'qwen3-tts-0.6b'}\` | 预计显存：${targetTts?.estVramGb > 0 ? `约 ${targetTts.estVramGb} GB` : 'CPU / 远端零显存'}）`,
		`  - 推荐理由：${targetTts?.reason || '自然中文口语合成与快速显存释放'}`,
		...(altTtsLines.length > 0 ? altTtsLines : []),
		`- **推荐语音识别 (STT)**：**${targetStt?.name || 'SenseVoiceSmall'}**（模型标识：\`${targetStt?.model || 'SenseVoiceSmall'}\` | 预计显存：${targetStt?.estVramGb > 0 ? `约 ${targetStt.estVramGb} GB` : 'CPU / 远端零显存'}）`,
		`  - 推荐理由：${targetStt?.reason || '高精度中文/口语转写，快速理解 QQ 语音条'}`,
		...(altSttLines.length > 0 ? altSttLines : []),
		'',
		'### 三、下载与国内镜像源规范',
		...domesticMirrorRules,
		'- 说明：阿里系 `Qwen3-TTS` 与 `SenseVoiceSmall` / `FunASR` 在 **ModelScope 魔搭社区** 拥有官方满速仓库，请优先用魔搭源拉取（`MODELSCOPE_CACHE` / `modelscope download`）；`Kokoro-82M` 与 `Faster-Whisper` 若魔搭无对应权重则走 `HF_ENDPOINT=https://hf-mirror.com`。',
		backendGuide,
		'',
		'### 四、请你按顺序自动完成安装与联调验收',
		'1. **环境检查与端口确认**：检查本机 `9881`（TTS）与 `9882`（STT）端口是否已有现成兼容服务运行，并探测可用 Python 3.10–3.12 环境与已有语音模型缓存目录（避免重复下载）。',
		tier === 'mobile'
			? `2. **移动端局域网网关部署**：检测到当前为 Android (DSH-GO)，请协助在同局域网电脑端安装并启动兼容 OpenAI 语音接口的 9881 (TTS) 与 9882 (STT) 服务（默认仅监听 \`127.0.0.1\`，禁止用 0.0.0.0 暴露所有网卡），跨端时把带鉴权的 HTTPS 反代地址填回手机端配置。`
			: `2. **安装 TTS (${targetTts?.model || 'qwen3-tts-0.6b'}) 与 STT (${targetStt?.model || 'SenseVoiceSmall'}) 网关**：使用清华 PyPI 源及国内推理后端源安装所需依赖，暴露兼容 \`dsh-fish-core\` 的 HTTP 接口：TTS (\`${ttsUrl}/v1/audio/speech\` + 显存卸载接口 \`/unload\` 或 \`/free_vram\`) 与 STT (\`${sttUrl}/v1/audio/transcriptions\`)。`,
		'3. **显存协同与空闲保护**：若本地与 ComfyUI (8188) 共用显卡，请为 9881 TTS 配置按需加载或空闲/收到卸载请求时立刻释放显存（`torch.cuda.empty_cache()` / `gc.collect()`），确保生图不抢显存。',
		`4. **端到端实测**：分别向 \`${ttsUrl}\`（请求一句简短中文生成音频）与 \`${sttUrl}\`（上传该音频识别出文字）发起真实调用验证，确认均返回 HTTP 200 且中文识别准确。`,
		`5. **回填插件配置**：更新或建议我确认 \`${configPath}\` 的 \`media.voice\` 配置（\`enabled: true\`, \`ttsBaseURL: "${ttsUrl}"\`, \`sttBaseURL: "${sttUrl}"\`, \`ttsModel: "${targetTts?.model || 'qwen3-tts-0.6b'}"\`, \`sttModel: "${targetStt?.model || 'SenseVoiceSmall'}"\`），确保插件语音页两个服务状态灯均为就绪。`
	].join('\n');

	return {
		image: {
			title: '生图环境与推荐底模 · DSH 一键安装提示词',
			modelId: targetImage?.id || '',
			modelName: targetImage?.name || '',
			unet: targetUnet,
			prompt: imagePrompt
		},
		voice: {
			title: '语音 TTS (9881) + STT (9882) · DSH 一键安装提示词',
			ttsModelId: targetTts?.id || '',
			ttsModelName: targetTts?.name || '',
			ttsModel: targetTts?.model || '',
			sttModelId: targetStt?.id || '',
			sttModelName: targetStt?.name || '',
			sttModel: targetStt?.model || '',
			prompt: voicePrompt
		}
	};
}
