// The widget's settings and what it sends, kept apart from the page so it can be
// tested without a browser. Lengths and feeds are stored in mm and mm/min, the
// units the blocks run in.
import {
    DEFAULT_TOOL_CHANGE,
    M6_MEASURED,
    M6_NONE,
    M6_PARKED,
    M6_PAUSED,
    M6_RESUMED,
    WCS_NAMES,
    initialM6,
} from './setter-reference.js';
import { ZERO_COMMANDS, ZERO_DEFAULTS, zeroBlock } from './zero.js';

export const STORAGE_KEY = 'cncjs-probe:settings';
export const SESSION_STORAGE_KEY = 'cncjs-probe:session';

const MODES = ['toolChange', 'zero'];
const SETTER_STATES = ['unverified', 'passed', 'failed'];
const RESTORE_UNITS = ['none', 'aborted'];
const M6_STATES = [M6_NONE, M6_PAUSED, M6_PARKED, M6_MEASURED, M6_RESUMED];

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
export const zeroRoutine = (settings, options) => zeroBlock(settings.probe, selectedCommand(settings), options);

export const emptySession = () => ({
    setterCheck: 'unverified',
    setterToken: null,
    restoreUnits: 'none',
    m6: initialM6(),
    tcResult: null,
});

const validM6 = (saved) => {
    if (!isObject(saved) || !M6_STATES.includes(saved.state)) return initialM6();
    if (saved.state === M6_NONE) return initialM6();
    // only restore an M6 pause that carries a line count CNCjs can match on reconnect
    if (!isObject(saved.pause) || !Number.isFinite(saved.pause.line)) return initialM6();
    const name = typeof saved.pause.name === 'string' ? saved.pause.name : null;
    const total = Number.isFinite(saved.pause.total) ? saved.pause.total : null;
    return { state: saved.state, pause: { line: saved.pause.line, msg: String(saved.pause.msg ?? ''), name, total } };
};

const validTcResult = (saved) => {
    if (!isObject(saved) || !WCS_NAMES.includes(saved.wcs)) return null;
    if (saved.before !== null && !Number.isFinite(saved.before)) return null;
    if (saved.after !== null && !Number.isFinite(saved.after)) return null;
    return { wcs: saved.wcs, before: saved.before, after: saved.after };
};

const validSetterToken = (value) => Number.isInteger(value) && value >= 100000 && value <= 999999;

// Restores persisted per-port session state (setter verification + controller token,
// pending G20 restore, M6 progress, last measurement) across reloads and reconnects.
export const loadSession = (storage, port) => {
    if (!port) return emptySession();
    let saved = null;
    try {
        saved = JSON.parse(storage?.getItem(SESSION_STORAGE_KEY) ?? 'null');
    } catch {
        return emptySession();
    }
    if (!isObject(saved) || saved.port !== port) return emptySession();
    let setterCheck = SETTER_STATES.includes(saved.setterCheck) ? saved.setterCheck : 'unverified';
    const setterToken = validSetterToken(saved.setterToken) ? saved.setterToken : null;
    // a stored 'passed' check needs its controller marker token to verify against FluidNC
    if (setterCheck === 'passed' && setterToken === null) setterCheck = 'unverified';
    return {
        setterCheck,
        setterToken: setterCheck === 'passed' ? setterToken : null,
        restoreUnits: RESTORE_UNITS.includes(saved.restoreUnits) ? saved.restoreUnits : 'none',
        m6: validM6(saved.m6),
        tcResult: validTcResult(saved.tcResult),
    };
};

export const saveSession = (storage, port, session) => {
    if (!port) return;
    try {
        storage?.setItem(SESSION_STORAGE_KEY, JSON.stringify({
            port,
            setterCheck: session.setterCheck,
            setterToken: session.setterToken ?? null,
            restoreUnits: session.restoreUnits && session.restoreUnits !== 'none' ? 'aborted' : 'none',
            m6: session.m6,
            tcResult: session.tcResult,
        }));
    } catch {
        // storage full or blocked: session lasts for this page only
    }
};
