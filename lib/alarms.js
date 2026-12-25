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
    // An activation is an event, not a reliable condition snapshot. Some
    // Navico alarms (observed with radar guard zones) can clear and activate
    // again without any corresponding clear/acknowledgement on GoFree.
    // The protocol provides no unique upstream occurrence ID to distinguish
    // a repeat from a genuine new activation, so deliver every valid event.
    let active = old?.active ?? null;
    let occurrenceId = old?.occurrenceId ?? null;
    if (event === 'activate') {
      active = true;
      occurrenceId = this.uuid();
    } else if (event === 'deactivate') {
      active = false;
    }
    // Acknowledgement and silence do not imply clearance.
    const entry = { active, occurrenceId, message, severity };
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
