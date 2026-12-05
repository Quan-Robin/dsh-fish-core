import test from 'node:test';
import assert from 'node:assert/strict';
import {
	buildInstallPrompts,
	classifyHardwareTier,
	recommendMultimodalModels,
	scanSystemHardware
} from '../lib/host/hardware.js';

test('recommendMultimodalModels provides tailored image & voice presets across all 6 hardware tiers', () => {
	const sampleCases = [
		{ tier: 'ultra', vramGb: 24, primaryGpu: { vendor: 'nvidia', name: 'RTX 4090' }, accelerator: 'cuda' },
		{ tier: 'high', vramGb: 12, primaryGpu: { vendor: 'amd', name: 'AMD Radeon RX 7700 XT' }, accelerator: 'rocm' },
		{ tier: 'mid', vramGb: 8, primaryGpu: { vendor: 'nvidia', name: 'RTX 4060' }, accelerator: 'cuda' },
		{ tier: 'entry', vramGb: 6, primaryGpu: { vendor: 'nvidia', name: 'GTX 1660' }, accelerator: 'cuda' },
		{ tier: 'cpu_only', vramGb: 0, primaryGpu: { vendor: 'none', name: 'CPU' }, accelerator: 'cpu' },
		{ tier: 'mobile', vramGb: 0, primaryGpu: { vendor: 'mobile', name: 'Mobile' }, accelerator: 'mobile' }
	];

	for (const hw of sampleCases) {
		const rec = recommendMultimodalModels(hw);
		assert.equal(rec.tier, hw.tier);
		assert.ok(rec.tierLabel);
		assert.ok(rec.vramCoopTip);
		assert.ok(Array.isArray(rec.image) && rec.image.length >= 1);
		assert.ok(Array.isArray(rec.voice?.tts) && rec.voice.tts.length >= 1);
		assert.ok(Array.isArray(rec.voice?.stt) && rec.voice.stt.length >= 1);
		assert.ok(rec.image[0].applyPatch?.comfy);
		assert.ok(rec.voice.tts[0].applyPatch?.voice?.ttsModel);
		assert.ok(rec.voice.stt[0].applyPatch?.voice?.sttModel);
	}

	// Verify 12GB AMD ROCm tip explicitly calls out TTS unload before image generation
	const rx7700Rec = recommendMultimodalModels(sampleCases[1]);
	assert.ok(rx7700Rec.vramCoopTip.includes('9881 TTS'));
});

test('scanSystemHardware uses live ComfyUI /system_stats device info cleanly and classifyHardwareTier handles Apple Silicon', async () => {
	assert.equal(classifyHardwareTier({ isMobile: true }), 'mobile');
	assert.equal(classifyHardwareTier({ accelerator: 'mps', totalRamGb: 32 }), 'ultra');
	assert.equal(classifyHardwareTier({ accelerator: 'cuda', vramGb: 12 }), 'high');
	assert.equal(classifyHardwareTier({ accelerator: 'cuda', vramGb: 8 }), 'mid');

	const scanned = await scanSystemHardware({
		force: true,
		comfyProbe: {
			ok: true,
			baseURL: 'http://127.0.0.1:8188',
			stats: {
				devices: [{ name: 'AMD Radeon RX 7700 XT [ROCm]', type: 'cuda', vram_total: 12 * 1024 ** 3 }]
			}
		}
	});
	assert.ok(scanned.cpuCores >= 1);
	assert.ok(scanned.totalRamGb > 0);
	assert.equal(scanned.primaryGpu.source, 'comfyui');
	assert.equal(scanned.vramGb, 12);
	assert.equal(scanned.tier, 'high');
});

test('buildInstallPrompts populates hardware fields, domestic mirrors first, and respects model selection across tiers', () => {
	const cases = [
		{
			hw: {
				platform: { id: 'win32', arch: 'x64', label: 'Windows x64', isMobile: false },
				cpuModel: 'AMD Ryzen 7 7800X3D',
				cpuCores: 16,
				totalRamGb: 32,
				freeRamGb: 20,
				primaryGpu: { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', accelerator: 'cuda', vramGb: 24, driver: '566.14' },
				vramGb: 24,
				accelerator: 'cuda',
				tier: 'ultra'
			},
			mustHaveImage: ['NVIDIA GeForce RTX 4090', '24 GB', '16 核', 'mirror.nju.edu.cn/pytorch/whl/cu124', 'ModelScope', 'hf-mirror.com', 'pypi.tuna.tsinghua.edu.cn'],
			mustHaveVoice: ['qwen3-tts-1.7b', 'SenseVoiceSmall', 'ModelScope', 'hf-mirror.com', 'pypi.tuna.tsinghua.edu.cn']
		},
		{
			hw: {
				platform: { id: 'win32', arch: 'x64', label: 'Windows x64', isMobile: false },
				cpuModel: 'AMD Ryzen 5 7500F',
				cpuCores: 12,
				totalRamGb: 32,
				freeRamGb: 18,
				primaryGpu: { name: 'AMD Radeon RX 7700 XT', vendor: 'amd', accelerator: 'rocm/directml', vramGb: 12 },
				vramGb: 12,
				accelerator: 'rocm/directml',
				tier: 'high'
			},
			mustHaveImage: ['RX 7700 XT', '12 GB', 'ComfyUI-Zluda', '9881 TTS', 'ModelScope', 'hf-mirror.com'],
			mustHaveVoice: ['RX 7700 XT', 'qwen3-tts-0.6b', 'SenseVoiceSmall', '9881', '9882']
		},
		{
			hw: {
				platform: { id: 'darwin', arch: 'arm64', label: 'macOS Apple Silicon (arm64)', isMobile: false },
				cpuModel: 'Apple M3 Max',
				cpuCores: 14,
				totalRamGb: 36,
				freeRamGb: 24,
				primaryGpu: { name: 'Apple M3 Max Integrated GPU', vendor: 'apple', accelerator: 'mps', vramGb: 25.2 },
				vramGb: 25.2,
				accelerator: 'mps',
				tier: 'ultra'
			},
			mustHaveImage: ['Apple M3 Max', 'PYTORCH_ENABLE_MPS_FALLBACK=1', 'hf-mirror.com'],
			mustHaveVoice: ['Apple M3 Max', 'PYTORCH_ENABLE_MPS_FALLBACK=1', 'ModelScope']
		},
		{
			hw: {
				platform: { id: 'android', arch: 'arm64', label: 'Android (DSH-GO)', isMobile: true },
				cpuModel: 'Snapdragon 8 Gen 3',
				cpuCores: 8,
				totalRamGb: 12,
				freeRamGb: 5,
				primaryGpu: { name: '移动端集成 NPU/GPU', vendor: 'mobile', accelerator: 'mobile', vramGb: 0 },
				vramGb: 0,
				accelerator: 'mobile',
				tier: 'mobile'
			},
			mustHaveImage: ['Android (DSH-GO)', '局域网', 'autoStart'],
			mustHaveVoice: ['Android (DSH-GO)', '局域网电脑', '0.0.0.0']
		}
	];

	for (const tc of cases) {
		const rec = recommendMultimodalModels(tc.hw);
		const prompts = buildInstallPrompts(tc.hw, rec, { dataDir: 'C:\\Users\\test\\.dsh\\fish-core' });
		assert.ok(prompts.image?.prompt && prompts.voice?.prompt);
		assert.notEqual(prompts.image.prompt, prompts.voice.prompt);
		for (const kw of tc.mustHaveImage) {
			assert.ok(prompts.image.prompt.includes(kw), `image prompt missing "${kw}" for ${tc.hw.platform.label}`);
		}
		for (const kw of tc.mustHaveVoice) {
			assert.ok(prompts.voice.prompt.includes(kw), `voice prompt missing "${kw}" for ${tc.hw.platform.label}`);
		}
	}

	// 验证选择特定推荐模型 ID 时，生成提示词中的目标模型字段同步切换
	const nvidiaHw = cases[0].hw;
	const recNv = recommendMultimodalModels(nvidiaHw);
	const customPrompts = buildInstallPrompts(nvidiaHw, recNv, {
		selectedImageId: 'noobai-xl-chibi',
		selectedTtsId: 'qwen3-tts-06b',
		selectedSttId: 'whisper-large-v3-turbo'
	});
	assert.equal(customPrompts.image.modelId, 'noobai-xl-chibi');
	assert.ok(customPrompts.image.prompt.includes('NoobAI-XL-v1.1.safetensors'));
	assert.equal(customPrompts.voice.ttsModel, 'qwen3-tts-0.6b');
	assert.equal(customPrompts.voice.sttModel, 'whisper-large-v3-turbo');
	assert.ok(customPrompts.voice.prompt.includes('whisper-large-v3-turbo'));
});
