# NODEVA Provider previews

Download the Windows and Linux packages from the [NODEVA Provider preview release](https://github.com/flamekaiser007/Nodeva/releases/tag/provider-preview-v0.1.1). For Mac, follow the manual setup below.

Choose the package for the machine you want to share. The launcher provisions
Python and Docker Engine inside its managed Linux environment. It does not use
a host Python installation or Docker Desktop. Internet access is required for
the first setup and container image downloads.

| Host | Package | Requirements |
| --- | --- | --- |
| Windows | `NODEVA-Provider-Windows-x64.zip` | Windows 11 on 64-bit Intel or AMD with virtualization enabled. The launcher can request administrator approval to enable WSL 2 and Windows may need a restart. |
| Linux | `NODEVA-Provider-Linux-x86_64.tar.gz` | 64-bit Intel or AMD. The launcher can install QEMU and OpenSSH with approval on Ubuntu and Debian. Other distributions need equivalent virtualization tools. If `/dev/kvm` exists, your account needs permission to use it. |

1. Extract the package. Run **Start-NODEVA.cmd** on Windows or `./NODEVA-Provider` in a terminal
   from the extracted folder on Linux.
2. Choose the runtime setup option. Copy the public identity into
   **Share Compute → Enroll a node** on the NODEVA website. Set an hourly
   rate and availability.
3. Open **Worker identity and controls** on the machine’s card to find
   the Node ID and hourly price in paise. Enter those values in the
   launcher and choose **Start sharing**.
4. Confirm connectivity and run the container test in **My Machines**.
   Choose **Stop sharing** when you want to shut down the managed
   environment. Wait for active jobs to finish first.

These packages are CPU-only previews. Use container images matching the
Linux guest architecture. The Linux preview uses a dedicated VM with host
folders, SSH agent forwarding, and automatic port forwarding disabled.
Windows uses a dedicated WSL 2 distribution with Windows drive automount
and Windows executable interoperability disabled. WSL distributions
share the WSL kernel and the Windows host controls WSL resource limits.

## Manual setup for macOS

On the Apple chip or Intel Mac you want to share, install Python 3.11 or newer
with pip, Git, and a compatible Docker Desktop build for your macOS version
and chip. Open Docker Desktop and wait for it to start. This setup shares CPU
compute.

If you use [Homebrew](https://brew.sh/), install the prerequisites from Terminal:

```sh
brew install python@3.13 git
brew install --cask docker-desktop
```

You can also install Docker Desktop directly using the [Apple chip installer](https://desktop.docker.com/mac/main/arm64/Docker.dmg) or the [Intel installer](https://desktop.docker.com/mac/main/amd64/Docker.dmg). Open Docker Desktop and check that `docker info` shows a Server section before continuing.

In Terminal, create a virtual environment and install the worker. If you used the Homebrew commands above, use `python3.13` in the first command.

```sh
python3 -m venv "$HOME/.nodeva-venv"
source "$HOME/.nodeva-venv/bin/activate"
python -m pip install --upgrade 'nodeva-worker @ git+https://github.com/flamekaiser007/Nodeva.git@2547dc637610a506c1250c9871b87e190ecf6c21#subdirectory=worker'
nodeva-identity
```

Paste the public identity into **Share Compute → Enroll a node** and set your
rate and availability. After enrolling, copy the **Manual worker command** from
your machine’s card and run it in the same Terminal. On a new Terminal, activate
the virtual environment before running the command. Keep Docker Desktop and the
worker running while you share. Confirm connectivity in **My Machines**.

## Build preview archives

Build tooling needs Python with pip and a Bash shell. Run
`bash worker/provider/build-windows.sh` or
`bash worker/provider/build-linux.sh` to produce archives in
`worker/provider/dist`. On macOS, run `bash worker/macos/build.sh`.
Set `NODEVA_MAC_ARCH=x86_64` to cross-build the Intel app from an Apple
M-series build host. See the [macOS notes](../macos/README.md) for signing.

The [Provider runtime workflow](https://github.com/flamekaiser007/Nodeva/actions/workflows/provider-runtime.yml)
checks clean setup, identity generation, CPU job execution, and shutdown
on Windows Server with WSL 2, Ubuntu, and Intel macOS. Use My Machines to
confirm that your installation can connect to the marketplace and run its
readiness check.

Public distribution of macOS packages requires Developer ID signing and
notarization. The Windows
preview uses an unsigned PowerShell script. Organization execution
policies may require an administrator-signed package.
