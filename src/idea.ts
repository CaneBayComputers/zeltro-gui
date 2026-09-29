// A project's original idea, kept in the project as .zeltro/idea.md.
//
// Create with AI hands the idea to an agent, and until now nothing else kept
// it: when that session died (the app closed mid-build), the idea survived
// only in the agent's own transcript, if the agent keeps one. The scripts here
// run through a host's shell, so the same code serves this machine, SSH hosts
// and WSL. `.zeltro/` goes in the repo's .git/info/exclude, never its
// .gitignore: the idea may name a client, and it must not reach a public repo
// by way of the agent's next commit.

export const IDEA_MAX_CHARS = 200_000;

export function ideaProjectOk(project: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(project) && !project.includes('..');
}

function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Writes the idea into the project directory `dir`; exits 3 if it does not exist. */
export function ideaSaveScript(dir: string, idea: string): string {
  const body = Buffer.from(idea.slice(0, IDEA_MAX_CHARS), 'utf8').toString('base64');
  const d = shq(dir);
  return [
    `[ -d ${d} ] || exit 3`,
    `mkdir -p ${d}/.zeltro`,
    `printf %s ${shq(body)} | base64 -d > ${d}/.zeltro/idea.md || exit 4`,
    `if [ -d ${d}/.git ]; then mkdir -p ${d}/.git/info; grep -qxF '.zeltro/' ${d}/.git/info/exclude 2>/dev/null || echo '.zeltro/' >> ${d}/.git/info/exclude; fi`,
    'exit 0'
  ].join('\n');
}

/** Prints the saved idea, base64 so the text comes back exactly; nothing if none. */
export function ideaReadScript(dir: string): string {
  return `f=${shq(dir)}/.zeltro/idea.md; [ -f "$f" ] && base64 < "$f" | tr -d '\\n'; exit 0`;
}

export function decodeIdea(stdout: string): string {
  const b64 = stdout.trim();
  return b64 ? Buffer.from(b64, 'base64').toString('utf8') : '';
}
