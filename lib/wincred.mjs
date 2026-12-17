// Windows Credential Manager reader/writer for the Quick desktop app's
// stored session. The app persists its OAuth session as generic credentials
// named `quickwork-<provider>-<profile>`; blobs larger than ~2.5 KB are split
// into `…_chunk_N` entries behind a {__chunks__, __sha__} manifest. Values are
// UTF-16LE JSON — readable by the owning user via CredRead, no DPAPI step.
//
// Look up one named profile. The target and any refreshed session travel on
// stdin so neither is interpreted as PowerShell or written to a temp file.
import { execFile } from 'node:child_process'

const PS_INPUT = String.raw`
$ErrorActionPreference = 'Stop'
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$Target = $reader.ReadLine()
`

const PS_READ = PS_INPUT + String.raw`
$src = @'
using System;
using System.Runtime.InteropServices;
public class CM {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type;
    public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
  public static string Read(string t) {
    IntPtr p; if (!CredRead(t, 1, 0, out p)) return null;
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      var b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, b.Length);
      return System.Text.Encoding.Unicode.GetString(b);
    } finally {
      CredFree(p);
    }
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$json = [CM]::Read($Target)
if ($null -eq $json) { return }
if ($json -match '"__chunks__"\s*:\s*(\d+)') {
  $n = [int]$Matches[1]; $sb = New-Object Text.StringBuilder
  for ($i = 0; $i -lt $n; $i++) {
    $part = [CM]::Read($Target + '_chunk_' + $i)
    if ($null -eq $part) { return }
    [void]$sb.Append($part)
  }
  $json = $sb.ToString()
}
try { $obj = $json | ConvertFrom-Json } catch { return }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[pscustomobject]@{ target = $Target; data = $obj } | ConvertTo-Json -Depth 8 -Compress
`

const PS_WRITE = PS_INPUT + String.raw`
$json = $reader.ReadToEnd()
$src = @'
using System;
using System.Runtime.InteropServices;
public class CMW {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type;
    public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredWrite(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  public static bool Exists(string t) { IntPtr p; bool ok = CredRead(t, 1, 0, out p); if (ok) CredFree(p); return ok; }
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
  public static bool Write(string t, byte[] blob) {
    if (blob.Length > 2560) return false;
    var c = new CREDENTIAL();
    c.Type = 1; c.TargetName = t; c.UserName = "session"; c.Persist = 2;
    c.CredentialBlobSize = blob.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(blob.Length);
    Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length);
    bool ok = CredWrite(ref c, 0);
    Marshal.FreeHGlobal(c.CredentialBlob);
    return ok;
  }
  public static bool Delete(string t) { return CredDelete(t, 1, 0); }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($json))).Replace('-','').ToLower()
# CredWrite blobs cap at 2560 bytes; chunk the UTF-16 payload at 2400 bytes
# (1200 code units), never splitting a surrogate pair.
$chars = $json.ToCharArray()
$maxChars = 1200
$parts = @()
$pos = 0
while ($pos -lt $chars.Length) {
  $len = [Math]::Min($maxChars, $chars.Length - $pos)
  if ($pos + $len -lt $chars.Length) {
    $u = [int][char]$chars[$pos + $len - 1]
    if ($u -ge 0xD800 -and $u -le 0xDBFF) { $len -= 1 }
  }
  if ($len -lt 1) { $len = [Math]::Min(2, $chars.Length - $pos) }
  $parts += ,([Text.Encoding]::Unicode.GetBytes(-join $chars[$pos..($pos + $len - 1)]))
  $pos += $len
}
$manifest = ('{"__chunks__": ' + $parts.Count + ', "__sha__": "' + $sha + '"}')
function Write-Target([string]$t) {
  for ($i = 0; $i -lt $parts.Count; $i++) {
    if (![CMW]::Write($t + '_chunk_' + $i, $parts[$i])) { throw 'Quick session chunk write failed' }
  }
  if (![CMW]::Write($t, [Text.Encoding]::Unicode.GetBytes($manifest))) { throw 'Quick session write failed' }
  for ($i = $parts.Count; $i -lt 16; $i++) { [void][CMW]::Delete($t + '_chunk_' + $i) }
}
Write-Target $Target
# The app keeps a session@-prefixed twin of the same blob; update it too so
# whichever component reads it sees the rotated tokens.
$twin = 'session@' + $Target
if ([CMW]::Exists($twin)) { Write-Target $twin }
Write-Output 'ok'
`

const encode = (script) => Buffer.from(script, 'utf16le').toString('base64')

function runPs(script, target, json = '') {
  return new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encode(script)],
      { timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(new Error('Quick credential operation failed'))
        resolve(stdout)
      })
    child.stdin.on('error', reject)
    child.stdin.end(target + '\n' + json, 'utf8')
  })
}

let cache = null

/** Parse the PowerShell reader's stdout into normalized [{target, data}]. */
export function parseCredentialsOutput(text) {
  const trimmed = (text || '').trim()
  if (!trimmed || trimmed === '[]') return []
  let parsed
  try { parsed = JSON.parse(trimmed) } catch { return [] }
  // PowerShell 5.1 serializes a multi-item ArrayList as {"value":[...],"Count":N}
  // instead of a bare array; unwrap that envelope when present.
  if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.value)) parsed = parsed.value
  return (Array.isArray(parsed) ? parsed : [parsed])
    .filter((c) => c && typeof c === 'object' && c.target && c.data?.refresh_token)
}

function isQuickTarget(target) {
  return typeof target === 'string' && /^quickwork-[a-z0-9][a-z0-9._-]*-[a-z0-9][a-z0-9._-]*$/i.test(target) && !/_chunk_/i.test(target)
}

/** Keep only the selected profile cached, including any token rotation. */
export async function readQuickCredential(target, { fresh = false } = {}) {
  if (process.platform !== 'win32' || !isQuickTarget(target)) return null
  if (!fresh && cache?.target === target) return cache.data
  const out = await runPs(PS_READ, target)
  cache = parseCredentialsOutput(out).find((c) => c.target === target)
  return cache?.data ?? null
}

/**
 * Write a refreshed session blob back to the same credential target so the
 * desktop app keeps working with the rotated tokens. `data` must be the full
 * session JSON object the app expects (we persist our normalized record —
 * extra fields are harmless to the app's reader, missing required ones are
 * not; callers pass through the original blob merged with new tokens).
 */
export async function writeQuickCredential(target, data) {
  if (process.platform !== 'win32' || !isQuickTarget(target)) return false
  const out = await runPs(PS_WRITE, target, JSON.stringify(data))
  if (out.trim() !== 'ok') return false
  if (cache?.target === target) cache = { target, data }
  return true
}
