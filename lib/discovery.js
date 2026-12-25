'use strict';

const dgram = require('node:dgram');
const os = require('node:os');
const net = require('node:net');

const MULTICAST = '239.2.1.1';
const DISCOVERY_PORT = 2052;
const DEFAULT_PORT = 2053;

const text = (value, max = 128) =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

function validPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function usableIPv4(value) {
  return net.isIPv4(value) && value !== '0.0.0.0' &&
    value !== '255.255.255.255' && Number(value.split('.')[0]) < 224;
}

function parseAdvertisement(input, remote = {}) {
  let json;
  try { json = JSON.parse(String(input).trim()); } catch { return null; }
  if (!json || !Array.isArray(json.Services)) return null;
  const service = json.Services.find(s =>
    s && text(s.Service).toLowerCase() === 'navico-nav-ws' && validPort(s.Port));
  if (!service) return null;
  // Use the advertised LAN address; the packet sender is a fallback.
  const host = usableIPv4(json.IP) ? json.IP :
    usableIPv4(remote.address) ? remote.address : null;
  if (!host) return null;
  const serial = json.SerialNumber == null ? '' : text(String(json.SerialNumber));
  const name = text(json.Name) || text(json.Model) || 'Navico MFD';
  return { host, port: validPort(service.Port), serial, name,
    model: text(json.Model), discoveredBy: 'gofree' };
}

function endpointKey(device) {
  return device.serial ? 'serial:' + device.serial : 'host:' + device.host;
}

// Use short scans, not a permanent bind to the Signal K discovery port.
function scan({ durationMs = 2500, signal, debug = () => {} } = {}) {
  if (signal?.aborted) return Promise.resolve([]);
  return new Promise(resolve => {
    const found = new Map();
    let socket;
    let timer;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      if (socket) {
        try { socket.close(); } catch {}
      }
      resolve([...found.values()]);
    };
    signal?.addEventListener('abort', finish, { once: true });
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', err => {
        debug('GoFree discovery: ' + err.message);
        finish();
      });
      socket.on('message', (data, remote) => {
        if (settled) return;
        const device = parseAdvertisement(data, remote);
        if (device) found.set(endpointKey(device), device);
      });
      socket.on('listening', () => {
        if (settled) { try { socket.close(); } catch {} return; }
        const addresses = Object.values(os.networkInterfaces()).flat()
          .filter(a => a && (a.family === 'IPv4' || a.family === 4) && !a.internal)
          .map(a => a.address);
        let joined = false;
        for (const address of new Set(addresses)) {
          try { socket.addMembership(MULTICAST, address); joined = true; }
          catch (err) { debug('GoFree multicast on ' + address + ': ' + err.message); }
        }
        if (!joined) {
          try { socket.addMembership(MULTICAST); }
          catch (err) { debug('GoFree multicast: ' + err.message); finish(); }
        }
      });
      socket.bind(DISCOVERY_PORT, '0.0.0.0');
      timer = setTimeout(finish, durationMs);
    } catch (err) {
      debug('GoFree discovery: ' + err.message);
      finish();
    }
  });
}

// Signal K internals are optional hints, not required for discovery.
// Never create/enable an NMEA connection or change server settings.
function configuredHints(app) {
  let providers;
  try {
    providers = [
      ...(Array.isArray(app.config?.settings?.pipedProviders) ? app.config.settings.pipedProviders : []),
      ...(Array.isArray(app.discoveredProviders) ? app.discoveredProviders : [])
    ];
  } catch { return []; }
  const found = new Map();
  for (const provider of providers) {
    const id = text(provider?.id, 256);
    if (!/navico|zeus|vulcan|simrad|lowrance|gofree|nss|nso|hds/i.test(id)) continue;
    const options = provider?.pipeElements?.[0]?.options;
    const sub = options?.subOptions ?? provider?.options;
    const type = options?.type ?? provider?.type;
    if (type !== 'NMEA0183' || sub?.type !== 'tcp' || !sub.host) continue;
    // Only an explicitly recognizable Navico TCP data provider is a hint.
    const serial = id.match(/\(([^()]+)\)\s*$/)?.[1] || '';
    const device = { host: String(sub.host).trim(), port: DEFAULT_PORT, serial,
      name: id, model: '', discoveredBy: 'signalk-hint' };
    found.set(endpointKey(device), device);
  }
  return [...found.values()];
}

function chooseDevice(devices, { serial = '', previous = null } = {}) {
  if (serial) return devices.find(d => d.serial === serial) ||
    (previous?.serial === serial ? previous : null);
  if (previous) {
    // Keep the same MFD even when another one is also available.
    return devices.find(d => endpointKey(d) === endpointKey(previous) ||
      (!previous.serial && d.host === previous.host)) || previous;
  }
  return [...devices].sort((a, b) => endpointKey(a).localeCompare(endpointKey(b)))[0] || null;
}

module.exports = { parseAdvertisement, scan, configuredHints, chooseDevice,
  endpointKey, validPort, DEFAULT_PORT };
