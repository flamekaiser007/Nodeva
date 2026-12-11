"""Sample GPU memory for compute processes belonging to a local Linux container."""

import csv
from pathlib import Path
import subprocess
import sys


def nvidia_job_memory_mib(container_id):
    if sys.platform != "linux":
        return None

    def query(args):
        return subprocess.run(args, capture_output=True, text=True, check=True, timeout=2).stdout

    def container_processes():
        lines = query(["docker", "top", container_id, "-o", "pid"]).splitlines()
        # Confirm the Docker daemon and NVIDIA driver use the same host PIDs.
        # A remote daemon or an unrecognized cgroup layout is unsupported.
        processes = {}
        for line in lines[1:]:
            pid = int(line.strip())
            proc = Path("/proc") / str(pid)
            try:
                if container_id in (proc / "cgroup").read_text():
                    # Field 22 is process start time. Compare it across the
                    # sample to exclude a PID that exited and was reused.
                    processes[pid] = (proc / "stat").read_text().rsplit(")", 1)[1].split()[19]
            except FileNotFoundError:
                continue
        return processes

    try:
        before = container_processes()
        if not before:
            return None
        rows = csv.reader(query([
            "nvidia-smi", "--query-compute-apps=pid,used_gpu_memory",
            "--format=csv,noheader,nounits",
        ]).splitlines(), skipinitialspace=True)
        readings = [(int(pid), memory.strip()) for pid, memory in rows if pid.strip()]
        after = container_processes()
        matched = [memory for pid, memory in readings if pid in before and before[pid] == after.get(pid)]
        return sum(map(int, matched)) if matched and all(value.isdecimal() for value in matched) else None
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None
