# Zeltro GUI

## Zeltro, without the terminal

**Describe what you want to build, pick from what it suggests, and watch it go — plus a live view of every project and service on the machine.**

A desktop front end for [Zeltro CLI](https://github.com/CaneBayComputers/zeltro-cli). The CLI does the work; the GUI makes it visible and clickable. Same projects, same shared services, same URLs — you can switch between the two freely.

![Zeltro GUI in the Zeltro theme](docs/screenshot-zeltro-theme.png)

<sub>Shown in the **Zeltro** theme, one of five. Project names are samples.</sub>

---

## What it does

- **Create with AI** — describe a project in plain English. Zeltro works out the stack, shows you the candidates with a reason for each, and lets you choose the app or framework, the database and the name before anything is created.
- **Install an app** — browse and search the 100+ app library, install with a name. The database comes fixed by the installer, so there is nothing to get wrong.
- **New project** — scaffold any supported framework with a database of your choosing.
- **Clone** — pull an existing repo into a Zeltro project, work directly or fork it.
- **Modify with AI** — every project tile can reopen its AI session where you left off, in an embedded terminal.
- **Services at a glance** — start, stop and flush the shared services; live status for every project.
- **Embedded terminals, tabbed** — AI sessions run in real terminals inside the window. Several at once, each in its own tab; hiding the window leaves them running.
- **AI agent setup** — choose between Claude, Codex, Gemini and Aider from the app. Zeltro installs the one you pick if it is not already on the machine.
- **Live output** — creates and installs stream their CLI output as they run, and a failure keeps that output on screen instead of hiding it.
- **Dictate into any prompt** — speech to text running locally in the app, with microphone, input gain and quality controls. Nothing is uploaded, and it works offline.
- **Every machine in one dashboard** — add machines over SSH under **Settings → Hosts** and the project list unions across all of them. Start, stop, and run an AI session on whichever machine the project actually lives on. Each host needs the Zeltro CLI installed and configured on it; the app does not install it remotely.
- **Attach files to a project** — hand the agent a spec, a screenshot or a data file along with the prompt.
- **Any model endpoint** — Ollama for local models, or any OpenAI-compatible endpoint with your own key. It lists the models that endpoint actually offers rather than guessing.
- **Five themes** — Retro, Dark, Light, Matrix and Zeltro, under **Settings → Appearance**, applied immediately including to open terminals.

Projects get PHP 8.3, Python 3 or Node 22 containers with nginx, supervisor and the database drivers already compiled in, and an address assigned for them, so two projects can never collide.

---

## Install

This repository is **private**: Zeltro GUI is closed source. People install it from the public downloads repo, [CaneBayComputers/zeltro-releases](https://github.com/CaneBayComputers/zeltro-releases), which holds only built packages and release notes.

- **Windows:** [Zeltro-Setup.exe](https://github.com/CaneBayComputers/zeltro-releases/releases/latest/download/Zeltro-Setup.exe). It isn't code-signed, so click **More info → Run anyway** the first time.
- **Linux:** `curl -fsSL https://dist.canebaycomputers.com/zeltro/ubuntu | bash` (or `/fedora`, `/arch`). That installs Zeltro CLI if it's missing, then the `.deb`, `.rpm` or pacman package.
- **macOS:** not yet. It needs Apple Developer ID signing and notarization first.

Installed copies update themselves from zeltro-releases (**Updates** in the footer).

### From this checkout (development)

On Ubuntu, Debian or Linux Mint, clone this repo and run `setup-dev.sh` from it. It sets the machine up to develop Zeltro: the CLI checkout beside this one (installed by the CLI's own installer), Node 20 through nvm, the build, the tools for tests and releases, and a "Zeltro" menu entry that runs the app from source. Re-running it is safe.

```bash
git clone -b dev https://github.com/CaneBayComputers/zeltro-gui.git ~/repos/zeltro/zeltro-gui
~/repos/zeltro/zeltro-gui/setup-dev.sh
```

`npm start` runs the app straight from the checkout, and `npm run test:e2e` runs the suite.

### Release packages

`npm run pack` (and `dist`, `build-*`) builds a **protected** package:
- `scripts/protect.js` obfuscates the code, and compiles the main process to V8 bytecode with Electron's own V8 (bytenode). Each main-process file becomes a two-line loader for its `.jsc`.
- The pages are obfuscated only, because the HTML calls their functions by name.
- No TypeScript source, source maps, tests or scripts go into the package.

`npm run test:packaged` smoke-tests the result. Releases are built by CI and published to zeltro-releases.

---

## Where Zeltro runs

Zeltro itself is Docker plus shell scripts, so where it can run differs by platform — and that is the one thing worth understanding before you start.

**Linux and macOS** — the installer puts Zeltro CLI on the same machine if it is not already there. The GUI is a front end for the CLI and is useless without it, so it is never installed alone. Projects live locally; on first launch the GUI collects what `zeltro configure` needs and runs it for you.

**Windows** — Zeltro runs in Ubuntu under WSL2, the real Linux built into Windows. *This is new and still being tested on real hardware; remote hosts, below, are the proven route today.* On first launch, **Set up Zeltro on this PC** turns WSL on, installs Ubuntu and Zeltro in it, and adds it as the **This PC (WSL)** host. It downloads about 1.5 GB, asks for administrator permission, and needs one restart, after which setup carries on by itself when Zeltro is opened again. It needs Windows 10 version 2004 (build 19041) or newer, or Windows 11, with virtualization turned on in the BIOS; WSL2 does not run inside a VirtualBox virtual machine.

WSL shuts down when nothing is using it, and the projects in it stop too. Zeltro keeps it running while the app is open.

Zeltro can also drive other machines over SSH: a Linux box, a Mac, a Raspberry Pi, an EC2 instance. Add them under **Settings → Hosts**; each one needs Zeltro installed and configured. Projects, containers and files live on the host that runs them. Remote hosts work from Linux and macOS too.

---

## License

Zeltro GUI is proprietary software under the [End User License Agreement](LICENSE), also published at [zeltro.ai/terms](https://zeltro.ai/terms):
- **Free for personal use**, hobby projects, learning, and noncommercial organizations such as schools and charities.
- **Commercial use needs a Lifetime Commercial License**, paid once, per business, covering everyone in it and every future version. The price is on the website only. [zeltro.ai/commercial](https://zeltro.ai/commercial). The key starts with `zeltro-gui-key-` and goes in **Settings → License**.
- Usage counts and scrubbed error reports are part of the terms, and our servers record the IP address they come from ([zeltro.ai/privacy](https://zeltro.ai/privacy)).

Versions up to and including 1.0.0-beta.2 were released under the MIT License. [Zeltro CLI](https://github.com/CaneBayComputers/zeltro-cli) is a separate, open-source project (MIT).

## Support

- 📧 canebaycomputers@gmail.com
- 🐛 Problems: **Report a problem** in the app (Help menu, or the link at the bottom of Home); no account needed
- 📖 [Zeltro documentation](https://zeltro.ai/guide/)

---

© 2024–2026 Shawn Welch, Cane Bay Computers & Mobile. All rights reserved.
