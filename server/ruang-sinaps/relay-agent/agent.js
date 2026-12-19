#!/usr/bin/env node
'use strict';
/*
 * Sinaps Hub relay agent (container side).
 *
 * Connects OUTBOUND to the Cloudflare Worker over WSS and bridges binary
 * relay frames to a FIXED local TCP target (default 172.28.0.1:5555, the
 * Mi 9 SE ADB endpoint). The client/Worker side can never choose the
 * target: the payload of an "open" frame is ignored, and the target can
 * only be overridden through this agent's own local environment (for
 * tests), never through the protocol.
 *
 * No dependencies. Node's global WebSocket cannot send an Authorization
 * header, so the WebSocket client here is implemented manually on top of
 * net/tls: HTTP Upgrade handshake with the bearer token, client frame
 * masking, fragmentation reassembly, ping->pong, close handshake.
 *
 * Protocol (locked):
 *   GET <worker>/v1/relay/ws?machine=<id>&role=agent
 *   Authorization: Bearer <machine token>
 *   Binary frame: [u32 BE streamId][u8 type][payload]
 *   type: 1=open 2=data 3=close 4=error
 *
 * Config (environment, optionally loaded from an env file):
 *   RELAY_URL       worker base URL (https://... or wss://...), or the
 *                   full .../v1/relay/ws URL
 *   RELAY_MACHINE   machine id
 *   RELAY_TOKEN     machine token (never logged)
 *   RELAY_ENV_FILE  path to env file (mode 600); or --env-file <path>
 *   RELAY_TARGET_HOST / RELAY_TARGET_PORT   local override (tests only)
 *   RELAY_MAX_STREAMS        default 8
 *   RELAY_MAX_FRAME_BYTES    default 262144 (256 KiB)
 *   RELAY_STREAM_IDLE_MS     default 600000 (10 min), 0 disables
 *   RELAY_PING_MS            default 30000
 *   RELAY_RECONNECT_MIN_MS / RELAY_RECONNECT_MAX_MS  default 2000/60000
 *   RELAY_ALLOW_INSECURE_WS  1 allows ws:// to non-loopback (tests only)
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const tls = require('node:tls');
const { EventEmitter } = require('node:events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TYPE = { OPEN: 1, DATA: 2, CLOSE: 3, ERROR: 4 };
const OP = { CONTINUATION: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 };

function log(level, msg) {
  // Never log the token or frame payload contents.
  process.stderr.write(`${new Date().toISOString()} [relay-agent] ${level} ${msg}\n`);
}

// ---------------------------------------------------------------- config

function parseEnvFile(content) {
  const out = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

function intFrom(env, name, fallback) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return Math.floor(n);
}

function buildWsUrl(rawUrl, machine) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('RELAY_URL is not a valid URL');
  }
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
    throw new Error('RELAY_URL must use https/wss (or http/ws for local tests)');
  }
  if (!url.pathname || url.pathname === '/') url.pathname = '/v1/relay/ws';
  url.search = '';
  url.hash = '';
  url.searchParams.set('machine', machine);
  url.searchParams.set('role', 'agent');
  return url;
}

function loadConfig(argv = process.argv.slice(2), env = process.env) {
  let envFile = env.RELAY_ENV_FILE || '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--env-file' && argv[i + 1]) envFile = argv[++i];
    else if (argv[i].startsWith('--env-file=')) envFile = argv[i].slice('--env-file='.length);
  }
  let merged = { ...env };
  if (envFile) {
    const stat = fs.statSync(envFile);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`env file ${envFile} must have mode 600 (it holds the machine token)`);
    }
    merged = { ...merged, ...parseEnvFile(fs.readFileSync(envFile, 'utf8')) };
  }

  const machine = (merged.RELAY_MACHINE || '').trim();
  const token = merged.RELAY_TOKEN || '';
  const rawUrl = (merged.RELAY_URL || '').trim();
  if (!rawUrl) throw new Error('RELAY_URL is required');
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(machine)) {
    throw new Error('RELAY_MACHINE is required (letters, digits, dot, dash, underscore)');
  }
  if (!token) throw new Error('RELAY_TOKEN is required');

  const url = buildWsUrl(rawUrl, machine);
  const isLoopback = ['127.0.0.1', '::1', 'localhost'].includes(url.hostname);
  if (url.protocol === 'ws:' && !isLoopback && merged.RELAY_ALLOW_INSECURE_WS !== '1') {
    throw new Error('refusing plaintext ws:// to a non-loopback host; use wss://');
  }

  const reconnectMinMs = Math.max(10, intFrom(merged, 'RELAY_RECONNECT_MIN_MS', 2000));
  const reconnectMaxMs = Math.max(reconnectMinMs, intFrom(merged, 'RELAY_RECONNECT_MAX_MS', 60000));

  return {
    url,
    machine,
    token,
    targetHost: merged.RELAY_TARGET_HOST || '172.28.0.1',
    targetPort: intFrom(merged, 'RELAY_TARGET_PORT', 5555),
    maxStreams: Math.max(1, intFrom(merged, 'RELAY_MAX_STREAMS', 8)),
    maxFrameBytes: Math.max(1024, intFrom(merged, 'RELAY_MAX_FRAME_BYTES', 256 * 1024)),
    streamIdleMs: intFrom(merged, 'RELAY_STREAM_IDLE_MS', 600000),
    pingMs: Math.max(1000, intFrom(merged, 'RELAY_PING_MS', 30000)),
    reconnectMinMs,
    reconnectMaxMs,
    handshakeTimeoutMs: 15000,
    tcpConnectTimeoutMs: 10000,
  };
}

// ------------------------------------------------------- WebSocket framing

function encodeWsFrame(opcode, payload) {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

/**
 * Incremental parser for frames received from the server.
 * Emits: 'message' (Buffer, binary), 'text' (Buffer), 'ping', 'pong',
 * 'close' (code, reasonBuffer), 'error' (Error).
 */
class WsFrameParser extends EventEmitter {
  constructor(maxMessageBytes) {
    super();
    this.maxMessageBytes = maxMessageBytes;
    this.buffer = Buffer.alloc(0);
    this.fragments = null; // { opcode, chunks, total }
    this.dead = false;
  }

  fail(message) {
    if (this.dead) return;
    this.dead = true;
    this.emit('error', new Error(message));
  }

  push(chunk) {
    if (this.dead) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const frame = this.tryParseFrame();
      if (!frame) return;
      this.handleFrame(frame);
      if (this.dead) return;
    }
  }

  tryParseFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (rsv !== 0) return this.fail('RSV bits set without negotiated extension'), null;
    if (len === 126) {
      if (buf.length < offset + 2) return null;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null;
      const bigLen = buf.readBigUInt64BE(offset);
      offset += 8;
      if (bigLen > BigInt(this.maxMessageBytes)) {
        return this.fail('frame exceeds max size'), null;
      }
      len = Number(bigLen);
    }
    const isControl = opcode >= 8;
    if (isControl && (!fin || len > 125)) {
      return this.fail('invalid control frame'), null;
    }
    if (!isControl && len > this.maxMessageBytes) {
      return this.fail('frame exceeds max size'), null;
    }
    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + len) return null;
    let payload = Buffer.from(buf.subarray(offset, offset + len));
    if (mask) {
      // Servers must not mask; tolerate it anyway rather than dropping.
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    this.buffer = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }

  handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case OP.PING:
        this.emit('ping', payload);
        return;
      case OP.PONG:
        this.emit('pong', payload);
        return;
      case OP.CLOSE: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        this.emit('close', code, payload.subarray(2));
        return;
      }
      case OP.TEXT:
      case OP.BINARY: {
        if (this.fragments) return this.fail('new message before fragmented one finished');
        if (fin) {
          this.emit(opcode === OP.BINARY ? 'message' : 'text', payload);
        } else {
          this.fragments = { opcode, chunks: [payload], total: payload.length };
        }
        return;
      }
      case OP.CONTINUATION: {
        if (!this.fragments) return this.fail('continuation without start frame');
        this.fragments.chunks.push(payload);
        this.fragments.total += payload.length;
        if (this.fragments.total > this.maxMessageBytes) {
          return this.fail('fragmented message exceeds max size');
        }
        if (fin) {
          const { opcode: msgOpcode, chunks } = this.fragments;
          this.fragments = null;
          this.emit(msgOpcode === OP.BINARY ? 'message' : 'text', Buffer.concat(chunks));
        }
        return;
      }
      default:
        this.fail(`unknown opcode ${opcode}`);
    }
  }
}

function encodeRelayFrame(streamId, type, payload = Buffer.alloc(0)) {
  const buf = Buffer.alloc(5 + payload.length);
  buf.writeUInt32BE(streamId >>> 0, 0);
  buf[4] = type;
  payload.copy(buf, 5);
  return buf;
}

// ------------------------------------------------------------------- agent

class RelayAgent extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.streams = new Map(); // streamId -> stream record
    this.wsSocket = null;
    this.wsOpen = false;
    this.closeSent = false;
    this.stopping = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.lastSeenAt = 0;
  }

  start() {
    this.stopping = false;
    this.connect();
  }

  stop() {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.stopPing();
    for (const id of [...this.streams.keys()]) this.destroyStream(id);
    if (this.wsSocket) {
      if (this.wsOpen && !this.closeSent) {
        this.closeSent = true;
        try {
          this.wsSocket.write(encodeWsFrame(OP.CLOSE, Buffer.from([0x03, 0xe8]))); // 1000
        } catch { /* socket already gone */ }
      }
      this.wsSocket.end();
      // Do not hang shutdown on a peer that never answers the close.
      setTimeout(() => this.wsSocket && this.wsSocket.destroy(), 1000).unref();
    }
  }

  // -- connection lifecycle ------------------------------------------------

  connect() {
    if (this.stopping) return;
    const { url } = this.config;
    const port = url.port ? Number(url.port) : url.protocol === 'wss:' ? 443 : 80;
    log('info', `connecting to ${url.protocol}//${url.host} machine=${this.config.machine}`);

    const socket =
      url.protocol === 'wss:'
        ? tls.connect({ host: url.hostname, port, servername: url.hostname })
        : net.connect({ host: url.hostname, port });
    this.wsSocket = socket;
    this.wsOpen = false;
    this.closeSent = false;
    socket.setNoDelay(true);

    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    let handshakeBuf = Buffer.alloc(0);
    let handshakeDone = false;
    const handshakeTimer = setTimeout(() => {
      log('warn', 'handshake timed out');
      socket.destroy();
    }, this.config.handshakeTimeoutMs);
    handshakeTimer.unref();

    const sendUpgrade = () => {
      const path = `${url.pathname}${url.search}`;
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${url.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Authorization: Bearer ${this.config.token}`,
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    };
    if (url.protocol === 'wss:') socket.once('secureConnect', sendUpgrade);
    else socket.once('connect', sendUpgrade);

    socket.on('data', (chunk) => {
      if (handshakeDone) {
        this.parser.push(chunk);
        return;
      }
      handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
      const headerEnd = handshakeBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (handshakeBuf.length > 16384) {
          log('warn', 'handshake response too large');
          socket.destroy();
        }
        return;
      }
      const head = handshakeBuf.subarray(0, headerEnd).toString('latin1');
      const rest = handshakeBuf.subarray(headerEnd + 4);
      const statusLine = head.split('\r\n')[0] || '';
      const acceptMatch = head.match(/^sec-websocket-accept:\s*(.+)$/im);
      if (!/^HTTP\/1\.1 101\b/.test(statusLine) || !acceptMatch || acceptMatch[1].trim() !== expectedAccept) {
        // Status only; response body/headers are never logged.
        log('warn', `handshake rejected: ${statusLine.slice(0, 80)}`);
        clearTimeout(handshakeTimer);
        socket.destroy();
        return;
      }
      handshakeDone = true;
      clearTimeout(handshakeTimer);
      this.onWsOpen();
      if (rest.length) this.parser.push(rest);
    });

    socket.on('error', (err) => {
      log('warn', `websocket error: ${err.code || err.message}`);
    });
    socket.on('close', () => {
      clearTimeout(handshakeTimer);
      const wasOpen = this.wsOpen;
      this.wsOpen = false;
      this.stopPing();
      if (this.wsSocket === socket) this.wsSocket = null;
      // Streams belong to this WS session; they cannot survive it.
      for (const id of [...this.streams.keys()]) this.destroyStream(id);
      this.emit('disconnected');
      if (!this.stopping) {
        if (wasOpen) log('info', 'websocket closed');
        this.scheduleReconnect();
      }
    });
  }

  onWsOpen() {
    this.wsOpen = true;
    this.reconnectAttempt = 0;
    this.lastSeenAt = Date.now();
    log('info', 'websocket connected');
    this.parser = new WsFrameParser(this.config.maxFrameBytes);
    this.parser.on('message', (buf) => {
      this.lastSeenAt = Date.now();
      this.handleRelayFrame(buf);
    });
    this.parser.on('text', () => {
      this.lastSeenAt = Date.now();
      log('warn', 'ignoring text frame (protocol is binary)');
    });
    this.parser.on('ping', (payload) => {
      this.lastSeenAt = Date.now();
      this.sendWsFrame(OP.PONG, payload);
    });
    this.parser.on('pong', () => {
      this.lastSeenAt = Date.now();
    });
    this.parser.on('close', (code) => {
      log('info', `websocket close frame from server (code ${code})`);
      if (!this.closeSent) {
        this.closeSent = true;
        this.sendWsFrame(OP.CLOSE, Buffer.alloc(0));
      }
      if (this.wsSocket) this.wsSocket.end();
    });
    this.parser.on('error', (err) => {
      log('warn', `websocket protocol error: ${err.message}`);
      if (this.wsSocket) this.wsSocket.destroy();
    });
    this.startPing();
    this.emit('connected');
  }

  startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (!this.wsOpen) return;
      if (Date.now() - this.lastSeenAt > this.config.pingMs * 2.5) {
        log('warn', 'no websocket traffic within keepalive window, reconnecting');
        if (this.wsSocket) this.wsSocket.destroy();
        return;
      }
      this.sendWsFrame(OP.PING, Buffer.alloc(0));
    }, this.config.pingMs);
    this.pingTimer.unref();
  }

  stopPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  scheduleReconnect() {
    if (this.stopping || this.reconnectTimer) return;
    const { reconnectMinMs, reconnectMaxMs } = this.config;
    const base = Math.min(reconnectMaxMs, reconnectMinMs * 2 ** this.reconnectAttempt);
    const delay = base + Math.floor(Math.random() * 250);
    this.reconnectAttempt++;
    log('info', `reconnecting in ${delay} ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  // -- sending -------------------------------------------------------------

  sendWsFrame(opcode, payload) {
    if (!this.wsSocket || this.wsSocket.destroyed || this.wsSocket.writableEnded) return false;
    try {
      return this.wsSocket.write(encodeWsFrame(opcode, payload));
    } catch {
      return false;
    }
  }

  sendRelay(streamId, type, payload) {
    if (!this.wsOpen) return false;
    return this.sendWsFrame(OP.BINARY, encodeRelayFrame(streamId, type, payload));
  }

  // -- streams -------------------------------------------------------------

  handleRelayFrame(buf) {
    if (buf.length < 5) {
      log('warn', 'ignoring malformed relay frame (shorter than header)');
      return;
    }
    const streamId = buf.readUInt32BE(0);
    const type = buf[4];
    const payload = buf.subarray(5);
    switch (type) {
      case TYPE.OPEN:
        // Payload is deliberately ignored: the target is fixed locally.
        this.openStream(streamId);
        break;
      case TYPE.DATA:
        this.writeToStream(streamId, payload);
        break;
      case TYPE.CLOSE:
      case TYPE.ERROR:
        this.destroyStream(streamId);
        break;
      default:
        log('warn', `ignoring relay frame with unknown type ${type}`);
    }
  }

  openStream(streamId) {
    const existing = this.streams.get(streamId);
    if (existing) {
      // Sesi app baru (takeover/reconnect di Worker) mulai lagi dari streamId
      // kecil, sementara stream sesi lama masih yatim di sini: Worker tidak
      // memberi tahu agen saat sesi app berganti. DO relay per pemilik+mesin,
      // jadi open baru pasti pemilik yang sama — ganti stream lama, jangan
      // tolak (penolakan membuat Sambung ulang gagal RELAY_CLOSED, 19 Des 2026).
      // peerClosed=true supaya penutupan soket lama tidak mengirim CLOSE/ERROR
      // untuk id yang sama dan membunuh stream penggantinya di app.
      log('warn', `stream ${streamId}: duplicate open, replacing stale stream`);
      existing.peerClosed = true;
      this.destroyStream(streamId);
    }
    if (this.streams.size >= this.config.maxStreams) {
      log('warn', `stream ${streamId}: stream limit (${this.config.maxStreams}) reached, rejecting`);
      this.sendRelay(streamId, TYPE.ERROR);
      return;
    }
    const socket = net.connect({ host: this.config.targetHost, port: this.config.targetPort });
    socket.setNoDelay(true);
    const stream = {
      id: streamId,
      socket,
      connected: false,
      pending: [],
      pendingBytes: 0,
      outQueue: [], // app -> adbd saat soket adbd lambat (jangan pause WSS global)
      outBytes: 0,
      outBlocked: false,
      paused: false,
      peerClosed: false, // close/error already sent to the WS side
      idleTimer: null,
    };
    this.streams.set(streamId, stream);
    this.touchStream(stream);
    log('info', `stream ${streamId}: opening (${this.streams.size}/${this.config.maxStreams})`);

    socket.setTimeout(this.config.tcpConnectTimeoutMs, () => {
      if (!stream.connected) {
        log('warn', `stream ${streamId}: target connect timed out`);
        this.failStream(stream);
      }
    });
    socket.once('connect', () => {
      stream.connected = true;
      socket.setTimeout(0);
      for (const chunk of stream.pending) this.queueToSocket(stream, chunk);
      stream.pending = [];
      stream.pendingBytes = 0;
    });
    socket.on('drain', () => this.flushToSocket(stream));
    socket.on('data', (chunk) => {
      if (this.streams.get(streamId) !== stream) return; // stream basi yang sudah diganti
      this.touchStream(stream);
      // Split so no relay frame exceeds the configured maximum.
      const maxPayload = this.config.maxFrameBytes - 5;
      for (let off = 0; off < chunk.length; off += maxPayload) {
        const part = chunk.subarray(off, off + maxPayload);
        const flushed = this.sendRelay(streamId, TYPE.DATA, part);
        if (!flushed && this.wsSocket && !stream.paused) {
          stream.paused = true;
          socket.pause();
          this.wsSocket.once('drain', () => {
            stream.paused = false;
            socket.resume();
          });
        }
      }
    });
    socket.on('error', (err) => {
      log('warn', `stream ${streamId}: target error ${err.code || err.message}`);
      this.failStream(stream);
    });
    socket.on('close', () => {
      if (!stream.peerClosed && this.wsOpen) {
        stream.peerClosed = true;
        this.sendRelay(streamId, TYPE.CLOSE);
      }
      this.removeStream(stream);
    });
  }

  writeToStream(streamId, payload) {
    const stream = this.streams.get(streamId);
    if (!stream) {
      this.sendRelay(streamId, TYPE.ERROR);
      return;
    }
    this.touchStream(stream);
    if (!stream.connected) {
      stream.pendingBytes += payload.length;
      if (stream.pendingBytes > 1024 * 1024) {
        log('warn', `stream ${streamId}: too much data before target connect, closing`);
        this.failStream(stream);
        return;
      }
      stream.pending.push(Buffer.from(payload));
      return;
    }
    this.queueToSocket(stream, Buffer.from(payload));
  }

  // Tulis ke adbd dengan buffer per-stream. Dulu soket adbd yang lambat membuat
  // seluruh WSS di-pause: OKAY video dan pesan kontrol stream lain ikut berhenti,
  // gambar diam dan sentuh mati (20 Des 2026). Sekarang hanya stream ini yang
  // mengantre (dibatasi; lewat batas stream ditutup jelas).
  queueToSocket(stream, chunk) {
    stream.outQueue.push(chunk);
    stream.outBytes += chunk.length;
    if (stream.outBytes > 4 * 1024 * 1024) {
      log('warn', `stream ${stream.id}: adbd write buffer full, closing`);
      this.failStream(stream);
      return;
    }
    this.flushToSocket(stream);
  }

  flushToSocket(stream) {
    if (stream.outBlocked) return;
    while (stream.outQueue.length > 0) {
      const chunk = stream.outQueue[0];
      let flushed;
      try {
        flushed = stream.socket.write(chunk);
      } catch {
        this.failStream(stream);
        return;
      }
      stream.outQueue.shift();
      stream.outBytes -= chunk.length;
      if (!flushed) {
        stream.outBlocked = true;
        stream.socket.once('drain', () => {
          stream.outBlocked = false;
          this.flushToSocket(stream);
        });
        return;
      }
    }
  }

  touchStream(stream) {
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    if (this.config.streamIdleMs > 0) {
      stream.idleTimer = setTimeout(() => {
        log('info', `stream ${stream.id}: idle timeout, closing`);
        if (!stream.peerClosed && this.wsOpen) {
          stream.peerClosed = true;
          this.sendRelay(stream.id, TYPE.CLOSE);
        }
        this.destroyStream(stream.id);
      }, this.config.streamIdleMs);
      stream.idleTimer.unref();
    }
  }

  failStream(stream) {
    if (this.streams.get(stream.id) !== stream) return; // sudah diganti stream baru
    if (!stream.peerClosed && this.wsOpen) {
      stream.peerClosed = true;
      this.sendRelay(stream.id, TYPE.ERROR);
    }
    this.destroyStream(stream.id);
  }

  destroyStream(streamId) {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.removeStream(stream);
    stream.socket.destroy();
  }

  removeStream(stream) {
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    if (this.streams.get(stream.id) === stream) {
      this.streams.delete(stream.id);
      log('info', `stream ${stream.id}: closed (${this.streams.size}/${this.config.maxStreams})`);
    }
  }
}

// -------------------------------------------------------------------- main

if (require.main === module) {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    log('error', err.message);
    process.exit(2);
  }
  const agent = new RelayAgent(config);
  const shutdown = (signal) => {
    log('info', `received ${signal}, shutting down`);
    agent.stop();
    setTimeout(() => process.exit(0), 1200).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  agent.start();
}

module.exports = {
  RelayAgent,
  WsFrameParser,
  encodeWsFrame,
  encodeRelayFrame,
  loadConfig,
  parseEnvFile,
  buildWsUrl,
  TYPE,
  OP,
};
