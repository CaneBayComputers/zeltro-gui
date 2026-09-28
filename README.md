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

**Linux**

```bash
git clone https://github.com/CaneBayComputers/zeltro-gui.git
cd zeltro-gui
./install-ubuntu.sh          # or install-fedora.sh / install-arch.sh
```

**macOS**

```bash
git clone https://github.com/CaneBayComputers/zeltro-gui.git
cd zeltro-gui
./install-mac.sh
```

**Windows**

Download **[Zeltro-Setup.exe](https://github.com/CaneBayComputers/zeltro-gui/releases/latest/download/Zeltro-Setup.exe)** (always the newest, also on the [latest release](https://github.com/CaneBayComputers/zeltro-gui/releases/latest) page) and run it. It installs for your account only, needs no administrator rights, and adds Zeltro to the Start Menu and the desktop.

The installer is not code-signed, so Windows shows **"Windows protected your PC"** the first time. Click **More info**, then **Run anyway**. Zeltro updates itself from the same releases afterwards: **Updates**, in the footer, then **Update** and **Restart and install**.

<details>
<summary>Installing from source instead (developers, and machines Zeltro should be able to drive over SSH)</summary>

Open PowerShell **as Administrator** and paste:

```powershell
irm https://raw.githubusercontent.com/CaneBayComputers/zeltro-gui/master/scripts/install-windows.ps1 | iex
```

This sets up from a git checkout, updates with `git pull`, and can optionally turn on the SSH server so the machine can be reached remotely.
</details>

The Linux and macOS installers set up from source, so the checkout you install from is the one that runs. Updating is a `git pull`, and re-running an installer is safe.

---

## Where Zeltro runs

Zeltro itself is Docker plus shell scripts, so where it can run differs by platform — and that is the one thing worth understanding before you start.

**Linux and macOS** — the installer puts Zeltro CLI on the same machine if it is not already there. The GUI is a front end for the CLI and is useless without it, so it is never installed alone. Projects live locally; on first launch the GUI collects what `zeltro configure` needs and runs it for you.

**Windows** — Zeltro runs in Ubuntu under WSL2, the real Linux built into Windows. *This is new and still being tested on real hardware; remote hosts, below, are the proven route today.* On first launch, **Set up Zeltro on this PC** turns WSL on, installs Ubuntu and Zeltro in it, and adds it as the **This PC (WSL)** host. It downloads about 1.5 GB, asks for administrator permission, and needs one restart, after which setup carries on by itself when Zeltro is opened again. It needs Windows 10 version 2004 (build 19041) or newer, or Windows 11, with virtualization turned on in the BIOS; WSL2 does not run inside a VirtualBox virtual machine.

WSL shuts down when nothing is using it, and the projects in it stop too. Zeltro keeps it running while the app is open.

Zeltro can also drive other machines over SSH: a Linux box, a Mac, a Raspberry Pi, an EC2 instance. Add them under **Settings → Hosts**; each one needs Zeltro installed and configured. Projects, containers and files live on the host that runs them. Remote hosts work from Linux and macOS too.

---

## License

**Free for personal use**, hobby projects, learning, and noncommercial organizations such as schools and charities, under the [PolyForm Noncommercial License 1.0.0](LICENSE).

**Commercial use needs a commercial license: US$49 per business per year.** That covers using Zeltro in or for a business, and doing paid work with it, such as building client projects. [Get one at zeltro.build/commercial](https://zeltro.build/commercial).

Versions up to and including 1.0.0-beta.2 were released under the MIT License and remain available under it. [Zeltro CLI](https://github.com/CaneBayComputers/zeltro-cli) is a separate project and stays MIT licensed.

## Support

- 📧 canebaycomputers@gmail.com
- 🐛 [Issues](https://github.com/CaneBayComputers/zeltro-gui/issues)
- 📖 [Zeltro documentation](https://zeltro.build/guide/)

---

© 2024–2026 Shawn Welch, Cane Bay Computers. Free for personal use; commercial use needs a [commercial license](https://zeltro.build/commercial).
