# Signal K Navico Ethernet Alarms

A read-only Signal K plugin for chartplotter alarms delivered over the Navico
GoFree **Ethernet** WebSocket interface. It does not decode NMEA 2000 PGNs or
NMEA 0183 sentences, and does not require a separate NMEA gateway.

The plugin is based on live GoFree alarm events observed on a B&G Zeus3:
Radar zone 2 and No GPS fix, including acknowledgement. Other B&G, Simrad and
Lowrance devices offering the same GoFree service may work; compatibility has
not yet been verified across models or firmware versions. Raymarine's Ethernet
protocol is not implemented.

## Installation

Requires Node.js 20 or later and a Signal K server on a network that can reach
the chartplotter. Direct installation from GitHub (not yet published to npm):

```sh
cd ~/.signalk
npm install --omit=dev git+https://github.com/mattsmitchell/signalk-navico-ethernet-alarms.git
```

Run as the Signal K service user, adjusting the configuration directory if
necessary. Restart Signal K, open Server > Plugin Config, enable **Navico
Ethernet Alarms** and save. Leave all connection settings at their defaults
for the first test.

## Connection and discovery

- Listen briefly for GoFree IPv4 multicast advertisements on
  `239.2.1.1:2052`. Select the advertised `navico-nav-ws` service and use
  its port (normally 2053/TCP), not the NMEA data port.
- Select **one** chartplotter at a time. When several are discovered, select
  deterministically and retain that selection for the running plugin. This
  avoids duplicate speech from alarms synchronized across displays.
- The optional preferred serial number pins the selection to a particular
  chartplotter. On reconnection, its advertised IP can change.
- Where accessible, recognizable Navico NMEA 0183 TCP entries in Signal K's
  configured/discovered connections provide fallback host hints. This is
  best-effort, depends on server version, and does not modify the connections.
- A manual hostname/IP and port override is available if multicast discovery
  is unavailable. When a host is entered it takes precedence over discovery.
- Reconnect automatically after the display is switched off or the connection
  drops. Re-register for events on every successful connection. Send a small,
  read-only GoFree data request every 10 seconds as an application heartbeat;
  no wind or other heartbeat data is published to Signal K.

The plugin does not keep the multicast discovery socket open continuously.
If another Signal K discovery listener temporarily owns the port, retry on
the next scan. If discovery repeatedly fails, use the manual host setting.

Check the plugin status for connection/discovery state. Enable Signal K's
debug logging for this plugin for more detail, including discovered device names.

## Signal K event path

One path only, under the self vessel:

```text
navigation.alarms.navico.lastEvent
```

Every accepted event is published as its own Signal K delta. This is a custom
event path, not a collection of native Signal K notification paths. The
stored value is the most recent event, **not** a complete list of active alarms.

Example activation (illustrative device and identifiers):

```json
{
  "eventId": "07ce1b4b-7f3a-463f-bbc6-10b92733f161",
  "occurrenceId": "3054d31c-e1e8-425d-9149-c2ccc32b38ea",
  "alarmId": 115,
  "alarmInstance": 1,
  "event": "activate",
  "message": "Radar zone 2 (4G-185 A)",
  "severity": 2,
  "active": true,
  "receivedAt": "2026-12-25T02:46:17.991Z",
  "device": {
    "name": "Zeus",
    "model": "Zeus3",
    "serial": "1234",
    "host": "192.0.2.10",
    "port": 2053
  }
}
```

| Field | Meaning |
| --- | --- |
| eventId | Unique ID for this published event; useful for downstream deduplication. |
| occurrenceId | ID of the last accepted activation of this alarm, or null if none was observed. |
| alarmId / alarmInstance | Numeric identifiers reported by the MFD. The pair distinguishes alarm instances. |
| event | activate, deactivate, acknowledge or silence. |
| message | The MFD's alarm text, not an alarm-specific hardcoded lookup. If unavailable, use the last known text or a generic fallback. |
| severity | Raw GoFree numeric severity, or null if unknown. Do not assume a mapping to Signal K notification levels. |
| active | Last observed state: true for activation, false for deactivation, null if unknown. This is not a reliable current-condition snapshot: some alarms clear on the MFD without a GoFree clear event. Acknowledgement and silence do not assert clearance. |
| receivedAt | Signal K host receive time in UTC; the delta also uses this timestamp. |
| device | The connected MFD, when metadata is available. |

### Alarm lifecycle and event delivery

The plugin keeps a bounded in-memory state by alarm ID and instance for
metadata and the last observed activation, not one Signal K path per alarm.

| GoFree event ID | Event | Announcement behaviour |
| --- | --- | --- |
| 1 | activate | Announce every received activation, with a fresh event ID and occurrence ID. |
| 2 | deactivate | Do not speak; record the observed clearance. |
| 3 | acknowledge | Do not speak; do not assume the alarm has cleared. |
| 4 | silence | Do not speak; do not assume the alarm has cleared. |

**Changed in v0.1.1:** onboard testing showed five separate radar-zone
activations on the same alarm ID and instance with no corresponding GoFree
clear or acknowledgement events. The v0.1.0 activation latch incorrectly
suppressed four of those alarms. Every valid event is now forwarded, even if
its contents match the preceding message, and each activation gets new
identifiers. A single MFD connection avoids synchronized multi-display
duplicates. GoFree carries no upstream occurrence ID in the observed payloads,
so if the MFD sends the same activation repeatedly or replays it on
reconnection, those messages may be announced again. This is intentionally
preferred to suppressing a genuine new alarm. Downstream consumers may
deduplicate repeated deliveries of the exact same published event ID.

IDs 1 and 3 have been observed on the Zeus3; the other lifecycle events still
need an onboard test. The bounded cache retains up to 2048 alarm keys for
metadata and last-observed state. No clearance is fabricated on disconnect;
the cache is not restored when the plugin or server restarts.

## Node-RED / voice announcements

Use the embedded Signal K `signalk-on-delta` node for the self vessel, matching
`navigation.alarms.navico.lastEvent`, with flattened path/value messages
(`msg.topic` is the path and `msg.payload` is the event object). Avoid polling
or interval-sampled subscriptions: if two alarms arrive in quick succession,
a last-value poll could miss one.

Connect to a Function node with this example, then pass the output to the
existing text-to-speech workflow (adapt its input to your existing flow):

```js
const e = msg.payload;
if (msg.topic !== "navigation.alarms.navico.lastEvent" ||
    e?.event !== "activate" || !e.eventId || !e.message) {
    return null;
}

const seen = context.get("seen") || [];
if (seen.includes(e.eventId)) return null;
seen.push(e.eventId);
context.set("seen", seen.slice(-256));

msg.payload = e.message;
return msg;
```

This example speaks only activation events (once per published event ID). It does not speak
acknowledgements, clears or silence events; a subsequent new activation
of the same alarm has a different event ID and is eligible for speech.
Use your announcement service's existing queue/serialization so simultaneous
alarms are not lost or spoken over one another. Verify that downstream
behaviour independently.

## Testing and limitations

```sh
npm ci
npm test
```

Tests include the observed alarm payloads, independent alarm instances,
acknowledgement/re-activation, repeated radar activations without clear events, bounded state, discovery parsing and
selection, and a local mock GoFree WebSocket server for heartbeat,
disconnect, re-registration and Signal K delta publication.

GoFree event registration is a live event feed. This version does not retrieve
the alarm history, obtain an active-alarm snapshot, or replay events missed
while disconnected. A previously active alarm may not be sent to a newly
connected client. This version deliberately avoids multi-MFD aggregation
and automatic failover until synchronization and identifiers have been tested
across actual devices. Some alarms might be local to an individual display,
rather than shared. It has not yet been tested on the actual Signal K server
with the plugin installed.

Use this only as an additional alert/announcement channel. The original
chartplotter alarm, sounder and navigation watch remain authoritative.
The plugin only requests data and subscribes to events; it sends no
acknowledge, silence, configuration, steering or other control commands.
GoFree is a local-network protocol; keep it on a trusted boat LAN.

## License

MIT
