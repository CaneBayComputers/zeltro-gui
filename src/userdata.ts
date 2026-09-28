// Where Zeltro keeps its settings, and carrying them over from where older
// installs left them.
//
// Electron names the settings folder after the app, and that name has not been
// stable:
// - "Electron": run from a checkout as `electron dist/main.js` — every
//   PowerShell/source install, and the Linux dev launcher. There is no
//   package.json beside dist/main.js, so the app takes Electron's own name.
// - "Zeltro": a packaged build (.deb, .rpm, the Windows installer), named
//   after productName.
// - "zeltro-gui": `electron .` from the repo root, named after package.json.
//
// So moving between install methods looked like losing every SSH host and AI
// profile. One folder now, "zeltro-gui", and the first time it is missing the
// settings are copied from whichever older folder has them. The old folder is
// left where it is: copying is reversible, moving is not.
//
// Its own module, with the filesystem passed in, so the suite can test the
// choice without an Electron app or a real home directory.

import * as path from 'path';

export const PINNED_DIR = 'zeltro-gui';

// Files only Zeltro writes. "Electron" is a generic name any app launched the
// same way would share, so it is only taken over when it is recognisably ours.
export const OUR_FILES = ['ssh-hosts.json', 'ai-profiles.json', 'ui-settings.json'];

export interface FsLike {
  existsSync(p: string): boolean;
  cpSync(src: string, dest: string, opts: { recursive: boolean }): void;
}

/**
 * Returns the folder to use, copying an older one into place when needed.
 * `migratedFrom` names the source when a copy happened.
 */
export function prepareUserData(appData: string, fs: FsLike): { dir: string; migratedFrom?: string } {
  const pinned = path.join(appData, PINNED_DIR);
  if (fs.existsSync(pinned)) return { dir: pinned };

  const candidates = [
    { dir: path.join(appData, 'Zeltro'), ours: () => true },
    { dir: path.join(appData, 'Electron'),
      ours: () => OUR_FILES.some((f) => fs.existsSync(path.join(appData, 'Electron', f))) }
  ];
  for (const c of candidates) {
    if (c.dir === pinned || !fs.existsSync(c.dir) || !c.ours()) continue;
    try {
      fs.cpSync(c.dir, pinned, { recursive: true });
      return { dir: pinned, migratedFrom: c.dir };
    } catch {
      // A failed copy only means starting fresh; the old folder is untouched.
      return { dir: pinned };
    }
  }
  return { dir: pinned };
}
