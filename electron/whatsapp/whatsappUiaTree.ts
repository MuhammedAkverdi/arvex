import { spawn } from 'node:child_process';
import path from 'node:path';

/**
 * v0.5.2 WhatsApp conversation READER over raw Windows UI Automation (read-only).
 *
 * WHY THIS EXISTS. The Windows bridge's ui_snapshot caps depth at 20 and role-filters the tree. In
 * WhatsApp Desktop (WebView2) the message rows are DataItems at raw depth ~22 and their text nodes
 * sit at ~25-30, so the snapshot always cut the text off (observed: "rows without Text", markers
 * appearing only by accident). A single UIA cache request over the RAW view of the WhatsApp window
 * returns the full rendered tree in ~20-150 ms, including while WhatsApp is in the background.
 *
 * SAFETY. The helper script is a fixed constant (no caller input is ever interpolated), run as
 * `powershell -EncodedCommand`. It only reads Name, ControlType and BoundingRectangle. It never
 * requests ValuePattern (so the composer draft is never read), never invokes a pattern, never
 * focuses, clicks, types or scrolls. Output is bounded and parsed strictly; nothing is logged.
 *
 * IDENTITY. Exactly one `msedgewebview2` top-level window titled "...WhatsApp..." whose PARENT
 * process is `WhatsApp.Root.exe` (the Store app shell). Anything else is refused.
 */

export const UIA_MAX_NODES = 5_000;
export const UIA_MAX_NAME_CHARS = 4_000;
const UIA_TIMEOUT_MS = 15_000;
const UIA_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface UiaNode {
  role: string;
  /** Accessible name (bounded). PRIVATE user content: never log it. */
  name: string;
  depth: number;
  /** Index of the parent node in the flat list, or -1 for the root. */
  parent: number;
  /** Screen rectangle, or null when UIA reports it empty (off-screen / virtual). Internal only. */
  rect: { x: number; y: number; w: number; h: number } | null;
}

export type UiaTreeResult =
  | { status: 'OK'; nodes: UiaNode[]; truncated: boolean }
  | { status: 'NOT_AVAILABLE' }
  | { status: 'NOT_WHATSAPP' }
  | { status: 'AMBIGUOUS_TARGET'; candidates: number }
  | { status: 'FAILED'; code: 'TIMEOUT' | 'TOOL_FAILED' | 'INVALID_RESPONSE' };

/** Port used by the read service. The only operation is "read the WhatsApp tree". */
export interface WhatsAppConversationReader {
  readTree(): Promise<UiaTreeResult>;
}

/** Fixed read-only helper. Parameters are constants of this module, never caller input. */
export const UIA_READ_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Emit($o) { [Console]::Out.Write(($o | ConvertTo-Json -Compress -Depth 6)); exit 0 }
try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $wins = @(Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -like '*WhatsApp*' })
  if ($wins.Count -eq 0) { Emit @{ status = 'NOT_AVAILABLE' } }
  $owned = @($wins | Where-Object {
    $c = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $_.Id)
    $p = if ($c) { Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.ParentProcessId) } else { $null }
    $p -and $p.Name -eq 'WhatsApp.Root.exe'
  })
  if ($owned.Count -eq 0) { Emit @{ status = 'NOT_WHATSAPP' } }
  if ($owned.Count -gt 1) { Emit @{ status = 'AMBIGUOUS_TARGET'; candidates = $owned.Count } }
  $AE = [System.Windows.Automation.AutomationElement]
  $root = $AE::FromHandle($owned[0].MainWindowHandle)
  $cr = New-Object System.Windows.Automation.CacheRequest
  $cr.TreeFilter = [System.Windows.Automation.Automation]::RawViewCondition
  $cr.TreeScope = [System.Windows.Automation.TreeScope]::Subtree
  $cr.Add($AE::NameProperty); $cr.Add($AE::ControlTypeProperty); $cr.Add($AE::BoundingRectangleProperty)
  $cr.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::None
  $cr.Push()
  try { $tree = $root.GetUpdatedCache($cr) } finally { $cr.Pop() }
  $nodes = New-Object System.Collections.Generic.List[object]
  $truncated = $false
  $stack = New-Object System.Collections.Stack
  $stack.Push(@($tree, 0, -1))
  while ($stack.Count -gt 0) {
    if ($nodes.Count -ge __MAX_NODES__) { $truncated = $true; break }
    $item = $stack.Pop(); $el = $item[0]
    $name = [string]$el.Cached.Name
    if ($name.Length -gt __MAX_NAME__) { $name = $name.Substring(0, __MAX_NAME__) }
    $b = $el.Cached.BoundingRectangle
    $rect = $null
    if (-not $b.IsEmpty -and -not [double]::IsInfinity($b.X)) { $rect = @([int]$b.X, [int]$b.Y, [int]$b.Width, [int]$b.Height) }
    $index = $nodes.Count
    $nodes.Add(@(($el.Cached.ControlType.ProgrammaticName -replace '^ControlType\.', ''), $name, $item[1], $item[2], $rect))
    $kids = $el.CachedChildren
    if ($kids) { for ($i = $kids.Count - 1; $i -ge 0; $i--) { $stack.Push(@($kids[$i], ($item[1] + 1), $index)) } }
  }
  Emit @{ status = 'OK'; truncated = $truncated; nodes = $nodes.ToArray() }
} catch {
  Emit @{ status = 'FAILED'; code = 'TOOL_FAILED' }
}
`
  .replace(/__MAX_NODES__/g, String(UIA_MAX_NODES))
  .replace(/__MAX_NAME__/g, String(UIA_MAX_NAME_CHARS));

const ROLE_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

/** Strict parse of the helper's JSON. Anything malformed => null (fail closed). */
export function parseUiaOutput(raw: string): UiaTreeResult | null {
  let data: unknown;
  try {
    data = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const o = data as Record<string, unknown>;
  switch (o.status) {
    case 'NOT_AVAILABLE':
    case 'NOT_WHATSAPP':
      return { status: o.status };
    case 'AMBIGUOUS_TARGET':
      return Number.isInteger(o.candidates) && (o.candidates as number) > 1 ? { status: 'AMBIGUOUS_TARGET', candidates: o.candidates as number } : null;
    case 'FAILED':
      return { status: 'FAILED', code: 'TOOL_FAILED' };
    case 'OK':
      break;
    default:
      return null;
  }
  if (typeof o.truncated !== 'boolean' || !Array.isArray(o.nodes) || o.nodes.length === 0 || o.nodes.length > UIA_MAX_NODES) return null;
  const nodes: UiaNode[] = [];
  for (let i = 0; i < o.nodes.length; i += 1) {
    const n = o.nodes[i];
    if (!Array.isArray(n) || n.length !== 5) return null;
    const [role, name, depth, parent, rect] = n as unknown[];
    if (typeof role !== 'string' || !ROLE_PATTERN.test(role)) return null;
    if (typeof name !== 'string' || name.length > UIA_MAX_NAME_CHARS) return null;
    if (!Number.isInteger(depth) || (depth as number) < 0) return null;
    // tree order: the parent always precedes its child and is exactly one level up
    if (!Number.isInteger(parent) || (parent as number) >= i || (parent as number) < -1) return null;
    if ((parent as number) === -1 ? depth !== 0 || i !== 0 : nodes[parent as number].depth !== (depth as number) - 1) return null;
    let box: UiaNode['rect'] = null;
    if (rect !== null) {
      if (!Array.isArray(rect) || rect.length !== 4 || !rect.every((v) => Number.isFinite(v))) return null;
      box = { x: rect[0] as number, y: rect[1] as number, w: rect[2] as number, h: rect[3] as number };
    }
    nodes.push({ role, name, depth: depth as number, parent: parent as number, rect: box });
  }
  return { status: 'OK', nodes, truncated: o.truncated };
}

export interface SpawnLike {
  (command: string, args: readonly string[], options: { windowsHide: boolean; stdio: ['ignore', 'pipe', 'pipe'] }): {
    stdout: { on(event: 'data', cb: (chunk: Buffer) => void): void };
    stderr: { on(event: 'data', cb: (chunk: Buffer) => void): void };
    on(event: 'error' | 'close', cb: (arg?: unknown) => void): void;
    kill(): void;
  };
}

export function powershellPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function uiaHelperArgs(): string[] {
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(UIA_READ_SCRIPT, 'utf16le').toString('base64')];
}

/** Local, read-only reader: one short-lived PowerShell helper per read. */
export function createUiaConversationReader(options: { spawnImpl?: SpawnLike; timeoutMs?: number; platform?: string } = {}): WhatsAppConversationReader {
  const spawnImpl = options.spawnImpl ?? (spawn as unknown as SpawnLike);
  const timeoutMs = options.timeoutMs ?? UIA_TIMEOUT_MS;
  const platform = options.platform ?? process.platform;
  return {
    readTree(): Promise<UiaTreeResult> {
      if (platform !== 'win32') return Promise.resolve({ status: 'NOT_AVAILABLE' });
      return new Promise((resolve) => {
        let settled = false;
        let bytes = 0;
        const chunks: Buffer[] = [];
        const finish = (result: UiaTreeResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        let child: ReturnType<SpawnLike>;
        try {
          child = spawnImpl(powershellPath(), uiaHelperArgs(), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch {
          resolve({ status: 'FAILED', code: 'TOOL_FAILED' });
          return;
        }
        const timer = setTimeout(() => {
          child.kill();
          finish({ status: 'FAILED', code: 'TIMEOUT' });
        }, timeoutMs);
        child.stdout.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > UIA_MAX_OUTPUT_BYTES) {
            child.kill();
            finish({ status: 'FAILED', code: 'INVALID_RESPONSE' });
            return;
          }
          chunks.push(chunk);
        });
        child.stderr.on('data', () => {}); // never surfaced: may echo content
        child.on('error', () => finish({ status: 'FAILED', code: 'TOOL_FAILED' }));
        child.on('close', () => finish(parseUiaOutput(Buffer.concat(chunks).toString('utf8')) ?? { status: 'FAILED', code: 'INVALID_RESPONSE' }));
      });
    },
  };
}
