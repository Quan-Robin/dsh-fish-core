<#
.SYNOPSIS
    本地 Vulkan CoopMat 向量嵌入服务管理脚本 (复用工作区 llama-server.exe，端口 18082)。
.DESCRIPTION
    为 dsh-fish-core 提供本地 OpenAI 兼容 /v1/embeddings 端点，避免与根目录 hy-mt3-translator
    的 18080 (MT3) 与 18081 (OCR) 端口冲突。适配 AMD RX 7700 XT (Vulkan WMMA)。
#>
param(
    [ValidateSet('qwen3', 'bge-m3')]
    [string]$Preset = 'qwen3',

    [string]$ModelPath = '',

    [int]$Port = 18082,

    [string]$BindHost = '127.0.0.1',

    [switch]$Check,

    [switch]$SmokeTest
)

$ErrorActionPreference = 'Stop'

$WorkspaceRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..\..')
$LlamaServer = Join-Path $WorkspaceRoot 'backend\bin\llama-server.exe'
$EmbedModelsDir = Join-Path $WorkspaceRoot 'models\embeddings'

$DefaultModels = @{
    'qwen3'  = Join-Path $EmbedModelsDir 'Qwen3-Embedding-0.6B-Q8_0.gguf'
    'bge-m3' = Join-Path $EmbedModelsDir 'bge-m3-Q8_0.gguf'
}

if ([string]::IsNullOrWhiteSpace($ModelPath)) {
    $ModelPath = $DefaultModels[$Preset]
}

function Test-PortListening([string]$TargetHost, [int]$TargetPort) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $ar = $client.BeginConnect($TargetHost, $TargetPort, $null, $null)
        $ok = $ar.AsyncWaitHandle.WaitOne(350)
        if (-not $ok) { return $false }
        $client.EndConnect($ar)
        return $true
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Invoke-SmokeTest([string]$TargetHost, [int]$TargetPort, [string]$ModelName) {
    $url = "http://$TargetHost`:$TargetPort/v1/embeddings"
    $payload = @{
        model = $ModelName
        input = @('小鱼本地向量连通性测试：周五一起去吃火锅')
    } | ConvertTo-Json -Depth 4
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $resp = Invoke-RestMethod -Uri $url -Method Post -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 10
    $sw.Stop()
    $dim = $resp.data[0].embedding.Count
    Write-Host "[OK] /v1/embeddings 探测成功: dim=$dim, latency=$($sw.ElapsedMilliseconds)ms, url=$url"
}

if ($Check) {
    $binExists = Test-Path $LlamaServer
    $modelExists = Test-Path $ModelPath
    $portBusy = Test-PortListening -TargetHost $BindHost -TargetPort $Port

    Write-Host "WorkspaceRoot : $WorkspaceRoot"
    Write-Host "LlamaServer   : $LlamaServer (exists=$binExists)"
    Write-Host "Preset        : $Preset"
    Write-Host "ModelPath     : $ModelPath (exists=$modelExists)"
    Write-Host "Endpoint      : http://$BindHost`:$Port/v1 (listening=$portBusy)"

    if (-not $binExists) {
        Write-Warning "未找到 llama-server.exe，请检查工作区 backend\bin\ 目录。"
        exit 1
    }
    if (-not $modelExists) {
        Write-Host ""
        Write-Host "[提示] 尚未在 $EmbedModelsDir 找到 $Preset 向量 GGUF 模型。"
        Write-Host "可任选其一放入 $EmbedModelsDir :"
        Write-Host "  1) Qwen3-Embedding-0.6B-Q8_0.gguf (约 640MB, --pooling last, 1024维, 推荐)"
        Write-Host "     ModelScope/HF: Qwen/Qwen3-Embedding-0.6B-GGUF"
        Write-Host "  2) bge-m3-Q8_0.gguf (约 610MB, --pooling cls, 1024维)"
        Write-Host "插件未检测到本地向量服务时会自动 Fail-Open 退回 BM25，不影响正常聊天。"
    }
    exit 0
}

if ($SmokeTest) {
    $modelFileName = Split-Path $ModelPath -Leaf
    Invoke-SmokeTest -TargetHost $BindHost -TargetPort $Port -ModelName $modelFileName
    exit 0
}

if (-not (Test-Path $LlamaServer)) {
    throw "未找到 llama-server.exe: $LlamaServer"
}
if (-not (Test-Path $ModelPath)) {
    throw "未找到向量模型 GGUF 文件: $ModelPath (请先运行 .\embed-server.ps1 -Check 查看指引)"
}
if (Test-PortListening -TargetHost $BindHost -TargetPort $Port) {
    Write-Host "[INFO] 端口 $BindHost`:$Port 已有服务监听，执行直接冒烟测试..."
    Invoke-SmokeTest -TargetHost $BindHost -TargetPort $Port -ModelName (Split-Path $ModelPath -Leaf)
    exit 0
}

$pooling = if ($Preset -eq 'bge-m3') { 'cls' } else { 'last' }
$ctxSize = if ($Preset -eq 'bge-m3') { '8192' } else { '4096' }
$batchSize = if ($Preset -eq 'bge-m3') { '2048' } else { '512' }

$argsList = @(
    '-m', $ModelPath,
    '--embeddings',
    '--pooling', $pooling,
    '--embd-normalize', '2',
    '-c', $ctxSize,
    '-b', $batchSize,
    '-ub', '512',
    '-ngl', '99',
    '--host', $BindHost,
    '--port', "$Port"
)

Write-Host "[START] 启动本地 Vulkan 向量服务: $LlamaServer $($argsList -join ' ')"
& $LlamaServer @argsList
