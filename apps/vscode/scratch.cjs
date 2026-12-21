const { AsyncLocalStorage } = require('node:async_hooks');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const { join, win32 } = require('node:path');
const { promisify } = require('node:util');
const { checkPath } = require('./sources.cjs');
const { QueryError } = require('./sql-policy.cjs');

// Windows PowerShell 5.1 provides the .NET Framework overload that sets the
// security descriptor at creation. No shell interpolation, profiles or modules.
// Restrict both the directory and its child files before writing any data.
const createPrivate = String.raw`
$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
$path = $env:GP_SCRATCH
$parent = [IO.Path]::GetDirectoryName($path)
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw 'volume' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sidType = [Security.Principal.SecurityIdentifier]
$trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
$rights = [Security.AccessControl.FileSystemRights]
$base = [IO.Directory]::GetAccessControl($parent)
if ($trusted -notcontains $base.GetOwner($sidType).Value) { throw 'owner' }
$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($base.GetSecurityDescriptorBinaryForm(), 0)
if ($null -eq $descriptor.DiscretionaryAcl) { throw 'unrestricted' }
$danger = $rights::DeleteSubdirectoriesAndFiles -bor $rights::ChangePermissions -bor $rights::TakeOwnership -bor $rights::Delete
foreach ($ace in $base.GetAccessRules($true, $true, $sidType)) {
  if ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
  if ($ace.AccessControlType -eq 'Allow' -and ($ace.FileSystemRights -band $danger) -and
      $trusted -notcontains $ace.IdentityReference.Value) { throw 'parent' }
}
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$acl.SetOwner($sid)
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, $rights::FullControl, $inherit, 'None', 'Allow')
$acl.AddAccessRule($rule)
if ([IO.Directory]::Exists($path)) { throw 'exists' }
$dir = [IO.Directory]::CreateDirectory($path, $acl)
if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'redirect' }
$actual = $dir.GetAccessControl()
$rules = $actual.GetAccessRules($true, $true, $sidType)
if (!$actual.AreAccessRulesProtected -or $actual.GetOwner($sidType).Value -ne $sid.Value -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne $rights::FullControl -or
    $rules[0].InheritanceFlags -ne $inherit -or $rules[0].PropagationFlags -ne 'None') { throw 'acl' }
[Console]::Write('protected')
`;

async function windowsDirectory(parent, prefix) {
  const system = process.env.SystemRoot;
  if (!/^[a-z]:\\/i.test(system ?? '')) throw new QueryError('private-storage');
  const cwd = win32.join(system, 'System32');
  const exe = win32.join(cwd, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const path = join(parent, prefix + randomUUID());
  const { stdout } = await promisify(execFile)(exe,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', createPrivate], {
      cwd, windowsHide: true, timeout: 8000, maxBuffer: 16384,
      env: { SystemRoot: system, WINDIR: system, SystemDrive: system.slice(0, 2), GP_SCRATCH: path },
    });
  if (stdout !== 'protected') throw new QueryError('private-storage');
  return path;
}

async function createScratch(kind, base = os.platform() === 'win32' ? process.env.LOCALAPPDATA : os.tmpdir()) {
  if (!base) throw new QueryError('snapshot');
  checkPath(base);
  const parent = await fs.realpath(base);
  checkPath(parent);
  const prefix = 'goose-parade-' + kind + '-';
  if (process.platform !== 'win32') return fs.mkdtemp(join(parent, prefix));
  try {
    return await windowsDirectory(parent, prefix);
  } catch {
    // Never retry in an inherited or shared directory. No data was written.
    throw new QueryError('private-storage');
  }
}

// Keep the original error (or committed success) even when cleanup fails.
// Nested input and output scopes report at most one warning per operation.
const cleanup = new AsyncLocalStorage();

function markSaved() {
  const state = cleanup.getStore();
  if (state) state.saved = true;
}

async function withCleanupWarning(operation, warn) {
  const state = { failed: false, saved: false };
  try {
    return await cleanup.run(state, operation);
  } finally {
    if (state.failed) {
      // A closed UI must not change the result of a completed operation.
      try { Promise.resolve(warn(state.saved)).catch(() => {}); } catch {}
    }
  }
}

async function removeScratch(directory) {
  try {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    const state = cleanup.getStore();
    if (state) state.failed = true;
  }
}

module.exports = { createScratch, removeScratch, markSaved, withCleanupWarning };
