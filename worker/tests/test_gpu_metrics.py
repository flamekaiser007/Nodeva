from pathlib import Path
import subprocess

from nodeva_worker import gpu_metrics


def test_nvidia_memory_only_counts_container_processes(monkeypatch):
    monkeypatch.setattr(gpu_metrics.sys, "platform", "linux")
    monkeypatch.setattr(Path, "read_text", lambda path:
                        "container-id" if path.name == "cgroup" else "1 (python) " + "0 " * 20)

    def run(args, **kwargs):
        output = "PID\n101\n102\n" if args[0] == "docker" else "101, 120\n101, 32\n102, 64\n999, 8000\n"
        return subprocess.CompletedProcess(args, 0, output)

    monkeypatch.setattr(gpu_metrics.subprocess, "run", run)
    assert gpu_metrics.nvidia_job_memory_mib("container-id") == 216


def test_nvidia_memory_is_unavailable_with_unmapped_processes(monkeypatch):
    monkeypatch.setattr(gpu_metrics.sys, "platform", "linux")
    monkeypatch.setattr(Path, "read_text", lambda path: "other-container")
    monkeypatch.setattr(gpu_metrics.subprocess, "run", lambda args, **kwargs:
                        subprocess.CompletedProcess(args, 0, "PID\n101\n"))
    assert gpu_metrics.nvidia_job_memory_mib("container-id") is None
