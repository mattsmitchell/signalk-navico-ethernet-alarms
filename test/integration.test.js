'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { WebSocketServer } = require('ws');
const createPlugin = require('../index');
const { Monitor } = require('../lib/monitor');

const GPS = { id: 1, alarmId: 41, alarmInstance: 0, alarmText: 'No GPS fix', severity: 1 };
const RADAR = { id: 1, alarmId: 115, alarmInstance: 1, alarmText: 'Radar zone 2 (4G)', severity: 2 };

async function waitFor(predicate, ms = 2000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Timed out waiting for expected event');
    await sleep(10);
  }
}

async function server() {
  const s = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  await once(s, 'listening');
  return s;
}
async function closeServer(s) {
  for (const ws of s.clients) ws.terminate();
  await new Promise(resolve => s.close(resolve));
}

test('plugin emits every event on one path without heartbeat leakage', async () => {
  const s = await server();
  const requests = [], deltas = [], statuses = [];
  const plugin = createPlugin({ handleMessage(id, delta) { deltas.push({ id, delta }); },
    setPluginStatus(s) { statuses.push(s); }, debug() {} });
  s.on('connection', ws => ws.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    requests.push(msg);
    if (msg.EventReg) {
      ws.send(JSON.stringify({ EventSet: [GPS, RADAR, GPS, { ...GPS, id: 3 }, GPS] }));
    }
    if (msg.DataReq) ws.send(JSON.stringify({ Data: [{ id: 46, val: 0, valid: true }] }));
  }));
  try {
    assert.equal(plugin.id, 'signalk-navico-ethernet-alarms');
    assert.equal(plugin.schema().properties.host.default, '');
    plugin.start({ host: '127.0.0.1', port: s.address().port });
    await waitFor(() => deltas.length === 5 && requests.length >= 2);
    assert.deepEqual(requests[0], { EventReg: [1, 2, 3, 4] });
    assert.deepEqual(requests[1], { DataReq: [{ id: 46, repeat: false }] });
    const values = deltas.map(d => {
      assert.equal(d.id, plugin.id);
      assert.equal(d.delta.context, 'vessels.self');
      assert.equal(d.delta.updates[0].values[0].path, createPlugin.PATH);
      return d.delta.updates[0].values[0].value;
    });
    assert.deepEqual(values.map(v => v.event), ['activate', 'activate', 'activate', 'acknowledge', 'activate']);
    assert.deepEqual(values.map(v => v.alarmId), [41, 115, 41, 41, 41]);
    assert.equal(new Set(values.map(v => v.eventId)).size, 5);
    assert.ok(statuses.some(s => s.startsWith('Listening')));
  } finally {
    await plugin.stop();
    await closeServer(s);
  }
});

test('five radar activations without clear events reach Signal K as five distinct deltas', async () => {
  const s = await server();
  const deltas = [];
  const plugin = createPlugin({ handleMessage(id, delta) { deltas.push(delta); },
    setPluginStatus() {}, debug() {} });
  s.on('connection', ws => ws.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.EventReg) {
      ws.send(JSON.stringify({ EventSet: [RADAR] }));
      ws.send(JSON.stringify({ EventSet: [RADAR] }));
      ws.send(JSON.stringify({ EventSet: [RADAR, RADAR] }));
      ws.send(JSON.stringify({ EventSet: [RADAR] }));
    }
    if (msg.DataReq) ws.send(JSON.stringify({ Data: [] }));
  }));
  try {
    plugin.start({ host: '127.0.0.1', port: s.address().port });
    await waitFor(() => deltas.length >= 5);
    const v = deltas.map(d => d.updates[0].values[0]);
    assert.equal(v.length, 5);
    assert.ok(v.every(x => x.path === createPlugin.PATH && x.value.event === 'activate'));
    assert.equal(new Set(v.map(x => x.value.eventId)).size, 5);
    assert.equal(new Set(v.map(x => x.value.occurrenceId)).size, 5);
  } finally {
    await plugin.stop();
    await closeServer(s);
  }
});

test('reconnects and resubscribes, delivering fresh activations even without a prior clear', async () => {
  const s = await server();
  let connections = 0, heartbeats = 0;
  const events = [];
  s.on('connection', ws => {
    const session = ++connections;
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.EventReg) {
        ws.send(JSON.stringify({ EventSet: [GPS] }));
        if (session === 1) setTimeout(() => ws.terminate(), 25);
        else ws.send(JSON.stringify({ EventSet: [{ ...GPS, id: 3 }, GPS] }));
      }
      if (msg.DataReq) {
        heartbeats++;
        if (ws.readyState === 1) ws.send(JSON.stringify({ Data: [{ id: 46, valid: false }] }));
      }
    });
  });
  const mon = new Monitor({ app: {}, config: { host: '127.0.0.1', port: s.address().port },
    onEvent: e => events.push(e), retryMs: 10, heartbeatMs: 25, timeoutMs: 100 });
  try {
    mon.start();
    await waitFor(() => connections === 2 && events.length === 4 && heartbeats >= 5);
    assert.deepEqual(events.map(e => e.event), ['activate', 'activate', 'acknowledge', 'activate']);
    assert.equal(connections, 2);
    await mon.stop();
    await sleep(50);
    assert.equal(connections, 2);
  } finally {
    await mon.stop();
    await closeServer(s);
  }
});

test('reconnects if the endpoint ignores application heartbeats', async () => {
  const s = await server();
  let connections = 0;
  s.on('connection', ws => {
    const session = ++connections;
    ws.on('message', raw => {
      if (session > 1 && JSON.parse(raw.toString()).DataReq) ws.send(JSON.stringify({ Data: [] }));
    });
  });
  const statuses = [];
  const mon = new Monitor({ app: {}, config: { host: '127.0.0.1', port: s.address().port },
    onEvent() {}, onStatus: msg => statuses.push(msg),
    retryMs: 10, heartbeatMs: 20, timeoutMs: 50 });
  try {
    mon.start();
    await waitFor(() => connections === 2);
    assert.ok(statuses.some(msg => msg.includes('application heartbeat timeout')));
  } finally {
    await mon.stop();
    await closeServer(s);
  }
});

test('discovery starts with no IP and uses one advertised chartplotter', async () => {
  const s = await server();
  let connections = 0;
  const advertise = [{ name: 'Test Zeus', serial: '01', host: '127.0.0.1', port: s.address().port },
    { name: 'Other Zeus', serial: '02', host: '192.0.2.10', port: 2053 }];
  s.on('connection', ws => {
    connections++;
    ws.on('message', raw => {
      if (JSON.parse(raw.toString()).EventReg) ws.send(JSON.stringify({ EventSet: [RADAR] }));
    });
  });
  const events = [];
  const mon = new Monitor({ app: {}, discover: async () => advertise, onEvent: e => events.push(e) });
  try {
    mon.start();
    await waitFor(() => events.length === 1);
    assert.equal(events[0].device.serial, '01');
    assert.equal(connections, 1);
  } finally {
    await mon.stop();
    await closeServer(s);
  }
});
