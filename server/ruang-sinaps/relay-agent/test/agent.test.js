'use strict';
/*
 * Local test: runs the real agent against a mock WebSocket server (the
 * "Worker") and a mock TCP echo server (the fixed target, via the agent's
 * local-only env override). Proves open/data/close in both directions,
 * the Authorization header + query, stream limit, and reconnect.
 *
 * Run: node --test test/
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { RelayAgent, loadConfig, encodeRelayFrame, TYPE } = require('../agent.js');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// ------------------------------------------------------------ mock Worker

function encodeServerFrame(opcode, payload, { fin = true } = {}) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([header, payload]); // server frames are unmasked
}

/** One accepted agent connection on the mock Worker. */
class MockConnection {
  constructor(req, socket) {
    this.req = req;
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.frames = []; // decoded relay frames {streamId,type,payload}
    this.waiters = [];
    this.pongs = 0;
    this.closed = false;
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('close', () => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) w.reject(new Error('connection closed'));
    });
    socket.on('error', () => {});
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this.tryParse();
      if (!frame) return;
      if (frame.opcode === 9) {
        this.socket.write(encodeServerFrame(10, frame.payload)); // ping -> pong
      } else if (frame.opcode === 10) {
        this.pongs++;
      } else if (frame.opcode === 8) {
        this.socket.end();
      } else if (frame.opcode === 2) {
        const p = frame.payload;
        const relay = {
          streamId: p.readUInt32BE(0),
          type: p[4],
          payload: Buffer.from(p.subarray(5)),
        };
        this.frames.push(relay);
        this.waiters = this.waiters.filter((w) => {
          if (w.pred(relay)) {
            w.resolve(relay);
            return false;
          }
          return true;
        });
      }
    }
  }

  tryParse() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      len = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    assert.ok(masked, 'client frames must be masked');
    if (buf.length < offset + 4 + len) return null;
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.from(buf.subarray(offset, offset + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buffer = buf.subarray(offset + len);
    return { opcode, payload };
  }

  sendRelay(streamId, type, payload = Buffer.alloc(0)) {
    this.socket.write(encodeServerFrame(2, encodeRelayFrame(streamId, type, payload)));
  }

  sendFragmentedRelay(streamId, type, payload) {
    const full = encodeRelayFrame(streamId, type, payload);
    const half = Math.floor(full.length / 2);
    this.socket.write(encodeServerFrame(2, full.subarray(0, half), { fin: false }));
    this.socket.write(encodeServerFrame(0, full.subarray(half)));
  }

  waitFor(pred, timeoutMs = 5000) {
    const existing = this.frames.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { pred, resolve, reject };
      this.waiters.push(waiter);
      setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error('timed out waiting for relay frame'));
      }, timeoutMs).unref();
    });
  }

  destroy() {
    this.socket.destroy();
  }
}

async function startMockWorker() {
  const connections = [];
  const waiters = [];
  const server = http.createServer((req, res) => {
    res.writeHead(426).end();
  });
  server.on('upgrade', (req, socket) => {
    const accept = crypto
      .createHash('sha1')
      .update(req.headers['sec-websocket-key'] + WS_GUID)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const conn = new MockConnection(req, socket);
    connections.push(conn);
    for (const resolve of waiters.splice(0)) resolve(conn);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    connections,
    nextConnection(timeoutMs = 5000) {
      // Resolves with the next connection that arrives after this call,
      // or the latest one if it is already here and unconsumed.
      return new Promise((resolve, reject) => {
        waiters.push(resolve);
        setTimeout(() => reject(new Error('timed out waiting for agent connection')), timeoutMs).unref();
      });
    },
    async close() {
      for (const c of connections) c.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// --------------------------------------------------------- mock TCP target

async function startEchoServer() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('data', (chunk) => socket.write(chunk)); // echo
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    sockets,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function agentConfig(workerPort, targetPort, extraEnv = {}) {
  return loadConfig([], {
    RELAY_URL: `http://127.0.0.1:${workerPort}`,
    RELAY_MACHINE: 'mi9se-test',
    RELAY_TOKEN: 'test-token-not-a-secret',
    RELAY_TARGET_HOST: '127.0.0.1',
    RELAY_TARGET_PORT: String(targetPort),
    RELAY_RECONNECT_MIN_MS: '50',
    RELAY_RECONNECT_MAX_MS: '200',
    RELAY_PING_MS: '60000',
    ...extraEnv,
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------- tests

test('open/data/close both directions, auth header, query, fragmentation', async () => {
  const worker = await startMockWorker();
  const echo = await startEchoServer();
  const agent = new RelayAgent(agentConfig(worker.port, echo.port));
  try {
    const connPromise = worker.nextConnection();
    agent.start();
    const conn = await connPromise;

    // Handshake contract: path, query, Authorization header.
    const url = new URL(conn.req.url, 'http://localhost');
    assert.equal(url.pathname, '/v1/relay/ws');
    assert.equal(url.searchParams.get('machine'), 'mi9se-test');
    assert.equal(url.searchParams.get('role'), 'agent');
    assert.equal(conn.req.headers.authorization, 'Bearer test-token-not-a-secret');

    // open + data -> echo comes back as data on the same stream.
    conn.sendRelay(1, TYPE.OPEN);
    conn.sendRelay(1, TYPE.DATA, Buffer.from('hello adb'));
    const echoed = await conn.waitFor((f) => f.streamId === 1 && f.type === TYPE.DATA);
    assert.equal(echoed.payload.toString(), 'hello adb');

    // Fragmented WS message is reassembled.
    conn.sendFragmentedRelay(1, TYPE.DATA, Buffer.from('fragmented!'));
    const echoed2 = await conn.waitFor(
      (f) => f.streamId === 1 && f.type === TYPE.DATA && f.payload.toString() === 'fragmented!'
    );
    assert.ok(echoed2);

    // Large payload (100 KiB) round-trips.
    const big = crypto.randomBytes(100 * 1024);
    conn.sendRelay(1, TYPE.DATA, big);
    const received = [];
    let receivedBytes = 0;
    while (receivedBytes < big.length) {
      const frame = await conn.waitFor(
        (f) => f.streamId === 1 && f.type === TYPE.DATA && f.payload.length > 1000 && !received.includes(f)
      );
      received.push(frame);
      receivedBytes += frame.payload.length;
    }
    assert.deepEqual(Buffer.concat(received.map((f) => f.payload)), big);

    // Worker-initiated close tears down only that stream's TCP socket.
    assert.equal(echo.sockets.size, 1);
    conn.sendRelay(1, TYPE.CLOSE);
    await sleep(150);
    assert.equal(echo.sockets.size, 0);
    assert.equal(agent.streams.size, 0);

    // Target-initiated close is reported to the Worker as close.
    conn.sendRelay(2, TYPE.OPEN);
    conn.sendRelay(2, TYPE.DATA, Buffer.from('x'));
    await conn.waitFor((f) => f.streamId === 2 && f.type === TYPE.DATA);
    for (const s of echo.sockets) s.end();
    const closeFrame = await conn.waitFor((f) => f.streamId === 2 && f.type === TYPE.CLOSE);
    assert.ok(closeFrame);

    // Server ping is answered with pong.
    conn.socket.write(encodeServerFrame(9, Buffer.from('hb')));
    await sleep(100);
    assert.ok(conn.pongs >= 1);

    // Data for an unknown stream gets an error frame, connection stays up.
    conn.sendRelay(99, TYPE.DATA, Buffer.from('nope'));
    const errFrame = await conn.waitFor((f) => f.streamId === 99 && f.type === TYPE.ERROR);
    assert.ok(errFrame);
  } finally {
    agent.stop();
    await worker.close();
    await echo.close();
  }
});

test('stream limit rejects extra streams with error frame', async () => {
  const worker = await startMockWorker();
  const echo = await startEchoServer();
  const agent = new RelayAgent(agentConfig(worker.port, echo.port, { RELAY_MAX_STREAMS: '2' }));
  try {
    const connPromise = worker.nextConnection();
    agent.start();
    const conn = await connPromise;
    conn.sendRelay(1, TYPE.OPEN);
    conn.sendRelay(2, TYPE.OPEN);
    conn.sendRelay(3, TYPE.OPEN);
    const err = await conn.waitFor((f) => f.streamId === 3 && f.type === TYPE.ERROR);
    assert.ok(err);
    assert.equal(agent.streams.size, 2);
  } finally {
    agent.stop();
    await worker.close();
    await echo.close();
  }
});

test('duplicate open replaces the stale stream instead of rejecting', async () => {
  // Sesi app baru mulai lagi dari streamId 1 sementara stream sesi lama masih
  // yatim di agen (Worker tidak memberi tahu agen saat sesi app berganti).
  // Open duplikat harus mengganti stream lama, bukan menolaknya.
  const worker = await startMockWorker();
  const echo = await startEchoServer();
  const agent = new RelayAgent(agentConfig(worker.port, echo.port));
  try {
    const connPromise = worker.nextConnection();
    agent.start();
    const conn = await connPromise;
    conn.sendRelay(1, TYPE.OPEN);
    conn.sendRelay(1, TYPE.DATA, Buffer.from('old'));
    await conn.waitFor((f) => f.streamId === 1 && f.type === TYPE.DATA && f.payload.toString() === 'old');
    assert.equal(echo.sockets.size, 1);

    conn.sendRelay(1, TYPE.OPEN); // sesi app baru, id sama
    conn.sendRelay(1, TYPE.DATA, Buffer.from('new'));
    const echoed = await conn.waitFor(
      (f) => f.streamId === 1 && f.type === TYPE.DATA && f.payload.toString() === 'new'
    );
    assert.ok(echoed);
    await sleep(150);
    assert.equal(agent.streams.size, 1);
    assert.equal(echo.sockets.size, 1); // soket lama ditutup, hanya pengganti yang hidup
    assert.equal(
      conn.frames.filter((f) => f.streamId === 1 && (f.type === TYPE.ERROR || f.type === TYPE.CLOSE)).length,
      0
    );
  } finally {
    agent.stop();
    await worker.close();
    await echo.close();
  }
});

test('reconnects with backoff after the Worker drops the connection', async () => {
  const worker = await startMockWorker();
  const echo = await startEchoServer();
  const agent = new RelayAgent(agentConfig(worker.port, echo.port));
  try {
    const firstPromise = worker.nextConnection();
    agent.start();
    const first = await firstPromise;
    first.sendRelay(1, TYPE.OPEN);
    first.sendRelay(1, TYPE.DATA, Buffer.from('before drop'));
    await first.waitFor((f) => f.type === TYPE.DATA);

    const secondPromise = worker.nextConnection();
    first.destroy(); // simulate Worker/network drop
    const second = await secondPromise;
    assert.equal(second.req.headers.authorization, 'Bearer test-token-not-a-secret');
    // Streams from the dead session are gone; new streams work.
    assert.equal(agent.streams.size, 0);
    second.sendRelay(7, TYPE.OPEN);
    second.sendRelay(7, TYPE.DATA, Buffer.from('after reconnect'));
    const echoed = await second.waitFor((f) => f.streamId === 7 && f.type === TYPE.DATA);
    assert.equal(echoed.payload.toString(), 'after reconnect');
  } finally {
    agent.stop();
    await worker.close();
    await echo.close();
  }
});

test('oversized frame drops the connection and the agent reconnects', async () => {
  const worker = await startMockWorker();
  const echo = await startEchoServer();
  const agent = new RelayAgent(
    agentConfig(worker.port, echo.port, { RELAY_MAX_FRAME_BYTES: '4096' })
  );
  try {
    const firstPromise = worker.nextConnection();
    agent.start();
    const first = await firstPromise;
    const secondPromise = worker.nextConnection();
    first.sendRelay(1, TYPE.DATA, crypto.randomBytes(8192));
    const second = await secondPromise; // reconnected after protocol error
    second.sendRelay(1, TYPE.OPEN);
    second.sendRelay(1, TYPE.DATA, Buffer.from('still alive'));
    const echoed = await second.waitFor((f) => f.streamId === 1 && f.type === TYPE.DATA);
    assert.equal(echoed.payload.toString(), 'still alive');
  } finally {
    agent.stop();
    await worker.close();
    await echo.close();
  }
});

test('env file must be mode 600 and supplies the token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-agent-test-'));
  const envPath = path.join(dir, 'relay.env');
  fs.writeFileSync(
    envPath,
    'RELAY_URL=https://worker.example.invalid\nRELAY_MACHINE=mi9se\nRELAY_TOKEN=from-file\n'
  );
  try {
    fs.chmodSync(envPath, 0o644);
    assert.throws(() => loadConfig(['--env-file', envPath], {}), /mode 600/);
    fs.chmodSync(envPath, 0o600);
    const config = loadConfig(['--env-file', envPath], {});
    assert.equal(config.token, 'from-file');
    assert.equal(config.url.protocol, 'wss:');
    assert.equal(config.url.pathname, '/v1/relay/ws');
    // Fixed default target, not client-selectable.
    assert.equal(config.targetHost, '172.28.0.1');
    assert.equal(config.targetPort, 5555);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plaintext ws to non-loopback is refused', () => {
  assert.throws(
    () =>
      loadConfig([], {
        RELAY_URL: 'http://worker.example.invalid',
        RELAY_MACHINE: 'mi9se',
        RELAY_TOKEN: 'x',
      }),
    /plaintext/
  );
});
