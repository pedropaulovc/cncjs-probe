// cncjs-probe: the page. The setter-reference Tool change workflow and the 3D
// probe's XY, X and Y zeroing, after gSender's Probe widget (features/Probe/*.tsx),
// in a CNCjs Custom Widget iframe.
// Copyright (C) 2025 Sienci Labs Inc. (gSender) and Pedro Paulo Vezza Campos.
// GNU General Public License v3.0; see LICENSE.
import { canClick } from './lib/probe-options.js';
import {
    loadSession,
    loadSettings,
    saveSession,
    saveSettings,
    selectedCommand,
    zeroRoutine,
} from './lib/model.js';
import { ZERO_LABELS, zeroProblems } from './lib/zero.js';
import { TOUCH_BOTH, TOUCH_LABELS, TOUCH_NONE, TOUCH_PROBE, TOUCH_TOOLSETTER, connectivityAfter, touchFromPinState, touchFromStatusLine } from './lib/touch.js';
import { IGNORE_M6, embeddingOf, joinPort, pinToolPolicy, toolPolicyLabel } from './lib/cncjs.js';
import {
    BLOCK_CONFIRMING,
    BLOCK_DONE,
    BLOCK_SENT,
    BLOCK_WRITTEN,
    BLOCK_MARKER,
    DEFAULT_Z_TRAVEL,
    INTERLOCK_RISE,
    M6_MEASURED,
    M6_PARKED,
    M6_PAUSED,
    REFERENCE_UNKNOWN,
    TOOL_CHANGE_LABELS,
    VERIFY_SETTER_AND_READ,
    WCS_NAMES,
    blockAfter,
    canResume,
    emptyReference,
    initialM6,
    isManualG20,
    m6Active,
    m6After,
    m6PauseOf,
    parseDebugValue,
    referenceAfter,
    referenceState,
    referenceWcs,
    sentBlock,
    setterMarkerAssign,
    setterSearchLine,
    statusReportState,
    tapGateLine,
    tapGateSeconds,
    toolChangeBlocks,
    toolChangeProblems,
} from './lib/setter-reference.js';
import { MARK_IDS, RAIL_BOTTOM, offsetMap } from './lib/offset-map.js';

const $ = (id) => document.getElementById(id);

const token = new URLSearchParams(location.search).get('token');
const embedding = embeddingOf(window, token);
document.documentElement.dataset.embedding = embedding;

// Reading localStorage throws when the browser blocks site storage; settings then last for the page.
const storage = (() => {
    try {
        return window.localStorage;
    } catch {
        return null;
    }
})();
let settings = loadSettings(storage);

// What CNCjs reports. link: standalone | foreign | no-port | connecting | joined | not-open | error
const NO_MACHINE = {
    link: embedding === 'cncjs' ? 'no-port' : embedding,
    linkMessage: '',
    port: null,
    portState: 'closed', // 'open' | 'closed'
    type: null,
    activeState: null,
    workflowState: null,
    feeder: 'idle', // 'idle' | 'busy'
    feederQueue: 0, // lines still queued at the last feeder:status
    sender: null, // CNCjs's sender:status: a program's progress and hold reason
    modalWcs: undefined,
    modalUnits: undefined,
    // null until CNCjs reports the controller's settings ($13 says what units $# is in)
    settings: null,
    touch: TOUCH_NONE,
};
let machine = { ...NO_MACHINE };
let link = null;

// run: 'closed' | 'open'; connectivity: 'waiting' | 'confirmed'
// Tool change: tcAction is the block being followed ('none' or a TC_ACTIONS id),
// tcBlock how far it got (setter-reference.js blockAfter), tcGateLine its tap
// gate's index, tcSearchLine its setter search's, tcGateWindow when a touch is the
// tap (followTapGateWindow), tcGate 'none' | 'held' (an input already touched when
// sent) | 'waiting' | 'touched' | 'wrong' (the gate saw the input it waits for,
// or the other one), tcWait the tap gate's wait as sent; tcDone the last block
// that finished; tcSent what the reference said when it was sent; tcResult the
// last measurement; reference the controller's last $#; m6 a program held at M6;
// autoRead 'due' | 'done' (readOffsetsIfDue); setterCheck 'unverified' | 'passed' | 'failed',
// the setter lock (SETTER_FIRST), persisted per port with a volatile FluidNC marker token
// (#<_cncjs_setter_ok>) verified on reload/reconnect and cleared on controller
// reset, homing, or a failed test / aborted setter search. restoreUnits 'none' |
// 'in-flight' | 'aborted' | 'confirming-g20' tracks a G20 machine switched to G21. restingReports: for each input,
// the status reports in a row that showed it touched at rest (followRestingTouch).
// toolPolicy: CNCjs's Tool Change Policy as last read back (checkToolPolicy),
// state 'unread' | 'read' | 'unreadable'; policyMessage: what the last check said.
const NO_REST = { probe: 0, toolsetter: 0 };
const ui = {
    run: 'closed',
    connectivity: 'waiting',
    message: null,
    tcAction: 'none',
    tcBlock: null,
    tcGateLine: -1,
    tcSearchLine: -1,
    tcGateWindow: 'none',
    tcGate: 'none',
    tcWait: null,
    tcDone: 'none',
    tcSent: { reads: 0, wcs: 'G54', workZ: null },
    tcSetterReply: null,
    tcResult: null,
    reference: emptyReference(),
    m6: initialM6(),
    autoRead: 'due',
    setterCheck: 'unverified',
    // 'none' | 'stored' (persisted across reload/reconnect, awaiting controller marker readback) | 'live' (verified on this connection)
    setterSource: 'none',
    setterToken: null,
    restoreUnits: 'none',
    restingReports: NO_REST,
    toolPolicy: { state: 'unread', value: null },
    policyMessage: null,
};

const DIRECTION_LABELS = ['Bottom Left', 'Top Left', 'Top Right', 'Bottom Right'];

const reported = () => machine.settings?.settings ?? {};
// Machine Z runs from -zTravel (bottom) up to 0, for Tool change's Z checks.
const zTravel = () => {
    const travel = Number(reported().$132);
    if (reported().$132 !== undefined && Number.isFinite(travel) && travel > 0) return travel;
    // stored settings are not checked on load
    return Number.isFinite(settings.zMaxTravel) && settings.zMaxTravel > 0 ? settings.zMaxTravel : DEFAULT_Z_TRAVEL;
};
// $# offsets are in report units: inches when $13=1
const mmPerReportUnit = () => (reported().$13 === '1' ? 25.4 : 1);
const portReady = () => machine.link === 'joined' && machine.portState === 'open';
// Nothing starts while CNCjs feeds a routine or a Tool change block is followed:
// a block is sent before CNCjs says its feeder is busy, if it ever does.
const clickable = () => canClick({
    connected: portReady(),
    workflowState: machine.workflowState,
    type: machine.type,
    activeState: machine.activeState,
}) && machine.feeder !== 'busy' && ui.tcAction === 'none';

const update = (next) => {
    settings = next;
    saveSettings(storage, settings);
    render();
};

const say = (text, kind = 'info') => {
    ui.message = text ? { text, kind } : null;
};

// ---------- settings fields (gSender's Config > Probe, SettingsMenu.ts) ----------
const probeSetting = (key) => ({
    label: ZERO_LABELS[key],
    get: (s) => s.probe[key],
    set: (s, v) => ({ ...s, probe: { ...s.probe, [key]: v } }),
    // checked as sent: rounded to the decimals the routine writes
    problem: () => zeroMemo().problems[key],
});
// kind: FIXED_UNITS; every setting is in mm or mm/min, as the blocks run in G21.
// mode: the mode whose Settings show it.
const FIELDS = [
    { id: 'effectiveTipDiameter', kind: 'mm', mode: 'zero', ...probeSetting('effectiveTipDiameter'), title: 'The diameter the ball acts as when the probe triggers, a little under its real size because the stylus bends first. To calibrate, probe both outer faces of a part of known width W with X and read the slow touch\'s trigger X (PRB) for each: the effective diameter is the span between the two triggers minus W. (Default 2.903)' },
    { id: 'xyRetract3D', kind: 'mm', mode: 'zero', ...probeSetting('xyRetract3D'), title: 'How much extra to move off the surface when probing. (Default 10)' },
    { id: 'probeFastFeedrate', kind: 'mmFeed', mode: 'zero', ...probeSetting('probeFastFeedrate'), title: 'Probe speed before the first touch-off. (Default 150)' },
    { id: 'probeFeedrate', kind: 'mmFeed', mode: 'zero', ...probeSetting('probeFeedrate'), title: 'Speed for the more accurate second touch-off, the one the zero comes from. Calibrate the effective tip diameter at this feed. (Default 30)' },
    { id: 'retractionDistance', kind: 'mm', mode: 'zero', ...probeSetting('retractionDistance'), title: 'How far the probe moves away after a successful touch. (Default 2)' },
    { id: 'zMaxTravel', label: 'Z max travel ($132)', kind: 'mm', mode: 'toolChange', optional: true, get: (s) => s.zMaxTravel, set: (s, v) => ({ ...s, zMaxTravel: v }), hidden: () => reported().$132 !== undefined, title: 'Your controller does not report $132 (FluidNC 3.x does not). Z travel from home to the bottom, for checking the travel and swap Z.' },
    ...[
        ['setterX', 'machine', 'Machine X of the setter button. (Default -531.006)'],
        ['setterY', 'machine', 'Machine Y of the setter button. (Default -150.781)'],
        ['travelZ', 'machine', 'Machine Z for every XY move, near the top so long tools clear the work. (Default -5)'],
        ['swapZ', 'machine', 'Machine Z over the setter where you swap tools and the setter search starts. At or below the travel Z; a tool fits if its tip is still above the setter here. (Default -85)'],
        ['setterSearch', 'mm', 'How far below the swap Z the setter search goes before it stops with ALARM 5. (Default 265)'],
        ['setterFeed', 'mmFeed', 'Feed of the setter search. (Default 800)'],
        ['stockSearch', 'mm', 'How far Z zero + setter reference searches down for the stock. (Default 20)'],
        ['stockFeed', 'mmFeed', 'Feed of the stock search. (Default 150)'],
        ['slowFeed', 'mmFeed', 'Feed of the slow touch after the back-off, on the stock and on the setter. Its trigger height is the one stored. (Default 30)'],
        ['backOff', 'mm', 'How far Z backs off before the slow touch, which searches 5 mm. (Default 2)'],
        ['tapGate', 'mm', 'How far Z creeps up waiting for the stylus tap (Z zero) or the plunger press (press test) before it stops with ALARM 5. (Default 5)'],
        ['tapGateFeed', 'mmFeed', 'Feed of the tap gate creep: 5 mm at F10 is about 30 s to tap. (Default 10)'],
    ].map(([key, kind, title]) => ({
        id: `tc-${key}`,
        label: TOOL_CHANGE_LABELS[key],
        kind,
        mode: 'toolChange',
        range: kind === 'machine' ? 'any' : 'positive',
        get: (s) => s.toolChange[key],
        set: (s, v) => ({ ...s, toolChange: { ...s.toolChange, [key]: v } }),
        // the rules that need more than this field: swap Z below travel Z, Z inside travel
        problem: () => toolChangeMemo().problems[key],
        title,
    })),
];
const fieldShown = (field) => field.mode === settings.mode && !field.hidden?.();

// 'machine' is a machine coordinate
const FIXED_UNITS = { mm: 'mm', machine: 'mm, machine', mmFeed: 'mm/min' };
const shownValue = (field) => {
    const value = field.get(settings);
    return value === null || value === undefined ? '' : String(value);
};
const parsedValue = (field, text) => {
    const trimmed = text.trim();
    if (trimmed === '' && field.optional) return { value: null };
    const n = Number(trimmed);
    if (trimmed === '' || !Number.isFinite(n)) return { error: 'Enter a number.' };
    // range: 'positive' (default) | 'any'
    const range = field.range ?? 'positive';
    if (n < 0 && range !== 'any') return { error: 'Must not be negative.' };
    if (n === 0 && range === 'positive') return { error: 'Must be more than 0.' };
    return { value: n };
};

let fieldsKey = '';
function renderFields() {
    const visible = FIELDS.filter(fieldShown);
    const key = visible.map((f) => f.id).join(',');
    const box = $('fields');
    if (key !== fieldsKey) {
        fieldsKey = key;
        box.replaceChildren();
        for (const field of visible) {
            const label = document.createElement('label');
            label.htmlFor = `f-${field.id}`;
            label.title = field.title;
            label.append(`${field.label} `);
            const unit = document.createElement('span');
            unit.className = 'unit';
            unit.textContent = `(${FIXED_UNITS[field.kind]})`;
            label.append(unit);
            const input = document.createElement('input');
            input.id = `f-${field.id}`;
            input.className = 'form-control';
            input.inputMode = 'decimal';
            input.dataset.field = field.id;
            input.title = field.title;
            box.append(label, input);
        }
    }
    for (const field of visible) {
        const input = $(`f-${field.id}`);
        if (document.activeElement === input) continue;
        input.value = shownValue(field);
        markField(input, field, field.problem?.());
    }
}

// A stored value can still be wrong next to another one (Swap Z above Travel Z).
const markField = (input, field, problem) => {
    if (problem) setAttr(input, 'aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    setProp(input, 'title', problem ?? field.title);
};

$('fields').addEventListener('input', (e) => {
    const field = FIELDS.find((f) => f.id === e.target.dataset.field);
    if (!field) return;
    const parsed = parsedValue(field, e.target.value);
    if (parsed.error) {
        e.target.setAttribute('aria-invalid', 'true');
        e.target.title = parsed.error;
        return;
    }
    update(field.set(settings, parsed.value));
    markField(e.target, field, field.problem?.());
});
$('fields').addEventListener('focusout', () => render());

// gSender's ProbeImage.tsx for the 3D probe
const IMAGES = { 'XY Touch': '3D-XY.gif', 'X Touch': '3D-X.gif', 'Y Touch': '3D-Y.gif' };

// ---------- rendering ----------
const statusText = () => {
    if (machine.link === 'standalone') return 'Preview only: add this page to CNCjs as a Custom Widget to probe.';
    if (machine.link === 'foreign') return 'Probing needs the widget served by CNCjs itself (same address and port).';
    if (machine.link === 'no-port') return 'Open a port in CNCjs to probe.';
    if (machine.link === 'connecting') return `Connecting to CNCjs for ${machine.port}…`;
    if (machine.link !== 'joined') return machine.linkMessage;
    if (machine.portState !== 'open') return `${machine.port} is closed.`;
    const parts = [
        machine.port,
        machine.type ?? 'unknown controller',
        machine.activeState ?? 'no status yet',
        ...(machine.modalWcs ? [machine.modalWcs] : []),
        machine.modalUnits ?? 'units unknown',
    ];
    if (machine.feeder === 'busy') parts.push('probing');
    return parts.join(' · ');
};

// DOM writes only on change: CNCjs's Custom Widget re-measures the iframe on any
// mutation in it (a MutationObserver on the body sets its height to 0, then to the
// body's scrollHeight), status reports re-render several times a second, and
// rewriting the preview's text would clear a selection in it.
const setProp = (el, key, value) => {
    if (el[key] !== value) el[key] = value;
};
const setText = (el, text) => setProp(el, 'textContent', text);
const setAttr = (el, name, value) => {
    if (el.getAttribute(name) !== value) el.setAttribute(name, value);
};
const setData = (el, key, value) => {
    if (el.dataset[key] !== value) el.dataset[key] = value;
};
const setPressed = (button, on) => {
    if (button.classList.contains('active') !== on) button.classList.toggle('active', on);
    setAttr(button, 'aria-pressed', String(on));
};

function renderRunPanel(command) {
    const direction = Number(settings.probe.direction);
    setProp($('run'), 'hidden', ui.run !== 'open');
    setText($('run-title'), `Probe - ${command.id}`);
    setProp($('direction-warning'), 'hidden', direction === 0);
    setText($('direction-warning'), `Warning - Probing ${DIRECTION_LABELS[direction] ?? 'Unknown'} corner. Verify this is correct before starting.`);
    setProp($('probe-start'), 'disabled', ui.connectivity !== 'confirmed' || !clickable() || unsupportedWcs());
    setProp($('circuit-wait'), 'hidden', ui.connectivity === 'confirmed');
}

// An input that reads touched at rest stops every probe move before it starts
// (G38.2 refuses with ALARM 4): FluidNC ORs the probe and the toolsetter.
const REFUSES = 'Every probe move will refuse to start (ALARM 4).';
const REST_HINTS = {
    [TOUCH_TOOLSETTER]: `Toolsetter reads touched at rest: setter unplugged or its wire broken. ${REFUSES}`,
    [TOUCH_PROBE]: `3D probe reads touched at rest: stylus deflected or resting on something. ${REFUSES}`,
    [TOUCH_BOTH]: `Toolsetter and 3D probe read touched at rest: setter unplugged or its wire broken, and the stylus deflected or resting on something. ${REFUSES}`,
};

// At rest: Idle, and nothing fed, run or followed.
const resting = () => portReady() && machine.activeState === 'Idle' && machine.feeder !== 'busy'
    && machine.workflowState !== 'running' && ui.tcAction === 'none';

// Counts, for each input, the status reports in a row that show it touched at rest.
function followRestingTouch() {
    const touch = resting() ? machine.touch : TOUCH_NONE;
    ui.restingReports = {
        probe: [TOUCH_PROBE, TOUCH_BOTH].includes(touch) ? ui.restingReports.probe + 1 : 0,
        toolsetter: [TOUCH_TOOLSETTER, TOUCH_BOTH].includes(touch) ? ui.restingReports.toolsetter + 1 : 0,
    };
}

// Shown once more than one report agrees, and not for a needle pushed on purpose
// for the connection test.
const restHint = () => {
    if (!resting()) return null;
    const setter = ui.restingReports.toolsetter >= 2;
    const probe = ui.restingReports.probe >= 2 && ui.run !== 'open';
    if (setter && probe) return REST_HINTS[TOUCH_BOTH];
    if (setter) return REST_HINTS[TOUCH_TOOLSETTER];
    return probe ? REST_HINTS[TOUCH_PROBE] : null;
};

// ---------- Tool change mode (setter reference) ----------
// gate: the input a tap gate waits for. duringM6: offered while a program is held
// at an M6; setting Z0 or a new reference mid-program is not. setter: the block
// searches for the setter, so it waits for a passed press test (the setter lock).
// read: the $# the widget sends by itself to fill in the Reference panel.
const TC_ACTIONS = {
    pressTest: { label: 'Setter press test', gate: TOUCH_TOOLSETTER, duringM6: true },
    zeroReference: { label: 'Z zero + setter reference', gate: TOUCH_PROBE, duringM6: false, setter: true },
    reference: { label: 'Setter reference', duringM6: false, setter: true },
    go: { label: 'Go to tool change', duringM6: true },
    measure: { label: 'Measure tool', duringM6: true, setter: true },
    check: { label: 'Setter check', duringM6: true, setter: true },
    status: { label: 'Status', duringM6: true },
    read: { label: 'Reading the offsets ($#)', duringM6: true },
    zero: { label: 'Zero probe', duringM6: false },
};

// The setter lock: a setter that never triggers would let a setter search drive
// the tool into it at the search feed, so the blocks that search for it stay off
// until a Setter press test passed (and is confirmed on reconnect).
const SETTER_FIRST = 'Run the Setter press test first';
const SETTER_VERIFYING = 'Verifying setter state with the controller…';
const SETTER_TEXT = { unverified: 'not verified', verifying: 'verifying…', passed: 'passed', failed: 'failed' };
const OFFSET_TC_ACTIONS = ['zeroReference', 'reference', 'measure'];
const unsupportedWcs = () => Boolean(machine.modalWcs) && !WCS_NAMES.includes(machine.modalWcs);
const unsupportedWcsNote = () => `Active WCS is ${machine.modalWcs}; switch to G54–G59 (G59.3 stores the setter reference).`;
const setterDisplayState = () => (ui.setterCheck === 'passed' && ui.setterSource === 'stored' ? 'verifying' : ui.setterCheck);
const m6Confirmed = () => m6Active(ui.m6) && machine.sender !== null;
const unitsPendingRestore = () => ['aborted', 'confirming-g20'].includes(ui.restoreUnits);
const restoreOption = () => (unitsPendingRestore() ? 'G20' : 'none');

function clearSetter(state = 'unverified') {
    ui.setterCheck = state;
    ui.setterSource = 'none';
    ui.setterToken = null;
}
// the buttons' own help, put back once the lock lifts
for (const b of document.querySelectorAll('[data-tc]')) b.dataset.help = b.title;
// $# alone is safe through the feeder ($G is not: CNCjs hides its ok)
const READ_OFFSETS = ['$#'];

const SWAP_PROMPT = 'Swap the tool, then Measure.';
// What the operator does while a block runs, by action and tcGate ('waiting' uses
// `sent`). wait: the tap gate's longest wait in seconds, as sent.
const TC_PROMPTS = {
    pressTest: {
        sent: (wait) => `Press the setter plunger now. Z creeps up for about ${wait} s; no press = ALARM 5.`,
        touched: () => 'Setter triggered.',
        wrong: () => 'That was the 3D probe, not the setter.',
    },
    zeroReference: {
        sent: (wait) => `Tap the stylus now. Z creeps up for about ${wait} s; no tap = ALARM 5.`,
        touched: () => 'Tap seen: probing the stock, then the setter.',
    },
    reference: { sent: () => 'Measuring the setter reference.' },
    go: { sent: () => 'Moving to the tool change position.' },
    measure: { sent: () => 'Measuring the tool on the setter.' },
    check: { sent: () => 'Touching the setter three times.' },
};

const tcPrompt = () => {
    if (ui.tcAction !== 'none') {
        const prompts = TC_PROMPTS[ui.tcAction] ?? {};
        const prompt = ['touched', 'wrong'].includes(ui.tcGate) ? prompts[ui.tcGate] : prompts.sent;
        return prompt?.(ui.tcWait) ?? null;
    }
    if (ui.tcDone === 'go' || ui.m6.state === M6_PARKED) return SWAP_PROMPT;
    return null;
};

// Status reports re-render several times a second: compute the blocks, their
// checks and the preview once per settings change. Settings are replaced, never
// changed in place.
let tcMemo = { toolChange: null, zTravel: null, restoreUnits: null, problems: {}, routine: null, preview: '' };
const toolChangeMemo = () => {
    const z = zTravel();
    const restoreUnits = restoreOption();
    if (tcMemo.toolChange !== settings.toolChange || tcMemo.zTravel !== z || tcMemo.restoreUnits !== restoreUnits) {
        const routine = toolChangeBlocks(settings.toolChange, z, { restoreUnits });
        tcMemo = {
            toolChange: settings.toolChange,
            zTravel: z,
            restoreUnits,
            problems: toolChangeProblems(settings.toolChange, z),
            routine,
            // the buttons' blocks; the widget's own $# read is not one
            preview: routine.reason ? '' : Object.entries(TC_ACTIONS)
                .filter(([id]) => routine.blocks[id])
                .flatMap(([id, action], i) => [...(i ? [''] : []), `; ${action.label}`, ...routine.blocks[id]])
                .join('\n'),
        };
    }
    return tcMemo;
};
const toolChangeRoutine = () => toolChangeMemo().routine;

// The same for Zero, per probe settings and routine.
let zMemo = { probe: null, command: null, restoreUnits: null, problems: {}, routine: null, preview: '', image: '' };
const zeroMemo = () => {
    const restoreUnits = restoreOption();
    if (zMemo.probe !== settings.probe || zMemo.command !== settings.command || zMemo.restoreUnits !== restoreUnits) {
        const routine = zeroRoutine(settings, { restoreUnits });
        zMemo = {
            probe: settings.probe,
            command: settings.command,
            restoreUnits,
            problems: zeroProblems(settings.probe),
            routine,
            preview: routine.lines ? routine.lines.join('\n') : '',
            image: new URL(`./assets/${IMAGES[selectedCommand(settings).id]}`, import.meta.url).href,
        };
    }
    return zMemo;
};

const tcEnabled = (id, routine) => {
    if (routine.reason || !clickable()) return false;
    if (OFFSET_TC_ACTIONS.includes(id) && unsupportedWcs()) return false;
    if (TC_ACTIONS[id].setter && setterDisplayState() !== 'passed') return false;
    if (machine.workflowState !== 'paused') return true;
    return m6Confirmed() && TC_ACTIONS[id].duringM6;
};

// Active WCS from CNCjs's parserstate (including unsupported G59.1-G59.3), falling back to stored reference WCS or G54.
const displayWcs = () => machine.modalWcs ?? referenceWcs(ui.reference) ?? 'G54';

const REFERENCE_LABELS = {
    ok: 'OK',
    stale: 'Stale',
    'wrong-wcs': 'Wrong WCS',
    missing: 'Missing',
    unknown: 'Unknown',
};
const referenceLabel = (state) => REFERENCE_LABELS[state] ?? state;

const referenceText = (state, wcs, storedWcs) => {
    if (state === 'ok') return [REFERENCE_LABELS.ok, `G59.3 X matches ${wcs} Z: Measure tool can carry work Z0 over to the next tool.`];
    if (state === 'stale') return [REFERENCE_LABELS.stale, `Work Z0 changed after the reference (G59.3 X is not ${wcs} Z), so Measure tool would stop with ALARM 5. Run Setter reference with the tool that set Z0, or Z zero + setter reference.`];
    if (state === 'wrong-wcs' && !WCS_NAMES.includes(wcs)) return [REFERENCE_LABELS['wrong-wcs'], `${unsupportedWcsNote()} Measure tool would stop with ALARM 5.`];
    if (state === 'wrong-wcs') return [REFERENCE_LABELS['wrong-wcs'], `Reference was stored for ${storedWcs}, but the active WCS is ${wcs}, so Measure tool would stop with ALARM 5. Switch to ${storedWcs}, or run Setter reference or Z zero + setter reference in ${wcs}.`];
    if (state === 'missing') return [REFERENCE_LABELS.missing, 'No reference is stored (G59.3 Y is not 1-6). Run Z zero + setter reference, or set work Z0 and run Setter reference with that tool.'];
    return [REFERENCE_LABELS.unknown, 'Not read yet: run Status.'];
};
const mmText = (value) => (Number.isFinite(value) ? value.toFixed(3) : '—');

const signedMm = (mm) => `${mm > 0 ? '+' : ''}${mm.toFixed(3)}`;
const showSvg = (el, shown) => setAttr(el, 'display', shown ? 'inline' : 'none');

function renderOffsetMap(map, state) {
    setData($('tc-map'), 'state', state);
    for (const id of MARK_IDS) {
        const group = $(`tc-map-${id}`);
        const mark = map.marks.find((m) => m.id === id);
        showSvg(group, mark);
        if (!mark) continue;
        const [tick, leader, label] = group.children;
        const y = mark.y.toFixed(1);
        const labelY = mark.labelY.toFixed(1);
        setAttr(tick, 'd', `M5 ${y}H15`);
        setAttr(leader, 'd', `M15 ${y}L27 ${labelY}`);
        setAttr(label, 'y', (mark.labelY + 4).toFixed(1));
        setText(label, mark.label);
    }

    const { setterTop, stockTop, delta, drift } = map;
    const measured = map.trigger !== null;
    // an unread stock is an outline, level with the setter's
    const stockY = stockTop ?? setterTop;
    setAttr($('tc-map-setter'), 'y', String(setterTop));
    setAttr($('tc-map-setter'), 'height', String(RAIL_BOTTOM - setterTop));
    setData($('tc-map-stock'), 'level', stockTop === null ? 'unknown' : 'known');
    setAttr($('tc-map-stock'), 'y', String(stockY));
    setAttr($('tc-map-stock'), 'height', String(RAIL_BOTTOM - stockY));
    setAttr($('tc-map-z0'), 'y', String(stockY - 5));
    showSvg($('tc-map-z0'), stockTop !== null && !drift);

    showSvg($('tc-map-tool'), measured);
    showSvg($('tc-map-r'), measured);
    if (measured) {
        setAttr($('tc-map-shank'), 'd', `M174 44H182V${setterTop}H174Z`);
        setAttr($('tc-map-r-levels'), 'd', `M198 ${setterTop}H222M206 ${stockY}H236`);
        setAttr($('tc-map-r-arrow'), 'd', `M214 ${setterTop}V${stockY}`);
        showSvg($('tc-map-r-arrow'), setterTop !== stockY);
        setAttr($('tc-map-r-label'), 'y', String((setterTop + stockY) / 2 + 4));
        setText($('tc-map-r-label'), setterTop === stockY ? '' : 'R');
    }

    showSvg($('tc-map-delta'), delta);
    if (delta) {
        setAttr($('tc-map-delta-levels'), 'd', `M148 ${delta.y}H182M148 ${setterTop}H158`);
        setAttr($('tc-map-delta-arrow'), 'd', `M152 ${delta.y}V${setterTop}`);
        setAttr($('tc-map-delta-label'), 'y', String((delta.y + setterTop) / 2 + 4));
        setText($('tc-map-delta-label'), `Δ ${delta.change}`);
    }

    showSvg($('tc-map-drift'), drift);
    if (drift) {
        setAttr($('tc-map-drift-level'), 'd', `M230 ${drift.y}H298`);
        setAttr($('tc-map-drift-label'), 'y', String(Math.min(stockY, drift.y) - 5));
        setText($('tc-map-drift-label'), `moved ${signedMm(drift.mm)}`);
    }
    setText($('tc-map-caption'), map.caption);
}

const fitText = (fit) => {
    if (!fit) return '';
    if (fit.status === 'outside') return 'The setter trigger is outside the setter search: check Swap Z and Setter search in Settings.';
    return `The next tool can be up to ${fit.longer.toFixed(1)} mm longer or ${fit.shorter.toFixed(1)} mm shorter than this one.`;
};

for (const name of WCS_NAMES) {
    const label = document.createElement('span');
    label.id = `tc-wcs-${name}`;
    label.textContent = name;
    const value = document.createElement('span');
    value.id = `tc-wcs-${name}-z`;
    value.className = 'num';
    $('tc-wcs').append(label, value);
}

function renderWorkOffsets(active) {
    for (const name of WCS_NAMES) {
        const kind = name === active ? 'active' : 'other';
        setData($(`tc-wcs-${name}`), 'wcs', kind);
        setData($(`tc-wcs-${name}-z`), 'wcs', kind);
        setText($(`tc-wcs-${name}-z`), mmText(ui.reference.wcs[name]?.[2]));
    }
}

// Status reports re-render several times a second; the panel only follows these.
let referenceInputs = [];
function renderReference() {
    const toolChange = toolChangeRoutine().reason ? null : settings.toolChange;
    const inputs = [ui.reference, machine.modalWcs, ui.tcResult, toolChange, zTravel()];
    if (referenceInputs.length > 0 && inputs.every((input, i) => input === referenceInputs[i])) return;
    referenceInputs = inputs;
    const { wcs: offsets, g593, tlo } = ui.reference;
    const wcs = displayWcs();
    const storedWcs = referenceWcs(ui.reference);
    const state = referenceState(ui.reference, machine.modalWcs);
    const [label, note] = referenceText(state, wcs, storedWcs);
    setData($('tc-reference'), 'state', state);
    setText($('tc-workz-label'), `Work Z0 (${wcs} Z)`);
    setText($('tc-workz'), mmText(offsets[wcs]?.[2]));
    setText($('tc-r'), mmText(g593?.[2]));
    setText($('tc-state'), label);
    // Grbl reports [TLO:z]; FluidNC one value per axis, Z third
    const tloZ = tlo?.length === 1 ? tlo[0] : tlo?.[2];
    const tloText = mmText(tloZ);
    setProp($('tc-tlo'), 'hidden', !Number.isFinite(tloZ) || Number(tloText) === 0);
    setText($('tc-tlo'), `A tool length offset (TLO) of ${tloText} mm is active, which this workflow does not use. Status clears it (G49).`);
    const result = ui.tcResult;
    const map = offsetMap({
        reference: ui.reference,
        wcs,
        state,
        result,
        toolChange,
        zTravel: zTravel(),
    });
    renderOffsetMap(map, state);
    setText($('tc-state-note'), map.drift ? `Work Z0 moved ${signedMm(map.drift.mm)} mm. ${note}` : note);
    setText($('tc-trigger'), mmText(map.trigger));
    const fit = fitText(map.fit);
    setProp($('tc-fit'), 'hidden', fit === '');
    setText($('tc-fit'), fit);
    renderWorkOffsets(machine.modalWcs);
    setProp($('tc-result'), 'hidden', !result);
    if (!result) return;
    setText($('tc-before-label'), `Previous ${result.wcs} Z`);
    setText($('tc-after-label'), `New ${result.wcs} Z`);
    setText($('tc-before'), mmText(result.before));
    setText($('tc-after'), mmText(result.after));
    setText($('tc-diff'), lengthChange(result.before, result.after, result.wcs));
}

// A longer tool touches the setter higher, so work Z rises by the difference.
const lengthChange = (before, after, wcs) => {
    if (!Number.isFinite(before)) return `No ${wcs} Z was read before Measure, so there is nothing to compare: run Status first next time.`;
    if (!Number.isFinite(after)) return '';
    const delta = Number((after - before).toFixed(3));
    if (delta === 0) return 'The new tool is the same length as the previous one.';
    return `The new tool is ${Math.abs(delta).toFixed(3)} mm ${delta > 0 ? 'longer' : 'shorter'} than the previous one.`;
};

const M6_NOTES = {
    [M6_PAUSED]: 'Go to tool change, swap the tool, then Measure tool. Resume program unlocks once the new tool is measured with the reference OK.',
    [M6_PARKED]: 'Swap the tool, then Measure tool.',
    [M6_MEASURED]: 'Tool measured. Check the new work Z0, then Resume program.',
};

// The M6 panel needs CNCjs to comment M6 out and pause: "Ignore M6 commands", read back.
const policyPinned = () => ui.toolPolicy.state === 'read' && ui.toolPolicy.value === IGNORE_M6;
const POLICY_SHORT = ['Ignore M6', 'Send M6', 'Manual (WCS)', 'Manual (TLO)', 'Manual (Custom Probing)'];
const policyText = () => {
    if (ui.toolPolicy.state === 'unread') return 'not read yet';
    if (ui.toolPolicy.state === 'unreadable') return 'unreadable';
    const { value } = ui.toolPolicy;
    return (Number.isInteger(value) && POLICY_SHORT[value]) || `policy ${JSON.stringify(value)}`;
};
// What a pause needs to hear once the policy read back wrong or could not be read, or ''.
const policyWrongNote = () => {
    if (!['read', 'unreadable'].includes(ui.toolPolicy.state) || policyPinned()) return '';
    const what = ui.toolPolicy.state === 'unreadable' ? 'could not be read' : `is ${toolPolicyLabel(ui.toolPolicy.value)}`;
    return `CNCjs's Tool Change Policy ${what}, not Ignore M6 commands, so this pause is not the widget's to resume: stop the program in CNCjs.`;
};
// The M6 panel's note on the policy, or '' once it is pinned.
const policyM6Note = () => {
    if (ui.toolPolicy.state === 'unread') return 'CNCjs\'s Tool Change Policy is not read yet: Resume program stays locked.';
    return policyWrongNote();
};

function renderToolChange() {
    const routine = toolChangeRoutine();
    const setterState = setterDisplayState();
    const setterLocked = setterState !== 'passed';
    const wcsBlocked = unsupportedWcs();
    const lockTitle = setterState === 'verifying' ? SETTER_VERIFYING : SETTER_FIRST;
    for (const b of document.querySelectorAll('[data-tc]')) {
        const id = b.dataset.tc;
        setProp(b, 'disabled', !tcEnabled(id, routine));
        let title = b.dataset.help;
        if (OFFSET_TC_ACTIONS.includes(id) && wcsBlocked) title = unsupportedWcsNote();
        else if (setterLocked && TC_ACTIONS[id].setter) title = lockTitle;
        setProp(b, 'title', title);
    }
    setProp($('tc-lock'), 'hidden', !setterLocked);
    setText($('tc-lock'), setterState === 'verifying'
        ? SETTER_VERIFYING
        : 'Run the Setter press test first: the buttons that search for the setter stay off until it passes (kept until the controller resets, re-homes, or fails a setter search).');
    setData($('tc-setter-check'), 'state', setterState);
    setText($('tc-setter-check'), `Setter: ${SETTER_TEXT[setterState]}`);
    const active = m6Confirmed();
    const reference = referenceState(ui.reference, machine.modalWcs);
    const unitsBlocked = unitsPendingRestore();
    setProp($('tc-m6'), 'hidden', !active);
    // the M6 panel carries its own Go and Measure
    setProp($('tc-change'), 'hidden', active);
    if (active) {
        const msg = ui.m6.pause?.msg;
        setText($('tc-m6-title'), msg ? `Program paused at M6 (${msg})` : 'Program paused at M6');
        const resumeNote = ui.m6.state === M6_MEASURED && !canResume(ui.m6, reference)
            ? ` The reference reads ${referenceLabel(reference)}: Resume program stays locked.`
            : '';
        const unitsNote = unitsBlocked
            ? ' Modal units are G21 after an aborted block: run Status or send G20 to restore inches before resuming.'
            : '';
        setText($('tc-m6-note'), policyM6Note() || `${M6_NOTES[ui.m6.state]}${resumeNote}${unitsNote}`);
    }
    setProp($('tc-resume'), 'disabled', !active || !canResume(ui.m6, reference) || !policyPinned() || unitsBlocked || !clickable());

    const prompt = tcPrompt();
    setProp($('tc-prompt'), 'hidden', !prompt);
    setText($('tc-prompt-text'), prompt ?? '');
    renderTouch($('tc-touch'), $('tc-touch-text'));

    renderReference();
    let note = routine.reason ?? '';
    if (!note && wcsBlocked) note = unsupportedWcsNote();
    if (!note && machine.workflowState === 'paused' && !active) note = `The program is paused, but not at an M6: resume or stop it in CNCjs first. ${policyWrongNote()}`.trim();
    if (!note && active) note = 'Z zero and Setter reference are off while a program is paused.';
    setText($('tc-note'), note);

    setText($('code-note'), routine.reason ?? 'Each button sends its block as shown, running in machine mm (G21) on the active WCS and restoring G20/G21 afterwards. The controller evaluates the [#…] parameters and the o100 interlock; CNCjs passes them through.');
    setText($('gcode'), toolChangeMemo().preview);
}

function renderZero() {
    const command = selectedCommand(settings);
    for (const b of document.querySelectorAll('[data-command]')) setPressed(b, b.dataset.command === command.id);
    for (const b of document.querySelectorAll('[data-direction]')) setPressed(b, Number(b.dataset.direction) === Number(settings.probe.direction));
    const zero = zeroMemo();
    const wcsBlocked = unsupportedWcs();
    setProp($('probe-image'), 'src', zero.image);
    setProp($('connectivity-test'), 'checked', Boolean(settings.probe.connectivityTest));

    setProp($('probe-open'), 'disabled', !clickable() || Boolean(zero.routine.reason) || wcsBlocked);
    renderRunPanel(command);

    setText($('code-note'), zero.routine.reason ?? (wcsBlocked ? unsupportedWcsNote() : 'Sent to CNCjs when you start the probe, running in machine mm (G21) on the active WCS and restoring G20/G21 afterwards. The controller (FluidNC 4.x) evaluates the [#…] parameters: work X/Y go into the active WCS from the latched trigger; CNCjs passes them through.'));
    setText($('gcode'), zero.preview);
}

function renderTouch(lamp, text) {
    setData(lamp, 'touch', machine.touch);
    setData(lamp, 'link', portReady() ? 'on' : 'off');
    setText(text, portReady() ? TOUCH_LABELS[machine.touch] : 'No device connected');
}

// The Setup line's policy, kept up to date in either mode so it never changes on a mode switch.
function renderPolicy() {
    setData($('tc-policy'), 'state', policyPinned() ? 'pinned' : ui.toolPolicy.state);
    setText($('tc-policy'), `M6 policy: ${policyText()}`);
}

let lastSession = { port: null, setterCheck: null, setterToken: null, restoreUnits: null, m6: null, tcResult: null };
function syncSession() {
    if (!machine.port) return;
    // persist 'in-flight' as 'aborted' so a mid-block reload keeps G20 recovery armed
    const persistedRestore = ui.restoreUnits === 'none' ? 'none' : 'aborted';
    if (
        lastSession.port === machine.port
        && lastSession.setterCheck === ui.setterCheck
        && lastSession.setterToken === ui.setterToken
        && lastSession.restoreUnits === persistedRestore
        && lastSession.m6 === ui.m6
        && lastSession.tcResult === ui.tcResult
    ) return;
    lastSession = {
        port: machine.port,
        setterCheck: ui.setterCheck,
        setterToken: ui.setterToken,
        restoreUnits: persistedRestore,
        m6: ui.m6,
        tcResult: ui.tcResult,
    };
    saveSession(storage, machine.port, lastSession);
}

function render() {
    syncSession();
    setText($('status'), statusText());
    for (const b of document.querySelectorAll('[data-mode]')) setPressed(b, b.dataset.mode === settings.mode);
    renderTouch($('touch'), $('touch-text'));
    const hint = restHint();
    setProp($('rest-hint'), 'hidden', !hint);
    setText($('rest-hint'), hint ?? '');

    setProp($('zero'), 'hidden', settings.mode !== 'zero');
    // Tool change's tap gates are the connection test, done by the controller
    setProp($('tool-change'), 'hidden', settings.mode !== 'toolChange');
    setProp($('connectivity-row'), 'hidden', settings.mode === 'toolChange');
    // the feeder drains long before a block of rapids ends, so Stop also stays while one is followed
    setProp($('stop'), 'hidden', machine.feeder !== 'busy' && ui.tcAction === 'none');
    if (settings.mode === 'zero') renderZero();
    else renderToolChange();

    renderFields();

    renderPolicy();
    for (const [id, msg] of [['policy-message', ui.policyMessage], ['message', ui.message]]) {
        const el = $(id);
        setProp(el, 'hidden', !msg);
        setProp(el, 'className', `message alert alert-${msg?.kind ?? 'info'}`);
        setText(el, msg?.text ?? '');
    }
}

// ---------- actions ----------
const send = (lines, context) => {
    if (!link || !portReady()) return false;
    if (context) return link.command('gcode', lines, context);
    return link.command('gcode', lines);
};

document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
    ui.run = 'closed';
    say(null);
    update({ ...settings, mode: b.dataset.mode });
    if (readOffsetsIfDue()) render();
}));
$('connectivity-test').addEventListener('change', (e) => {
    update({ ...settings, probe: { ...settings.probe, connectivityTest: e.target.checked } });
    restartConnectivityTest();
    render();
});
$('commands').addEventListener('click', (e) => {
    const id = e.target.closest('[data-command]')?.dataset.command;
    if (!id) return;
    update({ ...settings, command: id });
});
$('corners').addEventListener('click', (e) => {
    const direction = e.target.closest('[data-direction]')?.dataset.direction;
    if (direction === undefined) return;
    update({ ...settings, probe: { ...settings.probe, direction: Number(direction) } });
});

// gSender's startConnectivityTest: watching starts over each time the dialog opens.
function restartConnectivityTest() {
    ui.connectivity = connectivityAfter({ connectivityTest: settings.probe.connectivityTest, confirmed: 'waiting', touch: machine.touch });
}

$('probe-open').addEventListener('click', () => {
    ui.run = 'open';
    restartConnectivityTest();
    say(null);
    render();
});
$('probe-cancel').addEventListener('click', () => {
    ui.run = 'closed';
    render();
});
$('probe-start').addEventListener('click', () => {
    const { lines } = zeroMemo().routine;
    if (!lines || ui.connectivity !== 'confirmed' || !clickable() || unsupportedWcs()) return;
    ui.run = 'closed';
    const sent = startBlock('zero', lines);
    // the routine moves the head, switches to G21, and sets active WCS X/Y with G10 L2 P0
    if (sent) {
        if (!unitsPendingRestore() && machine.modalUnits === 'G20') ui.restoreUnits = 'in-flight';
        zeroRoutineSent();
    }
    say(sent ? 'Initiated probing cycle' : 'Not sent: CNCjs is not connected.', 'info');
    render();
});

// Stop: drop the rest of the feeder's queue and hold the machine.
const stopFeed = () => {
    link.command('feeder:stop');
    link.command('feedhold');
};
$('stop').addEventListener('click', () => {
    if (!link) return;
    stopFeed();
    const why = 'Stopped: the machine is in feed hold; reset or resume it from CNCjs.';
    if (!interruptToolChange(why, 'stop')) say('Probing stopped: the machine is in feed hold. Reset or resume it from CNCjs.', 'warning');
    render();
});

// A Zero routine moved the head, so a parked head or an M6 measurement no longer
// stands; it also changes work offsets, so the last $# no longer says what the WCS holds.
function zeroRoutineSent() {
    ui.tcDone = 'none';
    ui.m6 = m6After(ui.m6, { type: 'interrupted' });
    ui.reference = emptyReference();
    ui.tcResult = null;
    // re-read $# once a fresh Idle controller:state arrives after an abort (or immediately on clean finish)
    ui.autoRead = 'after-idle';
}

// CNCjs's feeder writes its last line and, on that line's ack, clears `pending`
// without marking a change, so no feeder:status says it drained: the last one
// says queue 0, pending true, and stays. Once the queue is empty, the next ack or
// error CNCjs shows is the last line's (it acks, then calls feeder.next(), which
// goes idle). CNCjs only shows acks outside a running program.
const FEEDER_ACK = /^(ok|error:)/i;
const feederDrainedBy = (line) => machine.feeder === 'busy' && machine.feederQueue === 0 && FEEDER_ACK.test(line);

// What a tool change alarm most likely means, by the block that raised it.
const TC_ALARM_HINTS = {
    pressTest: () => 'ALARM 5 means the setter did not respond: do not measure tools until it is fixed.',
    zeroReference: () => 'ALARM 5 before the stock was touched means no tap within the gate, or the probe is unplugged or its battery is flat.',
    measure: (tc) => `ALARM 5 right after the interlock (head at machine Z ${Number((tc.travelZ + INTERLOCK_RISE).toFixed(3))}) means work Z0 changed after the reference, or none is stored: run Z zero + setter reference again, or put back the tool that set Z0 and run Setter reference.`,
    reference: () => 'ALARM 5 in a setter search means nothing triggered: check the tool is over the setter, then run the Setter press test.',
    check: () => 'ALARM 5 in a setter search means nothing triggered: check the tool is over the setter, then run the Setter press test.',
};

// What to do after a block that did not finish, by why it stopped.
const TC_AFTER = {
    alarm: 'Unlock if needed, then run Status before any jog, MDI line or other step.',
    error: 'Unlock if needed, then run Status before any jog, MDI line or other step.',
    disconnect: 'Check where the machine is and what the console says, then run Status before any other step.',
    homing: 'Wait for homing to finish, then run the Setter press test.',
};

// No block is followed any more.
function clearToolChangeBlock() {
    ui.tcAction = 'none';
    ui.tcBlock = null;
    ui.tcGateLine = -1;
    ui.tcSearchLine = -1;
    ui.tcGateWindow = 'none';
    ui.tcGate = 'none';
    ui.tcSetterReply = null;
}

// A tool change block that does not finish (Stop, alarm, error line, reset, port
// closed, CNCjs connection lost) stored nothing the widget can trust. kind:
// 'stop' | 'alarm' | 'error' | 'reset' | 'close' | 'disconnect' | 'homing'. Returns
// whether a block was interrupted.
function abortToolChangeStep(why, kind) {
    if (ui.tcAction === 'none') return false;
    const action = ui.tcAction;
    const searched = ui.tcSearchLine >= 0 && ui.tcBlock.written > ui.tcSearchLine;
    clearToolChangeBlock();
    // on disconnect/close, reconnect re-arms autoRead; on controller error/alarm/stop, fail safe instead of retrying in a loop
    if (action === 'read' && ui.setterCheck === 'passed' && ui.setterSource === 'stored' && !['disconnect', 'close'].includes(kind)) {
        clearSetter('unverified');
    }
    if (action !== 'read' && action !== 'status' && kind !== 'reset' && ui.restoreUnits === 'in-flight') {
        ui.restoreUnits = 'aborted';
    }
    const hint = kind === 'alarm' ? TC_ALARM_HINTS[action]?.(settings.toolChange) : null;
    const setter = setterAfterAbort(action, kind, searched);
    const units = action !== 'read' && action !== 'status' && kind !== 'reset' && unitsPendingRestore()
        ? 'Modal units were switched to G21; run Status or send G20 to restore inches.'
        : null;
    say([why, `${TC_ACTIONS[action].label} did not finish.`, hint, setter, units, TC_AFTER[kind]].filter(Boolean).join(' '), 'warning');
    return true;
}

// An alarm fails the press test, and a press test that did not finish otherwise
// proves nothing. A setter search that did not finish, whatever stopped it, may
// mean the setter stopped triggering, so it has to pass a press test again.
// Returns what to say about it, or null.
function setterAfterAbort(action, kind, searched) {
    if (action === 'pressTest' && kind === 'alarm') {
        clearSetter('failed');
        return 'Setter: failed. The buttons that search for the setter stay off until a press test passes.';
    }
    if (action === 'pressTest') {
        clearSetter('unverified');
        return 'Setter: not verified. Run the Setter press test again.';
    }
    if (!searched) return null;
    clearSetter('unverified');
    return 'Setter: not verified any more. Run the Setter press test before the next setter search.';
}

// Stop, an alarm, a failed block, a reset or a lost connection: the head may not
// be where Go left it, nor work Z what Measure set, whether or not a block was running.
function interruptToolChange(why, kind) {
    ui.tcDone = 'none';
    ui.m6 = m6After(ui.m6, { type: 'interrupted' });
    if (kind !== 'reset' && ui.restoreUnits === 'confirming-g20') ui.restoreUnits = 'aborted';
    return abortToolChangeStep(why, kind);
}

// Moves the block on from a CNCjs event (see blockAfter). Once the last line is
// acked it asks for a status report, which CNCjs then shows as a serialport:read.
// Returns whether the block moved on.
function followToolChangeBlock(event) {
    if (ui.tcAction === 'none') return false;
    const before = ui.tcBlock;
    ui.tcBlock = blockAfter(ui.tcBlock, event);
    if (ui.tcBlock === before) return false;
    followTapGateWindow();
    if (ui.tcBlock.phase === BLOCK_CONFIRMING && before.phase !== BLOCK_CONFIRMING) link?.command('statusreport');
    if (ui.tcBlock.phase === BLOCK_DONE) finishToolChangeStep();
    return true;
}

// tcGateWindow: when a touch is the tap. 'none' (no gate, or not written yet) ->
// 'open' (the gate line is out) -> 'closing' (it was acked: the controller acks
// it when the creep stops, and the feeder writes the next line) -> 'closed'
// after the raw status report the widget then asks for, which may still show
// the tap held. Later probe moves in the block, such as Z zero's setter touch,
// are not the tap.
function followTapGateWindow() {
    if (ui.tcGateLine < 0) return;
    const block = ui.tcBlock;
    const out = block.written > ui.tcGateLine;
    // the feeder writes the next line on the gate's ack; a last line's ack moves the block past written
    const acked = ui.tcGateLine === block.lines - 1
        ? ![BLOCK_SENT, BLOCK_WRITTEN].includes(block.phase)
        : block.written > ui.tcGateLine + 1;
    if (ui.tcGateWindow === 'none' && out) ui.tcGateWindow = 'open';
    if (ui.tcGateWindow === 'open' && acked) {
        ui.tcGateWindow = 'closing';
        // its reply comes after the gate's ack on the serial line; a controller:state
        // may still carry the pins from before the ack
        link?.command('statusreport');
    }
}

// A tap gate block: the first touch seen while the gate is open (or in the raw
// report right after its ack) says which input fired. An input already touched
// when the block was sent ('held') has to read untouched first (the controller
// refuses that probe move anyway, ALARM 4). CNCjs reports status about every
// 250 ms, so a quick tap may not be seen at all. fromReport: the touch is from a
// raw status report in serialport:read, the only thing that closes the window.
function followToolChangeTouch(touch, fromReport) {
    const gate = TC_ACTIONS[ui.tcAction]?.gate;
    if (!gate) return;
    if (ui.tcGate === 'held' && touch === TOUCH_NONE) ui.tcGate = 'waiting';
    if (!['open', 'closing'].includes(ui.tcGateWindow)) return;
    if (ui.tcGateWindow === 'closing' && fromReport) ui.tcGateWindow = 'closed';
    if (ui.tcGate !== 'waiting' || touch === TOUCH_NONE) return;
    ui.tcGate = touch === gate || touch === TOUCH_BOTH ? 'touched' : 'wrong';
    // Z zero's tap gate proves the 3D probe before it searches toward the stock;
    // the setter firing proves nothing, so the search must not start
    if (ui.tcGate === 'wrong' && ui.tcAction === 'zeroReference' && link) {
        stopFeed();
        interruptToolChange('The toolsetter fired during the tap gate, not the 3D probe, so the probe is not proven: stopped before the stock search. The machine is in feed hold; reset or resume it from CNCjs.', 'stop');
    }
}

function finishToolChangeStep() {
    const action = ui.tcAction;
    const gate = ui.tcGate;
    const setterReply = ui.tcSetterReply;
    // a $# reply read after the block was sent
    const fresh = ui.reference.reads > ui.tcSent.reads;
    const reference = fresh ? referenceState(ui.reference, machine.modalWcs) : REFERENCE_UNKNOWN;
    clearToolChangeBlock();
    // reading the offsets moves nothing; when verifying a stored setter check, require the exact controller token back
    if (action === 'read') {
        if (ui.setterCheck === 'passed' && ui.setterSource === 'stored') {
            if (ui.setterToken !== null && setterReply === ui.setterToken) ui.setterSource = 'live';
            else clearSetter('unverified');
        }
        return;
    }
    // every motion/probing block and Status finished cleanly, so G20 (if needed) was restored
    ui.restoreUnits = 'none';
    if (action === 'zero') {
        ui.autoRead = 'due';
        say('Probing finished: work zero updated.', 'success');
        return;
    }
    ui.tcDone = action;
    ui.m6 = m6After(ui.m6, { type: 'done', action, reference });
    if (action === 'measure' && fresh) {
        const wcs = displayWcs();
        const before = wcs === ui.tcSent.wcs ? ui.tcSent.workZ : null;
        ui.tcResult = { wcs, before, after: ui.reference.wcs[wcs]?.[2] ?? null };
    }
    const unread = fresh ? '' : ' No $# reply was seen;';
    const notOk = `${unread} the reference reads ${referenceLabel(reference)}: check the $# lines in the console.`;
    if (action === 'pressTest' && gate === 'touched') {
        const token = Math.floor(100000 + Math.random() * 900000);
        ui.setterCheck = 'passed';
        ui.setterSource = 'live';
        ui.setterToken = send([setterMarkerAssign(token)]) ? token : null;
        say('Setter press test passed: the toolsetter stopped Z.', 'success');
    }
    if (action === 'pressTest' && gate === 'wrong') {
        clearSetter('failed');
        say('The 3D probe stopped Z, not the setter, so the setter is not proven. Run the press test again pressing only the setter plunger.', 'warning');
    }
    if (action === 'pressTest' && ['waiting', 'held'].includes(gate)) {
        clearSetter('unverified');
        say('The press test ended without an alarm, but the widget did not see which input fired (it sees status about every 250 ms), so the setter is not verified. Run it again, holding the plunger until Z stops.', 'warning');
    }
    if (action === 'zeroReference') say(reference === 'ok' ? 'Work Z0 and setter reference stored.' : `Z zero + setter reference finished, but${notOk}`, reference === 'ok' ? 'success' : 'warning');
    if (action === 'reference') say(reference === 'ok' ? 'Setter reference stored.' : `Setter reference finished, but${notOk}`, reference === 'ok' ? 'success' : 'warning');
    if (action === 'measure') say(reference === 'ok' ? 'Tool measured: work Z0 in every WCS (G54-G59) moved with the tool length.' : `Measure tool finished, but${notOk}`, reference === 'ok' ? 'success' : 'warning');
    if (action === 'check') say('Setter check done: the three slow PRB Z values in the console should agree within 0.01 mm.', 'info');
    if (action === 'go' || action === 'status') say(null);
}

let blocksSent = 0;
// Sends a block and follows it. Returns whether it was sent.
function startBlock(id, lines) {
    // unique across widgets on the same port: each follows only its own block
    blocksSent += 1;
    const marker = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${blocksSent}`;
    if (!send(lines, { [BLOCK_MARKER]: marker })) return false;
    // a new block supersedes any unacked manual G20 so the block's own ok cannot clear restoreUnits
    if (ui.restoreUnits === 'confirming-g20') ui.restoreUnits = 'aborted';
    clearToolChangeBlock();
    ui.tcAction = id;
    ui.tcBlock = sentBlock(marker, lines.length);
    ui.tcSearchLine = setterSearchLine(lines);
    if (TC_ACTIONS[id].gate) {
        ui.tcGateLine = tapGateLine(lines);
        ui.tcGate = machine.touch === TOUCH_NONE ? 'waiting' : 'held';
        // what the prompt says is what was sent, whatever the settings say later
        ui.tcWait = tapGateSeconds(settings.toolChange);
    }
    const wcs = displayWcs();
    ui.tcSent = { reads: ui.reference.reads, wcs, workZ: ui.reference.wcs[wcs]?.[2] ?? null };
    ui.restingReports = NO_REST;
    return true;
}

const toolChangeStep = (id) => {
    const routine = toolChangeRoutine();
    if (!tcEnabled(id, routine) || !startBlock(id, routine.blocks[id])) return;
    if (id !== 'status' && !unitsPendingRestore() && machine.modalUnits === 'G20') ui.restoreUnits = 'in-flight';
    ui.tcDone = 'none';
    // a new measurement, or a new work Z0 and reference: the last comparison is gone
    if (['measure', 'zeroReference', 'reference'].includes(id)) ui.tcResult = null;
    ui.m6 = m6After(ui.m6, { type: 'sent', action: id });
    // every block but Go and Status probes; G38.2 refuses to start on a touched input
    if (machine.touch !== TOUCH_NONE && !['go', 'status'].includes(id)) say('An input already reads touched: the probe move will refuse to start (ALARM 4).', 'warning');
    else say(null);
    render();
};

// In Tool change mode the Reference panel is filled in by reading $# once the
// machine is Idle with no program running (or held at an M6), after joining a
// port and after a Zero routine changed work offsets. When a persisted passed
// setter check needs verification, the block also reads FluidNC's volatile
// #<_cncjs_setter_ok> marker. Returns whether it sent.
function readOffsetsIfDue() {
    if (settings.mode !== 'toolChange' || ui.autoRead !== 'due' || !machine.settings || !clickable()) return false;
    // CNCjs sends no workflow:state when a port is opened again: null is idle
    if (![null, 'idle'].includes(machine.workflowState) && !m6Confirmed()) return false;
    const lines = ui.setterCheck === 'passed' && ui.setterSource === 'stored' ? VERIFY_SETTER_AND_READ : READ_OFFSETS;
    if (!startBlock('read', lines)) return false;
    ui.autoRead = 'done';
    return true;
}
document.querySelectorAll('[data-tc]').forEach((b) => b.addEventListener('click', () => toolChangeStep(b.dataset.tc)));
$('tc-resume').addEventListener('click', () => {
    if (!link || !m6Confirmed() || !canResume(ui.m6, referenceState(ui.reference, machine.modalWcs)) || !policyPinned() || unitsPendingRestore() || !clickable()) return;
    // what CNCjs's own toolbar Resume sends
    link.command('gcode:resume');
    ui.m6 = m6After(ui.m6, { type: 'resume' });
    ui.tcDone = 'none';
    say('Program resumed.', 'info');
    render();
});

// Reads CNCjs's Tool Change Policy and pins it to Ignore M6 commands, on a port
// joined or opened again (serialport:open) and a program going to running. Each
// check starts from nothing (forgetToolPolicy): Resume program stays locked until
// it is heard. A lost connection, a closed port or another port forget the policy
// too. Forgetting aborts the check in flight, so a superseded check neither
// writes to CNCjs nor is heard. Its messages go to their own alert
// (ui.policyMessage), so they neither hide nor are hidden by a step's.
let policyAbort = new AbortController();
function forgetToolPolicy() {
    policyAbort.abort();
    policyAbort = new AbortController();
    ui.toolPolicy = { state: 'unread', value: null };
    ui.policyMessage = null;
}

function heardToolPolicy({ found, policy, error }) {
    if (error) {
        ui.toolPolicy = { state: 'unreadable', value: null };
        ui.policyMessage = { text: `Could not read or set CNCjs's Tool Change Policy (${error.message}): Resume program stays locked.`, kind: 'danger' };
        return;
    }
    ui.toolPolicy = { state: 'read', value: policy };
    const was = `CNCjs Tool Change Policy was ${toolPolicyLabel(found)}`;
    if (policy !== IGNORE_M6) {
        ui.policyMessage = { text: `${was} and still reads ${toolPolicyLabel(policy)} after setting it to Ignore M6 commands: M6 will not pause the program, and Resume program stays locked. Set it in CNCjs's Tool widget.`, kind: 'danger' };
        return;
    }
    if (found !== IGNORE_M6) ui.policyMessage = { text: `${was}; set to Ignore M6 commands.`, kind: 'warning' };
}

function checkToolPolicy() {
    forgetToolPolicy();
    const { signal } = policyAbort;
    pinToolPolicy(cncjsToken, signal)
        .catch((error) => ({ error }))
        .then((answer) => {
            if (signal.aborted) return;
            heardToolPolicy(answer);
            render();
        });
}

// Grbl, grblHAL and FluidNC greet with this after a reset (Ctrl-X).
const RESET_BANNER = /^Grbl(HAL)? \d/i;

// ---------- CNCjs ----------
function onCncjs(name, ...args) {
    if (name === 'link') {
        const [state, message] = args;
        machine = { ...machine, link: state, linkMessage: message };
        if (state !== 'joined') {
            // drop stale connection/parser/sender state so reconnect waits for serialport:open + controller:state + sender:status
            machine = {
                ...machine,
                portState: 'closed',
                activeState: null,
                touch: TOUCH_NONE,
                feeder: 'idle',
                feederQueue: 0,
                sender: null,
                modalWcs: undefined,
                modalUnits: undefined,
            };
            forgetToolPolicy();
            if (ui.setterCheck === 'passed') {
                ui.setterSource = 'stored';
                ui.autoRead = 'due';
            }
            ui.restingReports = NO_REST;
            // while the socket is down CNCjs's writes and acks for a block are lost
            if (ui.tcAction !== 'none') interruptToolChange('The connection to CNCjs was lost.', 'disconnect');
            else if (ui.restoreUnits === 'confirming-g20') ui.restoreUnits = 'aborted';
        }
    }
    if (name === 'serialport:open') {
        machine = { ...machine, portState: 'open' };
        ui.autoRead = 'due';
        // re-confirm a persisted passed setter via FluidNC's #<_cncjs_setter_ok> marker after reconnect/reopen
        if (ui.setterCheck === 'passed') ui.setterSource = 'stored';
        ui.restingReports = NO_REST;
        // the port was opened again under a block: its acks went to the old connection
        if (ui.tcAction !== 'none') interruptToolChange('The port was opened again.', 'disconnect');
        else if (ui.restoreUnits === 'confirming-g20') ui.restoreUnits = 'aborted';
        checkToolPolicy();
    }
    if (name === 'serialport:close') {
        forgetToolPolicy();
        // nothing CNCjs or the controller said about the closed port stands;
        // setterCheck stays persisted unless the controller resets, homes or fails marker check
        machine = { ...machine, portState: 'closed', activeState: null, modalWcs: undefined, modalUnits: undefined, touch: TOUCH_NONE, workflowState: null, sender: null, feeder: 'idle', feederQueue: 0 };
        if (ui.restoreUnits === 'confirming-g20') ui.restoreUnits = 'aborted';
        abortToolChangeStep('The port closed.', 'close');
        if (ui.setterCheck === 'passed') ui.setterSource = 'stored';
        ui.m6 = m6After(ui.m6, { type: 'reset' });
        ui.reference = emptyReference();
        ui.tcDone = 'none';
        ui.tcResult = null;
        ui.restingReports = NO_REST;
    }
    if (name === 'controller:settings') machine = { ...machine, settings: args[1] ?? { settings: {} } };
    if (name === 'controller:state') {
        const [type, state] = args;
        const prevUnits = machine.modalUnits;
        machine = {
            ...machine,
            type,
            activeState: state?.status?.activeState ?? null,
            modalWcs: state?.parserstate?.modal?.wcs,
            modalUnits: state?.parserstate?.modal?.units,
            touch: touchFromPinState(state?.status?.pinState),
        };
        if (ui.run === 'open') ui.connectivity = connectivityAfter({ connectivityTest: settings.probe.connectivityTest, confirmed: ui.connectivity, touch: machine.touch });
        followToolChangeTouch(machine.touch);
        // clear an aborted G20 restore on a genuine G21 -> G20 transition (e.g. sent from pendant)
        if (unitsPendingRestore() && prevUnits === 'G21' && machine.modalUnits === 'G20') {
            ui.restoreUnits = 'none';
        }
    }
    if (name === 'controller:state' && machine.activeState === 'Alarm') interruptToolChange('The machine went into alarm.', 'alarm');
    if (name === 'controller:state' && machine.activeState === 'Home') {
        interruptToolChange('The machine is homing.', 'homing');
        clearSetter('unverified');
    }
    if (name === 'controller:state') {
        followToolChangeBlock({ type: 'state', activeState: machine.activeState });
        if (ui.autoRead === 'after-idle' && ui.tcAction === 'none' && machine.activeState === 'Idle') ui.autoRead = 'due';
        followRestingTouch();
    }
    if (name === 'serialport:write') {
        const writtenLine = String(args[0] ?? '').trim();
        // track manual G20 sent from CNCjs console/MDI to restore inches after an aborted block
        if (ui.tcAction === 'none' && ui.restoreUnits === 'aborted' && isManualG20(writtenLine)) {
            ui.restoreUnits = 'confirming-g20';
            render();
            return;
        }
        // every line written to the controller; only the followed block's matter
        if (ui.tcAction === 'none' || !followToolChangeBlock({ type: 'write', context: args[1] })) return;
    }
    if (name === 'serialport:read') {
        // every controller line comes here: $# offsets, alarms, errors, the reset
        // banner, acks and the status report a followed block asks for
        const line = String(args[0] ?? '').trim();
        const reference = referenceAfter(ui.reference, line, mmPerReportUnit());
        const homed = statusReportState(line) === 'Home';
        // an alarm, whatever raised it, or a line of a followed block that failed
        const alarm = /^ALARM:/i.test(line);
        const failed = /^error:/i.test(line);
        const fault = alarm || (failed && ui.tcAction !== 'none');
        const reset = RESET_BANNER.test(line);
        const drained = feederDrainedBy(line);
        const manualG20Ack = ui.tcAction === 'none' && ui.restoreUnits === 'confirming-g20' && FEEDER_ACK.test(line);
        if (reference === ui.reference && !homed && !fault && !reset && !drained && !manualG20Ack && ui.tcAction === 'none') return;
        ui.reference = reference;
        if (manualG20Ack) ui.restoreUnits = /^ok\b/i.test(line) ? 'none' : 'aborted';
        if (ui.tcAction === 'read' && ui.setterSource === 'stored') {
            const value = parseDebugValue(line);
            if (value !== null) ui.tcSetterReply = value;
        }
        if (drained) machine = { ...machine, feeder: 'idle', feederQueue: 0 };
        if (reset) {
            ui.restoreUnits = 'none';
            interruptToolChange('The controller was reset.', 'reset');
            clearSetter('unverified');
        } else if (fault) {
            interruptToolChange(`The controller answered "${line}".`, alarm ? 'alarm' : 'error');
        } else if (homed) {
            interruptToolChange('The machine is homing.', 'homing');
            clearSetter('unverified');
        } else {
            // CNCjs shows the report a block asks for before its controller:state,
            // and the block may end on it: a press still held when Z stopped is in it
            const reportTouch = touchFromStatusLine(line);
            if (reportTouch !== null) followToolChangeTouch(reportTouch, true);
            followToolChangeBlock({ type: 'read', line });
        }
    }
    if (name === 'workflow:state') {
        // a program start, or a resume: CNCjs reads the policy at each M6 it streams
        const running = args[0] === 'running' && machine.workflowState !== 'running';
        machine = { ...machine, workflowState: args[0] };
        // starting a new job clears any prior aborted G20 restore so a metric job is never forced into G20
        if (running) {
            ui.restoreUnits = 'none';
            if (portReady()) checkToolPolicy();
        }
    }
    if (name === 'sender:status') machine = { ...machine, sender: args[0] ?? null };
    if (name === 'workflow:state' || name === 'sender:status') {
        ui.m6 = m6After(ui.m6, {
            type: 'observe',
            workflowState: machine.workflowState,
            pause: m6PauseOf(machine.workflowState, machine.sender),
            senderStatus: machine.sender ? 'seen' : 'pending',
        });
    }
    if (name === 'feeder:status') {
        const status = args[0] ?? {};
        const queue = Number(status.queue) || 0;
        machine = { ...machine, feeder: queue > 0 || status.pending ? 'busy' : 'idle', feederQueue: queue };
    }
    // what read touched at rest no longer is once the machine runs or a block goes out
    if (!resting()) ui.restingReports = NO_REST;
    readOffsetsIfDue();
    render();
}

function usePort(port) {
    if (port === machine.port && link) return;
    if (link) link.close();
    link = null;
    ui.run = 'closed';
    clearToolChangeBlock();
    ui.tcDone = 'none';
    ui.reference = emptyReference();
    ui.autoRead = 'due';
    ui.restingReports = NO_REST;
    // restore persisted state for this port; switching to a different port clears the previous port's session
    const restored = loadSession(storage, port);
    ui.setterCheck = restored.setterCheck;
    ui.setterSource = restored.setterCheck === 'passed' ? 'stored' : 'none';
    ui.setterToken = restored.setterToken;
    ui.restoreUnits = restored.restoreUnits;
    ui.m6 = restored.m6;
    ui.tcResult = restored.tcResult;
    // reset lastSession so switching to a new port overwrites any previous port's stored session in render()
    lastSession = { port: null, setterCheck: null, setterToken: null, restoreUnits: null, m6: null, tcResult: null };
    forgetToolPolicy();
    machine = { ...NO_MACHINE, port, link: port ? 'connecting' : 'no-port' };
    if (port) link = joinPort({ token: cncjsToken, port, onEvent: onCncjs });
    render();
}

// Served by CNCjs, wear CNCjs's own stylesheet (Bootstrap 3 and its theme) instead of the stand-in.
function adoptCncjsStyles() {
    const sheets = [...window.parent.document.querySelectorAll('link[rel="stylesheet"][href]')];
    if (!sheets.length) return;
    const fallback = $('cncjs-fallback');
    // A sheet that fails to load keeps the stand-in, so the widget is never left unstyled.
    let pending = sheets.length;
    let failed = 0;
    const settle = () => {
        pending -= 1;
        if (pending) return;
        if (failed) {
            console.warn(`cncjs-probe: ${failed} CNCjs stylesheet(s) failed to load; keeping the stand-in styles.`);
            return;
        }
        fallback.remove();
        render();
    };
    for (const sheet of sheets) {
        const el = document.createElement('link');
        el.rel = 'stylesheet';
        el.href = sheet.href;
        if (sheet.media) el.media = sheet.media;
        el.addEventListener('load', settle);
        el.addEventListener('error', () => {
            failed += 1;
            el.remove();
            settle();
        });
        document.head.insertBefore(el, fallback);
    }
}

let cncjsToken = token;
if (embedding === 'cncjs') {
    adoptCncjsStyles();
    window.addEventListener('message', (e) => {
        if (e.source !== window.parent || e.origin !== location.origin) return;
        const msg = e.data || {};
        if (typeof msg.token === 'string' && msg.token && msg.token !== cncjsToken) {
            cncjsToken = msg.token;
        }
        const a = msg.action || {};
        if (a.type !== 'change' || !a.payload || !Object.hasOwn(a.payload, 'port')) return;
        usePort(a.payload.port || null);
    });
    window.parent.postMessage({ token, action: { type: 'connect' } }, location.origin);
}

render();
