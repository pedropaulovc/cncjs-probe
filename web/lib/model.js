// The widget's settings and what it sends, kept apart from the page so it can be
// tested without a browser. Lengths and feeds are stored in mm and mm/min, the
// units the blocks run in.
import { DEFAULT_TOOL_CHANGE } from './setter-reference.js';
import { ZERO_COMMANDS, ZERO_DEFAULTS, zeroBlock } from './zero.js';

export const STORAGE_KEY = 'cncjs-probe:settings';

const MODES = ['toolChange', 'zero'];

export const defaultSettings = () => ({
    mode: 'toolChange', // 'toolChange' | 'zero'
    probe: { ...ZERO_DEFAULTS },
    command: 'XY Touch',
    // Stands in for $132 when the controller does not report it (FluidNC 3.x's $$ does not).
    zMaxTravel: null,
    // Tool change mode's setter-reference workflow, machine mm and mm/min.
    toolChange: { ...DEFAULT_TOOL_CHANGE },
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// A stored value of the default's kind: a finite number for a number (null too
// for zMaxTravel's null), the same type otherwise.
const sameKind = (base, value) => {
    if (typeof base === 'number') return Number.isFinite(value);
    if (base === null) return value === null || Number.isFinite(value);
    return typeof value === typeof base;
};

// Stored values over the defaults, key by key: a setting added later gets its
// default, a stored one the widget no longer has is dropped, and one of the
// wrong kind (a string or null for a number) takes its default.
const mergeOver = (base, saved) => {
    if (!isObject(saved)) return base;
    const out = { ...base };
    for (const key of Object.keys(base)) {
        if (!(key in saved)) continue;
        if (isObject(base[key])) out[key] = mergeOver(base[key], saved[key]);
        else if (sameKind(base[key], saved[key])) out[key] = saved[key];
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
    if (!ZERO_COMMANDS.some((c) => c.id === merged.command)) merged.command = base.command;
    if (![0, 1, 2, 3].includes(merged.probe.direction)) merged.probe.direction = base.probe.direction;
    return merged;
};

export const saveSettings = (storage, settings) => {
    try {
        storage?.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
        // storage full or blocked: settings last for this page only
    }
};

// a settings object loadSettings did not check falls back to XY
export const selectedCommand = (settings) => ZERO_COMMANDS.find((c) => c.id === settings.command) ?? ZERO_COMMANDS[0];

// The lines the Probe button sends. -> { lines } or { reason }.
export const zeroRoutine = (settings) => zeroBlock(settings.probe, selectedCommand(settings));
