import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    SESSION_STORAGE_KEY,
    STORAGE_KEY,
    defaultSettings,
    emptySession,
    loadSession,
    loadSettings,
    saveSession,
    saveSettings,
    selectedCommand,
    zeroRoutine,
} from '../web/lib/model.js';

const memoryStorage = () => {
    const items = new Map();
    return { getItem: (k) => (items.has(k) ? items.get(k) : null), setItem: (k, v) => items.set(k, String(v)) };
};

test('settings survive a reload and new settings take their defaults', () => {
    const storage = memoryStorage();
    const changed = { ...defaultSettings(), mode: 'zero', command: 'Y Touch', probe: { ...defaultSettings().probe, effectiveTipDiameter: 1.5 } };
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
        // the nominal tip diameter of the stop-based routines is not the effective one
        probe: { probeFeedrate: 40, zProbeDistance: 25, tipDiameter3D: 2 },
        tools: [],
        safeZ: -20,
        zMaxTravel: 120,
        toolChange: tc,
    }));
    const loaded = loadSettings(storage);
    assert.deepEqual(loaded, { ...defaultSettings(), probe: { ...defaultSettings().probe, probeFeedrate: 40 }, zMaxTravel: 120, toolChange: tc });
    assert.equal(loaded.probe.effectiveTipDiameter, 2.903);
    assert.equal(selectedCommand(loaded).id, 'XY Touch');
});

test('a stored setting of the wrong type takes its default instead of breaking the page', () => {
    const storage = memoryStorage();
    storage.setItem(STORAGE_KEY, JSON.stringify({
        mode: 'zero',
        probe: { xyRetract3D: '10', probeFeedrate: null, effectiveTipDiameter: 3.001, connectivityTest: 'yes', direction: 7 },
        zMaxTravel: 'big',
        toolChange: { ...defaultSettings().toolChange, setterX: '-531', swapZ: -60 },
    }));
    const loaded = loadSettings(storage);
    const defaults = defaultSettings();
    assert.deepEqual(loaded, {
        ...defaults,
        mode: 'zero',
        probe: { ...defaults.probe, effectiveTipDiameter: 3.001 },
        toolChange: { ...defaults.toolChange, swapZ: -60 },
    });
    assert.ok(zeroRoutine(loaded).lines);
});

test('the Probe button sends the selected routine from the selected corner', () => {
    const lines = (command, direction = 0) => zeroRoutine({ ...defaultSettings(), command, probe: { ...defaultSettings().probe, direction } }).lines;
    assert.ok(lines('XY Touch').includes('G10 L2 P0 X[#5061 + 1.4515]'));
    assert.ok(lines('XY Touch').includes('G10 L2 P0 Y[#5062 + 1.4515]'));
    assert.equal(lines('X Touch').some((line) => line.includes('Y')), false);
    assert.equal(lines('Y Touch', 2).some((line) => line.includes('X')), false);
    assert.ok(lines('Y Touch', 2).includes('G10 L2 P0 Y[#5062 - 1.4515]'));
    // a command loadSettings did not check is XY
    assert.deepEqual(zeroRoutine({ ...defaultSettings(), command: 'Z Touch' }).lines, lines('XY Touch'));
    assert.match(zeroRoutine({ ...defaultSettings(), probe: { ...defaultSettings().probe, retractionDistance: 0 } }).reason, /^Zero setting Retraction:/);
});

test('session state persists per port and drops corrupt or cross-port entries', () => {
    const storage = memoryStorage();
    const session = {
        setterCheck: 'passed',
        setterToken: 482917,
        restoreUnits: 'aborted',
        m6: { state: 'measured', pause: { line: 120, msg: 'M6 T2', name: 'part.nc', total: 900 } },
        tcResult: { wcs: 'G55', before: -180.5, after: -165.2 },
    };
    saveSession(storage, 'COM7', session);
    assert.deepEqual(loadSession(storage, 'COM7'), session);
    // another port starts clean
    assert.deepEqual(loadSession(storage, 'COM8'), emptySession());
    // no port never overwrites the stored port's session
    saveSession(storage, null, emptySession());
    assert.deepEqual(loadSession(storage, 'COM7'), session);
    // passed without a valid controller marker token falls back to unverified
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ port: 'COM7', setterCheck: 'passed', setterToken: null }));
    assert.equal(loadSession(storage, 'COM7').setterCheck, 'unverified');
    // invalid fields fall back to safe defaults; unnumbered M6 pauses and coerced strings/booleans are rejected
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
        port: 'COM7',
        setterCheck: 'bogus',
        setterToken: '482917',
        restoreUnits: 'G21',
        m6: { state: 'measured', pause: { line: null, msg: 'M6' } },
        tcResult: { wcs: 'G54', before: '', after: true },
    }));
    assert.deepEqual(loadSession(storage, 'COM7'), emptySession());
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
        port: 'COM7',
        tcResult: { wcs: 'G54', before: false, after: [] },
    }));
    assert.equal(loadSession(storage, 'COM7').tcResult, null);
    storage.setItem(SESSION_STORAGE_KEY, '{not json');
    assert.deepEqual(loadSession(storage, 'COM7'), emptySession());
});
