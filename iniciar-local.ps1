# Inicia IATIBET en http://localhost:3000 con Node 24, sin cambiar la version global de Node.
$node = Join-Path $env:LOCALAPPDATA 'nvm\v24.14.0'
if (-not (Test-Path (Join-Path $node 'node.exe'))) {
    Write-Error 'No se encontro Node 24.14.0. Instalalo con: nvm install 24.14.0'
    exit 1
}
$env:Path = "$node;$env:Path"
Set-Location $PSScriptRoot
npm run dev:local
