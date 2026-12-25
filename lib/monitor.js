'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { scan, configuredHints, chooseDevice, validPort, DEFAULT_PORT } = require('./discovery');
const { AlarmTracker } = require('./alarms');

const REGISTER = Object.freeze({ EventReg: [1, 2, 3, 4] });
const HEARTBEAT = Object.freeze({ DataReq: [{ id: 46, repeat: false }] });

function wsUrl(device) {
  const host = String(device.host || '').trim();
  if (!host || /[\s/\\?#@]/.test(host)) throw new Error('Invalid chartplotter host');
  const port = validPort(device.port);
  if (!port) throw new Error('Invalid GoFree port');
  const bracketed = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  const url = new URL('ws://' + bracketed + ':' + port + '/');
  if (url.username || url.password) throw new Error('Invalid chartplotter host');
  return url.href;
}

class Monitor {
  constructor({ app, config = {}, onEvent, onStatus = () => {}, debug = () => {},
    WebSocket, discover = scan, retryMs = 3000, heartbeatMs = 10000,
    timeoutMs = 25000, longOutageMs = 60000, tracker = new AlarmTracker() }) {
    this.app = app;
    this.config = config;
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this.debug = debug;
    this.WebSocket = WebSocket || require('ws');
    this.discover = discover;
    this.retryMs = retryMs;
    this.heartbeatMs = heartbeatMs;
    this.timeoutMs = timeoutMs;
    this.longOutageMs = longOutageMs;
    this.tracker = tracker;
    this.previous = null;
    this.disconnectedAt = null;
    this.controller = new AbortController();
  }

  async endpoint(signal) {
    const serial = String(this.config.serial || '').trim();
    const host = String(this.config.host || '').trim();
    if (host) {
      return { host, port: this.config.port ?? DEFAULT_PORT, serial,
        name: 'Manual Navico MFD', model: '', discoveredBy: 'manual' };
    }
    this.onStatus('Discovering Navico GoFree chartplotters…');
    const found = await this.discover({ signal, debug: this.debug });
    if (signal.aborted) return null;
    if (found.length) {
      this.debug('GoFree devices: ' + found.map(d => d.name + ' (' + d.host + ')').join(', '));
    }
    let device = chooseDevice(found, { serial, previous: this.previous });
    if (!device) device = chooseDevice(configuredHints(this.app), { serial });
    return device;
  }

  start() {
    if (this.task) return this.task;
    this.task = this.run(this.controller.signal).catch(err => {
      if (!this.controller.signal.aborted) this.onStatus('Monitor error: ' + err.message);
    });
    return this.task;
  }

  async stop() {
    this.controller.abort();
    await this.task;
  }

  async run(signal) {
    while (!signal.aborted) {
      try {
        const device = await this.endpoint(signal);
        if (signal.aborted) break;
        if (device) {
          this.previous = device;
          await this.session(device, signal);
        } else {
          this.onStatus('Waiting for Navico GoFree discovery; manual host optional');
        }
      } catch (err) {
        if (!signal.aborted) this.onStatus('GoFree connection: ' + err.message);
      }
      try { await delay(this.retryMs, undefined, { signal }); }
      catch (err) { if (!signal.aborted) throw err; }
    }
  }

  session(device, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      let socket;
      let heartbeat;
      let opened = false;
      let finished = false;
      let lastRx = performance.now();
      let reason = '';
      const disconnect = () => {
        if (finished) return;
        finished = true;
        clearInterval(heartbeat);
        signal.removeEventListener('abort', abort);
        if (opened) this.disconnectedAt = performance.now();
        if (!signal.aborted) this.onStatus(
          'Disconnected from ' + device.host + ' — reconnecting' + (reason ? ' (' + reason + ')' : ''));
        resolve();
      };
      const terminate = () => {
        try { socket?.terminate(); } catch {}
        disconnect();
      };
      const abort = () => terminate();
      const send = (value) => {
        if (finished || signal.aborted) return;
        try { socket.send(JSON.stringify(value)); }
        catch (err) { reason = err.message; terminate(); }
      };
      try {
        this.onStatus('Connecting to ' + device.name + ' (' + device.host + ':' + device.port + ')');
        socket = new this.WebSocket(wsUrl(device), {
          perMessageDeflate: false, handshakeTimeout: 5000, maxPayload: 1024 * 1024
        });
      } catch (err) {
        reason = err.message;
        disconnect();
        return;
      }
      signal.addEventListener('abort', abort, { once: true });
      socket.on('error', err => { reason = err.message; this.debug('GoFree: ' + err.message); });
      socket.on('close', () => disconnect());
      socket.on('open', () => {
        if (finished || signal.aborted) { terminate(); return; }
        opened = true;
        lastRx = performance.now();
        if (this.disconnectedAt !== null &&
              lastRx - this.disconnectedAt >= this.longOutageMs) this.tracker.rearm();
        this.disconnectedAt = null;
        this.onStatus('Listening to ' + device.name + ' (' + device.host + ':' + device.port + ')');
        send(REGISTER);
        send(HEARTBEAT);
        if (finished) return;
        heartbeat = setInterval(() => {
          if (performance.now() - lastRx > this.timeoutMs) {
            reason = 'application heartbeat timeout';
            terminate();
          } else {
            send(HEARTBEAT);
          }
        }, this.heartbeatMs);
      });
      socket.on('message', raw => {
        if (finished || signal.aborted) return;
        let data;
        try { data = JSON.parse(raw.toString()); } catch { return; }
        if (!data || typeof data !== 'object') return;
        lastRx = performance.now();
        if (!Array.isArray(data.EventSet)) return;
        // Deliver every accepted event independently, even in a single frame.
        for (const item of data.EventSet) {
          const event = this.tracker.accept(item, device);
          if (event) {
            try { this.onEvent(event); }
            catch (err) { this.debug('Signal K publication failed: ' + err.message); }
          }
        }
      });
      if (signal.aborted) abort();
    });
  }
}

module.exports = { Monitor, REGISTER, HEARTBEAT, wsUrl };
