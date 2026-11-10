// Reading `gh auth status`, on any gh a host might have.
//
// Newer gh answers `gh auth status --json hosts`; older ones (Ubuntu 24.04's
// own package is 2.45) don't have --json there, and only print the human
// form. That form changed in 2.40 ("as LOGIN" became "account LOGIN", and the
// scopes moved into a "- Token scopes:" line with quotes). Both are read here,
// so a host signed in to GitHub is never taken for one that isn't (thinkbook,
// Nov 2026: offered "Connect GitHub" while signed in).

export interface GhAccount { login: string; loggedIn: boolean; scopes: string[]; }

/** `gh auth status --json hosts`: the active github.com account, or null. */
export function parseGhAuthJson(stdout: string): GhAccount | null {
  const text = String(stdout || '').trim();
  if (!text.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text);
    const accounts = Object.values(parsed.hosts || {}).flat() as any[];
    const active = accounts.find((a) => a?.active) || accounts[0];
    if (!active) return { login: '', loggedIn: false, scopes: [] };
    return {
      login: String(active.login || ''),
      loggedIn: active.state === 'success',
      scopes: String(active.scopes || '').split(',').map((x) => x.trim()).filter(Boolean)
    };
  } catch {
    return null;
  }
}

/** `gh auth status --hostname github.com` (stdout and stderr together), any version. */
export function parseGhAuthText(output: string): GhAccount {
  const lines = String(output || '').split('\n').map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
  // One block per account, each starting at its "Logged in" / "Failed" line.
  const blocks: string[][] = [];
  for (const line of lines) {
    if (/(Logged in to|Failed to log in to) \S+ (account|as) /.test(line)) blocks.push([line]);
    else if (blocks.length) blocks[blocks.length - 1]!.push(line);
  }
  const ok = blocks.filter((b) => /Logged in to /.test(b[0]!));
  const pick = ok.find((b) => b.some((l) => /Active account:\s*true/.test(l))) || ok[0];
  if (!pick) return { login: '', loggedIn: false, scopes: [] };
  const login = (pick[0]!.match(/Logged in to \S+ (?:account|as) (\S+)/) || [])[1] || '';
  const scopeLine = pick.find((l) => /Token scopes:/.test(l)) || '';
  const scopes = scopeLine.replace(/^.*Token scopes:\s*/, '').split(',')
    .map((x) => x.trim().replace(/^'|'$/g, '')).filter((x) => x && x !== 'none');
  return { login, loggedIn: !!login, scopes };
}
