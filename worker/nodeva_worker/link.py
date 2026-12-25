"""Backend connection: the worker's half of the wire protocol.

Dials OUT to the platform and stays connected — see backend/src/ws/protocol.js
for why. Everything here is one asyncio task per concern (connection loop,
heartbeat loop) so a stuck reservation handler cannot silently stop
heartbeats, which would make an online node look dead.
"""

import asyncio
import json
import logging
import subprocess
import threading
import time

import websockets

from .canonical import encode
from .gpu_metrics import nvidia_job_memory_mib
from .executor import (
    JobSpec, run_job, DockerUnavailable, docker_capacity,
    cancel_container, docker_daemon_available,
)
from .hardware import (
    detect_gpus, offerable_vram_mb, detect_cpu_cores,
    detect_ram_mb, job_capacity, NoGpu,
)
from .reservations import ReservationStore, SlotUnavailable, CONFIRMED, RUNNING
from .peer import PeerServer, PeerDirectory

log = logging.getLogger("nodeva.worker.link")

HEARTBEAT_INTERVAL_S = 15
RECONNECT_BACKOFF_S = (1, 2, 5, 10, 30)  # capped exponential-ish backoff


class NodeRejected(Exception):
    """The platform refused this node at the handshake, before any signing.

    Almost always a configuration mistake rather than a bug, and the two
    causes are worth naming explicitly because they look identical from
    here: the node_id isn't registered on the backend this worker is
    pointed at (commonly a node enrolled against a DEPLOYED backend while
    the worker still uses the local default --url, or vice versa), or the
    node was retired.
    """


class WorkerLink:
    def __init__(self, *, url: str, node_id: str, identity, store: ReservationStore,
                 price_paise_hr: int, peer_port: int | None = None):
        """`peer_port` opts this node into direct peer connections (Phase 2
        P2P discovery, see peer.py) -- None (the default) means this node
        never listens for one and is only ever discoverable by identity, not
        dialable. Pass 0 to let the OS pick a free port, or a specific port
        if it needs to match a router's port-forwarding rule."""
        self.url = url
        self.node_id = node_id
        self.identity = identity
        self.store = store
        self.price_paise_hr = price_paise_hr
        self.peer_port = peer_port
        self.peer_directory = PeerDirectory()
        self._peer_server = PeerServer(identity=identity, node_id=node_id, directory=self.peer_directory) \
            if peer_port is not None else None
        self._peer_server_bound_port: int | None = None
        self._stop = asyncio.Event()
        self._jobs_lock = threading.Lock()
        self._jobs = {}
        self._unsent_results = {}
        self._socket = None
        self._readiness_task = None
        self._readiness_result = None

    def stop(self):
        if self._stop.is_set():
            return
        self._stop.set()
        with self._jobs_lock:
            for job_id, state in self._jobs.items():
                if not state["cancel_event"].is_set():
                    state["provider_stopped"] = True
                    state["cancel_event"].set()
                    self.store.record_provider_stop(job_id)

    async def run_forever(self):
        if self._peer_server is not None:
            # Started once, independent of the platform connection's own
            # reconnect loop below -- a peer that already has our address
            # from an earlier introduction should still be able to reach us
            # while we're between platform reconnect attempts.
            self._peer_server_bound_port = await self._peer_server.start(port=self.peer_port)
            log.info("listening for direct peer connections on port %s", self._peer_server_bound_port)
        try:
            attempt = 0
            while not self._stop.is_set():
                try:
                    async with websockets.connect(self.url, ping_interval=20) as ws:
                        log.info("connected to %s", self.url)
                        attempt = 0
                        await self._session(ws)
                except (websockets.ConnectionClosed, OSError) as e:
                    log.warning("connection lost: %s", e)
                if self._stop.is_set():
                    break
                delay = RECONNECT_BACKOFF_S[min(attempt, len(RECONNECT_BACKOFF_S) - 1)]
                attempt += 1
                log.info("reconnecting in %ss", delay)
                try:
                    await asyncio.wait_for(self._stop.wait(), timeout=delay)
                except TimeoutError:
                    pass
        finally:
            if self._stop.is_set():
                await self._finish_stopping()
            if self._peer_server is not None:
                await self._peer_server.stop()

    async def _finish_stopping(self):
        with self._jobs_lock:
            tasks = [job["task"] for job in self._jobs.values()]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _session(self, ws):
        await self._authenticate(ws)
        self._socket = ws
        try:
            async with asyncio.TaskGroup() as tg:
                heartbeat = tg.create_task(self._heartbeat_loop(ws))
                stop = tg.create_task(self._stop_waiter(ws))
                try:
                    await self._message_loop(ws)
                finally:
                    heartbeat.cancel()
                    if not self._stop.is_set():
                        stop.cancel()
        finally:
            self._socket = None

    async def _stop_waiter(self, ws):
        await self._stop.wait()
        await self._finish_stopping()
        try:
            await self._report_provider_stops(ws)
            async with asyncio.timeout(5):
                while self.store.pending_provider_stops():
                    await asyncio.sleep(0.1)
        except (websockets.ConnectionClosed, TimeoutError):
            log.warning("Provider stops will be retried on reconnect")
        await ws.close()

    async def _report_provider_stops(self, ws):
        for job_id in self.store.pending_provider_stops():
            await ws.send(json.dumps({"type": "JOB_RESULT", "job_id": job_id,
                                      "status": "provider_stopped", "duration_seconds": 0,
                                      "replayed": not self._stop.is_set()}))

    async def _authenticate(self, ws):
        await ws.send(json.dumps({"type": "HELLO", "node_id": self.node_id}))
        challenge = json.loads(await ws.recv())
        if challenge["type"] != "CHALLENGE":
            raise NodeRejected(
                f"{self.url} does not recognise node {self.node_id} "
                f"(replied {challenge['type']}"
                + (f": {challenge['reason']}" if challenge.get("reason") else "")
                + "). Check --url points at the backend this node was ENROLLED "
                  "against, and that the node is not retired."
            )
        # Sign the raw nonce bytes as sent, not a re-encoded copy — the backend
        # verifies against exactly the string it generated.
        sig = self.identity.sign_raw(challenge["nonce"].encode("utf-8"))
        await ws.send(json.dumps({"type": "CHALLENGE_RESPONSE", "signature_hex": sig.hex()}))
        reply = json.loads(await ws.recv())
        if reply["type"] != "WELCOME":
            if reply.get("reason") == "bad signature":
                raise NodeRejected(
                    f"Node {self.node_id} rejected public key {self.identity.public_key_raw().hex()}. "
                    "Compare it with Share Compute → My Machines and start the worker with "
                    "--identity-path pointing to the key used for that listing."
                )
            raise NodeRejected(f"auth rejected: {reply.get('reason', reply['type'])}")
        log.info("authenticated as %s", self.node_id)

        if self._peer_server_bound_port is not None:
            # Resent on every (re)connect: a fresh WebSocket is a fresh
            # source address as far as the platform's own observation of us
            # is concerned (see hub.js's remoteAddress), even though the
            # port we listen on ourselves hasn't changed.
            await ws.send(json.dumps({"type": "PEER_ADDR", "peer_port": self._peer_server_bound_port}))

    def _build_heartbeat(self, daemon=None, docker_reachable=None):
        """Pulled out of the send/sleep loop below so it's directly
        testable -- a `while True` body has no way to assert against a
        single message without either mocking asyncio.sleep or letting a
        test hang. Self-reported, same as everything else in hardware.py --
        lets the platform flag an HONEST mismatch against the enrollment
        form's claim (upgraded hardware, a typo, a swapped GPU), not a
        security check (see hardware.py's file header for why one isn't
        possible here)."""
        gpu = None
        try:
            gpus = detect_gpus()
            g = gpus[0]
            gpu = {
                "model": g.model,
                "vendor": g.vendor,
                "runtime": g.runtime,
                "vram_total_mb": g.vram_total_mb,
                "vram_free_mb": offerable_vram_mb(g),
                "utilization_pct": g.utilization_pct,
                "temperature_c": g.temperature_c,
            }
        except NoGpu:
            pass  # CPU-only node; heartbeat still proves liveness
        except (OSError, ValueError) as e:
            # A broken or inaccessible GPU driver must not hide otherwise
            # usable CPU capacity or interrupt this node's heartbeat.
            log.warning("GPU detection failed; reporting CPU capacity only: %s", e)
        host_cpus, host_mb = detect_cpu_cores(), detect_ram_mb()
        return {
            "job_capacity": job_capacity(host_cpus, host_mb, daemon if daemon is not None else docker_capacity()),
            "type": "HEARTBEAT", "gpu": gpu,
            "docker_reachable": docker_reachable,
            "readiness_test": self._readiness_result,
            "cpu_cores": host_cpus,
            "ram_mb": host_mb,
            "live_reservations": self.store.live_count(),
            "active_job_ids": [*self._jobs, *self._unsent_results],
        }

    async def _heartbeat_loop(self, ws):
        # A real, live-caught bug (found running run_worker.py as an actual
        # long-lived process for the first time, not a short-lived test):
        # _stop_waiter closing `ws` races this loop's own sleep/send cycle.
        # _message_loop's `async for raw in ws` ends silently when that
        # happens, but this loop's next ws.send() raises ConnectionClosedOK
        # instead -- and because both run inside the same TaskGroup
        # (_session), that one exception turned every clean Ctrl+C shutdown
        # into an ugly ExceptionGroup traceback. A closed connection here
        # is exactly as expected an outcome as it is in _message_loop; it
        # ends this task the same quiet way.
        while True:
            try:
                daemon = await asyncio.to_thread(docker_capacity)
                reachable = all(daemon) or await asyncio.to_thread(docker_daemon_available)
                await self._report_provider_stops(ws)
                await ws.send(json.dumps(self._build_heartbeat(daemon, reachable)))
                for job_id in list(self._unsent_results):
                    await self._send_job_result(ws, job_id)
            except websockets.ConnectionClosed:
                return
            await asyncio.sleep(HEARTBEAT_INTERVAL_S)

    async def _message_loop(self, ws):
        async for raw in ws:
            msg = json.loads(raw)
            if msg["type"] == "PROVIDER_STOP_ACK":
                self.store.acknowledge_provider_stop(msg["job_id"])
                continue
            handler = {
                "RESERVE_REQUEST": self._on_reserve_request,
                "RESERVE_COMMIT": self._on_reserve_commit,
                "READINESS_TEST": self._on_readiness_test,
                "JOB_SUBMIT": self._on_job_submit,
                "JOB_CANCEL": self._on_job_cancel,
                "RESERVATION_STATUS_QUERY": self._on_status_query,
                "RESERVE_RELEASE": self._on_release,
                "PEER_INFO": self._on_peer_info,
            }.get(msg["type"])
            if handler is None:
                log.warning("unhandled message type %s", msg["type"])
                continue
            await handler(ws, msg)

    async def _on_readiness_test(self, ws, msg):
        request_id = msg["request_id"]
        running = self._readiness_task is not None and not self._readiness_task.done()
        reply = {"type": "READINESS_ACK", "request_id": request_id}
        if running or self._jobs or self.store.has_booking_within(120_000):
            await ws.send(json.dumps({**reply, "accepted": False, "reason": "machine_busy"}))
            return

        self._readiness_result = {"request_id": request_id, "status": "running"}
        self._readiness_task = asyncio.create_task(self._run_readiness_test(request_id))
        await ws.send(json.dumps({**reply, "accepted": True}))

    async def _run_readiness_test(self, request_id):
        try:
            daemon = await asyncio.to_thread(docker_capacity)
            capacity = job_capacity(detect_cpu_cores(), detect_ram_mb(), daemon)
            if capacity["ram_mb"] < 32 or capacity["cpu_cores"] < 1:
                outcome = {"status": "failed", "reason": "docker_capacity_unavailable"}
            else:
                spec = JobSpec(
                    image="alpine:3.20", command=["sh", "-c", "echo ready > /workspace/check && grep -qx ready /workspace/check"],
                    timeout_seconds=5, memory_mb=32, cpus=0.25, pull=False,
                )
                result = await asyncio.to_thread(run_job, spec)
                if result.status == "succeeded":
                    outcome = {"status": "passed"}
                else:
                    reason = "test_image_missing" if "No such image" in result.stderr else "container_test_failed"
                    outcome = {"status": "failed", "reason": reason}
        except Exception:
            log.exception("readiness container test failed")
            outcome = {"status": "failed", "reason": "container_test_failed"}
        self._readiness_result = {"request_id": request_id, **outcome, "finished_at": int(time.time() * 1000)}

    async def _on_reserve_request(self, ws, msg):
        rid = msg["reservation_id"]
        if (self._readiness_task is not None and not self._readiness_task.done()
                and msg["starts_at"] < time.time() * 1000 + 120_000):
            await ws.send(json.dumps({"type": "DENY", "reservation_id": rid,
                                      "reason": "readiness_test_running"}))
            return
        try:
            body = self.store.try_lock(
                rid, msg["starts_at"], msg["ends_at"], self.price_paise_hr)
        except SlotUnavailable as e:
            await ws.send(json.dumps({
                "type": "DENY", "reservation_id": rid, "reason": "slot_taken"}))
            log.info("denied %s: %s", rid, e)
            return
        except ValueError as e:
            await ws.send(json.dumps({
                "type": "DENY", "reservation_id": rid, "reason": "invalid_window"}))
            log.info("denied %s: %s", rid, e)
            return

        body["node_id"] = self.node_id
        sig = self.identity.sign_body(body)
        await ws.send(json.dumps({
            "type": "RECEIPT", "reservation_id": rid,
            "body": body, "signature_hex": sig.hex(),
        }))
        log.info("locked and signed receipt for %s", rid)

    async def _on_reserve_commit(self, ws, msg):
        rid = msg["reservation_id"]
        ok = self.store.commit(rid)
        await ws.send(json.dumps({
            "type": "COMMITTED" if ok else "COMMIT_FAILED",
            "reservation_id": rid,
            **({} if ok else {"reason": "hold_expired_or_unknown"}),
        }))
        log.info("commit %s for %s", "accepted" if ok else "REJECTED", rid)

    async def _on_status_query(self, ws, msg):
        rid = msg["reservation_id"]
        status = self.store.status_of(rid)
        await ws.send(json.dumps({
            "type": "RESERVATION_STATUS", "reservation_id": rid, "status": status,
        }))
        log.info("reported status %s for %s", status, rid)

    async def _on_release(self, ws, msg):
        # Unconditional, deliberately: the platform asking for a release
        # means it has already decided this reservation is not going
        # forward on its side (see docs/reservation-protocol.md's failure
        # matrix, row 5). The node's job here is to agree, not to argue --
        # refusing would leave the slot permanently squatted on by a
        # reservation the platform has no way to act on any more.
        rid = msg["reservation_id"]
        self.store.release(rid)
        await ws.send(json.dumps({"type": "RELEASE_ACK", "reservation_id": rid}))
        log.info("released %s on platform request", rid)

    async def _on_peer_info(self, ws, msg):
        # Unsolicited, pushed only when the platform has a concrete reason
        # (today: a duplicate-execution verification pairing) -- this node
        # never asked for it and cannot ask for one about an arbitrary
        # node_id. Recording it is all this does; nothing here dials out on
        # its own, since not every caller wants that (see peer.py's
        # connect_to_peer for the piece that actually would).
        self.peer_directory.introduce(
            msg["node_id"], bytes.fromhex(msg["public_key_hex"]), msg.get("host"), msg.get("port"))
        log.info("introduced to peer %s (%s)", msg["node_id"],
                  f"{msg.get('host')}:{msg.get('port')}" if msg.get("port") else "no direct route")

    async def _on_job_submit(self, ws, msg):
        job_id = msg["job_id"]
        rid = msg["reservation_id"]

        # Refuse to run anything against a reservation this node has not
        # itself confirmed as paid -- the local reservation ledger is the
        # authority here too, exactly as it is for booking. A platform bug
        # (or a compromised platform) asking us to run a job for a
        # reservation we never confirmed must not be honoured just because
        # it arrived over an authenticated connection.
        status = self.store.status_of(rid)
        if status not in (CONFIRMED, RUNNING):
            await ws.send(json.dumps({
                "type": "JOB_REJECTED", "job_id": job_id,
                "reason": f"reservation not confirmed locally (status={status})",
            }))
            log.warning("rejected job %s: reservation %s status=%s", job_id, rid, status)
            return

        window = self.store.window_of(rid)
        now_ms = int(time.time() * 1000)
        if window is None or now_ms < window[0] or now_ms >= window[1]:
            await ws.send(json.dumps({
                "type": "JOB_REJECTED", "job_id": job_id,
                "reason": "outside_reserved_time_window",
            }))
            log.warning("rejected job %s: outside reservation %s time window", job_id, rid)
            return

        daemon = await asyncio.to_thread(docker_capacity)
        capacity = job_capacity(detect_cpu_cores(), detect_ram_mb(), daemon)
        if not all(capacity.values()):
            reason = "docker_unavailable_on_worker" if None in daemon else "worker_capacity_unavailable"
            await ws.send(json.dumps({"type": "JOB_REJECTED", "job_id": job_id, "reason": reason}))
            return
        if ((msg.get("memory_mb") or 0) > capacity["ram_mb"] or
                (msg.get("cpus") or 0) > capacity["cpu_cores"]):
            await ws.send(json.dumps({"type": "JOB_REJECTED", "job_id": job_id,
                                      "reason": "worker_capacity_changed"}))
            return
        limits = {"memory_mb": min(msg.get("memory_mb") or JobSpec.memory_mb, capacity["ram_mb"]),
                  "cpus": min(msg.get("cpus") or JobSpec.cpus, capacity["cpu_cores"])}

        gpu_devices = msg.get("gpu") or []
        if gpu_devices:
            try:
                detected_gpus = await asyncio.to_thread(detect_gpus)
            except (NoGpu, OSError, ValueError):
                await ws.send(json.dumps({
                    "type": "JOB_REJECTED", "job_id": job_id,
                    "reason": "gpu_unavailable_on_worker",
                }))
                return
            msg["_gpu_model"] = detected_gpus[0].model
            msg["_gpu_runtime"] = detected_gpus[0].runtime

        if self._stop.is_set():
            await ws.send(json.dumps({"type": "JOB_REJECTED", "job_id": job_id, "reason": "worker_stopping"}))
            return
        with self._jobs_lock:
            self._jobs[job_id] = {"cancel_event": threading.Event(), "container_id": None,
                                  "task": asyncio.create_task(self._run_and_report(ws, job_id, msg, limits))}
        await ws.send(json.dumps({"type": "JOB_ACCEPTED", "job_id": job_id}))
        log.info("accepted job %s for reservation %s", job_id, rid)

    async def _on_job_cancel(self, ws, msg):
        job_id = msg["job_id"]
        with self._jobs_lock:
            state = self._jobs.get(job_id)
            if state is not None:
                state["cancel_event"].set()
                container_id = state["container_id"]
            else:
                container_id = None
        if state is None:
            await ws.send(json.dumps({
                "type": "JOB_CANCEL_ACK", "job_id": job_id,
                "accepted": False, "reason": "job_not_running",
            }))
            return
        if container_id:
            try:
                await asyncio.to_thread(cancel_container, container_id)
            except Exception:
                log.exception("could not immediately stop container for job %s", job_id)
        await ws.send(json.dumps({"type": "JOB_CANCEL_ACK", "job_id": job_id, "accepted": True}))

    async def _run_and_report(self, ws, job_id, msg, limits):
        window = self.store.window_of(msg["reservation_id"])
        if window is None:
            payload = {
                "type": "JOB_RESULT", "job_id": job_id,
                "status": "error", "exit_code": None,
                "stdout": "", "stderr": "reservation slot no longer exists",
                "duration_seconds": 0,
            }
            await ws.send(json.dumps(payload))
            with self._jobs_lock:
                self._jobs.pop(job_id, None)
            return
        spec = JobSpec(
            image=msg["image"],
            command=msg["command"],
            timeout_seconds=msg.get("timeout_seconds", 3600),
            deadline_epoch_ms=window[1],
            env=msg.get("env") or {},
            gpu_device_ids=msg.get("gpu") or [],
            gpu_runtime=msg.get("_gpu_runtime"),
            **limits,
        )
        loop = asyncio.get_running_loop()
        finished = asyncio.Event()
        gpu_attached = False
        peak = None
        sampler = None

        async def report(message):
            try:
                await (self._socket or ws).send(json.dumps(message))
            except websockets.ConnectionClosed:
                pass

        async def observe_container(container_id):
            nonlocal peak
            await report({"type": "JOB_STARTED", "job_id": job_id,
                          "gpu_attached": True, "gpu_model": msg.get("_gpu_model")})
            if spec.gpu_runtime != "nvidia":
                return
            while not finished.is_set():
                memory = await asyncio.to_thread(nvidia_job_memory_mib, container_id)
                if memory is not None and (peak is None or memory > peak):
                    peak = memory
                    await report({"type": "JOB_GPU_METRICS", "job_id": job_id,
                                  "gpu_peak_memory_mib": peak})
                try:
                    await asyncio.wait_for(finished.wait(), timeout=1)
                except TimeoutError:
                    continue

        def start_observing(container_id):
            nonlocal sampler
            sampler = asyncio.create_task(observe_container(container_id))

        def track_container(container_id):
            nonlocal gpu_attached
            with self._jobs_lock:
                state = self._jobs.get(job_id)
                if state is not None:
                    state["container_id"] = container_id
                    should_cancel = state["cancel_event"].is_set()
                else:
                    should_cancel = False
            if spec.gpu_device_ids:
                gpu_attached = True
                loop.call_soon_threadsafe(start_observing, container_id)
            if should_cancel:
                cancel_container(container_id)

        with self._jobs_lock:
            state = self._jobs.get(job_id)
            cancel_event = state["cancel_event"] if state else threading.Event()

        try:
            result = await asyncio.to_thread(run_job, spec, track_container, cancel_event)
            payload = {
                "type": "JOB_RESULT", "job_id": job_id,
                "status": result.status, "exit_code": result.exit_code,
                "stdout": result.stdout, "stderr": result.stderr,
                "duration_seconds": result.duration_seconds,
            }
        except (DockerUnavailable, OSError, subprocess.SubprocessError) as e:
            payload = {
                "type": "JOB_RESULT", "job_id": job_id,
                "status": "error", "exit_code": None,
                "stdout": "", "stderr": str(e), "duration_seconds": 0,
            }
        finally:
            finished.set()
            if sampler is not None:
                await sampler
        if gpu_attached:
            payload.update(gpu_attached=True, gpu_model=msg.get("_gpu_model"),
                           gpu_peak_memory_mib=peak)
        with self._jobs_lock:
            stopped = self._jobs.pop(job_id, {}).get("provider_stopped")
        if stopped:
            # The booking remains valid until retirement. A reconnected
            # worker can run a replacement job in the original slot.
            return
        self._unsent_results[job_id] = payload
        # Keep the local lock for another job until the platform releases it.
        payload["slot_retained"] = payload["status"] in ("succeeded", "failed", "timed_out", "oom_killed")
        if not payload["slot_retained"]:
            self.store.release(msg["reservation_id"])
        try:
            await self._send_job_result(self._socket or ws, job_id)
        except websockets.ConnectionClosed:
            log.info("will report job %s after reconnect", job_id)
        log.info("job %s finished: %s", job_id, payload["status"])

    async def _send_job_result(self, ws, job_id):
        payload = self._unsent_results.get(job_id)
        if payload is not None:
            await ws.send(json.dumps(payload))
            self._unsent_results.pop(job_id, None)
