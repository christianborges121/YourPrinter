/**
 * @fileoverview Focused unit tests for KlipperBackend and KlipperAdapter (OpenCreator / Moonraker).
 */

import { KlipperAdapter } from '../adapters/builtins/KlipperAdapter.js';
import { KlipperBackend } from '../KlipperBackend.js';

describe('KlipperAdapter & KlipperBackend', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('matches OpenCreator, Klipper, and Moonraker model names', () => {
    const adapter = new KlipperAdapter();
    expect(adapter.canHandle('OpenCreator / Klipper (Moonraker)')).toBe(true);
    expect(adapter.canHandle('Creator 5 Pro OpenCreator')).toBe(true);
    expect(adapter.canHandle('Moonraker')).toBe(true);
    expect(adapter.canHandle('Creator 5 Pro')).toBe(false);
  });

  it('discovers Moonraker objects and maps multi-toolhead OpenCreator status', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/printer/info')) {
        return new Response(JSON.stringify({ result: { state: 'ready', hostname: 'opencreator' } }), { status: 200 });
      }
      if (url.endsWith('/printer/objects/list')) {
        return new Response(
          JSON.stringify({
            result: {
              objects: [
                'heater_bed',
                'extruder',
                'extruder1',
                'extruder2',
                'extruder3',
                'heater_generic chamber_heater',
                'fan_generic fanM106',
                'fan_generic chamber_fan',
                'led chamber_led',
                'AFC_lane extruder0',
                'AFC_lane extruder1',
                'print_stats',
                'display_status',
                'virtual_sdcard',
                'toolhead',
                'gcode_move',
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/server/webcams/list')) {
        return new Response(
          JSON.stringify({
            result: {
              webcams: [{ enabled: true, stream_url: 'http://192.0.2.10:8080/?action=stream' }],
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/server/files/metadata')) {
        return new Response(JSON.stringify({ result: { estimated_time: 3600 } }), { status: 200 });
      }
      if (url.includes('/printer/objects/query')) {
        return new Response(
          JSON.stringify({
            result: {
              status: {
                heater_bed: { temperature: 60.2, target: 60 },
                extruder: { temperature: 215.1, target: 220, nozzle_diameter: 0.4 },
                extruder1: { temperature: 30.0, target: 0 },
                extruder2: { temperature: 29.0, target: 0 },
                extruder3: { temperature: 28.0, target: 0 },
                toolhead: { extruder: 'extruder' },
                'heater_generic chamber_heater': { temperature: 42.5, target: 45 },
                'fan_generic fanM106': { speed: 0.8 },
                'fan_generic chamber_fan': { speed: 0.5 },
                'led chamber_led': { color_data: [[1, 1, 1, 1]] },
                'AFC_lane extruder0': { load: true, material: 'PETG', color: '#1B1B1B' },
                'AFC_lane extruder1': { load: false, material: 'PLA', color: '#FFFFFF' },
                print_stats: {
                  state: 'printing',
                  filename: 'bracket.gcode',
                  print_duration: 1200,
                  info: { current_layer: 45, total_layer: 150 },
                },
                display_status: { progress: 0.35 },
                virtual_sdcard: { progress: 0.35 },
                gcode_move: { speed_factor: 1.0 },
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    global.fetch = fetchMock as unknown as typeof fetch;

    const backend = new KlipperBackend({
      printerModel: 'klipper',
      printerDetails: {
        name: 'Creator 5 Pro',
        ipAddress: '192.0.2.10',
        serialNumber: 'SN123',
        typeName: 'Creator 5 Pro',
      },
    });

    await backend.initialize();
    const res = await backend.getPrinterStatus();

    expect(res.success).toBe(true);
    expect(res.status.printerState).toBe('Printing');
    expect(res.status.progress).toBe(35);
    expect(res.status.currentJob).toBe('bracket.gcode');
    expect(res.status.currentLayer).toBe(45);
    expect(res.status.totalLayers).toBe(150);
    expect(res.status.remainingTime).toBe(40); // (3600 - 1200) / 60 = 40 min
    expect(res.status.nozzleTemperature).toBe(215.1);
    expect(res.status.bedTemperature).toBe(60.2);
    expect((res.status as Record<string, unknown>).chamberTemperature).toBe(42.5);
    expect(res.status.toolTemps).toEqual([215.1, 30, 29, 28]);
    expect(res.status.ledState).toBe(true);
    expect((res.status as Record<string, unknown>).coolingFanSpeed).toBe(80);
    expect((res.status as Record<string, unknown>).chamberFanSpeed).toBe(50);

    const ms = backend.getMaterialStationStatus();
    expect(ms?.connected).toBe(true);
    expect(ms?.slots).toHaveLength(4);
    expect(ms?.slots[0].materialType).toBe('PETG');
  });
});
