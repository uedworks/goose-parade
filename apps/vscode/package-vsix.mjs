import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { auditVsix } from './audit-vsix.mjs';
import { AuditError, contents, output, reportError, sha256 } from './vsix-contents.mjs';

async function build(plan) {
  const { target, name, files, binaries } = plan;
  const vsce = join(dirname(createRequire(import.meta.url).resolve('@vscode/vsce/package.json')), 'vsce');
  await mkdir(output, { recursive: true });
  const scratch = await mkdtemp(join(output, 'pack-'));
  try {
    const stage = join(scratch, 'extension');
    for (const [relative, data] of files) {
      const path = join(stage, relative);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
    }
    for (const [relative, { source }] of binaries) await cp(source, join(stage, relative));
    const archive = join(scratch, name);
    try {
      await promisify(execFile)(process.execPath, [
        vsce, 'package', '--target', target, '--out', archive, '--no-dependencies', '--allow-missing-repository',
      ], { cwd: stage });
    } catch {
      throw new AuditError('vsce package failed. Check manifest, README and staged files.');
    }
    // Never publish an unverified candidate to the output directory.
    const count = await auditVsix(archive, plan);
    const digest = sha256(await readFile(archive)) + '  ' + name;
    await rename(archive, join(output, name));
    await writeFile(join(output, name + '.sha256'), digest + '\n');
    console.log(target + ' VSIX audit passed (' + count + ' files)');
    console.log(digest);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

try {
  await build(await contents(process.argv[2]));
} catch (error) {
  reportError(error);
}
