/**
 * Each version of the daemon runs from a copy of its own.
 *
 * VS Code deletes an extension's old folder once the new one is installed,
 * while the old daemon may still be finishing chats from it: whatever it had
 * not loaded yet, the `claude` binary included, would be gone. The copy is made
 * of hard links, so it takes no space while the folder is there.
 */
import fs from 'node:fs';
import path from 'node:path';

const INSTALLED = /claude-persist-vscode-(\d+\.\d+\.\d+)[^/\\]*[/\\]daemon$/;

function copyTree(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const [a, b] = [path.join(from, entry.name), path.join(to, entry.name)];
    if (entry.isDirectory()) copyTree(a, b);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(a), b);
    else {
      try {
        fs.linkSync(a, b);
      } catch {
        fs.copyFileSync(a, b); // another disk
      }
    }
  }
}

/** The entry to start for the daemon in `daemonDir`; its own when it is not an installed extension or cannot be copied. */
export function stage(daemonDir: string, versionsDir: string, log: (m: string) => void = () => undefined): string {
  const own = path.join(daemonDir, 'dist', 'main.js');
  const version = INSTALLED.exec(daemonDir)?.[1];
  if (!version) return own;
  const target = path.join(versionsDir, version);
  const entry = path.join(target, 'daemon', 'dist', 'main.js');
  if (fs.existsSync(entry)) return entry;
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    copyTree(daemonDir, path.join(tmp, 'daemon'));
    fs.renameSync(tmp, target);
    return entry;
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (fs.existsSync(entry)) return entry; // another window was quicker
    log(`could not copy version ${version}, running it where it is: ${String(err)}`);
    return own;
  }
}

/** Removes the copies nothing runs from. `using` are paths inside the ones to keep. */
export function cleanVersions(versionsDir: string, using: string[]): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(versionsDir);
  } catch {
    return [];
  }
  const gone: string[] = [];
  for (const name of names) {
    const dir = path.join(versionsDir, name);
    if (using.some((u) => u.startsWith(dir + path.sep))) continue;
    // One being made right now by a window that is starting.
    if (name.includes('.tmp-') && Date.now() - fs.statSync(dir).mtimeMs < 10 * 60_000) continue;
    fs.rmSync(dir, { recursive: true, force: true });
    gone.push(name);
  }
  return gone;
}
