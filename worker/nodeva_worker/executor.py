"""Sandboxed job execution.

Every flag here maps to a row in docs/security-model.md's control table.
This module does not attempt Direction 2 (protecting the user from the
provider) at all — see that document before treating anything here as more
than half the threat model.

Shells out to the `docker` CLI rather than the Docker Python SDK, matching
the choice made for GPU detection: fewer dependencies for a provider to
install, and behaviour identical to what a human operator would see running
these commands by hand, which makes this easier to audit.
"""

from __future__ import annotations

import dataclasses
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from threading import Thread

# Hard ceiling regardless of what a job or reservation requests. Prevents a
# misconfigured caller from asking for an unbounded job; the reservation
# window is the real limit and should always be tighter than this.
MAX_TIMEOUT_S = 6 * 3600

# Output above this size is truncated, not buffered in full. A job that spams
# logs must not be able to exhaust the worker's own memory.
MAX_CAPTURED_OUTPUT_BYTES = 1_000_000

DOCKER_CLI_TIMEOUT_S = 30  # bounds `docker run`/`docker rm` themselves, not the job


class DockerUnavailable(Exception):
    pass


@dataclasses.dataclass(frozen=True)
class JobSpec:
    image: str
    command: list[str]
    timeout_seconds: int
    memory_mb: int = 2048
    cpus: float = 2.0
    pids_limit: int = 128
    # Environment is explicit and opt-in. Never the host's own environment —
    # that could leak the provider's own credentials into user workloads.
    env: dict[str, str] = dataclasses.field(default_factory=dict)
    # GPU passthrough. Empty means CPU-only. See security-model.md: this path
    # is implemented but unverified on hardware without an NVIDIA GPU.
    gpu_device_ids: list[str] = dataclasses.field(default_factory=list)
    gpu_runtime: str | None = None
    pull: bool = True
    network: bool = False  # deliberately hard to turn on; see security-model.md
    # Absolute end of the booked slot (epoch ms). Rechecked after Docker has
    # started the container so setup time cannot extend execution past the slot.
    deadline_epoch_ms: int | None = None

    def __post_init__(self):
        if self.timeout_seconds <= 0 or self.timeout_seconds > MAX_TIMEOUT_S:
            raise ValueError(
                f"timeout_seconds must be in (0, {MAX_TIMEOUT_S}], got {self.timeout_seconds}")
        if self.memory_mb <= 0:
            raise ValueError("memory_mb must be positive")


@dataclasses.dataclass(frozen=True)
class JobResult:
    status: str  # succeeded | failed | timed_out | oom_killed | error
    exit_code: int | None
    stdout: str
    stderr: str
    duration_seconds: float


def _require_docker():
    if shutil.which("docker") is None:
        raise DockerUnavailable("docker CLI not found on PATH")


def docker_daemon_available(timeout_seconds: float = 5) -> bool:
    """Return whether the Docker CLI can reach a live daemon."""
    if shutil.which("docker") is None:
        return False
    try:
        proc = subprocess.run(
            ["docker", "info", "--format", "{{.ServerVersion}}"],
            capture_output=True, text=True, timeout=timeout_seconds, check=True,
        )
        return bool(proc.stdout.strip())
    except (OSError, subprocess.SubprocessError):
        return False


def _truncate(data: bytes | str) -> str:
    """Cap captured output, accepting either form subprocess produces.

    Callers pass BOTH: `_start` runs docker with text=True, so a
    CalledProcessError carries str, while `_logs` captures without it and
    carries bytes. Assuming bytes made the str path raise
    AttributeError('str' object has no attribute 'decode') -- inside the
    handler for a failed `docker run`, so a container that could not start
    crashed the worker's error reporting instead of reporting the reason,
    hiding the actual docker message. Caught live on a provider's machine.
    """
    raw = data.encode("utf-8", errors="replace") if isinstance(data, str) else data
    if len(raw) <= MAX_CAPTURED_OUTPUT_BYTES:
        return raw.decode("utf-8", errors="replace")
    head = raw[:MAX_CAPTURED_OUTPUT_BYTES]
    return head.decode("utf-8", errors="replace") + \
        f"\n...[truncated, {len(raw) - MAX_CAPTURED_OUTPUT_BYTES} more bytes]"


def docker_capacity(_runner=None) -> tuple[int | None, int | None]:
    """What the Docker daemon can actually give a container: (cpus, mem_mb).

    NOT the same as the host's own CPU/RAM, which is what hardware.py
    reports. On Docker Desktop (macOS, Windows) containers run inside a
    Linux VM with its own, usually smaller, allocation -- so a Mac with 8
    cores and 8GB might offer a VM with 4 cores and 2GB. `docker run --cpus`
    above the daemon's NCPU is a hard error (exit 125), which means a node
    clamped only against its HOST specs cannot start any container at all.
    Caught live on a provider's machine, where the real docker message was
    itself hidden by the _truncate bug above.

    Returns (None, None) when docker cannot be asked -- an honest unknown,
    same posture as detect_ram_mb, so a caller falls back rather than
    refusing to run.
    """
    runner = _runner or _run_docker_info
    try:
        ncpu_raw, mem_raw = runner().split()
        ncpu, mem_bytes = int(ncpu_raw), int(mem_raw)
    except (OSError, ValueError, subprocess.SubprocessError, DockerUnavailable):
        return None, None
    return (ncpu or None), (mem_bytes // (1024 * 1024) or None)


def _run_docker_info() -> str:
    _require_docker()
    return subprocess.run(
        ["docker", "info", "--format", "{{.NCPU}} {{.MemTotal}}"],
        capture_output=True, text=True, timeout=5, check=True,
    ).stdout


def run_job(spec: JobSpec, on_container_started=None, cancel_event=None) -> JobResult:
    """Run one job to completion (or timeout) and return its outcome.

    Synchronous and blocking by design — this does real wall-clock waiting
    for a container, potentially for a long time. Callers on an asyncio event
    loop (the worker's link.py) must run this via asyncio.to_thread so the
    heartbeat loop is not stalled for the job's whole duration.
    """
    _require_docker()

    workspace = Path(tempfile.mkdtemp(prefix="nodeva-job-"))
    # A real, live-caught, environment-dependent bug: tempfile.mkdtemp()
    # defaults to mode 0700, owned by whoever runs THIS process (root or a
    # CI runner's own user) -- but the container runs as UID 65534
    # (nobody), below, on a read-only root filesystem with /workspace as
    # its ONLY writable path. On a real Linux Docker host, UID 65534 is
    # neither the owner nor in the group of a 0700 directory it didn't
    # create, so every job failed to write anything at all. This passed
    # on macOS (Docker Desktop's VM-based bind-mount sharing doesn't
    # enforce the same host-UID-vs-container-UID check) and failed the
    # moment CI ran on a real Linux runner -- caught by
    # test_workspace_mount_is_writable, which is the one test whose
    # entire job is to catch exactly this. 0o777 is safe here specifically
    # because this is a private, randomly-named, single-job directory
    # deleted immediately after (see the `finally` block below), not
    # anything long-lived or shared.
    workspace.chmod(0o777)
    container_id = None
    started = time.monotonic()
    try:
        container_id = _start(spec, workspace)
        if on_container_started is not None:
            on_container_started(container_id)
        timeout_s = float(spec.timeout_seconds)
        if spec.deadline_epoch_ms is not None:
            timeout_s = min(timeout_s, (spec.deadline_epoch_ms - time.time() * 1000) / 1000)
        if timeout_s <= 0:
            subprocess.run(["docker", "kill", container_id],
                           capture_output=True, timeout=DOCKER_CLI_TIMEOUT_S)
            exit_code, hit_timeout, cancelled = None, True, False
        else:
            exit_code, hit_timeout, cancelled = _wait(container_id, timeout_s, cancel_event)
        stdout, stderr = _read_logs(container_id)
        oom = False if hit_timeout else _was_oom_killed(container_id)

        if cancelled:
            status = "cancelled"
        elif hit_timeout:
            status = "timed_out"
        elif oom:
            status = "oom_killed"
        elif exit_code == 0:
            status = "succeeded"
        else:
            status = "failed"

        return JobResult(
            status=status, exit_code=exit_code, stdout=stdout, stderr=stderr,
            duration_seconds=time.monotonic() - started,
        )
    except subprocess.CalledProcessError as e:
        return JobResult(
            status="error", exit_code=None,
            stdout="", stderr=_truncate(e.stderr or b""),
            duration_seconds=time.monotonic() - started,
        )
    finally:
        if container_id:
            # -f: the container may still be running (timeout path). Best
            # effort — a failure to remove leaks a stopped container, which is
            # a cleanup nuisance, not a security hole, so it is logged by the
            # caller rather than raised.
            subprocess.run(["docker", "rm", "-f", container_id],
                            capture_output=True, timeout=DOCKER_CLI_TIMEOUT_S)
        shutil.rmtree(workspace, ignore_errors=True)


def _start(spec: JobSpec, workspace: Path) -> str:
    args = [
        "docker", "run", "-d",
        "--read-only",
        "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory", f"{spec.memory_mb}m",
        "--memory-swap", f"{spec.memory_mb}m",  # equal to memory: no swap growth
        "--cpus", str(spec.cpus),
        "--pids-limit", str(spec.pids_limit),
        "--log-driver", "local",
        "--log-opt", "max-size=2m",
        "--log-opt", "max-file=2",
        "-u", "65534:65534",  # nobody:nogroup — never root
        "-v", f"{workspace}:/workspace",
        "-w", "/workspace",
    ]
    if not spec.pull:
        args += ["--pull=never"]
    args += ["--network", "bridge" if spec.network else "none"]
    for k, v in spec.env.items():
        args += ["-e", f"{k}={v}"]
    if spec.gpu_device_ids:
        if spec.gpu_runtime == "nvidia":
            for gpu_id in spec.gpu_device_ids:
                args += ["--gpus", "all" if gpu_id == "all" else f'device={gpu_id}']
        elif spec.gpu_runtime == "amd":
            args += ["--device=/dev/kfd", "--device=/dev/dri"]
            args += _gpu_device_groups("/dev/kfd", "/dev/dri")
        elif spec.gpu_runtime == "intel":
            args += ["--device=/dev/dri"]
            args += _gpu_device_groups("/dev/dri")
        else:
            raise ValueError(f"unsupported GPU runtime: {spec.gpu_runtime}")
    args.append(spec.image)
    args += spec.command

    proc = subprocess.run(args, capture_output=True, text=True,
                           timeout=DOCKER_CLI_TIMEOUT_S, check=True)
    return proc.stdout.strip()


def _gpu_device_groups(*paths: str) -> list[str]:
    """Pass through host device GIDs so the unprivileged job user can open
    DRM/ROCm devices without running the workload as root."""
    group_ids = set()
    for path in paths:
        candidates = [path]
        if path == "/dev/dri":
            candidates = ["/dev/dri/renderD128", "/dev/dri/card0"]
        for candidate in candidates:
            try:
                group_ids.add(os.stat(candidate).st_gid)
            except OSError:
                continue
    return [arg for gid in sorted(group_ids) for arg in ("--group-add", str(gid))]


def _wait(container_id: str, timeout_s: float, cancel_event=None) -> tuple[int | None, bool, bool]:
    """Returns (exit_code, hit_timeout, cancelled)."""
    try:
        proc = subprocess.Popen(
            ["docker", "wait", container_id],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        deadline = time.monotonic() + timeout_s
        while proc.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                subprocess.run(["docker", "kill", container_id],
                               capture_output=True, timeout=DOCKER_CLI_TIMEOUT_S)
                stdout, _ = proc.communicate(timeout=DOCKER_CLI_TIMEOUT_S)
                return int(stdout.strip() or 137), False, True
            if time.monotonic() >= deadline:
                subprocess.run(["docker", "kill", container_id],
                               capture_output=True, timeout=DOCKER_CLI_TIMEOUT_S)
                proc.communicate(timeout=DOCKER_CLI_TIMEOUT_S)
                return None, True, False
            time.sleep(0.1)
        stdout, _ = proc.communicate()
        return int(stdout.strip()), False, bool(cancel_event and cancel_event.is_set())
    except subprocess.TimeoutExpired:
        # The container is still running. Kill it — SIGKILL, not a polite
        # SIGTERM, because a hostile or hung job is not expected to cooperate,
        # and it must vacate the GPU before the next reservation starts.
        subprocess.run(["docker", "kill", container_id],
                        capture_output=True, timeout=DOCKER_CLI_TIMEOUT_S)
        return None, True, False


def cancel_container(container_id: str) -> bool:
    """Best-effort immediate stop used when cancellation arrives as Docker starts."""
    proc = subprocess.run(["docker", "kill", container_id], capture_output=True,
                          timeout=DOCKER_CLI_TIMEOUT_S)
    return proc.returncode == 0


def _read_logs(container_id: str) -> tuple[str, str]:
    # Drain both pipes concurrently and keep only the prefix of each stream.
    # Reader threads also work on Windows, where selectors cannot poll pipes.
    def capture(pipe, index):
        while chunk := pipe.read(64 * 1024):
            sizes[index] += len(chunk)
            remaining = MAX_CAPTURED_OUTPUT_BYTES - len(buffers[index])
            buffers[index].extend(chunk[:remaining])

    buffers = [bytearray(), bytearray()]
    sizes = [0, 0]
    with subprocess.Popen(["docker", "logs", container_id],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        readers = [Thread(target=capture, args=(pipe, index))
                   for index, pipe in enumerate((proc.stdout, proc.stderr))]
        for reader in readers:
            reader.start()
        try:
            proc.wait(timeout=DOCKER_CLI_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            proc.kill()
            raise
        finally:
            for reader in readers:
                reader.join()

    output = []
    for buffer, size in zip(buffers, sizes):
        message = buffer.decode("utf-8", errors="replace")
        if size > len(buffer):
            message += f"\n...[truncated, {size - len(buffer)} more bytes]"
        output.append(message)
    return output[0], output[1]


def _was_oom_killed(container_id: str) -> bool:
    proc = subprocess.run(
        ["docker", "inspect", "--format={{.State.OOMKilled}}", container_id],
        capture_output=True, text=True, timeout=DOCKER_CLI_TIMEOUT_S)
    return proc.stdout.strip() == "true"
