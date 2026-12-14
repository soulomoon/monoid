// The still.fail station's installer for Windows, served at /install.ps1 (install.ts is macOS's and Linux's): in
// PowerShell on the machine that is to be a station, `& ([scriptblock]::Create((irm <origin>/install.ps1))) <token> [<lock>] [rig:<person>]`
// (the workspace lock's hash to pin; `rig:<person>`: it joins as a rig, its person's own lock's hash pinned).
// It does what install.sh does, the Windows way ("Windows"):
// - the release (stillfail-station-win32-x64.zip, or -win32-arm64.zip on ARM64) in ~\.stillfail\app; for a release
//   from before that runs on Node (its NODE_VERSION; the MoonBit station's has none and needs none), that Node
//   downloaded once per version into ~\.stillfail\node\v<version> and checked, then copied to <app>\node (no links:
//   they take a privilege on Windows); the machine's own node.exe when it is that very version;
// - `stillfail` (a .cmd) in ~\.local\bin, which is put on the user's PATH when it is not;
// - joins the workspace the token is for (a station already in one stays in it and joins this one beside it, `enroll --stay`);
// - runs the station at sign-in: a scheduled task of the user's (no administrator needed), started now, which runs the
//   launcher with no window (stillfail-station-w.exe) and starts it again should it end;
// - an update (no token, a station already in a workspace) hands the running station over to the new release as
//   install.sh does (the launcher stays, or, where the release's launcher is another, that one takes its place and
//   stillfail-station-w follows it: station/native/launcher/src/run_windows.rs `renew`; it starts the new station beside the old
//   one); the release before is put back
//   when the new one does not take over. Else (a new task, no handover to be had) it is drained, stopped and started
//   again. One already on this release is left as it is.
// The script uses no backtick and no "${" (it is a template here): PowerShell's escapes are not needed in it.

import { tr, type Lang } from "./i18n.ts";
import { PRODUCTS } from "../../client/i18n/brand.ts";

/** A message as a PowerShell expression: its words, its {arguments} the PowerShell variables named in `args`. */
function say(lang: Lang, key: string, args: Record<string, string> = {}): string {
  const names = Object.keys(args);
  const marks = Object.fromEntries(names.map((n, i) => [n, `\u0000${i}\u0000`]));
  const text = tr(lang, key, marks)
    .replaceAll("'", "''")
    .replaceAll("{", "{{")
    .replaceAll("}", "}}")
    .replace(/\u0000(\d+)\u0000/g, (_, i) => `{${i}}`);
  return names.length === 0 ? `'${text}'` : `('${text}' -f ${names.map((n) => args[n]).join(", ")})`;
}

/** The installer for a still.fail cloud at `origin`, getting `channel`'s release unless STILLFAIL_CHANNEL says. */
export function windowsInstallScript(origin: string, channel: "stable" | "beta" = "stable", lang: Lang = "zh"): string {
  const s = (key: string, args?: Record<string, string>) => say(lang, key, args);
  return SCRIPT.replaceAll("__ORIGIN__", origin.replaceAll("'", "''"))
    .replace("__PRODUCTS__", () => productCases())
    .replaceAll("__CHANNEL__", channel)
    .replaceAll("__LANG__", lang)
    .replace(/__SAY\(([a-zA-Z.]+)(?:, ([^)]*))?\)/g, (_, key: string, args?: string) =>
      s(key, args ? Object.fromEntries(args.split(";").map((a) => a.split("=").map((x) => x.trim()) as [string, string])) : undefined),
    );
}

/**
 * The installer a Windows release carries (bin/install.<lang>.ps1, scripts/installers.ts), for the station that runs it
 * to update itself (station/src/updates/release.ts): this one, its cloud the one the station names (STILLFAIL_ORIGIN).
 * With a BOM, as PowerShell 5.1 reads a file of non-ASCII words.
 */
export const bundledWindowsInstallScript = (lang: Lang) =>
  String.fromCharCode(0xfeff) +
  windowsInstallScript("__STILLFAIL_ORIGIN__", "stable", lang).replace(
    "$origin = '__STILLFAIL_ORIGIN__'",
    "$origin = $env:STILLFAIL_ORIGIN\nif (-not $origin) { [Console]::Error.WriteLine('STILLFAIL_ORIGIN is not set'); exit 2 }",
  );

/** The installer's choice of product for each other than still.fail (client/i18n/brand.ts): a cloud on its domains or
 * under them. */
function productCases(): string {
  return PRODUCTS.map(({ zones, product }) => {
    const hosts = zones.map((zone) => zone.replaceAll(".", "\\.")).join("|");
    return `if ($origin -match '^https?://([^/]*\\.)?(${hosts})(:[0-9]+)?$') { $product = '${product.id}'; $productName = '${product.name}' }`;
  }).join("\n");
}

// __SAY(key, name=$variable; …) is a message (say above).
const SCRIPT = `# still.fail station installer for Windows (cloud/src/install-windows.ts).
param([string]$Token = '', [string]$Lock = '', [string]$Rig = '', [switch]$Admin)
if ($Lock -like 'rig:*') { $Rig = $Lock; $Lock = '' }
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$origin = '__ORIGIN__'
# The product its cloud is (client/i18n/brand.ts): another product's station has a data directory, a command and a task
# of its own beside still.fail's on the same machine (monoid's: ~\\.monoid, monoid.cmd, 「monoid station」).
$product = 'stillfail'; $productName = 'still.fail'
__PRODUCTS__
if (-not $Token -and $env:STILLFAIL_TOKEN) { $Token = $env:STILLFAIL_TOKEN }
function Say([string]$text) { Write-Host $text }
function Fail([string]$text) { [Console]::Error.WriteLine($text); exit 1 }
function Test-GitBash {
  if ($env:CLAUDE_CODE_GIT_BASH_PATH -and (Test-Path -LiteralPath $env:CLAUDE_CODE_GIT_BASH_PATH -PathType Leaf)) { return $true }
  $gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
  if ($gitCmd) {
    $gitSh = Join-Path (Split-Path (Split-Path $gitCmd.Source -Parent) -Parent) 'bin\\sh.exe'
    if (Test-Path -LiteralPath $gitSh -PathType Leaf) { return $true }
  }
  foreach ($root in @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs' }))) {
    if ($root -and (Test-Path -LiteralPath (Join-Path $root 'Git\\bin\\sh.exe') -PathType Leaf)) { return $true }
  }
  return $false
}
# Downloads $url to $file (none: its answer returned). For files on servers supporting HTTP byte ranges with a strong
# ETag (app.still.fail's /releases/), files >= STILLFAIL_DOWNLOAD_MIN_PARALLEL (default 4 MiB) are fetched across
# STILLFAIL_DOWNLOAD_JOBS (default 4) parallel range streams, each resuming with If-Range on disconnect without
# discarding downloaded bytes, and restarting cleanly if the ETag changes mid-transfer. Smaller files and non-Range
# servers use a single resumable stream. Transient network errors and 502/503/504 are retried after each of
# STILLFAIL_DOWNLOAD_PAUSES (seconds; default 1 2 4 4 8 8 10 10; a test's 0 0 0); 4xx/500 refusals fail immediately.
function Download([string]$url, [string]$file) {
  $pauses = if ($null -ne $env:STILLFAIL_DOWNLOAD_PAUSES) { @(-split $env:STILLFAIL_DOWNLOAD_PAUSES) } else { @(1, 2, 4, 4, 8, 8, 10, 10) }
  if (-not $file) {
    for ($i = 0; ; $i++) {
      try {
        return Invoke-WebRequest -UseBasicParsing $url
      } catch {
        $status = $null
        try { $status = [int]$_.Exception.Response.StatusCode } catch {}
        if ($i -ge $pauses.Count -or ($status -and $status -notin 502, 503, 504)) { throw }
        $seconds = $pauses[$i]
        [Console]::Error.WriteLine(__SAY(cloud.install.downloadAgain, seconds=$seconds))
        Start-Sleep -Seconds ([int]$seconds)
      }
    }
  }
  $jobs = 4
  if ($env:STILLFAIL_DOWNLOAD_JOBS -and ($env:STILLFAIL_DOWNLOAD_JOBS -as [int]) -ge 1) { $jobs = [int]$env:STILLFAIL_DOWNLOAD_JOBS }
  $minPar = 4194304
  if ($env:STILLFAIL_DOWNLOAD_MIN_PARALLEL -and ($env:STILLFAIL_DOWNLOAD_MIN_PARALLEL -as [long]) -ge 0) { $minPar = [long]$env:STILLFAIL_DOWNLOAD_MIN_PARALLEL }
  Add-Type -AssemblyName System.Net.Http
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.AllowAutoRedirect = $true
  $client = New-Object System.Net.Http.HttpClient($handler)
  $client.Timeout = [TimeSpan]::FromSeconds(120)
  try {
    for ($round = 0; $round -lt 3; $round++) {
      $total = $null
      $etag = $null
      $probed = $false
      $doneWhole = $false
      if ($jobs -gt 1) {
        for ($i = 0; ; $i++) {
          $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $url)
          $req.Headers.Range = New-Object System.Net.Http.Headers.RangeHeaderValue(0, 0)
          $resp = $null
          $status = $null
          try {
            $resp = $client.SendAsync($req, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
            $status = [int]$resp.StatusCode
            if ($status -eq 200) {
              $fs = [IO.File]::Create($file)
              try {
                $s = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                $buf = New-Object byte[] 65536
                while ($true) {
                  $rt = $s.ReadAsync($buf, 0, $buf.Length)
                  if (-not $rt.Wait(30000)) { try { $resp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                  $n = $rt.GetAwaiter().GetResult()
                  if ($n -le 0) { break }
                  $fs.Write($buf, 0, $n)
                }
              } finally { $fs.Dispose() }
              $doneWhole = $true
              break
            }
            if ($status -eq 206) {
              $cr = $resp.Content.Headers.ContentRange
              if ($cr -and $cr.Length) { $total = [long]$cr.Length }
              if ($resp.Headers.ETag -and -not $resp.Headers.ETag.IsWeak) { $etag = $resp.Headers.ETag.Tag }
              $fs = [IO.File]::Create($file)
              try {
                $s = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                $buf = New-Object byte[] 4096
                while ($true) {
                  $rt = $s.ReadAsync($buf, 0, $buf.Length)
                  if (-not $rt.Wait(30000)) { try { $resp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                  $n = $rt.GetAwaiter().GetResult()
                  if ($n -le 0) { break }
                  $fs.Write($buf, 0, $n)
                }
              } finally { $fs.Dispose() }
              $probed = $true
              break
            }
            $ex = New-Object System.Exception("HTTP $status")
            $ex | Add-Member -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{ StatusCode = $status }) -Force
            throw $ex
          } catch {
            Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
            if ($i -ge $pauses.Count -or ($status -and $status -notin 200, 206, 502, 503, 504)) { throw }
            $seconds = $pauses[$i]
            [Console]::Error.WriteLine(__SAY(cloud.install.downloadAgain, seconds=$seconds))
            Start-Sleep -Seconds ([int]$seconds)
          } finally {
            if ($resp) { $resp.Dispose() }
            $req.Dispose()
          }
        }
        if ($doneWhole) { return }
        if (-not $probed) { throw (New-Object System.Exception('download probe failed')) }
        if ($total -and $total -eq 1) { return }
      }
      if ($total -and $total -ge $minPar -and $jobs -gt 1 -and $etag) {
        $pdir = Join-Path ([IO.Path]::GetTempPath()) ('stillfail-dl-' + [guid]::NewGuid().ToString('N'))
        New-Object IO.DirectoryInfo($pdir) | Out-Null
        [IO.Directory]::CreateDirectory($pdir) | Out-Null
        try {
          Move-Item -LiteralPath $file (Join-Path $pdir 'part.0') -Force
          $chunkSz = [long][Math]::Ceiling($total / [double]$jobs)
          $workerScript = {
            param($wUrl, $wEtag, $wStart, $wEnd, $wPart, $wPauses)
            Add-Type -AssemblyName System.Net.Http
            $wh = New-Object System.Net.Http.HttpClientHandler
            $wh.AllowAutoRedirect = $true
            $wc = New-Object System.Net.Http.HttpClient($wh)
            $wc.Timeout = [TimeSpan]::FromSeconds(120)
            $want = $wEnd - $wStart + 1
            $stalls = 0
            try {
              while ($true) {
                $have = if (Test-Path -LiteralPath $wPart) { (Get-Item -LiteralPath $wPart).Length } else { 0L }
                if ($have -eq $want) { return 'OK' }
                if ($have -gt $want) { return 'ERR:overflow' }
                $from = $wStart + $have
                $wreq = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $wUrl)
                $wreq.Headers.Range = New-Object System.Net.Http.Headers.RangeHeaderValue($from, $wEnd)
                $wreq.Headers.TryAddWithoutValidation('If-Range', $wEtag) | Out-Null
                $wresp = $null
                $wstatus = $null
                $gained = 0L
                try {
                  $wresp = $wc.SendAsync($wreq, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
                  $wstatus = [int]$wresp.StatusCode
                  if ($wstatus -eq 200) { return 'ETAG_CHANGED' }
                  if ($wstatus -ne 206) {
                    if ($wstatus -notin 502, 503, 504) { return "ERR:HTTP $wstatus" }
                    throw (New-Object System.Exception("HTTP $wstatus"))
                  }
                  $ws = $wresp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                  $wfs = [IO.File]::Open($wPart, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
                  try {
                    $wbuf = New-Object byte[] 65536
                    while ($true) {
                      $wrt = $ws.ReadAsync($wbuf, 0, $wbuf.Length)
                      if (-not $wrt.Wait(30000)) { try { $wresp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                      $wn = $wrt.GetAwaiter().GetResult()
                      if ($wn -le 0) { break }
                      $wfs.Write($wbuf, 0, $wn)
                      $gained += $wn
                    }
                  } finally { $wfs.Dispose() }
                } catch {
                  if ($wstatus -and $wstatus -notin 200, 206, 502, 503, 504) { return "ERR:HTTP $wstatus" }
                  if ($gained -gt 0) {
                    $stalls = 0
                    Start-Sleep -Seconds 1
                    continue
                  }
                  if ($stalls -ge $wPauses.Count) { return ('ERR:' + $_.Exception.Message) }
                  $wsec = [int]$wPauses[$stalls]
                  $stalls++
                  if ($wsec -gt 0) { Start-Sleep -Seconds $wsec }
                } finally {
                  if ($wresp) { $wresp.Dispose() }
                  $wreq.Dispose()
                }
              }
            } finally {
              $wc.Dispose()
              $wh.Dispose()
            }
          }
          $pool = [RunspaceFactory]::CreateRunspacePool(1, $jobs)
          $pool.Open()
          $tasks = @()
          try {
            for ($c = 0; $c -lt $jobs; $c++) {
              $cs = $c * $chunkSz
              if ($cs -ge $total) { break }
              $ce = [Math]::Min($total - 1, $cs + $chunkSz - 1)
              $ps = [PowerShell]::Create()
              $ps.RunspacePool = $pool
              $null = $ps.AddScript($workerScript).AddArgument($url).AddArgument($etag).AddArgument($cs).AddArgument($ce).AddArgument((Join-Path $pdir ("part." + $c))).AddArgument($pauses)
              $tasks += @{ Ps = $ps; Handle = $ps.BeginInvoke(); Part = (Join-Path $pdir ("part." + $c)) }
            }
            $etagChanged = $false
            $firstErr = $null
            foreach ($t in $tasks) {
              $res = $t.Ps.EndInvoke($t.Handle)
              $t.Ps.Dispose()
              $val = if ($res -and $res.Count -gt 0) { [string]$res[$res.Count - 1] } else { 'ERR:empty' }
              if ($val -eq 'ETAG_CHANGED') { $etagChanged = $true }
              elseif ($val -ne 'OK' -and -not $firstErr) { $firstErr = $val }
            }
          } finally {
            $pool.Close()
            $pool.Dispose()
          }
          if ($etagChanged) { continue }
          if ($firstErr) { throw (New-Object System.Exception("parallel download failed: $firstErr")) }
          $outFs = [IO.File]::Create($file)
          try {
            $mbuf = New-Object byte[] 131072
            foreach ($t in $tasks) {
              $inFs = [IO.File]::OpenRead($t.Part)
              try {
                while (($mn = $inFs.Read($mbuf, 0, $mbuf.Length)) -gt 0) { $outFs.Write($mbuf, 0, $mn) }
              } finally { $inFs.Dispose() }
            }
          } finally { $outFs.Dispose() }
          if ((Get-Item -LiteralPath $file).Length -ne $total) {
            Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
            throw (New-Object System.Exception('downloaded size mismatch'))
          }
          return
        } finally {
          Remove-Item -LiteralPath $pdir -Recurse -Force -ErrorAction SilentlyContinue
        }
      }
      # Single-stream download: resume with Range+If-Range only when a strong ETag guarantees the same representation;
      # without a strong ETag, discard the 1-byte probe and fetch a complete 200 response to avoid cross-version splicing.
      if (-not $etag) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue; $total = $null }
      $stalls = 0
      $bestOffset = if ($etag -and (Test-Path -LiteralPath $file)) { (Get-Item -LiteralPath $file).Length } else { 0L }
      $restartRound = $false
      while ($true) {
        $have = if ($etag -and (Test-Path -LiteralPath $file)) { (Get-Item -LiteralPath $file).Length } else { 0L }
        if ($total -and $etag -and $have -eq $total) { return }
        $sreq = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $url)
        if ($have -gt 0 -and $etag) {
          $sreq.Headers.Range = New-Object System.Net.Http.Headers.RangeHeaderValue($have, $null)
          $sreq.Headers.TryAddWithoutValidation('If-Range', $etag) | Out-Null
        }
        $sresp = $null
        $status = $null
        try {
          $sresp = $client.SendAsync($sreq, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
          $status = [int]$sresp.StatusCode
          if ($status -eq 200) {
            # Switch ETag and expected total BEFORE overwriting $file so a mid-body disconnect never compares
            # new bytes against a stale representation's length. Reset high-water mark only on a genuinely new ETag.
            $prevEtag = $etag
            $etag = if ($sresp.Headers.ETag -and -not $sresp.Headers.ETag.IsWeak) { $sresp.Headers.ETag.Tag } else { $null }
            if ($etag -ne $prevEtag) { $bestOffset = 0L }
            $total = if ($null -ne $sresp.Content.Headers.ContentLength) { [long]$sresp.Content.Headers.ContentLength } else { $null }
            $sfs = [IO.File]::Create($file)
            try {
              $ss = $sresp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
              $sbuf = New-Object byte[] 65536
              while ($true) {
                $srt = $ss.ReadAsync($sbuf, 0, $sbuf.Length)
                if (-not $srt.Wait(30000)) { try { $sresp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                $sn = $srt.GetAwaiter().GetResult()
                if ($sn -le 0) { break }
                $sfs.Write($sbuf, 0, $sn)
              }
            } finally { $sfs.Dispose() }
            if ($null -ne $total -and (Get-Item -LiteralPath $file).Length -ne $total) {
              throw (New-Object System.Exception('response ended early'))
            }
            return
          }
          if ($status -eq 206 -and $etag) {
            $sfs = [IO.File]::Open($file, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
            try {
              $ss = $sresp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
              $sbuf = New-Object byte[] 65536
              while ($true) {
                $srt = $ss.ReadAsync($sbuf, 0, $sbuf.Length)
                if (-not $srt.Wait(30000)) { try { $sresp.Dispose() } catch {}; throw (New-Object System.IO.IOException('download stalled')) }
                $sn = $srt.GetAwaiter().GetResult()
                if ($sn -le 0) { break }
                $sfs.Write($sbuf, 0, $sn)
              }
            } finally { $sfs.Dispose() }
            $haveNow = (Get-Item -LiteralPath $file).Length
            if (-not $total -or $haveNow -eq $total) { return }
            throw (New-Object System.Exception('partial stream ended early'))
          }
          if ($status -eq 416) {
            Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
            $restartRound = $true
            break
          }
          $ex = New-Object System.Exception("HTTP $status")
          $ex | Add-Member -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{ StatusCode = $status }) -Force
          throw $ex
        } catch {
          if ($status -and $status -notin 200, 206, 502, 503, 504) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue; throw }
          if (-not $etag) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
          $haveAfter = if ($etag -and (Test-Path -LiteralPath $file)) { (Get-Item -LiteralPath $file).Length } else { 0L }
          if ($etag -and $haveAfter -gt $bestOffset) {
            $bestOffset = $haveAfter
            $stalls = 0
            [Console]::Error.WriteLine(__SAY(cloud.install.downloadAgain, seconds=1))
            Start-Sleep -Seconds 1
            continue
          }
          if ($stalls -ge $pauses.Count) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue; throw }
          $seconds = $pauses[$stalls]
          $stalls++
          [Console]::Error.WriteLine(__SAY(cloud.install.downloadAgain, seconds=$seconds))
          Start-Sleep -Seconds ([int]$seconds)
        } finally {
          if ($sresp) { $sresp.Dispose() }
          $sreq.Dispose()
        }
      }
      if ($restartRound) { continue }
    }
    throw (New-Object System.Exception('download failed after ETag restarts'))
  } finally {
    $client.Dispose()
    $handler.Dispose()
  }
}

$data = if ($env:STILLFAIL_DATA) { $env:STILLFAIL_DATA } else { Join-Path $env:USERPROFILE ('.' + $product) }
# Each product's own home (~\\.stillfail, ~\\.monoid) keeps its own task, rescue task and CLI command
# even when updated from another product's cloud (matching cloud/src/install.ts's svc_owner rule).
$fullData = try { [IO.Path]::GetFullPath($data).TrimEnd('\\', '/') } catch { '' }
$fullHome = try { [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\\', '/') } catch { '' }
if ($fullData -and $fullHome -and (Split-Path -Parent $fullData) -eq $fullHome) {
  $leafData = Split-Path -Leaf $fullData
  if ($leafData -eq '.stillfail') { $product = 'stillfail'; $productName = 'still.fail' }
  elseif ($leafData -eq '.monoid') { $product = 'monoid'; $productName = 'monoid' }
}
$run = Join-Path $data 'run'
# Where the update is, for the station to show on its pages: download, restart.
function Step([string]$what) { if (Test-Path $run) { Set-Content -Path (Join-Path $run 'update.step') -Value $what -ErrorAction SilentlyContinue } }
if (-not $Token -and -not (Test-Path (Join-Path $data 'mesh\\cloud.json'))) {
  [Console]::Error.WriteLine(__SAY(cloud.install.win.usage, origin=$origin))
  [Console]::Error.WriteLine(__SAY(cloud.install.updateNoToken))
  exit 2
}
$app = Join-Path $data 'app'
# The machine's own architecture, as the system keeps it: PowerShell run as x64 on ARM64 (its emulation) says AMD64 in
# PROCESSOR_ARCHITECTURE and sets no PROCESSOR_ARCHITEW6432 (that is x86's on 64-bit Windows), the registry ARM64.
# STILLFAIL_ARCH says it instead (a test's).
$arch = $null
try { $arch = (Get-ItemProperty -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment' -Name PROCESSOR_ARCHITECTURE -ErrorAction Stop).PROCESSOR_ARCHITECTURE } catch {}
if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE; if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 } }
if ($env:STILLFAIL_ARCH) { $arch = $env:STILLFAIL_ARCH }
# A station updating itself (STILLFAIL_RELEASE_SHA256: the build it chose, by the architecture it runs as) keeps the
# release it has: its launcher's machine (PE's IMAGE_FILE_MACHINE). An x64 station on ARM64 from before stays x64 until
# installed again; a new install or one run by hand takes the machine's own.
function PeMachine([string]$path) {
  try {
    $fs = [IO.File]::OpenRead($path)
    try {
      $br = New-Object IO.BinaryReader($fs)
      $fs.Seek(0x3C, 'Begin') | Out-Null
      $pe = $br.ReadInt32()
      $fs.Seek($pe, 'Begin') | Out-Null
      if ($br.ReadUInt32() -ne 0x00004550) { return 0 }
      return [int]$br.ReadUInt16()
    } finally { $fs.Dispose() }
  } catch { return 0 }
}
if ($env:STILLFAIL_RELEASE_SHA256) {
  $kind = PeMachine (Join-Path $app 'mesh\\target\\release\\stillfail-station.exe')
  if ($kind -eq 0xAA64) { $arch = 'ARM64' } elseif ($kind -eq 0x8664) { $arch = 'AMD64' }
}
if ($arch -notin 'AMD64', 'ARM64') { $machine = "Windows $arch"; Fail (__SAY(cloud.install.unsupported, machine=$machine)) }
$platform = if ($arch -eq 'ARM64') { 'win32-arm64' } else { 'win32-x64' }
$nodeArch = if ($arch -eq 'ARM64') { 'arm64' } else { 'x64' }
# The machine every program of the release is for (PeMachine's): a node.exe, launcher or rescue of the other one is
# not this release's, though Windows on ARM64 runs x64's (an x64 node.exe cannot load ARM64's mesh.node).
$wantMachine = if ($arch -eq 'ARM64') { 0xAA64 } else { 0x8664 }
# STILLFAIL_TASK and STILLFAIL_BIN, as STILLFAIL_DATA, put a station apart (a test's): its task, where its command goes.
# Kept in windows.json for its updates (the station's own update is not told them).
$apart = $null
try { $apart = Get-Content -Raw (Join-Path $data 'windows.json') | ConvertFrom-Json } catch {}
if ($env:STILLFAIL_TASK) { $task = $env:STILLFAIL_TASK } elseif ($apart.task) { $task = $apart.task } else { $task = "$productName station" }
if ($env:STILLFAIL_BIN) { $binApart = $env:STILLFAIL_BIN } elseif ($apart.bin) { $binApart = $apart.bin } else { $binApart = $null }
# The station's logon task runs elevated (RunLevel Highest) when asked for with -Admin, kept in windows.json so its own
# updates stay so (station/src/platform/windows.ts reads it for the update task too). Then agents it starts inherit
# administrator, and most UAC prompts no longer come up. -Admin needs this installer run elevated (one UAC), as
# registering a Highest task does; on a machine whose user is not an administrator it is left Limited.
$adminRun = $Admin -or ($apart.admin -eq $true) -or ($env:STILLFAIL_ADMIN -eq '1')
$runLevel = if ($adminRun) { 'Highest' } else { 'Limited' }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('stillfail-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $tmp | Out-Null
try {
$channel = if ($env:STILLFAIL_CHANNEL) { $env:STILLFAIL_CHANNEL } else { '__CHANNEL__' }
# Remind before downloading when run by a person (not a silent self-update or handoff) so they can install Git in parallel.
if (-not $env:STILLFAIL_INSTALLER_HANDED -and -not $env:STILLFAIL_RELEASE_SHA256 -and -not (Test-GitBash)) {
  Say (__SAY(cloud.install.win.noGit))
  if (Get-Command winget -ErrorAction SilentlyContinue) { Say ('  ' + __SAY(cloud.install.win.noGitWinget)) }
  Say ''
}
# (Said once: not again by the release's own installer, handed the download below.)
if ($channel -eq 'beta') { $release = "beta/stillfail-station-$platform.zip"; if (-not $env:STILLFAIL_INSTALLER_HANDED) { Say (__SAY(cloud.install.downloadBeta)) } }
else { $channel = 'stable'; $release = "stillfail-station-$platform.zip"; if (-not $env:STILLFAIL_INSTALLER_HANDED) { Say (__SAY(cloud.install.download)) } }
Step 'download'
$zip = Join-Path $tmp 'stillfail.zip'
# Handed a release already downloaded (by the installer of the release before, below, or by the station, which made it
# from a delta: station/src/updates/release.ts): taken, its directory removed. What a station made is the zip with every
# entry stored, which Expand-Archive reads as it reads the deflated one, and STILLFAIL_RELEASE_SHA256 then its hash.
if ($env:STILLFAIL_ARCHIVE -and $env:STILLFAIL_ARCHIVE -match '[\\\\/]stillfail-handed-[0-9a-f]+[\\\\/]stillfail\\.zip$') {
  Move-Item -LiteralPath $env:STILLFAIL_ARCHIVE $zip
  Remove-Item -Recurse -Force (Split-Path -Parent $env:STILLFAIL_ARCHIVE) -ErrorAction SilentlyContinue
} else {
  try {
    Download "$origin/releases/$release" $zip
  } catch {
    $status = $null
    try { $status = [int]$_.Exception.Response.StatusCode } catch {}
    # (Windows on ARM64's release not yet on this channel, as until its first stable: x64's, which that machine runs,
    # in its place. Never for a station updating itself: it names the build it installs.)
    if ($status -ne 404 -or $platform -ne 'win32-arm64' -or $env:STILLFAIL_RELEASE_SHA256) { throw }
    $arch = 'AMD64'; $platform = 'win32-x64'; $nodeArch = 'x64'; $wantMachine = 0x8664
    $release = $release -replace 'win32-arm64', 'win32-x64'
    Download "$origin/releases/$release" $zip
  }
}
# A station updating itself says what the release must hash to, as its signed words say (station/src/updates/signed.ts):
# anything else is not installed.
if ($env:STILLFAIL_RELEASE_SHA256 -and (Get-FileHash -Algorithm SHA256 $zip).Hash -ne $env:STILLFAIL_RELEASE_SHA256) { Fail (__SAY(cloud.install.release.mismatch)) }
Expand-Archive -Path $zip -DestinationPath $tmp -Force
$new = Join-Path $tmp 'stillfail'
# The release checked so is installed by its own installer (bin\\install.<lang>.ps1 in it, scripts/installers.ts): what
# it does from here (its task, its handover) is the new release's, as the cloud's newest installer did it before.
$lang = if ($env:STILLFAIL_INSTALL_LANG) { $env:STILLFAIL_INSTALL_LANG } else { '__LANG__' }
$itsOwn = Join-Path $new "bin\\install.$lang.ps1"
if ($env:STILLFAIL_RELEASE_SHA256 -and -not $env:STILLFAIL_INSTALLER_HANDED -and (Test-Path -LiteralPath $itsOwn)) {
  $keep = Join-Path ([IO.Path]::GetTempPath()) ('stillfail-handed-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force $keep | Out-Null
  Move-Item -LiteralPath $zip (Join-Path $keep 'stillfail.zip')
  Copy-Item -LiteralPath $itsOwn (Join-Path $keep 'install.ps1')
  $env:STILLFAIL_ARCHIVE = Join-Path $keep 'stillfail.zip'
  $env:STILLFAIL_INSTALLER_HANDED = '1'
  if ($adminRun) { $env:STILLFAIL_ADMIN = '1' }
  & (Get-Process -Id $PID).Path -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $keep 'install.ps1') @(if ($Token) { $Token })
  $code = $LASTEXITCODE
  Remove-Item -Recurse -Force $keep -ErrorAction SilentlyContinue
  exit $code
}
Set-Content -Path (Join-Path $new 'CHANNEL') -Value $channel

# Cross-installer mutual exclusion on this data directory: acquired BEFORE writing shared node cache (\`nodeDir.part\`)
# or reading station/task snapshots so queued installers never collide or act on stale state, using \`run\\install.lock\\pid\`
# (a directory matching Unix and \`stillfail-rescue\`, with an exclusive write handle on \`pid\` sharing read access).
New-Item -ItemType Directory -Force $data | Out-Null
New-Item -ItemType Directory -Force $run | Out-Null
$installLock = $null
$lockDir = Join-Path $run 'install.lock'
$lockPidPath = Join-Path $lockDir 'pid'
$lockDeadline = (Get-Date).AddSeconds(900)
while (-not $installLock) {
  try {
    if (Test-Path -LiteralPath $lockDir -PathType Leaf) { Remove-Item -LiteralPath $lockDir -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force $lockDir | Out-Null
    $installLock = [IO.File]::Open($lockPidPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
    $pidBytes = [Text.Encoding]::ASCII.GetBytes($PID.ToString() + [char]10)
    $installLock.SetLength(0)
    $installLock.Write($pidBytes, 0, $pidBytes.Length)
    $installLock.Flush()
  } catch [IO.IOException] {
    if ($installLock) { try { $installLock.Dispose() } catch {}; $installLock = $null }
    if ((Get-Date) -ge $lockDeadline) { Fail (__SAY(cloud.install.busyHere, product=$product)) }
    Start-Sleep 1
  }
}

# The Node a release from before runs on (its NODE_VERSION): kept in node\\v<version> beside the data, once per version,
# and copied to <app>\\node. A release with none (the MoonBit station: scripts/station-bundle.sh) needs no Node, as
# install.sh does.
$nodeDir = $null
if (Test-Path -LiteralPath (Join-Path $new 'NODE_VERSION')) {
  $nodeVersion = (Get-Content (Join-Path $new 'NODE_VERSION') -Raw).Trim()
  $nodeDir = Join-Path $data "node\\v$nodeVersion"
  # (kept only when it is this machine's: an x64 station's Node of the same version, from before, is not)
  if (-not (Test-Path (Join-Path $nodeDir 'node.exe')) -or (PeMachine (Join-Path $nodeDir 'node.exe')) -ne $wantMachine) {
    $part = "$nodeDir.part"
    if (Test-Path $part) { Remove-Item -Recurse -Force $part }
    New-Item -ItemType Directory -Force $part | Out-Null
    # The node.exe that node on PATH runs, when it is this version: what is on PATH can be a version manager's shim.
    $own = Get-Command node.exe -ErrorAction SilentlyContinue
    $ownExe = if ($own) { try { & $own.Source -e "if (process.version === 'v$nodeVersion' && process.arch === '$nodeArch') console.log(process.execPath)" 2>$null } catch { $null } }
    # With the signed hash of node.exe (STILLFAIL_NODE_SHA256), the machine's own only when it is that very one.
    $signedNode = $env:STILLFAIL_NODE_SHA256
    if ($ownExe -and (Test-Path -LiteralPath $ownExe) -and (PeMachine $ownExe) -eq $wantMachine -and (-not $signedNode -or (Get-FileHash -Algorithm SHA256 -LiteralPath $ownExe).Hash -eq $signedNode)) {
      Copy-Item -LiteralPath $ownExe (Join-Path $part 'node.exe')
    } else {
      $nodeFile = "node-v$nodeVersion-win-$nodeArch.zip"
      Say (__SAY(cloud.install.node.download, version=$nodeVersion))
      try {
        Download "$origin/releases/node/$nodeFile" (Join-Path $tmp $nodeFile)
        if (-not $signedNode) { $want = ((Download "$origin/releases/node/$nodeFile.sha256").Content -split '\\s+')[0] }
      } catch { Fail (__SAY(cloud.install.node.failed, version=$nodeVersion; origin=$origin)) }
      if (-not $signedNode) {
        $got = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $nodeFile)).Hash
        if (-not $want -or $want -ne $got) { Fail (__SAY(cloud.install.node.mismatch, version=$nodeVersion)) }
      }
      Expand-Archive -Path (Join-Path $tmp $nodeFile) -DestinationPath (Join-Path $tmp 'node') -Force
      Copy-Item (Join-Path $tmp "node\\node-v$nodeVersion-win-$nodeArch\\node.exe") (Join-Path $part 'node.exe')
      # Signed: node.exe itself (nodejs.org's zip, as the release was signed with it).
      if ($signedNode -and (Get-FileHash -Algorithm SHA256 (Join-Path $part 'node.exe')).Hash -ne $signedNode) { Fail (__SAY(cloud.install.node.mismatch, version=$nodeVersion)) }
    }
    if ((PeMachine (Join-Path $part 'node.exe')) -ne $wantMachine -or (& (Join-Path $part 'node.exe') -v) -ne "v$nodeVersion") { Fail (__SAY(cloud.install.node.broken, version=$nodeVersion)) }
    if (Test-Path $nodeDir) { Remove-Item -Recurse -Force $nodeDir }
    Move-Item $part $nodeDir
  }
  New-Item -ItemType Directory -Force (Join-Path $new 'node') | Out-Null
  Copy-Item (Join-Path $nodeDir 'node.exe') (Join-Path $new 'node\\node.exe')
}

# Refresh persisted task/bin/admin settings under the lock so a queued installer never overwrites a preceding
# update's windows.json settings with a stale pre-lock snapshot.
$apart = @{}
try { $apart = Get-Content (Join-Path $data 'windows.json') -Raw | ConvertFrom-Json } catch {}
$task = if ($env:STILLFAIL_TASK) { $env:STILLFAIL_TASK } elseif ($apart.task) { $apart.task } else { "$productName station" }
$binApart = if ($env:STILLFAIL_BIN) { $env:STILLFAIL_BIN } elseif ($apart.bin) { $apart.bin } else { '' }
$adminRun = $Admin -or ($apart.admin -eq $true) -or ($env:STILLFAIL_ADMIN -eq '1')
$runLevel = if ($adminRun) { 'Highest' } else { 'Limited' }

# What runs now, by run\\station.json: still that launcher (a pid is reused once its process is gone).
$station = $null
$said = $null
try { $said = Get-Content (Join-Path $run 'station.json') -Raw | ConvertFrom-Json } catch {}
if ($said -and $said.pid) {
  $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$said.pid) -ErrorAction SilentlyContinue
  if ($p -and $p.Name -like 'stillfail-station*') { $station = $p }
}
$rescueDir = Join-Path $data 'rescue'
$rescueBin = Join-Path $rescueDir 'bin\\current\\stillfail-rescue.exe'
$rescueTask = "$task rescue"
# Independent out-of-band rescue daemon (station/native/rescue): installed outside $app under $data\\rescue\\bin\\current\\.
# Seeds the initial binary ONLY when missing (passing --self-check) and idempotently registers its separate scheduled task.
# Routine daily station updates NEVER overwrite an existing $rescueBin or restart an already-running rescue task.
# The subsystem of a PE file (2 GUI, 3 console), or 0 when it cannot be read.
function PeSubsystem([string]$path) {
  try {
    $fs = [IO.File]::OpenRead($path)
    try {
      $br = New-Object IO.BinaryReader($fs)
      $fs.Seek(0x3C, 'Begin') | Out-Null
      $pe = $br.ReadInt32()
      $fs.Seek($pe, 'Begin') | Out-Null
      if ($br.ReadUInt32() -ne 0x00004550) { return 0 }
      # PE signature (4) + COFF header (20), then Subsystem at offset 68 of the optional header (PE32 and PE32+).
      $fs.Seek($pe + 92, 'Begin') | Out-Null
      return [int]$br.ReadUInt16()
    } finally { $fs.Dispose() }
  } catch { return 0 }
}
# Whether this release's rescue ($src) takes the installed one's place ($installed): a console-subsystem binary (PE
# subsystem 3, before rescue was a GUI program) opens a console window on the desktop at every logon, and one for the
# other machine (an x64 station's on ARM64, installed again as ARM64's) asks for that machine's upgrades. One of the
# other machine newer than this release (its slow channel's: <versionFile> 0.1.<build>, against <buildFile>'s build)
# stays until a rescue of this machine as new comes.
function RescueTakesOver([string]$installed, [string]$src, [string]$versionFile, [string]$buildFile) {
  if ((PeSubsystem $installed) -eq 3 -and (PeSubsystem $src) -eq 2) { return $true }
  $machine = PeMachine $src
  if ($machine -eq 0 -or (PeMachine $installed) -eq $machine) { return $false }
  $have = $null; $comes = $null
  try { $have = [int64](((Get-Content -Raw -LiteralPath $versionFile).Trim()) -replace '^0\\.1\\.', '') } catch {}
  try { $comes = [int64]((Get-Content -Raw -LiteralPath $buildFile).Trim()) } catch {}
  return -not ($null -ne $have -and $null -ne $comes -and $comes -lt $have)
}

function EnsureRescue {
  if ($env:STILLFAIL_NO_RESCUE) { return }
  $rSrc = $null
  if (Test-Path -LiteralPath (Join-Path $new 'rescue\\stillfail-rescue.exe')) { $rSrc = Join-Path $new 'rescue\\stillfail-rescue.exe' }
  elseif (Test-Path -LiteralPath (Join-Path $app 'rescue\\stillfail-rescue.exe')) { $rSrc = Join-Path $app 'rescue\\stillfail-rescue.exe' }
  if (-not (Test-Path -LiteralPath $rescueBin) -and $rSrc) {
    try {
      & $rSrc --self-check | Out-Null
      if ($LASTEXITCODE -eq 0) {
        New-Item -ItemType Directory -Force (Join-Path $rescueDir 'bin\\current') | Out-Null
        $part = $rescueBin + '.part'
        Copy-Item -LiteralPath $rSrc $part -Force
        Move-Item -LiteralPath $part $rescueBin -Force
        $buildFile = if (Test-Path -LiteralPath (Join-Path $new 'BUILD')) { Join-Path $new 'BUILD' } elseif (Test-Path -LiteralPath (Join-Path $app 'BUILD')) { Join-Path $app 'BUILD' } else { $null }
        if ($buildFile) { Set-Content -Path (Join-Path $rescueDir 'VERSION') -Value ('0.1.' + (Get-Content -Raw $buildFile).Trim()) -Encoding ASCII }
      }
    } catch {}
  }
  if (-not (Test-Path -LiteralPath $rescueBin)) { return }
  # When this release's takes the installed one's place (RescueTakesOver), its task and the processes running that
  # exact file stop, the file is replaced, and the task below starts it again.
  $releaseBuild = if (Test-Path -LiteralPath (Join-Path $new 'BUILD')) { Join-Path $new 'BUILD' } else { Join-Path $app 'BUILD' }
  if ($rSrc -and (RescueTakesOver $rescueBin $rSrc (Join-Path $rescueDir 'VERSION') $releaseBuild)) {
    try {
      & $rSrc --self-check | Out-Null
      if ($LASTEXITCODE -eq 0) {
        Stop-ScheduledTask -TaskName $rescueTask -ErrorAction SilentlyContinue
        Get-CimInstance Win32_Process -Filter "Name='stillfail-rescue.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and [IO.Path]::GetFullPath($_.ExecutablePath) -eq [IO.Path]::GetFullPath($rescueBin) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Wait-Process -Id $_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue }
        $part = $rescueBin + '.part'
        Copy-Item -LiteralPath $rSrc $part -Force
        Move-Item -LiteralPath $part $rescueBin -Force
        $buildFile = if (Test-Path -LiteralPath (Join-Path $new 'BUILD')) { Join-Path $new 'BUILD' } elseif (Test-Path -LiteralPath (Join-Path $app 'BUILD')) { Join-Path $app 'BUILD' } else { $null }
        if ($buildFile) { Set-Content -Path (Join-Path $rescueDir 'VERSION') -Value ('0.1.' + (Get-Content -Raw $buildFile).Trim()) -Encoding ASCII }
      }
    } catch {}
  }
  try {
    $haveRescue = Get-ScheduledTask -TaskName $rescueTask -ErrorAction SilentlyContinue
    if (-not $haveRescue) {
      $rAct = New-ScheduledTaskAction -Execute $rescueBin -Argument ('run --data "' + $data + '"') -WorkingDirectory $rescueDir
      $rTrig = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
      $rSet = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -StartWhenAvailable
      $rPrin = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel $runLevel
      Register-ScheduledTask -TaskName $rescueTask -Action $rAct -Trigger $rTrig -Settings $rSet -Principal $rPrin -Force | Out-Null
    }
    $rInfo = Get-ScheduledTask -TaskName $rescueTask -ErrorAction SilentlyContinue
    if ($rInfo -and $rInfo.State -ne 'Running') { Start-ScheduledTask -TaskName $rescueTask -ErrorAction SilentlyContinue }
  } catch {
    Start-Process -FilePath $rescueBin -ArgumentList ('run --data "' + $data + '"') -WindowStyle Hidden -ErrorAction SilentlyContinue
  }
}

$haveTask = [bool](Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)
# Already on this release, and running as its task runs it: nothing to do (unless locally replaced).
$version = Join-Path $app 'VERSION'
# (and for this machine: an x64 station on ARM64 of the same release, installed again, becomes ARM64's)
if (-not $Token -and $station -and $haveTask -and -not (Test-Path (Join-Path $app 'OVERRIDE')) -and (Test-Path $version) -and ((Get-Content $version -Raw).Trim() -eq (Get-Content (Join-Path $new 'VERSION') -Raw).Trim()) -and (PeMachine (Join-Path $app 'mesh\\target\\release\\stillfail-station.exe')) -eq $wantMachine) {
  EnsureRescue
  Copy-Item (Join-Path $new 'CHANNEL') (Join-Path $app 'CHANNEL') -ErrorAction SilentlyContinue
  $short = (Get-Content $version -Raw).Trim().Substring(0, 7)
  Say (__SAY(cloud.install.upToDate, version=$short))
  exit 0
}

# What the scheduled task runs (registered below): a task running it already is handed over to, not registered anew.
$launch = Join-Path $app 'mesh\\target\\release\\stillfail-station-w.exe'
$arguments = 'run --app "' + $app + '" --data "' + $data + '"'
$sameTask = $false
if ($haveTask) {
  $runs = @((Get-ScheduledTask -TaskName $task).Actions)[0]
  $sameTask = [bool]($runs -and $runs.Execute -eq $launch -and $runs.Arguments -eq $arguments)
}
# The release before goes aside: its runners (agents', jobs') and the launcher go on running from there, which Windows
# lets a directory be moved but not removed for; what nothing holds any more is removed, now or at a next update.
$old = { Get-ChildItem $data -Directory -Filter 'app.old*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }
# What Swap did, kept in a table it changes (this runs as a script block, where $script: is its caller's scope).
$swap = @{ done = $false; aside = $null }
function Swap {
  & $old
  if (Test-Path $app) { $swap.aside = $app + '.old-' + (Get-Date -Format 'yyyyMMddHHmmss'); Move-Item $app $swap.aside }
  try {
    Move-Item $new $app
  } catch {
    if ($swap.aside -and -not (Test-Path -LiteralPath $app) -and (Test-Path -LiteralPath $swap.aside)) {
      Move-Item $swap.aside $app
      $swap.aside = $null
    }
    throw
  }
  $swap.done = $true
}
# A line on the running launcher's own pipe (launcher/src/run_windows.rs control_pipe): handover, drain.
function Ask([string]$op) {
  try {
    $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', ('stillfail-launcher-' + $station.ProcessId), [System.IO.Pipes.PipeDirection]::Out)
    $pipe.Connect(5000)
    $line = [Text.Encoding]::UTF8.GetBytes('{"op":"' + $op + '"}' + [char]10)
    $pipe.Write($line, 0, $line.Length)
    $pipe.Flush()
    $pipe.Dispose()
    return $true
  } catch {
    return $false
  }
}
function Said { try { Get-Content (Join-Path $run 'station.json') -Raw | ConvertFrom-Json } catch { $null } }
function HandoffWhy {
  # A new station may know why it could not start; an older launcher only records its exit code.
  $detail = Get-Content (Join-Path $run 'handoff-error') -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
  if ($detail) { return $detail.Trim() }
  $why = Get-Content (Join-Path $run 'handoff-failed') -Raw -ErrorAction SilentlyContinue
  if ($why) { return $why.Trim() }
  return ''
}

# Back up the existing Scheduled Task XML BEFORE the first Swap (including a handoff attempt that may later fall
# through to non-handoff restart) so export failure aborts cleanly while the previous station is untouched.
$prevTaskXml = $null
if ($haveTask) {
  try {
    $prevTaskXml = Export-ScheduledTask -TaskName $task -ErrorAction Stop
  } catch {
    Fail ('failed to export existing scheduled task before update: ' + $_.Exception.Message)
  }
}

# Handed over without stopping (as install.sh does): the new release goes where the old one was, and the launcher,
# which stays, starts it beside the one serving; that one hands its sessions over once the new one is up, and the
# station's ports stay the launcher's throughout. Said done when station.json says a new start of the same launcher.
$handed = ''
if (-not $Token -and $station -and $sameTask -and $said.handoff -eq 1) {
  $started = $said.startedAt
  Remove-Item (Join-Path $run 'handoff-failed') -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $run 'handoff-error') -ErrorAction SilentlyContinue
  Step 'handoff'
  Say (__SAY(cloud.install.handoff.start))
  Swap
  if (Ask 'handover') {
    # The new one's 60 s to be ready and 90 s to take over (launcher/src/lifecycle.rs Times), and some.
    $deadline = (Get-Date).AddSeconds(180)
    while ((Get-Date) -lt $deadline) {
      Start-Sleep 1
      $now = Said
      if ($now -and $now.startedAt -ne $started) {
        # The same launcher, or the release's that took its place (renewedFrom: station/native/launcher/src/run_windows.rs):
        # handed over. Another: it went down mid-way and its task started the new release.
        $handed = if ($now.pid -eq $said.pid -or $now.renewedFrom -eq $said.pid) { 'yes' } else { 'restarted' }
        break
      }
      if (Test-Path (Join-Path $run 'handoff-failed')) { break }
    }
  }
  if (-not $handed) {
    $why = HandoffWhy
    $now = Said
    if ($why -and $swap.aside -and (Get-Process -Id $station.ProcessId -ErrorAction SilentlyContinue) -and $now -and $now.startedAt -eq $started) {
      # The new release did not come up or take over, and the station is the launcher it was: the release before goes
      # back, for the Node serving on it (one that did not get ready) or the one the launcher starts after a while (one
      # that did not take over, its old one gone; Times::rollback). A move that fails leaves a release in place.
      $why = $why.Trim()
      $failed = $app + '.failed'
      Remove-Item $failed -Recurse -Force -ErrorAction SilentlyContinue
      try {
        Move-Item $app $failed
        Move-Item $swap.aside $app
      } catch {
        if (-not (Test-Path $app) -and (Test-Path $failed)) { Move-Item $failed $app }
        throw
      }
      Remove-Item $failed -Recurse -Force -ErrorAction SilentlyContinue
      Fail (__SAY(cloud.install.handoff.keptOld, why=$why))
    }
    if ($why) { $why = $why.Trim(); [Console]::Error.WriteLine(__SAY(cloud.install.handoff.failed, why=$why)) }
    else { [Console]::Error.WriteLine(__SAY(cloud.install.handoff.noAnswer)) }
  }
}

# By <app> in their command lines: the release's, and one moved aside (app.old-…) on a handover or rollback.
$ours = { Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($app) -and $_.Name -in 'node.exe', 'stillfail-station.exe', 'stillfail-station-w.exe', 'stillfail-reader.exe', 'stillfail-pion.exe', 'stillfail-station-pion.exe', 'stillfail-cli.exe' } }
$prevStarted = if ($said) { $said.startedAt } else { $null }
$hadPrevTask = $haveTask
$registeredNewTask = $false
$stoppedPrev = $false

function CleanupOld {
  & $old
  Remove-Item -LiteralPath (Join-Path $data 'app.before-replace') -Recurse -Force -ErrorAction SilentlyContinue
  # The Nodes no release here runs on any more: all of them once it runs on none.
if ($nodeDir) {
  Get-ChildItem (Join-Path $data 'node') -Directory -ErrorAction SilentlyContinue | Where-Object { $_.FullName -ne $nodeDir } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
} else {
  Remove-Item -LiteralPath (Join-Path $data 'node') -Recurse -Force -ErrorAction SilentlyContinue
}
}

function RollbackRestart([string]$why) {
  if (($swap.aside -and (Test-Path -LiteralPath $swap.aside)) -or $stoppedPrev) {
    if ($haveTask -or $registeredNewTask) { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue }
    & $ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if (-not $hadPrevTask -and $registeredNewTask) {
      Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    }
    if ($swap.aside -and (Test-Path -LiteralPath $swap.aside)) {
      $failed = $app + '.failed'
      Remove-Item -LiteralPath $failed -Recurse -Force -ErrorAction SilentlyContinue
      try {
        Move-Item -LiteralPath $app -Destination $failed
        Move-Item -LiteralPath $swap.aside -Destination $app
        Remove-Item -LiteralPath $failed -Recurse -Force -ErrorAction SilentlyContinue
      } catch {
        if (-not (Test-Path -LiteralPath $app) -and (Test-Path -LiteralPath $failed)) { Move-Item -LiteralPath $failed -Destination $app -ErrorAction SilentlyContinue }
        Fail ($why + '; rollback could not restore previous release at ' + $swap.aside + ': ' + $_.Exception.Message)
      }
    }
    $restartErr = $null
    $restarted = $false
    if ($prevTaskXml) {
      try {
        Register-ScheduledTask -TaskName $task -Xml $prevTaskXml -Force | Out-Null
        Start-ScheduledTask -TaskName $task
        $restarted = $true
      } catch {
        $restartErr = $_.Exception.Message
      }
    }
    if (-not $restarted) {
      $prevLaunch = Join-Path $app 'mesh\\target\\release\\stillfail-station-w.exe'
      if (-not (Test-Path -LiteralPath $prevLaunch)) { $prevLaunch = Join-Path $app 'mesh\\target\\release\\stillfail-station.exe' }
      if (Test-Path -LiteralPath $prevLaunch) {
        try {
          $rbProc = Start-Process -FilePath $prevLaunch -ArgumentList $arguments -WindowStyle Hidden -PassThru
          Start-Sleep -Milliseconds 300
          if ($rbProc -and $rbProc.HasExited) {
            $restartErr = 'restored launcher exited (' + $rbProc.ExitCode + ')'
          } else {
            $restarted = $true
          }
        } catch {
          $restartErr = $_.Exception.Message
        }
      } elseif (-not $restartErr) {
        $restartErr = 'previous launcher binary not found'
      }
    }
    if ($restarted) {
      Fail (__SAY(cloud.install.restart.rolledBack, why=$why))
    }
    Fail ($why + '; restored previous release at ' + $app + ' but restarting it failed: ' + $restartErr)
  }
  Fail $why
}

if (-not $handed) {
  # Restarted once no turn runs (at most 10 minutes; it takes no new ones meanwhile), where the launcher drains.
  if ($station -and $said.drain -eq 1 -and -not $env:STILLFAIL_NO_DRAIN) {
    Remove-Item (Join-Path $run 'drained') -ErrorAction SilentlyContinue
    if (Ask 'drain') {
      Step 'drain'
      Say (__SAY(cloud.install.drain))
      $deadline = (Get-Date).AddSeconds(630)
      while ((Get-Date) -lt $deadline -and -not (Test-Path (Join-Path $run 'drained')) -and (Get-Process -Id $station.ProcessId -ErrorAction SilentlyContinue)) { Start-Sleep 1 }
    }
  }
  # Stopped before its files are replaced: the launcher ended (its task too), and the station, its control pipe closed,
  # stops by itself; whatever of it is left after 30 s is ended.
  Step 'restart'
  if ($station -or $haveTask) {
    $stoppedPrev = $true
    Say (__SAY(cloud.install.win.stopping))
    if ($haveTask) { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue }
    if ($station) { Stop-Process -Id $station.ProcessId -Force -ErrorAction SilentlyContinue }
    $deadline = (Get-Date).AddSeconds(30)
    while ((& $ours) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
    & $ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $verifyDeadline = (Get-Date).AddSeconds(5)
    while ((& $ours) -and (Get-Date) -lt $verifyDeadline) { Start-Sleep -Milliseconds 250 }
    $left = @(& $ours)
    if ($left.Count -gt 0) {
      $pids = ($left | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ', '
      [Console]::Error.WriteLine(__SAY(cloud.install.win.stillRunning, product=$product; pids=$pids))
    }
  }
  if (-not $swap.done) {
    try { Swap } catch {
      if ($stoppedPrev -or ($swap.aside -and (Test-Path -LiteralPath $swap.aside))) {
        RollbackRestart ('failed to stage new release: ' + $_.Exception.Message)
      }
      throw
    }
  }
}

# Where a .cmd names a path (station/src/platform/windows.ts cmdPath, the same rule): cmd reads the file in the
# console's code page, not as UTF-8, so a path with other than ASCII in it (C:\\Users\\张三\\…) is named through the
# variable it is under (%USERPROFILE%\\…), which cmd expands as it runs; $null when under none.
function CmdPath([string]$path) {
  if ($path -cnotmatch '[^ -~]') { return $path }
  $best = $null
  foreach ($name in 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'PUBLIC') {
    $dir = [Environment]::GetEnvironmentVariable($name)
    if (-not $dir) { continue }
    $dir = $dir.TrimEnd('\\', '/')
    if ($path.Length -lt $dir.Length -or -not $path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) { continue }
    $rest = $path.Substring($dir.Length)
    if ($rest -ne '' -and $rest[0] -ne '\\' -and $rest[0] -ne '/') { continue }
    if ($rest -cmatch '[^ -~]') { continue }
    if (-not $best -or $dir.Length -gt $best.length) { $best = @{ name = $name; rest = $rest; length = $dir.Length } }
  }
  if ($best) { return '%' + $best.name + '%' + $best.rest }
  return $null
}
# A .cmd that runs $target with its arguments: the path as CmdPath names it; under no such variable, written in the
# system's OEM code page (cmd's) when that can say it; else refused, rather than a command that runs nothing. Another
# product's command first sets its own data directory, which the release's command does not default to, unless the
# caller set one (as bin/stillfail keeps one it is given); named as CmdPath names it too, so a home with other than
# ASCII in its path gets the same ASCII file as still.fail's.
function WriteCmd([string]$file, [string]$target) {
  $own = { param([string]$dir) if ($product -ne 'stillfail') { '@setlocal' + [char]13 + [char]10 + '@if not defined STILLFAIL_DATA set "STILLFAIL_DATA=' + $dir + '"' + [char]13 + [char]10 } else { '' } }
  $named = CmdPath $target
  $namedData = if ($product -ne 'stillfail') { CmdPath $data } else { '' }
  if ($named -and $null -ne $namedData) { Set-Content -Path $file -Encoding ASCII -Value ((& $own $namedData) + '@"' + $named + '" %*'); return }
  $said = (& $own $data) + '@"' + $target + '" %*'
  $oem = [Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
  if ($oem.GetString($oem.GetBytes($said)) -cne $said) { throw (__SAY(cloud.install.win.cmdPath, path=$target)) }
  [IO.File]::WriteAllText($file, $said + [char]13 + [char]10, $oem)
}

# The command: ~\\.local\\bin\\stillfail.cmd, that directory on the user's PATH.
$bin = if ($binApart) { $binApart } else { Join-Path $env:USERPROFILE '.local\\bin' }
try {
  New-Item -ItemType Directory -Force $bin | Out-Null
  WriteCmd (Join-Path $bin "$product.cmd") (Join-Path $app 'bin\\stillfail.cmd')
  $kept = @{}
  if ($task -ne "$productName station") { $kept.task = $task }
  if ($binApart) { $kept.bin = $binApart }
  if ($adminRun) { $kept.admin = $true }
  if ($kept.Count -gt 0) { $kept | ConvertTo-Json | Set-Content -Path (Join-Path $data 'windows.json') -Encoding UTF8 }
  else { Remove-Item (Join-Path $data 'windows.json') -ErrorAction SilentlyContinue }
  # Installed again after stillfail uninstall (or the app's 卸载本机 Station): no longer said so.
  Remove-Item (Join-Path $data 'uninstalled') -ErrorAction SilentlyContinue
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $binApart -and -not (($userPath -split ';') -contains $bin)) {
    [Environment]::SetEnvironmentVariable('Path', ((@($bin) + @($userPath -split ';' | Where-Object { $_ })) -join ';'), 'User')
    Say (__SAY(cloud.install.win.pathAdded, dir=$bin))
  }
} catch {
  if (-not $handed -and $swap.aside -and (Test-Path -LiteralPath $swap.aside)) { RollbackRestart ('post-swap setup failed: ' + $_.Exception.Message) }
  Fail $_.Exception.Message
}

if ($Token) {
  Say (__SAY(cloud.install.join))
  $pin = if ($Lock) { @('--lock', $Lock) } else { @() }
  if ($Rig) { $pin += @('--rig', $Rig.Substring(4)) }
  try {
    & (Join-Path $app 'mesh\\target\\release\\stillfail-station.exe') enroll $origin $Token --stay --data $data @pin
    $enrollCode = $LASTEXITCODE
  } catch {
    if ($swap.aside -and (Test-Path -LiteralPath $swap.aside)) { RollbackRestart ('enroll failed: ' + $_.Exception.Message) }
    throw
  }
  if ($enrollCode -ne 0) {
    if ($swap.aside -and (Test-Path -LiteralPath $swap.aside)) { RollbackRestart ('enroll exited with ' + $enrollCode) }
    exit $enrollCode
  }
}

# At sign-in, with no window; started again a minute after it ends (the launcher itself starts its station again). A
# station handed over runs on as its task started it.
$taskSaid = __SAY(cloud.install.win.task, task=$task)
if (-not $handed) {
  $startedProc = $null
  $usedTask = $false
  try {
    $action = New-ScheduledTaskAction -Execute $launch -Argument $arguments -WorkingDirectory $data
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -StartWhenAvailable
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel $runLevel
    Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
    $registeredNewTask = $true
    Start-ScheduledTask -TaskName $task
    $usedTask = $true
  } catch {
    $why = $_.Exception.Message
    [Console]::Error.WriteLine(__SAY(cloud.install.win.taskFailed, why=$why))
    try {
      $startedProc = Start-Process -FilePath $launch -ArgumentList $arguments -WindowStyle Hidden -PassThru
      $null = $startedProc.Handle
    } catch {
      RollbackRestart $_.Exception.Message
    }
    $taskSaid = $null
  }
  if ($swap.aside -and (Test-Path -LiteralPath $swap.aside)) {
    $waitSec = if ($env:STILLFAIL_START_WAIT_SEC) { [int]$env:STILLFAIL_START_WAIT_SEC } else { 150 }
    $deadline = (Get-Date).AddSeconds($waitSec)
    $healthy = $false
    while ((Get-Date) -lt $deadline) {
      $now = Said
      if ($now -and $now.startedAt -and ($now.startedAt -ne $prevStarted) -and $now.pid -and (Get-Process -Id $now.pid -ErrorAction SilentlyContinue)) {
        $healthy = $true
        break
      }
      if ($startedProc -and $startedProc.HasExited) {
        RollbackRestart ('station exited prematurely with code ' + $startedProc.ExitCode)
      }
      Start-Sleep -Milliseconds 500
    }
    if (-not $healthy) {
      RollbackRestart 'station failed to become ready after restart'
    }
  }
}
CleanupOld
EnsureRescue

Say ''
if ($handed -eq 'yes') { Say (__SAY(cloud.install.updated)) } else { Say (__SAY(cloud.install.installed)) }
Say ('  ' + __SAY(cloud.install.win.where.app, app=$app))
Say ('  ' + __SAY(cloud.install.where.data, data=$data))
Say ('  ' + __SAY(cloud.install.where.status))
if ($taskSaid) { Say ('  ' + $taskSaid) }
if (-not (Test-GitBash)) {
  Say ''
  Say (__SAY(cloud.install.win.noGit))
  # (winget there: the one line that installs it, said, never run unasked)
  if (Get-Command winget -ErrorAction SilentlyContinue) { Say ('  ' + __SAY(cloud.install.win.noGitWinget)) }
}
$missing = @()
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { $missing += 'Claude Code' }
if (-not (Get-Command codex -ErrorAction SilentlyContinue)) { $missing += 'Codex' }
if ($missing.Count -gt 0) {
  $list = ' ' + ($missing -join ', ')
  Say ''
  Say (__SAY(cloud.install.agents.missing, missing=$list))
  Say ('  ' + __SAY(cloud.install.win.agents.claude))
  Say ('  ' + __SAY(cloud.install.win.agents.codex))
  Say (__SAY(cloud.install.agents.signIn))
}
} finally {
  if ($installLock) {
    try { $installLock.Dispose() } catch {}
    Remove-Item -LiteralPath $lockDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
`;
