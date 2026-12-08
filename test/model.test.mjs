import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    STORAGE_KEY,
    defaultSettings,
    loadSettings,
    saveSettings,
    selectedCommand,
    unitsOf,
    zeroRoutine,
} from '../web/lib/model.js';
import { gcodeSafe } from '../web/lib/probe-options.js';
import { setControllerSettings, setMachinePosition } from '../web/lib/machine-store.js';

const memoryStorage = () => {
    const items = new Map();
    return { getItem: (k) => (items.has(k) ? items.get(k) : null), setItem: (k, v) => items.set(k, String(v)) };
};

test('gcodeSafe runs in G21 and puts a G20 machine back in G20, like gSender\'s gcode:safe', () => {
    assert.deepEqual(gcodeSafe(['A', 'B'], 'G21', 'G21'), ['A', 'B']);
    assert.deepEqual(gcodeSafe(['A', 'B'], 'G21', 'G20'), ['G21', 'A', 'B', 'G20']);
    assert.equal(gcodeSafe(['A'], 'G21', undefined), null);
});

test('settings survive a reload and new settings take their defaults', () => {
    const storage = memoryStorage();
    const changed = { ...defaultSettings(), mode: 'zero', command: 'Y Touch', probe: { ...defaultSettings().probe, tipDiameter3D: 1.5 } };
    saveSettings(storage, changed);
    assert.deepEqual(loadSettings(storage), changed);
    const saved = JSON.parse(storage.getItem(STORAGE_KEY));
    delete saved.probe.xyRetract3D;
    storage.setItem(STORAGE_KEY, JSON.stringify(saved));
    assert.equal(loadSettings(storage).probe.xyRetract3D, 10);
    storage.setItem(STORAGE_KEY, '{not json');
    assert.deepEqual(loadSettings(storage), defaultSettings());
});

test('stored settings of removed modes, plates and routines are dropped', () => {
    const storage = memoryStorage();
    const tc = { ...defaultSettings().toolChange, swapZ: -60 };
    storage.setItem(STORAGE_KEY, JSON.stringify({
        mode: 'toolLength',
        command: 'XYZ Touch',
        previewUnits: 'in',
        probeProfile: { touchplateType: 'Standard Block' },
        probe: { probeFeedrate: 40, zProbeDistance: 25 },
        tools: [],
        safeZ: -20,
        zMaxTravel: 120,
        toolChange: tc,
    }));
    const loaded = loadSettings(storage);
    assert.deepEqual(loaded, { ...defaultSettings(), probe: { ...defaultSettings().probe, probeFeedrate: 40 }, zMaxTravel: 120, toolChange: tc });
    assert.equal(selectedCommand(loaded).id, 'XY Touch');
});

test('routines run in the machine\'s units, mm until it reports them', () => {
    setControllerSettings({ settings: {} });
    const settings = defaultSettings();
    assert.equal(unitsOf({ modalUnits: 'G20' }), 'in');
    assert.equal(unitsOf({ modalUnits: 'G21' }), 'mm');
    assert.equal(unitsOf({}), 'mm');
    const inch = zeroRoutine(settings, { type: 'Grbl', modalUnits: 'G20', distance: 'G90', settings: { settings: {} } }).lines;
    assert.equal(inch[0], 'G21');
    assert.ok(inch.includes('G91 G20'));
    assert.ok(inch.includes('%X_PROBE_DISTANCE=1.2'));
    assert.deepEqual(inch.slice(-2), ['G90', 'G20']);
    assert.match(zeroRoutine(settings, { type: 'Grbl', distance: 'G90', settings: { settings: {} } }).reason, /units/);
});

test('the routines zero only the axes they probe, from the selected corner', () => {
    setControllerSettings({ settings: {} });
    const machine = { type: 'Grbl', modalUnits: 'G21', distance: 'G90', settings: { settings: {} } };
    const lines = (command, direction = 0) => zeroRoutine({ ...defaultSettings(), command, probe: { ...defaultSettings().probe, direction } }, machine).lines;
    assert.ok(lines('XY Touch').includes('G10 L20 P0 X0Y0'));
    assert.ok(lines('X Touch').includes('G10 L20 P0 X0'));
    assert.ok(lines('Y Touch').includes('G10 L20 P0 Y0'));
    assert.equal(lines('X Touch').some((line) => line.startsWith('G38.2 Y')), false);
    // the tip radius compensates the touch: 3 mm tip, bottom left then top right
    assert.ok(lines('XY Touch').includes('%X_THICKNESS=-1.5'));
    assert.ok(lines('XY Touch', 2).includes('%X_THICKNESS=1.5'));
    assert.ok(lines('XY Touch', 2).includes('%X_PROBE_DISTANCE=-30'));
});

test('FluidNC 4.x settings from CNCjs drive homing and soft limits as in gSender', () => {
    // as reported by the user's FluidNC 4.1.1: $13=0 $22=1 $130=531 $131=180 $132=356
    const reported = { $13: '0', $22: '1', $130: '531', $131: '180', $132: '356' };
    setControllerSettings({ settings: reported });
    setMachinePosition({ x: '-10.000', y: '-10.000', z: '-340.000' });
    const machine = { type: 'Grbl', modalUnits: 'G21', distance: 'G90', settings: { settings: reported } };
    // homing on: the preamble's Z probe distance is limited to 356 - 340 - 1
    assert.ok(zeroRoutine(defaultSettings(), machine).lines.includes('%Z_PROBE_DISTANCE=-15'));
});
