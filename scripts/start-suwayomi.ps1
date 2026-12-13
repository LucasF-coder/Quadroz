$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$suwayomiRoot = Join-Path $projectRoot 'storage\suwayomi'
$runtimeRoot = Join-Path $suwayomiRoot 'runtime'
$serverRoot = Join-Path $suwayomiRoot 'server'

New-Item -ItemType Directory -Force -Path $suwayomiRoot, $runtimeRoot, $serverRoot | Out-Null

Write-Host 'Consultando a versão oficial do Java 21...'
$runtimeMetadata = Invoke-RestMethod -Uri 'https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=x64&image_type=jre&os=windows'
$runtimePackage = $runtimeMetadata[0].binary.package
$runtimeExecutable = Get-ChildItem -LiteralPath $runtimeRoot -Filter 'java.exe' -File -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1

if (-not $runtimeExecutable) {
  $runtimeArchive = Join-Path $suwayomiRoot $runtimePackage.name
  Write-Host "Baixando Java 21 portátil ($([math]::Round($runtimePackage.size / 1MB)) MB)..."
  Invoke-WebRequest -Uri $runtimePackage.link -OutFile $runtimeArchive

  $runtimeHash = (Get-FileHash -LiteralPath $runtimeArchive -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($runtimeHash -ne $runtimePackage.checksum.ToLowerInvariant()) {
    throw 'O checksum do Java 21 não corresponde ao publicado pelo Eclipse Adoptium.'
  }

  Expand-Archive -LiteralPath $runtimeArchive -DestinationPath $runtimeRoot -Force
  Remove-Item -LiteralPath $runtimeArchive -Force
  $runtimeExecutable = Get-ChildItem -LiteralPath $runtimeRoot -Filter 'java.exe' -File -Recurse | Select-Object -First 1
}

if (-not $runtimeExecutable) {
  throw 'O Java 21 não foi encontrado após extrair o runtime portátil.'
}

Write-Host 'Consultando a versão oficial do Suwayomi...'
$release = Invoke-RestMethod -Uri 'https://api.github.com/repos/Suwayomi/Suwayomi-Server/releases/latest'
$serverAsset = $release.assets | Where-Object { $_.name -match '^Suwayomi-Server-.*\.jar$' } | Select-Object -First 1
$checksumAsset = $release.assets | Where-Object { $_.name -eq 'Checksums.sha256' } | Select-Object -First 1

if (-not $serverAsset -or -not $checksumAsset) {
  throw 'A versão mais recente do Suwayomi não publicou o JAR ou o arquivo de checksums esperado.'
}

$checksumResponse = Invoke-WebRequest -Uri $checksumAsset.browser_download_url
$checksums = if ($checksumResponse.Content -is [byte[]]) {
  [System.Text.Encoding]::UTF8.GetString($checksumResponse.Content)
} else {
  [string]$checksumResponse.Content
}
$escapedAssetName = [regex]::Escape($serverAsset.name)
$checksumMatch = [regex]::Match($checksums, "(?m)^([a-fA-F0-9]{64})\s+\*?$escapedAssetName\s*$")
if (-not $checksumMatch.Success) {
  throw "Não foi possível encontrar o checksum publicado para $($serverAsset.name)."
}

$serverJar = Join-Path $serverRoot $serverAsset.name
$expectedServerHash = $checksumMatch.Groups[1].Value.ToLowerInvariant()
$downloadServer = -not (Test-Path -LiteralPath $serverJar)
if (-not $downloadServer) {
  $actualServerHash = (Get-FileHash -LiteralPath $serverJar -Algorithm SHA256).Hash.ToLowerInvariant()
  $downloadServer = $actualServerHash -ne $expectedServerHash
}

if ($downloadServer) {
  Write-Host "Baixando Suwayomi $($release.tag_name) ($([math]::Round($serverAsset.size / 1MB)) MB)..."
  Invoke-WebRequest -Uri $serverAsset.browser_download_url -OutFile $serverJar

  $actualServerHash = (Get-FileHash -LiteralPath $serverJar -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualServerHash -ne $expectedServerHash) {
    Remove-Item -LiteralPath $serverJar -Force
    throw 'O checksum do Suwayomi não corresponde ao publicado pelo projeto.'
  }
}

$env:BIND_IP = '127.0.0.1'
$env:BIND_PORT = '4567'
$configDirectory = Join-Path $env:LOCALAPPDATA 'Tachidesk'
$configPath = Join-Path $configDirectory 'server.conf'
New-Item -ItemType Directory -Force -Path $configDirectory | Out-Null
$configLines = if (Test-Path -LiteralPath $configPath) {
  [System.IO.File]::ReadAllLines($configPath)
} else {
  @()
}
$hasServerIp = $false
$configLines = @(
  foreach ($line in $configLines) {
    if ($line -match '^\s*server\.ip\s*=') {
      $hasServerIp = $true
      $line -replace '^(\s*server\.ip\s*=\s*)(?:"[^"]*"|[^#]*?)(\s*(?:#.*)?$)', '${1}"127.0.0.1"${2}'
    } else {
      $line
    }
  }
)
if (-not $hasServerIp) {
  $configLines += 'server.ip = "127.0.0.1"'
}
[System.IO.File]::WriteAllLines($configPath, [string[]]$configLines, [System.Text.UTF8Encoding]::new($false))

Write-Host 'Iniciando Suwayomi em http://127.0.0.1:4567. Pressione Ctrl+C para encerrar.'
& $runtimeExecutable.FullName -jar $serverJar
exit $LASTEXITCODE
