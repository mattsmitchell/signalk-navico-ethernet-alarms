'use strict';

const { Monitor } = require('./lib/monitor');
const { configuredHints } = require('./lib/discovery');

const ID = 'signalk-navico-ethernet-alarms';
const PATH = 'navigation.alarms.navico.lastEvent';

module.exports = function createPlugin(app) {
  let monitor;

  const plugin = {
    id: ID,
    name: 'Navico Ethernet Alarms',
    description: 'Read B&G, Simrad and Lowrance GoFree alarm events over Ethernet, not NMEA 2000.',
    schema() {
      const hints = configuredHints(app);
      const discovered = hints.length ? ' Signal K connection hints: ' +
        hints.map(d => d.name + ' (' + d.host + ')').join(', ') + '.' : '';
      return {
        type: 'object',
        properties: {
          serial: {
            type: 'string',
            title: 'Preferred chartplotter serial number (optional)',
            description: 'Leave blank to discover automatically and select one chartplotter.' + discovered,
            default: ''
          },
          host: {
            type: 'string',
            title: 'Manual chartplotter host override (optional)',
            description: 'Leave blank for GoFree Ethernet discovery. If set, discovery is bypassed.',
            default: ''
          },
          port: {
            type: 'integer', title: 'Manual GoFree TCP port',
            description: 'Used only with the manual host override; discovered endpoints use their advertised port.',
            minimum: 1, maximum: 65535, default: 2053
          }
        }
      };
    },
    start(config = {}) {
      if (monitor) return;
      try {
        monitor = new Monitor({
          app, config,
          onEvent(event) {
            app.handleMessage(ID, {
              context: 'vessels.self',
              updates: [{ timestamp: event.receivedAt, values: [{ path: PATH, value: event }] }]
            });
          },
          onStatus(message) { app.setPluginStatus?.(message); },
          debug(message) { app.debug?.(message); }
        });
        monitor.start();
      } catch (err) {
        monitor = undefined;
        app.setPluginError?.(err.message);
      }
    },
    async stop() {
      const current = monitor;
      if (current) await current.stop();
      if (monitor === current) monitor = undefined;
      app.setPluginStatus?.('Stopped');
    }
  };
  return plugin;
};

module.exports.PATH = PATH;
