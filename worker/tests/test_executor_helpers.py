"""executor.py's pure helpers -- the parts that need no docker daemon.

Deliberately NOT in test_executor.py: that module is skipped wholesale when
docker is missing (its controls are only meaningful against a real daemon),
and both helpers here are exactly what you want covered on a machine that
has no docker at all -- including the one that reports what docker offers.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from nodeva_worker.executor import (
    _truncate, docker_capacity, DockerUnavailable, MAX_CAPTURED_OUTPUT_BYTES,
)


# --- captured output, in both forms subprocess produces -----------------
# _truncate assumed bytes, but `_start` runs docker with text=True, so a
# failed `docker run` carries str. The handler for a container that could
# not start therefore crashed with AttributeError('str' object has no
# attribute 'decode'), hiding docker's own explanation of the failure --
# the only thing that could have diagnosed it. Caught live on a provider's
# machine, where it masked a separate docker error completely.

def test_truncate_accepts_the_str_a_failed_docker_run_carries():
    assert _truncate("docker: Error response from daemon") == \
        "docker: Error response from daemon"


def test_truncate_still_accepts_the_bytes_docker_logs_carries():
    assert _truncate(b"hello from the container") == "hello from the container"


def test_truncate_caps_long_output_in_either_form():
    long_text = "x" * (MAX_CAPTURED_OUTPUT_BYTES + 500)
    for value in (long_text, long_text.encode()):
        out = _truncate(value)
        assert "truncated, 500 more bytes" in out


def test_truncate_handles_undecodable_bytes_without_raising():
    assert "�" in _truncate(b"\xff\xfe not utf-8")


# --- what the DAEMON offers, which is not what the host has -------------
# On Docker Desktop containers run in a Linux VM with its own allocation,
# so an 8-core/8GB Mac can present a 4-core/2GB daemon. `docker run --cpus`
# above the daemon's NCPU is a hard error (exit 125), so clamping only
# against host specs leaves such a node unable to start any container.

def test_docker_capacity_reads_the_daemons_own_cpu_and_memory():
    cpus, mem_mb = docker_capacity(_runner=lambda: "4 2061584384\n")
    assert cpus == 4
    assert mem_mb == 1966, "2061584384 bytes is 1966 MB -- the VM's, not the host's"


def test_docker_capacity_is_unknown_rather_than_zero_without_docker():
    # Same honest-unknown posture as detect_ram_mb: a caller must be able to
    # fall back, not be handed a 0 that would clamp every job to nothing.
    def no_docker():
        raise DockerUnavailable("docker CLI not found on PATH")

    assert docker_capacity(_runner=no_docker) == (None, None)


def test_docker_capacity_survives_unparseable_output():
    assert docker_capacity(_runner=lambda: "<no value> <no value>") == (None, None)
    assert docker_capacity(_runner=lambda: "") == (None, None)


def test_docker_capacity_reports_zeroes_as_unknown():
    # A daemon that answers 0 tells us nothing useful, and a 0 ceiling would
    # clamp every job to an unrunnable limit.
    assert docker_capacity(_runner=lambda: "0 0") == (None, None)
