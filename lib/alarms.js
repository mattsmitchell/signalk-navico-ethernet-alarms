'use strict';

const { randomUUID } = require('node:crypto');
const ACTIONS = Object.freeze({ 1: 'activate', 2: 'deactivate', 3: 'acknowledge', 4: 'silence' });

function integer(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

class AlarmTracker {
  constructor({ maxEntries = 2048, now = () => Date.now(), uuid = randomUUID } = {}) {
    this.entries = new Map();
    this.maxEntries = maxEntries;
    this.now = now;
    this.uuid = uuid;
  }

  // A long communications outage may conceal an entire new occurrence.
  // Rearm speech without fabricating a clear/deactivation event.
  rearm() {
    for (const entry of this.entries.values()) {
      entry.announced = false;
      entry.lastEvent = null;
    }
  }

  accept(raw, device) {
    if (!raw || !integer(raw.id) || !integer(raw.alarmId)) return null;
    const event = ACTIONS[raw.id];
    if (!event) return null;
    const instance = raw.alarmInstance ?? 0;
    if (!integer(instance)) return null;
    const key = raw.alarmId + ':' + instance;
    const old = this.entries.get(key);
    const message = typeof raw.alarmText === 'string' && raw.alarmText.trim()
      ? raw.alarmText.trim().slice(0, 1024)
      : old?.message || 'Navico alarm ' + raw.alarmId;
    const severity = integer(raw.severity) ? raw.severity : old?.severity ?? null;
    const changed = old && (old.message !== message || old.severity !== severity);

    if (event === 'activate' && old?.announced && !changed) return null;
    if (event !== 'activate' && old?.lastEvent === event && !changed) return null;

    let active = old?.active ?? null;
    let announced = old?.announced ?? false;
    let occurrenceId = old?.occurrenceId ?? null;
    if (event === 'activate') {
      active = true;
      announced = true;
      occurrenceId = this.uuid();
    } else if (event === 'acknowledge') {
      // A later explicit activation must be allowed even if the underlying
      // condition never produced a Deactivate event.
      announced = false;
    } else if (event === 'deactivate') {
      active = false;
      announced = false;
    }
    // Silence alone does not rearm: it is not acknowledgement or clearance.
    const entry = { active, announced, occurrenceId, lastEvent: event, message, severity };
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }

    return {
      eventId: this.uuid(),
      occurrenceId,
      alarmId: raw.alarmId,
      alarmInstance: instance,
      event,
      message,
      severity,
      active,
      receivedAt: new Date(this.now()).toISOString(),
      device: { name: device.name, model: device.model, serial: device.serial,
        host: device.host, port: device.port }
    };
  }
}

module.exports = { AlarmTracker, ACTIONS };
