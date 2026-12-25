'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseAdvertisement, chooseDevice, configuredHints, scan } = require('../lib/discovery');
const { wsUrl } = require('../lib/monitor');

const ad = { Name: 'Zeus', Model: 'Zeus3 7', SerialNumber: 1234, IP: '192.0.2.10',
  Services: [{ Service: 'nmea-0183', Port: 10110 }, { Service: 'navico-nav-ws', Port: 2053 }] };

test('discovery uses advertised GoFree service, not the NMEA port', () => {
  const result = parseAdvertisement(Buffer.from(JSON.stringify(ad)));
  assert.deepEqual(result, { name: 'Zeus', model: 'Zeus3 7', serial: '1234',
    host: '192.0.2.10', port: 2053, discoveredBy: 'gofree' });
  assert.equal(parseAdvertisement(JSON.stringify({ ...ad, Services: [ad.Services[0]] })), null);
  assert.equal(parseAdvertisement('not a JSON advert'), null);
});

test('uses advertised nonstandard port, fallback source IP, rejects invalid port', () => {
  const input = { ...ad, IP: '0.0.0.0', Services: [{ Service: 'navico-nav-ws', Port: 2054 }] };
  const device = parseAdvertisement(JSON.stringify(input), { address: '192.0.2.11' });
  assert.equal(device.host, '192.0.2.11');
  assert.equal(device.port, 2054);
  assert.equal(parseAdvertisement(JSON.stringify({ ...input, Services: [{ Service: 'navico-nav-ws', Port: 70000 }] })), null);
});

test('selection sticks to one serial, following a DHCP address change', () => {
  const a = parseAdvertisement(JSON.stringify(ad));
  const b = { ...a, serial: '5678', host: '192.0.2.20' };
  const moved = { ...a, host: '192.0.2.30' };
  assert.equal(chooseDevice([b, a]).serial, a.serial);
  assert.equal(chooseDevice([b, moved], { previous: a }).host, moved.host);
  assert.equal(chooseDevice([b, a], { previous: { ...a, serial: '' } }).serial, a.serial);
  assert.equal(chooseDevice([b], { previous: a }).host, a.host);
  assert.equal(chooseDevice([b, a], { serial: b.serial }).host, b.host);
  assert.equal(chooseDevice([a], { serial: 'missing' }), null);
});

test('configured/discovered Navico connections are optional read-only hints', () => {
  const provider = { id: 'Zeus (1234)', pipeElements: [{ options: { type: 'NMEA0183',
    subOptions: { type: 'tcp', host: '192.0.2.10', port: 10110 } } }] };
  const other = { ...provider, id: 'Unrelated TCP' };
  const app = { config: { settings: { pipedProviders: [provider, other] } }, discoveredProviders: [provider] };
  const before = JSON.stringify(app);
  assert.deepEqual(configuredHints(app), [{ host: '192.0.2.10', port: 2053, serial: '1234',
    name: 'Zeus (1234)', model: '', discoveredBy: 'signalk-hint' }]);
  assert.equal(JSON.stringify(app), before);
  assert.deepEqual(configuredHints({}), []);
});

test('discovery can be immediately cancelled', async () => {
  const c = new AbortController();
  c.abort();
  assert.deepEqual(await scan({ signal: c.signal }), []);
});

test('manual WebSocket endpoint validation', () => {
  assert.equal(wsUrl({ host: '192.0.2.10', port: 2053 }), 'ws://192.0.2.10:2053/');
  assert.equal(wsUrl({ host: 'zeus.local', port: 2053 }), 'ws://zeus.local:2053/');
  assert.throws(() => wsUrl({ host: 'example.net/foo', port: 2053 }));
  assert.throws(() => wsUrl({ host: 'zeus.local', port: 0 }));
});
