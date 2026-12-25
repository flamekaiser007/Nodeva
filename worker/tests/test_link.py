"""Tests for WorkerLink's message handlers, against a real ReservationStore
(the local SQLite authority) and a fake `ws` that just records what got
sent -- no real network needed, since these handlers are pure
"read/mutate the local store, reply with JSON" logic.

Focused on the reconciliation handlers added alongside the platform's
RESERVATION_STATUS_QUERY / RESERVE_RELEASE messages (see
backend/src/ws/protocol.js and docs/reservation-protocol.md's failure
matrix, row 5) -- link.py's other handlers are already exercised live by
scripts/e2e_demo.sh.
"""
import asyncio
import json
import time
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest
import websockets
from nodeva_worker.link import WorkerLink, NodeRejected
from nodeva_worker.executor import JobResult
from nodeva_worker.reservations import ReservationStore, HELD, CONFIRMED, RELEASED

T0 = 1_800_000_000_000
HOUR = 3_600_000


class FakeWs:
    def __init__(self):
        self.sent = []

    async def send(self, raw):
        self.sent.append(json.loads(raw))

    def last(self):
        return self.sent[-1]


class FakeIdentity:
    """link.py's constructor needs an identity object; these two handlers
    never touch it, so a stand-in that would loudly fail if it were called
    is more useful than a real keypair here."""
    def sign_body(self, body):
        raise AssertionError("status query / release must not sign anything")

    def sign_raw(self, data):
        raise AssertionError("status query / release must not sign anything")


@pytest.fixture(autouse=True)
def no_ambient_docker(monkeypatch):
    """Keep _resource_limits' ceilings under each test's control.

    docker_capacity() shells out to a REAL daemon, so without this these
    tests would assert different things depending on whether the machine
    running them happens to have docker, and on how much that docker was
    given -- passing locally and clamping unexpectedly in CI, whose worker
    job does have a daemon. Tests that care about the docker ceiling
    override this themselves.
    """
    import nodeva_worker.link as link_module
    monkeypatch.setattr(link_module, "docker_capacity", lambda: (None, None))


@pytest.fixture
def link(tmp_path):
    store = ReservationStore(tmp_path / "res.sqlite")
    return WorkerLink(url="ws://unused", node_id="node-1", identity=FakeIdentity(),
                       store=store, price_paise_hr=4300)


def run(coro):
    return asyncio.run(coro)


def test_status_query_reports_held(link):
    link.store.try_lock("r1", T0, T0 + HOUR, 4300)
    ws = FakeWs()
    run(link._on_status_query(ws, {"reservation_id": "r1"}))
    assert ws.last() == {"type": "RESERVATION_STATUS", "reservation_id": "r1", "status": HELD}


def test_status_query_reports_confirmed_after_commit(link):
    link.store.try_lock("r1", T0, T0 + HOUR, 4300)
    link.store.commit("r1")
    ws = FakeWs()
    run(link._on_status_query(ws, {"reservation_id": "r1"}))
    assert ws.last()["status"] == CONFIRMED


def test_status_query_reports_null_for_an_unknown_reservation(link):
    # The exact scenario this protocol addition exists for: the platform
    # asks about a reservation_id it is unsure about. A clean null, not an
    # error, not a crash.
    ws = FakeWs()
    run(link._on_status_query(ws, {"reservation_id": "never-heard-of-it"}))
    assert ws.last() == {"type": "RESERVATION_STATUS", "reservation_id": "never-heard-of-it", "status": None}


def test_release_frees_a_confirmed_hold_unconditionally(link):
    link.store.try_lock("r1", T0, T0 + HOUR, 4300)
    link.store.commit("r1")
    assert link.store.status_of("r1") == CONFIRMED

    ws = FakeWs()
    run(link._on_release(ws, {"reservation_id": "r1"}))

    assert link.store.status_of("r1") == RELEASED
    assert ws.last() == {"type": "RELEASE_ACK", "reservation_id": "r1"}


def test_release_of_an_already_released_or_unknown_reservation_still_acks(link):
    # Unconditional per the handler's own contract -- the platform has
    # already decided this is over; the node's job is to agree, not argue,
    # even if there was nothing to release in the first place.
    ws = FakeWs()
    run(link._on_release(ws, {"reservation_id": "was-never-here"}))
    assert ws.last() == {"type": "RELEASE_ACK", "reservation_id": "was-never-here"}


def test_release_frees_the_slot_for_a_real_rebooking(link):
    # Proves the release actually has the effect the whole feature exists
    # for: an orphaned CONFIRMED hold released via this path must stop
    # blocking the window it occupied.
    link.store.try_lock("r1", T0, T0 + HOUR, 4300)
    link.store.commit("r1")

    run(link._on_release(FakeWs(), {"reservation_id": "r1"}))

    body = link.store.try_lock("r2", T0, T0 + HOUR, 4300)  # must not raise
    assert body["reservation_id"] == "r2"


# --- heartbeat content -------------------------------------------------

def test_heartbeat_reports_real_cpu_and_ram_alongside_gpu_and_liveness(link, monkeypatch):
    # Proves the message WorkerLink actually sends has the shape
    # api/server.js's onHeartbeat expects -- a unit test on hardware.py's
    # detect_cpu_cores/detect_ram_mb alone wouldn't catch a mistake in how
    # link.py wires them into this message.
    import nodeva_worker.link as link_module
    monkeypatch.setattr(link_module, "detect_cpu_cores", lambda: 16)
    monkeypatch.setattr(link_module, "detect_ram_mb", lambda: 32768)
    monkeypatch.setattr(link_module, "detect_gpus", lambda: (_ for _ in ()).throw(link_module.NoGpu("no gpu")))

    msg = link._build_heartbeat((8, 3916))
    assert msg["job_capacity"] == {"cpu_cores": 8, "ram_mb": 3916}
    assert msg["type"] == "HEARTBEAT"
    assert msg["cpu_cores"] == 16
    assert msg["ram_mb"] == 32768
    assert msg["gpu"] is None
    assert msg["live_reservations"] == 0


def test_heartbeat_includes_total_vram_alongside_free_vram(link, monkeypatch):
    # vram_free_mb already existed for live availability; vram_total_mb is
    # what lets the backend compare against the node's ENROLLED
    # gpu_vram_mb claim, which free VRAM alone can't do (free VRAM is
    # always less than total, by design -- comparing it to the enrollment
    # claim would flag every honest node as a mismatch).
    import nodeva_worker.link as link_module
    from nodeva_worker.hardware import GpuInfo
    monkeypatch.setattr(link_module, "detect_cpu_cores", lambda: 8)
    monkeypatch.setattr(link_module, "detect_ram_mb", lambda: 16384)
    monkeypatch.setattr(
        link_module, "detect_gpus",
        lambda: [GpuInfo("RTX 4090", 24564, 1832, 31, 47, 371, "550.54.14")])

    msg = link._build_heartbeat()
    assert msg["gpu"]["vram_total_mb"] == 24564
    assert msg["gpu"]["vram_free_mb"] == 24564 - 1832 - 1024


# --- P2P discovery (peer.py) wiring -------------------------------------

def test_peer_discovery_is_off_by_default(link):
    # peer_port defaults to None -- a node that never opts in never listens
    # for direct connections at all, matching the off-by-default pattern
    # every other opt-in capability in this project follows.
    assert link.peer_port is None
    assert link._peer_server is None


def test_configuring_a_peer_port_creates_a_server_but_does_not_start_it_yet():
    from pathlib import Path
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        store = ReservationStore(Path(d) / "res.sqlite")
        l = WorkerLink(url="ws://unused", node_id="node-1", identity=FakeIdentity(),
                        store=store, price_paise_hr=4300, peer_port=0)
        assert l._peer_server is not None
        # start() itself is only called from run_forever -- constructing a
        # WorkerLink must never open a socket as a side effect.
        assert l._peer_server_bound_port is None


def test_peer_info_from_the_platform_is_recorded_in_the_directory(link):
    ws = FakeWs()
    run(link._on_peer_info(ws, {
        "node_id": "node-2", "public_key_hex": "ab" * 32, "host": "203.0.113.5", "port": 41000,
    }))
    known = link.peer_directory.get("node-2")
    assert known == {"public_key": bytes.fromhex("ab" * 32), "host": "203.0.113.5", "port": 41000}
    # A pure record -- nothing is sent back to the platform for this.
    assert ws.sent == []


def test_peer_info_with_no_dialable_route_is_still_recorded(link):
    # host/port: null means "we know who this node is, but not how to reach
    # it directly" -- e.g. the sibling never advertised a peer port. Still
    # worth recording: connect_to_peer's own job is to fail fast on this,
    # not this handler's.
    run(link._on_peer_info(FakeWs(), {
        "node_id": "node-3", "public_key_hex": "cd" * 32, "host": None, "port": None,
    }))
    assert link.peer_directory.get("node-3")["port"] is None


# --- _heartbeat_loop shutdown behavior ----------------------------------
# Real, live-caught bug: running run_worker.py as an actual long-lived
# process (not a short-lived test) and stopping it with Ctrl+C produced an
# ugly ExceptionGroup traceback instead of a clean shutdown. _stop_waiter
# closing the socket races _heartbeat_loop's own send/sleep cycle, and its
# next ws.send() raised ConnectionClosedOK straight into the surrounding
# TaskGroup (_session) -- unlike _message_loop's `async for raw in ws`,
# which already ends silently on a closed connection.

class ConnectionClosingWs:
    """A fake ws whose send() raises ConnectionClosedOK after a given
    number of successful sends -- simulates a heartbeat landing on a
    connection that closed (deliberately, via _stop_waiter, or otherwise)
    in between two heartbeat ticks."""
    def __init__(self, closes_after=0):
        self.sent = []
        self._closes_after = closes_after

    async def send(self, raw):
        if len(self.sent) >= self._closes_after:
            raise websockets.ConnectionClosedOK(None, None)
        self.sent.append(json.loads(raw))


def test_heartbeat_loop_exits_quietly_when_the_connection_is_already_closed(link):
    ws = ConnectionClosingWs(closes_after=0)
    # Must return (a clean task exit), not raise -- run() would surface any
    # exception the coroutine raises, so this itself is the assertion.
    run(link._heartbeat_loop(ws))


def test_heartbeat_loop_sends_normally_until_the_connection_closes(link, monkeypatch):
    # HEARTBEAT_INTERVAL_S patched down to 0 so this test doesn't actually
    # wait 15 real seconds three times over.
    import nodeva_worker.link as link_module
    monkeypatch.setattr(link_module, "HEARTBEAT_INTERVAL_S", 0)
    ws = ConnectionClosingWs(closes_after=3)
    run(link._heartbeat_loop(ws))
    assert len(ws.sent) == 3
    assert all(msg["type"] == "HEARTBEAT" for msg in ws.sent)


# --- job resource limits ------------------------------------------------
# Before these were wired through, _run_and_report built its JobSpec without
# memory_mb/cpus at all, so EVERY job on EVERY node silently ran at
# JobSpec's 2048MB/2.0-core defaults -- regardless of the ram_mb/cpu_cores
# the provider advertised, /search filtered on, and the buyer paid for.

@pytest.mark.parametrize("daemon,requested,expected", [
    ((8, 8192), {"memory_mb": 7168, "cpus": 8}, (7168, 8)),
    ((4, 3916), {"memory_mb": 3500, "cpus": 2}, (3500, 2)),
    ((1, 1536), {}, (1536, 1)),
    ((8, 8192), {"memory_mb": 8192}, "worker_capacity_changed"),
    ((4, 3916), {"cpus": 8}, "worker_capacity_changed"),
    ((None, None), {}, "docker_unavailable_on_worker"),
])
def test_capacity_checked_before_acceptance(link, monkeypatch, daemon, requested, expected):
    import nodeva_worker.link as module
    monkeypatch.setattr(module, "docker_capacity", lambda: daemon)
    monkeypatch.setattr(module, "detect_ram_mb", lambda: 8192)
    monkeypatch.setattr(module, "detect_cpu_cores", lambda: 8)
    captured = []

    def execute(spec, on_start, cancel):
        captured.append((spec.memory_mb, spec.cpus))
        return JobResult(status="succeeded", exit_code=0, stdout="", stderr="", duration_seconds=1)

    monkeypatch.setattr(module, "run_job", execute)
    now = int(time.time() * 1000)
    link.store.try_lock("r1", now - 100, now + HOUR, 4300)
    link.store.commit("r1")
    ws = FakeWs()

    async def submit():
        await link._on_job_submit(ws, {"reservation_id": "r1", "job_id": "j1",
                                       "image": "alpine", "command": ["true"], **requested})
        pending = asyncio.all_tasks() - {asyncio.current_task()}
        if pending:
            await asyncio.gather(*pending)

    run(submit())
    if isinstance(expected, str):
        assert ws.sent == [{"type": "JOB_REJECTED", "job_id": "j1", "reason": expected}]
        assert not captured
    else:
        assert ws.sent[0]["type"] == "JOB_ACCEPTED"
        assert ws.last()["status"] == "succeeded"
        assert ws.last()["slot_retained"] is True
        assert link.store.status_of("r1") == CONFIRMED
        assert captured == [expected]


# --- handshake rejection ------------------------------------------------
# A node_id the backend doesn't know used to surface as
# `RuntimeError: expected CHALLENGE, got REJECT` plus a full traceback,
# which says nothing about the actual cause. The common real case: the node
# was enrolled against a DEPLOYED backend while the worker still points at
# the local default --url, so the two are looking at different databases.

class RejectingWs:
    def __init__(self, reason="unknown node_id"):
        self.reason = reason
        self.sent = []

    async def send(self, raw):
        self.sent.append(json.loads(raw))

    async def recv(self):
        return json.dumps({"type": "REJECT", "reason": self.reason})


def test_a_rejected_handshake_names_the_url_the_node_and_what_to_check(link):
    ws = RejectingWs()
    with pytest.raises(NodeRejected) as excinfo:
        run(link._authenticate(ws))

    message = str(excinfo.value)
    assert link.url in message, "must name the backend actually being talked to"
    assert link.node_id in message, "must name the node that was refused"
    assert "unknown node_id" in message, "must pass through the server's own reason"
    assert "--url" in message, "must point at the setting that is usually wrong"


def test_a_rejection_without_a_reason_still_produces_a_usable_message(link):
    class NoReasonWs(RejectingWs):
        async def recv(self):
            return json.dumps({"type": "REJECT"})

    with pytest.raises(NodeRejected, match="REJECT"):
        run(link._authenticate(NoReasonWs()))


def test_failed_workload_keeps_slot_for_a_second_job(link, monkeypatch):
    import nodeva_worker.link as module
    monkeypatch.setattr(module, "docker_capacity", lambda: (4, 4096))
    monkeypatch.setattr(module, "detect_ram_mb", lambda: 8192)
    monkeypatch.setattr(module, "detect_cpu_cores", lambda: 4)
    monkeypatch.setattr(module, "run_job", lambda *args: JobResult("failed", 1, "", "error", 1))
    now = int(time.time() * 1000)
    link.store.try_lock("r1", now - 100, now + HOUR, 4300)
    link.store.commit("r1")

    async def exercise():
        ws = FakeWs()
        for job_id in ("j1", "j2"):
            await link._on_job_submit(ws, {"reservation_id": "r1", "job_id": job_id,
                                           "image": "alpine", "command": ["false"]})
            assert ws.last()["type"] == "JOB_ACCEPTED"
            await asyncio.gather(*(asyncio.all_tasks() - {asyncio.current_task()}))
            assert ws.last()["slot_retained"] is True
            assert link.store.status_of("r1") == CONFIRMED

    run(exercise())


def test_provider_stop_cancels_job_and_replays_until_acknowledged(link, monkeypatch):
    import nodeva_worker.link as module
    monkeypatch.setattr(module, "docker_capacity", lambda: (4, 4096))
    monkeypatch.setattr(module, "detect_ram_mb", lambda: 8192)
    monkeypatch.setattr(module, "detect_cpu_cores", lambda: 4)
    now = int(time.time() * 1000)
    link.store.try_lock("r1", now - 100, now + HOUR, 4300)
    link.store.commit("r1")

    def execute(spec, on_start, cancel):
        assert cancel.wait(2)
        return JobResult("cancelled", 137, "", "", 1)

    monkeypatch.setattr(module, "run_job", execute)

    async def exercise():
        ws = FakeWs()
        await link._on_job_submit(ws, {"reservation_id": "r1", "job_id": "j1",
                                       "image": "alpine", "command": ["sleep", "60"]})
        assert ws.last()["type"] == "JOB_ACCEPTED"
        link.stop()
        await link._finish_stopping()
        assert link.store.status_of("r1") == CONFIRMED
        assert not link._jobs
        assert not link._unsent_results
        await link._report_provider_stops(ws)
        assert ws.last()["status"] == "provider_stopped"
        assert ws.last()["replayed"] is False
        assert link.store.pending_provider_stops() == ["j1"]
        link.store = ReservationStore(Path(link.store._path))
        await link._report_provider_stops(ws)
        assert ws.sent[-1] == ws.sent[-2]
        restarted = WorkerLink(url=link.url, node_id=link.node_id, identity=link.identity,
                               store=link.store, price_paise_hr=link.price_paise_hr)
        await restarted._report_provider_stops(ws)
        assert ws.last()["replayed"] is True

        async def messages():
            yield json.dumps({"type": "PROVIDER_STOP_ACK", "job_id": "j1"})

        await link._message_loop(messages())
        assert not link.store.pending_provider_stops()

    run(exercise())


def test_unsent_cancelled_result_is_reported_on_a_new_connection(link):
    class DisconnectedWs:
        async def send(self, raw):
            raise websockets.ConnectionClosed(None, None)

    async def report():
        result = {"type": "JOB_RESULT", "job_id": "cancelled-job", "status": "cancelled"}
        link._unsent_results["cancelled-job"] = result
        with pytest.raises(websockets.ConnectionClosed):
            await link._send_job_result(DisconnectedWs(), "cancelled-job")
        connected = FakeWs()
        await link._send_job_result(connected, "cancelled-job")
        assert connected.sent == [result]
        assert not link._unsent_results

    run(report())


def test_readiness_test_uses_a_small_fixed_container_and_reports_result(link, monkeypatch):
    import nodeva_worker.link as link_module
    monkeypatch.setattr(link_module, "docker_capacity", lambda: (4, 1024))
    specs = []

    def run_check(spec):
        specs.append(spec)
        return JobResult("succeeded", 0, "", "", 0.1)

    monkeypatch.setattr(link_module, "run_job", run_check)
    ws = FakeWs()

    async def check():
        await link._on_readiness_test(ws, {"request_id": "check-1", "image": "ignored"})
        await link._readiness_task

    run(check())
    assert ws.last()["accepted"] is True
    assert specs[0].image == "alpine:3.20"
    assert not specs[0].pull
    assert not specs[0].network
    assert link._build_heartbeat((4, 1024), True)["readiness_test"]["status"] == "passed"


def test_readiness_test_stays_clear_of_an_upcoming_booking(link):
    import time
    now = int(time.time() * 1000)
    link.store.try_lock("soon", now + 30_000, now + 300_000, 4300)
    ws = FakeWs()
    run(link._on_readiness_test(ws, {"request_id": "check-2"}))
    assert ws.last()["reason"] == "machine_busy"
    assert link._readiness_task is None
