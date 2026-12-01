# Zeltro

**A home for all your projects on your Linux box or server.**

Each project runs in its own container, with an AI already set up to build in it, using whichever AI subscription you already pay for: Claude, Codex, Gemini, Qwen, OpenCode, Cline, Aider and more. Open source (MIT), Linux first.

This is the desktop app. It sits on top of [Zeltro CLI](https://github.com/CaneBayComputers/zeltro-cli), which does the work; the app makes it visible and clickable. Same projects, same containers and the same addresses either way, so you can switch between the two freely.

![Zeltro: your projects](docs/screenshots/01-dashboard.png)

![A project's tab: the live app, notes pinned on it for the AI, and the project's panel](docs/screenshots/30-preview-notes.png)

---

## What it does

- **Every project in one place.** Home is a grid of your projects. Open one and it gets its own tab: the live app on one side, and its controls, the AI's terminal and a message box beside it (right, bottom, or a window of its own).
- **An AI in every project.** Describe what you want and the project's AI builds it, in a real terminal inside the window. It's the AI you already use, signed in with your own subscription or key.
- **Point at what to change.** Pick parts of the live preview and write what to change on each one, in little notes pinned right on them. **Send all** hands every note to the AI as one request.
- **Add a project six ways.** Describe it, import from GitHub, start from a framework, install a ready-made app from a library of 100+, make a plain folder, or add a folder you already have.
- **Your own machines.** Add Linux servers over SSH under **Settings → Hosts**; projects on all of them show up together, and each runs on the machine it lives on.
- **Shared services.** Databases, caches and the rest are shared containers you can start, stop and inspect.
- **Dictation.** Speak instead of typing: speech to text runs in the app itself, offline once its model is downloaded.
- **Five themes,** and seven languages.

---

## Install

Linux: Ubuntu, Debian, Mint, Fedora or Arch.

```bash
curl -fsSL https://dist.canebaycomputers.com/zeltro/ubuntu | bash    # or /fedora, /arch
```

That installs Zeltro CLI (and Docker) if they're missing, then the app's `.deb`, `.rpm` or Arch package from [zeltro-releases](https://github.com/CaneBayComputers/zeltro-releases) and the package repository at packages.zeltro.ai. Installed copies update themselves (**Updates** in the footer).

Mac and Windows aren't supported. From either, you can still use Zeltro on a Linux server through the CLI.

### From source

On Ubuntu, Debian or Linux Mint:

```bash
git clone -b dev https://github.com/CaneBayComputers/zeltro-gui.git ~/repos/zeltro/zeltro-gui
~/repos/zeltro/zeltro-gui/setup-dev.sh
```

`setup-dev.sh` sets the machine up to develop Zeltro: the CLI checkout beside this one, Node 20, the build, the test tools and a "Zeltro" menu entry that runs the app from source. Re-running it is safe. `npm start` runs the app, `npm run test:e2e` runs the test suite, and `scripts/release.sh` builds and publishes the Linux packages.

---

## What it sends, and where

Zeltro has no accounts, and sends no usage statistics or crash reports. It talks to:

- **The AI you choose.** Your prompts go to that AI's own service (Anthropic, OpenAI, Google, OpenRouter, your own endpoint…), from the AI's own tool, signed in as you.
- **GitHub,** when you connect it or import a repository, through the `gh` tool on your machine.
- **OpenRouter,** only if you use **Sign in with OpenRouter**.
- **GitHub Releases,** to check for a newer version of Zeltro (**Updates**).
- **Hugging Face,** once, to download the speech model if you turn dictation on.
- **Your own servers,** over SSH, when you add them as hosts.

---

## License

[MIT](LICENSE). Zeltro CLI is MIT too.

## Support

- Problems and ideas: [GitHub issues](https://github.com/CaneBayComputers/zeltro-gui/issues), or **Help → Report a Problem** in the app
- [Zeltro documentation](https://zeltro.ai/guide/)
