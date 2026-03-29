# Idempotent: add 127.0.0.1 local.hytopiahosting.com if missing (requires Admin on Windows).
$hostsPath = Join-Path $env:SystemRoot "System32\drivers\etc\hosts"
$marker = "local.hytopiahosting.com"
$line = "127.0.0.1 $marker"

$content = Get-Content -Path $hostsPath -ErrorAction Stop
$has = $content | Where-Object { $_ -match [regex]::Escape($marker) }
if ($has) {
    Write-Host "[ensure-dev-hosts] Entry already present: $line"
}
else {
    Add-Content -Path $hostsPath -Value "`r`n$line" -Encoding ascii
    Write-Host "[ensure-dev-hosts] Added: $line"
}

ipconfig /flushdns | Out-Host
Write-Host "[ensure-dev-hosts] DNS cache flushed."
