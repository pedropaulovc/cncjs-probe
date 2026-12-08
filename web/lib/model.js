// The widget's settings and what it sends, kept apart from the page so it can be
// tested without a browser. Lengths and feeds are stored in mm and mm/min, as
// gSender stores them; the page shows the Zero settings in the machine's units.
import { IMPERIAL_UNITS, METRIC_UNITS } from './constants.js';
import { DEFAULT_PROBE_SETTINGS, PROBE_COMMANDS, gcodeSafe, generateProbeCommands } from './probe-options.js';
import { DEFAULT_TOOL_CHANGE } from './setter-reference.js';
import { convertToImperial, in2mm } from './units.js';

export const STORAGE_KEY = 'cncjs-probe:settings';

const MODES = ['toolChange', 'zero'];

export const defaultSettings = () => ({
    mode: 'toolChange', // 'toolChange' | 'zero'
    probe: { ...DEFAULT_PROBE_SETTINGS },
    command: 'XY Touch',
    // Stands in for $132 when the controller does not report it (FluidNC 3.x's $$ does not).
    zMaxTravel: null,
    // Tool change mode's setter-reference workflow, machine mm and mm/min.
    toolChange: { ...DEFAULT_TOOL_CHANGE },
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Stored values over the defaults, key by key: a setting added later gets its
// default, and a stored one the widget no longer has is dropped.
const mergeOver = (base, saved) => {
    if (!isObject(saved)) return base;
    const out = { ...base };
    for (const key of Object.keys(base)) {
        if (!(key in saved)) continue;
        out[key] = isObject(base[key]) ? mergeOver(base[key], saved[key]) : saved[key];
    }
    return out;
};

export const loadSettings = (storage) => {
    const base = defaultSettings();
    let saved = null;
    try {
        saved = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null');
    } catch {
        return base;
    }
    const merged = mergeOver(base, saved);
    // a mode or routine the widget no longer offers
    if (!MODES.includes(merged.mode)) merged.mode = base.mode;
    if (!PROBE_COMMANDS.some((c) => c.id === merged.command)) merged.command = base.command;
    return merged;
};

export const saveSettings = (storage, settings) => {
    try {
        storage?.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
        // storage full or blocked: settings last for this page only
    }
};

const MODAL_UNITS = { G20: IMPERIAL_UNITS, G21: METRIC_UNITS };

// The units routines run in: the machine's G20/G21, mm until it reports them.
export const unitsOf = (machine) => MODAL_UNITS[machine.modalUnits] ?? METRIC_UNITS;

// mm -> what the page shows in `units`, and back. Inch values keep gSender's 3 decimals.
export const toDisplay = (mm, units) => (units === METRIC_UNITS ? mm : convertToImperial(mm));
export const fromDisplay = (value, units) => (units === METRIC_UNITS ? value : in2mm(value));

// a settings object loadSettings did not check falls back to XY
export const selectedCommand = (settings) => PROBE_COMMANDS.find((c) => c.id === settings.command) ?? PROBE_COMMANDS[0];

// The lines the Probe button sends, as gSender's runProbeCommands sends them
// through 'gcode:safe' with G21. Returns { lines } or { reason }.
export const zeroRoutine = (settings, machine) => {
    const reported = machine.settings?.settings ?? {};
    const code = generateProbeCommands({
        probeCommand: selectedCommand(settings),
        units: unitsOf(machine),
        probe: settings.probe,
        direction: Number(settings.probe.direction),
        $22: reported.$22 ?? '0',
        firmware: machine.type,
        distance: machine.distance,
    });
    const safe = gcodeSafe(code, 'G21', machine.modalUnits);
    if (!safe) return { reason: 'Waiting for the machine to report its units (G20/G21).' };
    return { lines: safe.filter((line) => typeof line === 'string') };
};
