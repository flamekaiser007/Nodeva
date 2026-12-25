// Connection hub: tracks which nodes are online and turns the "request a
// reservation from a specific node" problem into a promise, even though the
// actual conversation happens async over a socket the node opened.
//
// AUTHENTICATION: challenge-response against the node's registered public key,
// not a bearer token or API key. A token can be copied off a compromised
// machine and replayed from anywhere; proving possession of the private key
// on every connection means the key must be exfiltrated, not just a token
// file. The private key never crosses the wire (see worker/identity.py).
//
// This module holds no knowledge of Postgres. It is handed a `verifyChallenge`
// function and a `onHeartbeat` callback so it can be unit-tested with fake
// sockets and no database — see test/ws-hub.test.js.

import crypto from 'node:crypto';
import {
  TYPE, AUTH_TIMEOUT_MS, RESERVE_TIMEOUT_MS, COMMIT_TIMEOUT_MS,
  STATUS_QUERY_TIMEOUT_MS, RELEASE_TIMEOUT_MS,
  HEARTBEAT_MISS_LIMIT,
  encodeEnvelope, decodeEnvelope,
} from './protocol.js';
import { publicKeyFromRaw } from '../lib/verify.js';

export class NodeOffline extends Error {}
export class NodeRefused extends Error {
  constructor(reason) { super(`node refused: ${reason}`); this.reason = reason; }
}
export class NodeTimeout extends Error {}

export class Hub {
  /**
   * @param {object} deps
   * @param {(nodeId: string) => Promise<Buffer|null>} deps.lookupPublicKey -
   *   resolve a claimed node_id to its registered raw Ed25519 public key, or
   *   null if unknown. Rejecting HELLO for an unknown node_id happens here,
   *   not by trusting whatever the socket claims.
   * @param {(nodeId: string, heartbeat: object) => void} [deps.onHeartbeat]
   * @param {(nodeId: string, online: boolean) => void} [deps.onPresence]
   */
  constructor({
    lookupPublicKey, onHeartbeat, onPresence, onJobResult, onJobStarted, onJobGpuMetrics,
    authTimeoutMs = AUTH_TIMEOUT_MS,
    reserveTimeoutMs = RESERVE_TIMEOUT_MS,
    commitTimeoutMs = COMMIT_TIMEOUT_MS,
    jobAckTimeoutMs = RESERVE_TIMEOUT_MS,
    statusQueryTimeoutMs = STATUS_QUERY_TIMEOUT_MS,
    releaseTimeoutMs = RELEASE_TIMEOUT_MS,
  } = {}) {
    this._lookupPublicKey = lookupPublicKey;
    this._onHeartbeat = onHeartbeat ?? (() => {});
    this._onPresence = onPresence ?? (() => {});
    // Unlike RECEIPT/COMMITTED, JOB_RESULT is not a reply to a pending
    // request with a bounded timeout -- a job can run for hours. It is
    // routed to a standing callback instead of through `_pending`.
    this._onJobResult = onJobResult ?? (() => {});
    this._onJobGpuMetrics = onJobGpuMetrics ?? (() => {});
    this._onJobStarted = onJobStarted ?? (() => {});
    this._authTimeoutMs = authTimeoutMs;
    this._reserveTimeoutMs = reserveTimeoutMs;
    this._commitTimeoutMs = commitTimeoutMs;
    this._jobAckTimeoutMs = jobAckTimeoutMs;
    this._statusQueryTimeoutMs = statusQueryTimeoutMs;
    this._releaseTimeoutMs = releaseTimeoutMs;
    // nodeId -> connection state. One live socket per node; a second HELLO
    // for the same node_id replaces the first (the old one is presumed dead
    // or a stale reconnect race, and we trust the newest proof of possession).
    this._nodes = new Map();
    this._pendingConnections = new Set();
    this._pendingConnectionsByAddress = new Map();
    // reservation_id -> pending { resolve, reject, timer }, regardless of
    // which node it was sent to — reservation ids are UUIDs, globally unique.
    this._pending = new Map();
  }

  isOnline(nodeId) {
    return this._nodes.has(nodeId);
  }

  disconnect(nodeId) {
    const state = this._nodes.get(nodeId);
    if (state) this._safeClose(state.socket, 4003, 'listing retired');
  }

  canAcceptConnection(remoteAddress) {
    return this._pendingConnections.size < 256
      && (this._pendingConnectionsByAddress.get(remoteAddress) ?? 0) < 32;
  }

  /** Wire a freshly-accepted socket into the hub. Handles its whole lifecycle.
   * `remoteAddress` is the platform's own observed source address for this
   * socket (from the HTTP upgrade request, not anything the client sent) --
   * see introducePeers, which is the only thing that ever reads it. */
  handleConnection(socket, { remoteAddress = null } = {}) {
    const state = {
      nodeId: null, publicKey: null, missedBeats: 0, authTimer: null,
      remoteAddress, peerPort: null,
    };
    this._pendingConnections.add(state);
    this._pendingConnectionsByAddress.set(remoteAddress, (this._pendingConnectionsByAddress.get(remoteAddress) ?? 0) + 1);

    state.authTimer = setTimeout(() => {
      this._safeClose(socket, 4001, 'auth timeout');
    }, this._authTimeoutMs);

    socket.on('message', (raw) => this._onMessage(socket, state, raw));
    socket.on('close', () => this._onClose(state));
    socket.on('error', () => {}); // 'close' still fires; avoid unhandled 'error' crashing the process
  }

  async _onMessage(socket, state, raw) {
    let msg;
    try {
      msg = decodeEnvelope(raw.toString());
    } catch {
      return this._send(socket, { type: TYPE.ERROR, message: 'malformed envelope' });
    }

    if (state.nodeId === null) {
      return this._handlePreAuth(socket, state, msg);
    }

    switch (msg.type) {
      case TYPE.HEARTBEAT:
        state.missedBeats = 0;
        this._onHeartbeat(state.nodeId, msg);
        return;
      case TYPE.PEER_ADDR:
        // No validation of the port number beyond "it's whatever the node
        // sent" -- the worst a node can do by lying about its own port is
        // make ITSELF undialable or point peers at its own closed port,
        // never redirect traffic to a third party (unlike a self-reported
        // host, which is why host comes from the observed socket instead).
        state.peerPort = Number.isInteger(msg.peer_port) ? msg.peer_port : null;
        return;
      case TYPE.RECEIPT:
      case TYPE.DENY:
      case TYPE.COMMITTED:
      case TYPE.COMMIT_FAILED:
      case TYPE.JOB_ACCEPTED:
      case TYPE.JOB_REJECTED:
      case TYPE.READINESS_ACK:
      case TYPE.JOB_CANCEL_ACK:
      case TYPE.RESERVATION_STATUS:
      case TYPE.RELEASE_ACK:
        return this._resolvePending(msg, socket);
      case TYPE.JOB_RESULT:
        if (this._nodes.get(state.nodeId) !== state) return;
        if (await this._onJobResult(state.nodeId, msg) && msg.status === 'provider_stopped') {
          this._send(socket, { type: TYPE.PROVIDER_STOP_ACK, job_id: msg.job_id });
        }
        return;
      case TYPE.JOB_GPU_METRICS:
        return this._onJobGpuMetrics(state.nodeId, msg);
      case TYPE.JOB_STARTED:
        return this._onJobStarted(state.nodeId, msg);
      default:
        return this._send(socket, { type: TYPE.ERROR, message: `unexpected type ${msg.type}` });
    }
  }

  async _handlePreAuth(socket, state, msg) {
    if (msg.type === TYPE.HELLO) {
      const pub = await this._lookupPublicKey(msg.node_id);
      if (!pub) {
        this._send(socket, { type: TYPE.REJECT, reason: 'unknown node_id' });
        return this._safeClose(socket, 4003, 'unknown node');
      }
      state._pendingNodeId = msg.node_id;
      state._pendingPublicKey = pub;
      state._nonce = crypto.randomBytes(24).toString('hex');
      return this._send(socket, { type: TYPE.CHALLENGE, nonce: state._nonce });
    }

    if (msg.type === TYPE.CHALLENGE_RESPONSE) {
      if (!state._nonce) {
        this._send(socket, { type: TYPE.REJECT, reason: 'no challenge issued' });
        return this._safeClose(socket, 4002, 'protocol violation');
      }
      const ok = crypto.verify(
        null, Buffer.from(state._nonce, 'utf8'),
        publicKeyFromRaw(state._pendingPublicKey),
        Buffer.from(msg.signature_hex, 'hex'),
      );
      if (!ok) {
        this._send(socket, { type: TYPE.REJECT, reason: 'bad signature' });
        return this._safeClose(socket, 4003, 'auth failed');
      }
      clearTimeout(state.authTimer);
      this._releasePendingConnection(state);
      state.nodeId = state._pendingNodeId;
      state.publicKey = state._pendingPublicKey;
      state.socket = socket;

      // Replace any prior connection for this node — see constructor note.
      const prior = this._nodes.get(state.nodeId);
      if (prior) this._safeClose(prior.socket, 4009, 'superseded by new connection');

      this._nodes.set(state.nodeId, state);
      this._onPresence(state.nodeId, true);
      return this._send(socket, { type: TYPE.WELCOME, node_id: state.nodeId });
    }

    this._send(socket, { type: TYPE.ERROR, message: 'expected HELLO' });
    this._safeClose(socket, 4002, 'protocol violation');
  }

  _onClose(state) {
    if (state.authTimer) clearTimeout(state.authTimer);
    this._releasePendingConnection(state);
    if (state.nodeId && this._nodes.get(state.nodeId) === state) {
      this._nodes.delete(state.nodeId);
      this._onPresence(state.nodeId, false);
    }
  }

  _releasePendingConnection(state) {
    if (!this._pendingConnections.delete(state)) return;
    const remaining = this._pendingConnectionsByAddress.get(state.remoteAddress) - 1;
    if (remaining) this._pendingConnectionsByAddress.set(state.remoteAddress, remaining);
    else this._pendingConnectionsByAddress.delete(state.remoteAddress);
  }

  _resolvePending(msg, socket) {
    const key = msg.type === TYPE.JOB_CANCEL_ACK
      ? `cancel:${msg.job_id}` : msg.reservation_id ?? msg.job_id ?? msg.request_id;
    const p = this._pending.get(key);
    if (!p || p.socket !== socket) return; // late/duplicate reply after we already timed out or resolved
    clearTimeout(p.timer);
    this._pending.delete(key);
    p.resolve(msg);
  }

  /** Ask a specific online node to lock a slot. Resolves to the RECEIPT or DENY message. */
  requestReservation(nodeId, { reservationId, startsAt, endsAt, pricePaiseHr }) {
    const conn = this._nodes.get(nodeId);
    if (!conn) return Promise.reject(new NodeOffline(nodeId));
    return this._sendAwait(conn.socket, reservationId, this._reserveTimeoutMs, {
      type: TYPE.RESERVE_REQUEST,
      reservation_id: reservationId,
      starts_at: startsAt,
      ends_at: endsAt,
      price_paise_hr: pricePaiseHr,
    }).then((msg) => {
      if (msg.type === TYPE.DENY) throw new NodeRefused(msg.reason);
      return msg; // RECEIPT
    });
  }

  /** Submit a job for a confirmed reservation. Resolves once the worker
   * accepts or rejects the request, not when Docker starts or the job
   * finishes. JOB_STARTED supplies the actual runtime attachment status. */
  submitJob(nodeId, { jobId, reservationId, image, command, env, gpu, memoryMb, cpus }) {
    const conn = this._nodes.get(nodeId);
    if (!conn) return Promise.reject(new NodeOffline(nodeId));
    return this._sendAwait(conn.socket, jobId, this._jobAckTimeoutMs, {
      type: TYPE.JOB_SUBMIT, job_id: jobId, reservation_id: reservationId,
      image, command, env: env ?? {}, gpu: gpu ?? [],
      // The reserved node's own advertised specs. Omitted (rather than sent
      // as null) when unknown, so the worker falls back to JobSpec's
      // defaults exactly as it did before these were wired through.
      ...(memoryMb ? { memory_mb: memoryMb } : {}),
      ...(cpus ? { cpus } : {}),
    }).then((msg) => {
      if (msg.type === TYPE.JOB_REJECTED) throw new NodeRefused(msg.reason);
      return msg; // JOB_ACCEPTED
    });
  }

  requestReadinessTest(nodeId) {
    const conn = this._nodes.get(nodeId);
    if (!conn) return Promise.reject(new NodeOffline(nodeId));
    const requestId = crypto.randomUUID();
    return this._sendAwait(conn.socket, requestId, 3000, {
      type: TYPE.READINESS_TEST, request_id: requestId,
    }).then((msg) => {
      if (!msg.accepted) throw new NodeRefused(msg.reason);
      return { request_id: requestId };
    });
  }

  /** Ask the worker to stop a running container. The acknowledgement confirms
   * the cancel request was accepted; the final JOB_RESULT remains authoritative. */
  cancelJob(nodeId, jobId) {
    const conn = this._nodes.get(nodeId);
    if (!conn) return Promise.reject(new NodeOffline(nodeId));
    const key = `cancel:${jobId}`;
    const pending = this._pending.get(key);
    if (pending) return pending.promise;
    const promise = this._sendAwait(conn.socket, key, this._jobAckTimeoutMs, {
      type: TYPE.JOB_CANCEL, job_id: jobId,
    }).then((msg) => {
      if (!msg.accepted) throw new NodeRefused(msg.reason ?? 'job_not_running');
      return msg;
    });
    const request = this._pending.get(key);
    if (request) request.promise = promise;
    return promise;
  }

  /** Tell a node its hold is paid for and permanent. */
  commitReservation(nodeId, reservationId) {
    const conn = this._nodes.get(nodeId);
    if (!conn) return Promise.reject(new NodeOffline(nodeId));
    return this._sendAwait(conn.socket, reservationId, this._commitTimeoutMs, {
      type: TYPE.RESERVE_COMMIT, reservation_id: reservationId,
    }).then((msg) => {
      if (msg.type === TYPE.COMMIT_FAILED) throw new NodeRefused(msg.reason);
      return msg; // COMMITTED
    });
  }

  /** Asks a node what it locally believes about a reservation_id.
   * Resolves to the node's own status string (or null if it has never heard
   * of this id), never throws for "the node disagrees" -- disagreement is
   * exactly the useful signal this exists to surface, not an error. */
  queryReservationStatus(nodeId, reservationId) {
    const conn = this._nodes.get(nodeId);
    if (!conn) return Promise.reject(new NodeOffline(nodeId));
    return this._sendAwait(conn.socket, reservationId, this._statusQueryTimeoutMs, {
      type: TYPE.RESERVATION_STATUS_QUERY, reservation_id: reservationId,
    }).then((msg) => msg.status);
  }

  /** Tells a node to give up its local hold for a reservation_id,
   * regardless of what state it is currently in. Used to bring a node back
   * in sync after the platform has independently decided a reservation is
   * not going forward (see docs/reservation-protocol.md's failure matrix,
   * row 5) -- never to resurrect a reservation the platform still wants. */
  releaseReservation(nodeId, reservationId) {
    const conn = this._nodes.get(nodeId);
    if (!conn) return Promise.reject(new NodeOffline(nodeId));
    return this._sendAwait(conn.socket, reservationId, this._releaseTimeoutMs, {
      type: TYPE.RESERVE_RELEASE, reservation_id: reservationId,
    });
  }

  /** Rendezvous: introduces two online nodes to each other by sending each
   * one a PEER_INFO about the other, so they can attempt a direct connection
   * without the platform relaying their traffic (see protocol.js's file
   * comment on PEER_INFO for why this is push-only, never a lookup a node
   * can trigger itself). A no-op for whichever side is offline or has never
   * sent PEER_ADDR -- introducing a node with no dialable port is not
   * useful, and the caller (server.js, pairing a duplicate-execution
   * verification job) has no interest in that partial case succeeding
   * silently, so this never throws either way. Returns which sides were
   * actually notified, purely so tests can assert on it without inspecting
   * socket internals. */
  introducePeers(nodeIdA, nodeIdB) {
    const a = this._nodes.get(nodeIdA);
    const b = this._nodes.get(nodeIdB);
    const notified = { a: false, b: false };
    if (a && b && b.peerPort !== null) {
      this._send(a.socket, {
        type: TYPE.PEER_INFO, node_id: nodeIdB,
        public_key_hex: b.publicKey.toString('hex'),
        host: b.remoteAddress, port: b.peerPort,
      });
      notified.a = true;
    }
    if (a && b && a.peerPort !== null) {
      this._send(b.socket, {
        type: TYPE.PEER_INFO, node_id: nodeIdA,
        public_key_hex: a.publicKey.toString('hex'),
        host: a.remoteAddress, port: a.peerPort,
      });
      notified.b = true;
    }
    return notified;
  }

  _sendAwait(socket, correlationId, timeoutMs, payload) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(correlationId);
        reject(new NodeTimeout(`no response for ${correlationId} within ${timeoutMs}ms`));
      }, timeoutMs);
      this._pending.set(correlationId, { resolve, reject, timer, socket });
      this._send(socket, payload);
    });
  }

  _send(socket, obj) {
    try { socket.send(encodeEnvelope(obj)); } catch { /* socket already gone */ }
  }

  _safeClose(socket, code, reason) {
    try { socket.close(code, reason); } catch { /* already closed */ }
  }

  /** Sweep nodes that have missed too many heartbeats. Call on an interval.
   *
   * Only closes the socket here — does NOT delete from `_nodes` or fire
   * `onPresence` itself. That bookkeeping belongs solely to `_onClose`, which
   * runs when the socket's `close` event fires. Duplicating it here raced with
   * `_onClose` and fired `onPresence(id, false)` twice for one disconnect
   * whenever `close()` happened to complete synchronously (a real `ws` socket
   * always closes asynchronously, but a test double or a fast local
   * loopback need not) — a double offline notification is a real bug, not
   * just a test artifact, since callers may use presence events to
   * decrement a counter or free a slot exactly once.
   */
  sweepStale() {
    for (const [, state] of this._nodes) {
      state.missedBeats += 1;
      if (state.missedBeats > HEARTBEAT_MISS_LIMIT) {
        this._safeClose(state.socket, 4008, 'heartbeat timeout');
      }
    }
  }
}
