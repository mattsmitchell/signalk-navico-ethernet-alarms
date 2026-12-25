'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AlarmTracker } = require('../lib/alarms');

const device = { name: 'Test Zeus', model: 'Zeus3', serial: '1234', host: '192.0.2.10', port: 2053 };
const gps = { alarmId: 41, alarmInstance: 0, alarmText: 'No GPS fix',
  id: 1, name: 'Activate Alarm', severity: 1 };
const radar = { alarmId: 115, alarmInstance: 1, alarmText: 'Radar zone 2 (4G)',
  id: 1, name: 'Activate Alarm', severity: 2 };
const event = (tracker, raw) => tracker.accept(raw, device);

test('preserves captured alarm ID, instance, text and numeric severity', () => {
  const t = new AlarmTracker({ now: () => 0 });
  const e = event(t, gps);
  assert.equal(e.event, 'activate');
  assert.equal(e.message, 'No GPS fix');
  assert.equal(e.alarmId, 41);
  assert.equal(e.alarmInstance, 0);
  assert.equal(e.severity, 1);
  assert.equal(e.active, true);
  assert.equal(e.receivedAt, '1970-01-01T00:00:00.000Z');
  assert.equal(e.device.serial, '1234');
  assert.ok(e.eventId);
  assert.ok(e.occurrenceId);
});

test('suppresses repeated activation while preserving independent simultaneous alarms', () => {
  const t = new AlarmTracker();
  assert.ok(event(t, radar));
  assert.ok(event(t, gps));
  assert.equal(event(t, radar), null);
  assert.equal(event(t, gps), null);
  assert.ok(event(t, { ...radar, alarmInstance: 2 }));
});

test('ack does not falsely clear, but allows subsequent activation', () => {
  const t = new AlarmTracker();
  const a = event(t, gps);
  const ack = event(t, { ...gps, id: 3, name: 'Acknowledge Alarm' });
  assert.equal(ack.event, 'acknowledge');
  assert.equal(ack.active, true);
  assert.equal(ack.occurrenceId, a.occurrenceId);
  assert.equal(event(t, { ...gps, id: 3 }), null);
  const next = event(t, gps);
  assert.notEqual(next.eventId, a.eventId);
  assert.notEqual(next.occurrenceId, a.occurrenceId);
  assert.equal(event(t, gps), null);
});

test('silence does not rearm; deactivation does', () => {
  const t = new AlarmTracker();
  const a = event(t, radar);
  assert.equal(event(t, { ...radar, id: 4 }).event, 'silence');
  assert.equal(event(t, radar), null);
  const d = event(t, { ...radar, id: 2 });
  assert.equal(d.active, false);
  assert.equal(d.occurrenceId, a.occurrenceId);
  assert.equal(event(t, { ...radar, id: 2 }), null);
  assert.ok(event(t, radar));
});

test('acknowledgement received mid-alarm does not create or announce a fake activation', () => {
  const t = new AlarmTracker();
  const ack = event(t, { ...gps, id: 3 });
  assert.equal(ack.event, 'acknowledge');
  assert.equal(ack.active, null);
  assert.ok(event(t, gps));
});

test('changed severity or text on an active ID is not hidden', () => {
  const t = new AlarmTracker();
  event(t, gps);
  assert.ok(event(t, { ...gps, severity: 2 }));
  assert.ok(event(t, { ...gps, severity: 2, alarmText: 'GPS unavailable' }));
  assert.equal(event(t, { ...gps, severity: 2, alarmText: 'GPS unavailable' }), null);
});

test('long-outage rearm permits an activation without inventing a clearance', () => {
  const t = new AlarmTracker();
  event(t, gps);
  t.rearm();
  assert.ok(event(t, gps));
  assert.equal(event(t, gps), null);
});

test('unknown events/malformed alarm identifiers ignored; missing text uses previous/fallback', () => {
  const t = new AlarmTracker();
  assert.equal(event(t, { ...gps, id: 5 }), null);
  assert.equal(event(t, { ...gps, alarmId: null }), null);
  assert.equal(event(t, { ...gps, alarmInstance: -1 }), null);
  assert.equal(event(t, { id: 1, alarmId: 7 }).message, 'Navico alarm 7');
  event(t, gps);
  assert.equal(event(t, { id: 3, alarmId: 41 }).message, 'No GPS fix');
});

test('state cache is bounded', () => {
  const t = new AlarmTracker({ maxEntries: 2 });
  event(t, gps);
  event(t, radar);
  event(t, { ...radar, alarmInstance: 2 });
  assert.equal(t.entries.size, 2);
});
