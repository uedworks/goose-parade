const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { join } = require('node:path');
const { createScratch, removeScratch } = require('../scratch.cjs');
const { saveEditedCopy } = require('../edit-copy.cjs');
const { saveNewFile } = require('../save-file.cjs');

const windows = { skip: process.platform !== 'win32' && 'Requires Windows NTFS and Windows PowerShell 5.1' };

// Only the synthetic parent created by this test receives extra permissions.
// Its children would inherit a file-only Users read ACE without protection.
async function inspect(root, script, path) {
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await promisify(execFile)(shell, ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-Command', "$ErrorActionPreference = 'Stop'; " + script + "; [Console]::Write('OK')"], {
    cwd: process.env.SystemRoot, windowsHide: true, timeout: 15000,
    env: { ...process.env, GP_TEST_ROOT: root, GP_TEST_FILE: path ?? '' },
  });
  assert.equal(stdout, 'OK');
}

async function setup(t) {
  const original = process.env.LOCALAPPDATA;
  const root = await fs.mkdtemp(join(original, 'gp-storage-test-'));
  process.env.LOCALAPPDATA = root;
  t.after(async () => {
    process.env.LOCALAPPDATA = original;
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

test('Windows: protect input, edit and export files against file-only inherited read permission', windows, async (t) => {
  const root = await setup(t);
  await inspect(root, `
    $acl = [IO.Directory]::GetAccessControl($env:GP_TEST_ROOT)
    $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users, 'Read', 'ObjectInherit', 'InheritOnly', 'Allow'))
    [IO.Directory]::SetAccessControl($env:GP_TEST_ROOT, $acl)
    $control = [IO.Path]::Combine($env:GP_TEST_ROOT, 'control')
    [IO.File]::WriteAllText($control, 'synthetic')
    $seen = $false
    foreach ($r in [IO.File]::GetAccessControl($control).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
      if ($r.IdentityReference.Value -eq $users.Value -and $r.IsInherited) { $seen = $true }
    }
    if (!$seen) { throw 'invalid ACL control' }
  `);
  const confined = (file) => inspect(root, `
    $acl = [IO.File]::GetAccessControl($env:GP_TEST_FILE)
    $rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -or
        $rules[0].AccessControlType -ne 'Allow') { throw 'unexpected access' }
  `, file);
  const dir = await createScratch('input');
  try {
    const input = join(dir, 'input.csv');
    await fs.writeFile(input, 'synthetic', { flag: 'wx' });
    await confined(input);
  } finally {
    await removeScratch(dir);
  }
  const uri = (name) => ({ scheme: 'file', fsPath: join(root, name) });
  await saveEditedCopy(uri('edit.csv'), 'csv', new AbortController().signal, async (file) => {
    await fs.writeFile(file, 'synthetic', { flag: 'wx' });
    await confined(file);
  });
  await saveNewFile(uri('report.md'), 'md', 'synthetic');
  await confined(uri('report.md').fsPath);
  assert.deepEqual((await fs.readdir(root)).sort(), ['control', 'edit.csv', 'report.md']);
});

test('Windows: refuse an unsafe parent before producing data', windows, async (t) => {
  const root = await setup(t);
  await inspect(root, `
    $acl = [IO.Directory]::GetAccessControl($env:GP_TEST_ROOT)
    $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users, 'DeleteSubdirectoriesAndFiles', 'Allow'))
    [IO.Directory]::SetAccessControl($env:GP_TEST_ROOT, $acl)
  `);
  const dest = { scheme: 'file', fsPath: join(root, 'result.csv') };
  await assert.rejects(createScratch('input'), { code: 'private-storage' });
  await assert.rejects(saveEditedCopy(dest, 'csv', new AbortController().signal, assert.fail), { code: 'private-storage' });
  await assert.rejects(saveNewFile(dest, 'csv', 'synthetic'), { code: 'private-storage' });
  assert.deepEqual(await fs.readdir(root), []);
});
