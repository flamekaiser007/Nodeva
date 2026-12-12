# NODEVA Provider desktop preview for macOS

Requires an Intel or Apple M-series Mac, macOS 14 or newer, and internet access for first setup and container pulls.
The app includes Lima and the NODEVA worker package. It provisions Python and
Docker Engine inside a dedicated Linux virtual machine. Providers do not need
a host Python, Docker Desktop, Homebrew, or a NODEVA checkout.

## Share your Mac

1. Open **NODEVA Provider.app** and choose **Set up and copy public identity**.
   The first setup downloads Ubuntu and installs guest packages. The VM uses
   2 virtual CPUs, 3 GiB RAM, and a virtual disk that can grow to 16 GiB.
2. Open **Share Compute** from the app. Paste the copied public identity into
   the enrollment form and set your price and availability there.
3. Copy the enrolled machine's Node ID into the app and enter the same hourly
   price in paise. Click **Start sharing**. Use **My Machines** to verify the
   connection and run the readiness test. You can find both values under
   **Worker identity and controls** on the machine’s card.
4. Use **Stop sharing** in the app to stop the worker and shut down the VM.
   The worker continues running if you close the app. Keep the Mac awake and
   connected during bookings.

The app offers CPU compute for Linux container images matching the Mac’s CPU architecture. The VM keeps a
separate identity and reservation ledger under its own disk in
`~/.nodeva-mac`. Host directories and SSH credentials are not mounted into
the VM. Container limits and isolation use the existing NODEVA executor.

If you already enrolled the Mac using the manual worker, enroll the app's
identity as a separate machine. Stop the old worker before sharing from the
app if both listings would advertise the same physical capacity.

### Readiness test image

If My Machines reports that the readiness test image is missing, run this on
the Mac while sharing. Adjust the app path if you opened it from another folder.
The command pulls the image inside the managed VM.

```sh
LIMA_HOME="$HOME/.nodeva-mac" \
  "/Applications/NODEVA Provider.app/Contents/Resources/lima/bin/limactl" \
  shell --workdir=/ nodeva-runtime sudo docker pull alpine:3.20
```

## Build

On a build Mac with Swift command line tools and Python 3.11+
with pip, run `bash worker/macos/build.sh` from the repository root. The output
is `worker/macos/dist/NODEVA-Provider-macOS-<arch>.zip`. Set
`NODEVA_MAC_ARCH=x86_64` to cross-build for Intel. By default the build
is ad-hoc signed for local testing. For a public release, install a Developer ID
Application signing identity in the build Mac’s Keychain and set up a
`notarytool` Keychain profile. Provide the identity name and profile name for
each architecture.

```sh
NODEVA_SIGN_IDENTITY='Developer ID Application: Your Name (TEAMID)' \
  NODEVA_NOTARY_PROFILE='nodeva-notary' NODEVA_MAC_ARCH=arm64 \
  bash worker/macos/build.sh
```

Use `NODEVA_MAC_ARCH=x86_64` for the Intel archive. Publish the ZIPs from
`worker/macos/dist/notarized/` after first launch succeeds on a clean Mac with
each architecture. The build re-signs bundled Mach-O helpers while preserving
Lima’s virtualization entitlement, then notarizes the app, staples the ticket,
and checks the extracted archive with macOS’s distribution policy tool.

See [Apple’s notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow) for creating the Keychain profile.
