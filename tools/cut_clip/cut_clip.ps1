# 動画の切り出しツール
# ファイル名の最後に「@16分30秒」のように見どころの時間を書いた動画を、cut_clip.bat にドラッグして落とすと、
# その時間で終わるように、手前の4分を切り出して、デスクトップの「クリップ」フォルダに保存します。
# 長さは、ドラッグしたあとの画面で聞かれるので、変えたいときだけ数字を入れます（そのままEnterで4分）。
# 書き方の例：運動会@16分30秒.mp4 / 運動会@1時間2分3秒.mp4 / 運動会@83秒.mp4 / 運動会@16-30.mp4
# 動画ごとに長さを決めておくとき：運動会@16分30秒_6分.mp4（この動画だけ6分。画面では聞かれない）
# VR180（左に左目・右に右目が並んだ、横が縦の約2倍の動画）は、画質を落とさずそのまま切り出します（数秒で終わる）

$MINUTES = 4      # いつもの長さ（分）
$PAD     = 1      # 書いた時間の、その1秒が終わるところまで入れる
$LONG    = 1920   # 長い辺のピクセル数（Colabに上げやすい大きさに縮める。VR180は縮めない）

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

function Find-Ffmpeg {
  $c = Get-Command ffmpeg -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $here = Join-Path $PSScriptRoot 'ffmpeg.exe'
  if (Test-Path $here) { return $here }
  $pkg = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  if (Test-Path $pkg) {
    $f = Get-ChildItem $pkg -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($f) { return $f.FullName }
  }
  return $null
}

# 全角の「＠」「１」や、拡張子の前の空白があっても読めるようにそろえる
function Normalize-Name([string]$n) {
  return $n.Normalize([Text.NormalizationForm]::FormKC).Trim()
}

$LENPAT = '(?<=[\d分秒間])\s*_\s*(\d+(?:\.\d+)?)\s*分間?$'    # 最後の「_6分」

function Get-TimeFromName([string]$name) {
  $n = Normalize-Name ([IO.Path]::GetFileNameWithoutExtension($name))
  $n = [regex]::Replace($n, $LENPAT, '').Trim()
  $m = [regex]::Match($n, '@\s*(?:(\d+)\s*時間)?\s*(?:(\d+)\s*分)?\s*(?:(\d+(?:\.\d+)?)\s*秒)?$')
  if ($m.Success -and ($m.Groups[1].Success -or $m.Groups[2].Success -or $m.Groups[3].Success)) {
    $h = if ($m.Groups[1].Success) { [double]$m.Groups[1].Value } else { 0 }
    $mi = if ($m.Groups[2].Success) { [double]$m.Groups[2].Value } else { 0 }
    $s = if ($m.Groups[3].Success) { [double]$m.Groups[3].Value } else { 0 }
    return $h * 3600 + $mi * 60 + $s
  }
  $m = [regex]::Match($n, '@\s*(\d+)[:\-_](\d{1,2})(?:[:\-_](\d{1,2}))?$')
  if ($m.Success) {
    if ($m.Groups[3].Success) { return [int]$m.Groups[1].Value * 3600 + [int]$m.Groups[2].Value * 60 + [int]$m.Groups[3].Value }
    return [int]$m.Groups[1].Value * 60 + [int]$m.Groups[2].Value
  }
  return $null
}

function Get-MinutesFromName([string]$name) {
  $m = [regex]::Match((Normalize-Name ([IO.Path]::GetFileNameWithoutExtension($name))), $LENPAT)
  if ($m.Success -and [double]$m.Groups[1].Value -gt 0) { return [double]$m.Groups[1].Value }
  return $null
}

function Format-Time([double]$t) {
  $t = [int][math]::Floor($t)
  $h = [math]::Floor($t / 3600); $m = [math]::Floor(($t % 3600) / 60); $s = $t % 60
  if ($h -gt 0) { return ('{0}-{1:00}-{2:00}' -f $h, $m, $s) }
  return ('{0}-{1:00}' -f $m, $s)
}

if ($args.Count -eq 0) {
  Write-Host 'この画面ではなく、動画ファイルを cut_clip.bat の上にドラッグして落としてください。'
  exit
}

$ff = Find-Ffmpeg
if (-not $ff) {
  Write-Host 'ffmpeg（動画を切るための無料ツール）が見つかりません。'
  $ans = Read-Host '今インストールしますか？ (Y/N)'
  if ($ans -match '^[Yy]') {
    winget install -e --id Gyan.FFmpeg
    $ff = Find-Ffmpeg
  }
  if (-not $ff) {
    Write-Host 'インストールが終わったら、もう一度ドラッグしてください。'
    exit
  }
}

# 長さを1回だけ聞く（全部の動画に「_6分」が書いてあれば聞かない）
$ask = @($args | Where-Object { $n = [IO.Path]::GetFileName($_); ($null -ne (Get-TimeFromName $n)) -and ($null -eq (Get-MinutesFromName $n)) })
if ($ask.Count -gt 0) {
  while ($true) {
    $a = Normalize-Name ([string](Read-Host "何分にしますか？ 数字を入れてEnter（そのままEnterなら $MINUTES 分）"))
    if ($a -eq '') { break }
    if ($a -match '^(\d+(?:\.\d+)?)\s*分?$' -and [double]$Matches[1] -gt 0) { $MINUTES = [double]$Matches[1]; break }
    Write-Host '  「6」のように、数字だけ入れてください。'
  }
}

$outDir = Join-Path ([Environment]::GetFolderPath('Desktop')) 'クリップ'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

foreach ($src in $args) {
  $name = [IO.Path]::GetFileName($src)
  Write-Host ''
  Write-Host "■ $name"
  $t = Get-TimeFromName $name
  if ($null -eq $t) {
    Write-Host '  ファイル名の最後に「@16分30秒」のような時間が書いてないので飛ばします（例：運動会@16分30秒.mp4）。'
    continue
  }
  $min = Get-MinutesFromName $name
  if ($null -eq $min) { $min = $MINUTES }

  # 縦横の大きさと長さを調べる
  $vw = 0; $vh = 0
  $fp = Join-Path (Split-Path $ff) 'ffprobe.exe'
  if (Test-Path $fp) {
    $wh = & $fp -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 $src
    $wh = [string]($wh | Select-Object -First 1)
    if ($wh -match '(\d+),(\d+)') { $vw = [int]$Matches[1]; $vh = [int]$Matches[2] }
    $d = [string](& $fp -v error -show_entries format=duration -of csv=p=0 $src | Select-Object -First 1)
    if ($d -match '^\d+(\.\d+)?') {
      $dur = [double]$Matches[0]
      if ($t -gt $dur + 1) {
        Write-Host ("  書いてある時間（{0}）が、動画の長さ（{1}）を超えているので飛ばします。" -f (Format-Time $t).Replace('-', ':'), (Format-Time $dur).Replace('-', ':'))
        continue
      }
    }
  }

  $start = [math]::Max(0, $t - $min * 60)
  $offset = $t - $start            # 切り出した動画の中で、見どころが来る時間（ほぼ最後）
  $len = $offset + $PAD
  $stem = Normalize-Name ([IO.Path]::GetFileNameWithoutExtension($name))
  $stem = $stem.Substring(0, $stem.LastIndexOf('@')).Trim()
  $om = [math]::Floor($offset / 60); $os = [int][math]::Floor($offset % 60)
  $out = Join-Path $outDir ("{0}_{1}@{2}分{3:00}秒.mp4" -f $stem, (Format-Time $t), $om, $os)
  Write-Host ("  {0} から {1} までを切り出しています…" -f (Format-Time $start).Replace('-', ':'), (Format-Time $t).Replace('-', ':'))
  if ($vh -gt 0 -and $vw -ge 1.9 * $vh) {
    # VR180：縮めずに、元のデータをそのまま切り出す（画質そのまま。区切りの都合で始まりが1〜2秒早くなることがあります）
    Write-Host ("  VR180（{0}×{1}）なので、画質を落とさずにそのまま切り出します" -f $vw, $vh)
    & $ff -v error -stats -y -ss $start -i $src -t $len -map 0:v:0 -map 0:a? -c copy -avoid_negative_ts make_zero -movflags +faststart $out
  } else {
    $vf = "scale='if(gte(iw,ih),min($LONG,iw),-2)':'if(gte(iw,ih),-2,min($LONG,ih))'"
    & $ff -v error -stats -y -ss $start -i $src -t $len -map 0:v:0 -map 0:a? -vf $vf -c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart $out
  }
  if ($LASTEXITCODE -eq 0 -and (Test-Path $out) -and (Get-Item $out).Length -gt 10000) {
    Write-Host ("  できました：{0}（{1:N0} MB）" -f $out, ((Get-Item $out).Length / 1MB))
  } else {
    Write-Host '  うまく切り出せませんでした（時間が動画の長さを超えていないか確認してください）。'
  }
}
Write-Host ''
Write-Host "完了しました。デスクトップの「クリップ」フォルダを開きます。"
Start-Process explorer.exe $outDir
