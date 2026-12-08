// cncjs-probe: the page. gSender's Probe widget (features/Probe/*.tsx) and tool
// length wizard rebuilt for a CNCjs Custom Widget iframe.
// Copyright (C) 2025 Sienci Labs Inc. (gSender) and Pedro Paulo Vezza Campos.
// GNU General Public License v3.0; see LICENSE.
import {
    GRBL,
    METRIC_UNITS,
    PROBE_TYPE_AUTO,
    PROBE_TYPE_TIP,
    TOUCHPLATE_TYPE_3D,
    TOUCHPLATE_TYPE_AUTOZERO,
    TOUCHPLATE_TYPE_BITZERO,
    TOUCHPLATE_TYPE_STANDARD,
    TOUCHPLATE_TYPE_ZERO,
} from './lib/constants.js';
import { canClick, newTool, offersAutoAndTip, toolDiameterOptions } from './lib/probe-options.js';
import {
    availableCommands,
    effectiveControllerSettings,
    fromDisplay,
    loadSettings,
    saveSettings,
    selectedCommand,
    toDisplay,
    toolLengthRoutine,
    toolchangeContext,
    unitsOf,
    withDiameterChoice,
    withoutTool,
    withPlateType,
    zeroRoutine,
} from './lib/model.js';
import { setControllerSettings, setMachinePosition } from './lib/machine-store.js';
import { TOUCH_BOTH, TOUCH_LABELS, TOUCH_NONE, TOUCH_PROBE, TOUCH_TOOLSETTER, connectivityAfter, touchFromPinState } from './lib/touch.js';
import { embeddingOf, joinPort } from './lib/cncjs.js';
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
    blockAfter,
    canResume,
    emptyReference,
    initialM6,
    m6Active,
    m6After,
    m6PauseOf,
    referenceAfter,
    referenceState,
    sentBlock,
    tapGateLine,
    tapGateSeconds,
    toolChangeBlocks,
    toolChangeProblems,
} from './lib/setter-reference.js';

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
    modalUnits: undefined,
    distance: undefined,
    mpos: {},
    parserstate: null,
    // null until CNCjs reports the controller's settings ($13 says what units $# is in)
    settings: null,
    touch: TOUCH_NONE,
};
let machine = { ...NO_MACHINE };
let link = null;

// run: 'closed' | 'open'; connectivity: 'waiting' | 'confirmed'; toolLength: 'ready' | 'started' | 'probed'
// tlPending follows the last sent tool length step through CNCjs's feeder:
// 'none' | 'start-sent' | 'start-running' | 'probe-sent' | 'probe-running'.
// Tool change: tcAction is the block being followed ('none' or a TC_ACTIONS id),
// tcBlock how far it got (setter-reference.js blockAfter), tcGateLine its tap
// gate's index, tcGateWindow when a touch is the tap (followTapGateWindow), tcGate
// 'none' | 'held' (an input already touched when sent) | 'waiting' | 'touched' |
// 'wrong' (the gate saw the input it waits for, or the other one), tcWait the tap
// gate's wait as sent; tcDone the last block that finished; tcSent what the
// reference said when it was sent; tcResult the last measurement; reference the
// controller's last $#; m6 a program held at M6; autoRead 'due' | 'done' |
// 'after-routine' | 'routine-running' (readOffsetsIfDue).
const ui = {
    run: 'closed',
    connectivity: 'waiting',
    toolLength: 'ready',
    tlPending: 'none',
    message: null,
    tcAction: 'none',
    tcBlock: null,
    tcGateLine: -1,
    tcGateWindow: 'none',
    tcGate: 'none',
    tcWait: null,
    tcDone: 'none',
    tcSent: { reads: 0, g54z: null },
    tcResult: null,
    reference: emptyReference(),
    m6: initialM6(),
    autoRead: 'due',
};

const PLATE_TYPES = [
    TOUCHPLATE_TYPE_STANDARD,
    TOUCHPLATE_TYPE_AUTOZERO,
    TOUCHPLATE_TYPE_ZERO,
    TOUCHPLATE_TYPE_3D,
    TOUCHPLATE_TYPE_BITZERO,
];
const DIRECTION_LABELS = ['Bottom Left', 'Top Left', 'Top Right', 'Bottom Right'];

// Without a machine the preview assumes Grbl in the preview units, absolute distance.
const routineMachine = () => {
    if (machine.link === 'joined') return machine;
    return { ...machine, type: GRBL, modalUnits: settings.previewUnits === METRIC_UNITS ? 'G21' : 'G20', distance: 'G90' };
};
const units = () => unitsOf(settings, routineMachine());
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

const syncMachineStore = () => setControllerSettings(effectiveControllerSettings(settings, machine.settings));

const update = (next) => {
    settings = next;
    saveSettings(storage, settings);
    syncMachineStore();
    render();
};

const say = (text, kind = 'info') => {
    ui.message = text ? { text, kind } : null;
};

// ---------- settings fields (gSender's Config > Probe, SettingsMenu.ts) ----------
const zThickness = (key) => ({
    get: (s) => s.probeProfile.zThickness[key],
    set: (s, v) => ({ ...s, probeProfile: { ...s.probeProfile, zThickness: { ...s.probeProfile.zThickness, [key]: v } } }),
});
const probeSetting = (key) => ({
    get: (s) => s.probe[key],
    set: (s, v) => ({ ...s, probe: { ...s.probe, [key]: v } }),
});
// kind: 'len' (mm, shown in machine units) | 'feed' (mm/min) | 'mm' (always mm)
// use: 'zero' (Zero mode only) | 'both'. Tool length probes a fixed toolsetter, so
// only what its G-code reads is 'both': Fast find, Slow find, Retraction and the
// Z max travel stand-in. hidden(plate, mode) adds the per-plate conditions.
const FIELDS = [
    { id: 'tipDiameter3D', label: 'Tip diameter', kind: 'len', use: 'zero', ...probeSetting('tipDiameter3D'), hidden: (p) => p !== TOUCHPLATE_TYPE_3D, title: 'Diameter of probe tip where it touches off the material. (Default 2)' },
    { id: 'standardBlock', label: 'Block thickness', kind: 'len', use: 'zero', ...zThickness('standardBlock'), hidden: (p) => p !== TOUCHPLATE_TYPE_STANDARD, title: 'Plate thickness where the bit touches when Z-axis probing using the Standard Block plate. (Default 15)' },
    { id: 'autoZero', label: 'AutoZero thickness', kind: 'len', use: 'zero', ...zThickness('autoZero'), hidden: (p) => p !== TOUCHPLATE_TYPE_AUTOZERO, title: 'Plate thickness where the bit touches when Z-axis probing using the AutoZero plate. (Default 5)' },
    { id: 'zProbe', label: 'Puck thickness', kind: 'len', use: 'zero', ...zThickness('zProbe'), hidden: (p) => p !== TOUCHPLATE_TYPE_ZERO, title: 'Plate thickness where the bit touches when Z-axis probing when using the Z Probe plate. (Default 15)' },
    { id: 'probe3D', label: 'Z offset', kind: 'len', use: 'zero', range: 'any', ...zThickness('probe3D'), hidden: (p) => p !== TOUCHPLATE_TYPE_3D, title: 'Adjust to improve the Z zeroing accuracy of your probe. (Default 0)' },
    { id: 'bitZero', label: 'BitZero thickness (XYZ)', kind: 'len', use: 'zero', ...zThickness('bitZero'), hidden: (p) => p !== TOUCHPLATE_TYPE_BITZERO, title: 'Plate thickness for XYZ probing where the bit touches the inset surface inside the bore. (Default 13)' },
    { id: 'bitZeroZOnly', label: 'BitZero thickness (Z-only)', kind: 'len', use: 'zero', ...zThickness('bitZeroZOnly'), hidden: (p) => p !== TOUCHPLATE_TYPE_BITZERO, title: 'Plate thickness for Z-only probing where the probe is placed flat on the surface. (Default 15.5)' },
    { id: 'xyThickness', label: 'XY thickness', kind: 'len', use: 'zero', get: (s) => s.probeProfile.xyThickness, set: (s, v) => ({ ...s, probeProfile: { ...s.probeProfile, xyThickness: v } }), hidden: (p) => p !== TOUCHPLATE_TYPE_STANDARD, title: 'Plate thickness where the bit touches when X/Y-axis probing. (Default 10)' },
    { id: 'xyRetract3D', label: 'XY retract', kind: 'len', use: 'zero', ...probeSetting('xyRetract3D'), hidden: (p) => p !== TOUCHPLATE_TYPE_3D, title: 'How much extra to move off the surface when probing. (Default 10)' },
    { id: 'zProbeDistance', label: 'Z probe distance', kind: 'len', use: 'zero', ...probeSetting('zProbeDistance'), hidden: (p) => offersAutoAndTip(p), title: 'Movement in Z before it gives up on probing. (Reduce this value if you get a soft limit alarm 2 when probing, Default 30)' },
    { id: 'probeFastFeedrate', label: 'Fast find', kind: 'feed', use: 'both', ...probeSetting('probeFastFeedrate'), hidden: (p, mode) => mode === 'zero' && offersAutoAndTip(p), title: 'Probe speed before the first touch-off. (Default 150)' },
    { id: 'probeFeedrate', label: 'Slow find', kind: 'feed', use: 'both', ...probeSetting('probeFeedrate'), hidden: (p, mode) => mode === 'zero' && offersAutoAndTip(p), title: 'Speed for the more accurate second touch-off. (Default 75)' },
    { id: 'retractionDistance', label: 'Retraction', kind: 'len', use: 'both', ...probeSetting('retractionDistance'), hidden: (p, mode) => mode === 'zero' && offersAutoAndTip(p), title: 'How far the bit moves away after a successful touch. (Default 2)' },
    { id: 'probeMovementSpeed', label: 'Probe Movement Speed', kind: 'feed', use: 'zero', range: 'nonNegative', ...probeSetting('probeMovementSpeed'), hidden: (p) => p === TOUCHPLATE_TYPE_BITZERO, title: 'Feed rate for retract/reposition moves during probing. If 0, these moves use rapid (G0). If set, they use a controlled feed move (G1) at this speed instead. (Default 0)' },
    { id: 'zRetractNormal', label: 'Final Z retract', kind: 'len', use: 'zero', min: 1, ...probeSetting('zRetractNormal'), hidden: (p) => offersAutoAndTip(p), title: 'How far to move away in the Z-axis at the end of the routine. (Default 2)' },
    { id: 'zRetractAuto', label: 'Final Z retract', kind: 'len', use: 'zero', min: 1, ...probeSetting('zRetractAuto'), hidden: (p) => p !== TOUCHPLATE_TYPE_AUTOZERO, title: 'How far to move away in the Z-axis at the end of the routine. (Default 1)' },
    { id: 'zMaxTravel', label: 'Z max travel ($132)', kind: 'mm', use: 'all', optional: true, get: (s) => s.zMaxTravel, set: (s, v) => ({ ...s, zMaxTravel: v }), hidden: () => reported().$132 !== undefined, title: 'Your controller does not report $132 (FluidNC 3.x does not). Z travel from home to the bottom, used to limit probe moves like gSender does, and Tool change\'s travel and swap Z.' },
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
        use: 'toolChange',
        range: kind === 'machine' ? 'any' : 'positive',
        get: (s) => s.toolChange[key],
        set: (s, v) => ({ ...s, toolChange: { ...s.toolChange, [key]: v } }),
        // the rules that need more than this field: swap Z below travel Z, Z inside travel
        problem: () => toolChangeMemo().problems[key],
        title,
    })),
];
// use: 'zero' (Zero only) | 'both' (Zero and Tool length) | 'toolChange' | 'all'
const fieldShown = (field, plate, mode) => {
    if (field.hidden?.(plate, mode)) return false;
    if (field.use === 'all') return true;
    if (mode === 'toolChange') return field.use === 'toolChange';
    return field.use === 'both' || (field.use === 'zero' && mode === 'zero');
};

// kinds always in mm whatever the machine's units: 'machine' is a machine coordinate
const FIXED_UNITS = { mm: 'mm', machine: 'mm, machine', mmFeed: 'mm/min' };
const unitLabel = (kind) => {
    if (FIXED_UNITS[kind]) return FIXED_UNITS[kind];
    if (kind === 'feed') return `${units()}/min`;
    return units();
};
const shownValue = (field) => {
    const value = field.get(settings);
    if (value === null || value === undefined) return '';
    if (FIXED_UNITS[field.kind]) return String(value);
    return String(toDisplay(value, units()));
};
const parsedValue = (field, text) => {
    const trimmed = text.trim();
    if (trimmed === '' && field.optional) return { value: null };
    const n = Number(trimmed);
    if (trimmed === '' || !Number.isFinite(n)) return { error: 'Enter a number.' };
    // range: 'positive' (default) | 'nonNegative' | 'any'
    const range = field.range ?? 'positive';
    if (n < 0 && range !== 'any') return { error: 'Must not be negative.' };
    if (n === 0 && range === 'positive') return { error: 'Must be more than 0.' };
    const mm = FIXED_UNITS[field.kind] ? n : fromDisplay(n, units());
    if (field.min !== undefined && mm < field.min) return { error: `At least ${toDisplay(field.min, units())} ${unitLabel(field.kind)}.` };
    return { value: mm };
};

let fieldsKey = '';
function renderFields() {
    const plate = settings.probeProfile.touchplateType;
    const visible = FIELDS.filter((f) => fieldShown(f, plate, settings.mode));
    const key = `${visible.map((f) => f.id).join(',')}|${units()}`;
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
            unit.textContent = `(${unitLabel(field.kind)})`;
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
    if (problem) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    input.title = problem ?? field.title;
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

// ---------- gSender's ProbeImage.tsx ----------
const IMAGES = {
    X: 'Block-X.gif', Y: 'Block-Y.gif', XY: 'Block-XY.gif', XYZ: 'Block-XYZ.gif', Z: 'Block-Z.gif',
    ZOnly: 'Probe-Z.gif', AutoZ: 'AutoZero-Z.gif', AutoXYZ: 'AutoZero-Rem.gif',
    XY3D: '3D-XY.gif', XYZ3D: '3D-XYZ.gif', X3D: '3D-X.gif', Y3D: '3D-Y.gif',
};
const probeImage = (plate, id) => {
    if (offersAutoAndTip(plate)) {
        return id === 'Z Touch' ? IMAGES.AutoZ : IMAGES.AutoXYZ;
    }
    if (plate === TOUCHPLATE_TYPE_ZERO) return IMAGES.ZOnly;
    if (plate === TOUCHPLATE_TYPE_3D) {
        if (id === 'X Touch') return IMAGES.X3D;
        if (id === 'Y Touch') return IMAGES.Y3D;
        if (id === 'XY Touch') return IMAGES.XY3D;
        return IMAGES.XYZ3D;
    }
    if (id === 'X Touch') return IMAGES.X;
    if (id === 'Y Touch') return IMAGES.Y;
    if (id === 'XY Touch') return IMAGES.XY;
    if (id === 'Z Touch') return IMAGES.Z;
    return IMAGES.XYZ;
};

// ---------- rendering ----------
const statusText = () => {
    if (machine.link === 'standalone') return 'Preview only: add this page to CNCjs as a Custom Widget to probe.';
    if (machine.link === 'foreign') return 'Probing needs the widget served by CNCjs itself (same address and port).';
    if (machine.link === 'no-port') return 'Open a port in CNCjs to probe.';
    if (machine.link === 'connecting') return `Connecting to CNCjs for ${machine.port}…`;
    if (machine.link !== 'joined') return machine.linkMessage;
    if (machine.portState !== 'open') return `${machine.port} is closed.`;
    const parts = [machine.port, machine.type ?? 'unknown controller', machine.activeState ?? 'no status yet', machine.modalUnits ?? 'units unknown'];
    if (machine.feeder === 'busy') parts.push('probing');
    return parts.join(' · ');
};

const setPressed = (button, on) => {
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
};

let commandsKey = '';
function renderCommands() {
    const commands = availableCommands(settings);
    const key = commands.map((c) => c.id).join(',');
    const box = $('commands');
    if (key !== commandsKey) {
        commandsKey = key;
        box.replaceChildren(...commands.map((command) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'btn btn-default btn-sm';
            b.dataset.command = command.id;
            b.title = `Probe using ${command.id}`;
            b.textContent = command.id.split(' ')[0];
            return b;
        }));
    }
    const current = selectedCommand(settings);
    for (const b of box.children) setPressed(b, b.dataset.command === current.id);
}

const diameterKey = () => (units() === METRIC_UNITS ? 'metricDiameter' : 'imperialDiameter');
const diameterValue = () => {
    if (settings.probeType === PROBE_TYPE_AUTO || settings.probeType === PROBE_TYPE_TIP) return settings.probeType;
    return settings.tool ? String(settings.tool[diameterKey()]) : '';
};
// Rebuilt only when the list changes: CNCjs status reports re-render several
// times a second, and replacing the options would close an open dropdown.
let diameterOptionsKey = '';
function renderDiameter() {
    const plate = settings.probeProfile.touchplateType;
    const options = toolDiameterOptions(settings.tools, units(), plate);
    const value = diameterValue();
    // the selected tool may have been removed from the list
    if (value && !options.some((o) => o.value === value)) options.push({ value, label: value, tool: settings.tool });
    const select = $('diameter');
    const key = `${units()}|${options.map((o) => o.value).join(',')}`;
    if (key !== diameterOptionsKey) {
        diameterOptionsKey = key;
        select.replaceChildren(...options.map((o) => {
            const opt = document.createElement('option');
            opt.value = o.value;
            opt.textContent = o.tool ? `${o.label} ${units()}` : o.label;
            return opt;
        }));
    }
    if (select.value !== value) select.value = value;
    $('diameter-new').placeholder = `Custom diameter (${units()})`;
    const deletable = options.length > 1 && settings.tools.some((t) => String(t[diameterKey()]) === value);
    $('diameter-delete').disabled = !deletable;
}

function renderRunPanel(command) {
    const plate = settings.probeProfile.touchplateType;
    const is3D = plate === TOUCHPLATE_TYPE_3D;
    const direction = Number(settings.probe.direction);
    $('run').hidden = ui.run !== 'open';
    $('run-title').textContent = `Probe - ${command.id}`;
    $('direction-warning').hidden = direction === 0;
    $('direction-warning').textContent = `Warning - Probing ${DIRECTION_LABELS[direction] ?? 'Unknown'} corner. Verify this is correct before starting.`;
    $('step-circuit').textContent = is3D
        ? 'Gently push the probe needle to check the circuit is triggered properly (indicated by a green light).'
        : 'Lift your touch plate to the tool to check the circuit is good (indicated by a green light), then put it back where it was.';
    $('step-hold').hidden = is3D;
    $('probe-start').disabled = ui.connectivity !== 'confirmed' || !clickable();
    $('circuit-wait').hidden = ui.connectivity === 'confirmed';
}

function renderToolLength(routine) {
    for (const input of document.querySelectorAll('[data-tl]')) {
        if (document.activeElement === input) continue;
        const v = tlValue(input.dataset.tl);
        input.value = Number.isFinite(v) ? String(v) : '';
        input.removeAttribute('aria-invalid');
    }
    if (document.activeElement !== $('tl-zrange')) $('tl-zrange').value = settings.zRange === 'other' ? 'other' : 'grbl';
    const ok = clickable() && !routine.reason;
    $('tl-here').disabled = machine.link !== 'joined' || !machine.mpos || machine.mpos.z === undefined;
    $('tl-start').disabled = !ok || ui.toolLength !== 'ready';
    $('tl-cancel').disabled = ui.toolLength === 'ready';
    $('tl-probe').disabled = !ok || ui.toolLength === 'ready' || ui.connectivity !== 'confirmed';
    $('tl-resume').disabled = !ok || ui.toolLength !== 'probed';
    const step = ui.toolLength === 'ready' ? 'Start stores the current position and spindle state, stops the spindle and raises Z.'
        : ui.toolLength === 'started' && ui.connectivity !== 'confirmed' ? 'Touch the toolsetter to check its circuit, then probe.'
            : ui.toolLength === 'started' ? 'Probe moves to the sensor and measures the tool.'
                : 'Tool length stored as global.toolchange.TOOL_OFFSET. Resume returns to where you started.';
    // a skipped switch check is said next to the buttons, not only in the preview
    $('tl-note').textContent = routine.reason ?? [routine.note, step].filter(Boolean).join(' ');
}

// ---------- Tool change mode (setter reference) ----------
// gate: the input a tap gate waits for. duringM6: offered while a program is held
// at an M6; setting Z0 or a new reference mid-program is not. read: the $# the
// widget sends by itself to fill in the Reference panel.
const TC_ACTIONS = {
    pressTest: { label: 'Setter press test', gate: TOUCH_TOOLSETTER, duringM6: true },
    zeroReference: { label: 'Z zero + setter reference', gate: TOUCH_PROBE, duringM6: false },
    reference: { label: 'Setter reference', duringM6: false },
    go: { label: 'Go to tool change', duringM6: true },
    measure: { label: 'Measure tool', duringM6: true },
    check: { label: 'Setter check', duringM6: true },
    status: { label: 'Status', duringM6: true },
    read: { label: 'Reading the offsets ($#)', duringM6: true },
};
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

// Status reports re-render several times a second: compute the blocks and their
// checks once per settings change. Settings are replaced, never changed in place.
let tcMemo = { toolChange: null, zTravel: null, problems: {}, routine: null };
const toolChangeMemo = () => {
    const z = zTravel();
    if (tcMemo.toolChange !== settings.toolChange || tcMemo.zTravel !== z) {
        tcMemo = {
            toolChange: settings.toolChange,
            zTravel: z,
            problems: toolChangeProblems(settings.toolChange, z),
            routine: toolChangeBlocks(settings.toolChange, z),
        };
    }
    return tcMemo;
};
const toolChangeRoutine = () => toolChangeMemo().routine;

const tcEnabled = (id, routine) => {
    if (routine.reason || !clickable()) return false;
    if (machine.workflowState !== 'paused') return true;
    return m6Active(ui.m6) && TC_ACTIONS[id].duringM6;
};

const REFERENCE_TEXT = {
    ok: ['OK', 'G59.3 X matches G54 Z: Measure tool can carry work Z0 over to the next tool.'],
    stale: ['Stale', 'Work Z0 changed after the reference (G59.3 X is not G54 Z), so Measure tool would stop with ALARM 5. Run Setter reference with the tool that set Z0, or Z zero + setter reference.'],
    missing: ['Missing', 'No reference is stored (G59.3 Y is not 1). Run Z zero + setter reference, or set work Z0 and run Setter reference with that tool.'],
    unknown: ['Unknown', 'Not read yet: run Status.'],
};
const mmText = (value) => (Number.isFinite(value) ? value.toFixed(3) : '—');

function renderReference() {
    const { g54, g593, tlo } = ui.reference;
    const state = referenceState(ui.reference);
    $('tc-reference').dataset.state = state;
    setText($('tc-g54z'), mmText(g54?.[2]));
    setText($('tc-r'), mmText(g593?.[2]));
    // Grbl reports [TLO:z]; FluidNC one value per axis, Z third
    setText($('tc-tlo'), mmText(tlo?.length === 1 ? tlo[0] : tlo?.[2]));
    setText($('tc-state'), REFERENCE_TEXT[state][0]);
    setText($('tc-state-note'), REFERENCE_TEXT[state][1]);
    const result = ui.tcResult;
    $('tc-result').hidden = !result;
    if (!result) return;
    setText($('tc-before'), mmText(result.before));
    setText($('tc-after'), mmText(result.after));
    setText($('tc-diff'), lengthChange(result.before, result.after));
}

// A longer tool touches the setter higher, so G54 Z rises by the difference.
const lengthChange = (before, after) => {
    if (!Number.isFinite(before)) return 'No G54 Z was read before Measure, so there is nothing to compare: run Status first next time.';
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

function renderToolChange(routine) {
    for (const b of document.querySelectorAll('[data-tc]')) b.disabled = !tcEnabled(b.dataset.tc, routine);
    const active = m6Active(ui.m6);
    const reference = referenceState(ui.reference);
    $('tc-m6').hidden = !active;
    // the M6 panel carries its own Go and Measure
    $('tc-change').hidden = active;
    if (active) {
        const msg = ui.m6.pause?.msg;
        setText($('tc-m6-title'), msg ? `Program paused at M6 (${msg})` : 'Program paused at M6');
        const locked = ui.m6.state === M6_MEASURED && !canResume(ui.m6, reference) ? ` The reference reads ${reference}: Resume program stays locked.` : '';
        setText($('tc-m6-note'), `${M6_NOTES[ui.m6.state]}${locked}`);
    }
    $('tc-resume').disabled = !canResume(ui.m6, reference) || !clickable();

    const prompt = tcPrompt();
    $('tc-prompt').hidden = !prompt;
    setText($('tc-prompt-text'), prompt ?? '');
    const touch = $('tc-touch');
    touch.dataset.touch = machine.touch;
    touch.dataset.link = portReady() ? 'on' : 'off';
    setText($('tc-touch-text'), portReady() ? TOUCH_LABELS[machine.touch] : 'No device connected');

    renderReference();
    let note = routine.reason ?? '';
    if (!note && machine.workflowState === 'paused' && !active) note = 'The program is paused, but not at an M6: resume or stop it in CNCjs first.';
    if (!note && active) note = 'Z zero and Setter reference are off while a program is paused.';
    setText($('tc-note'), note);
}

function render() {
    const plate = settings.probeProfile.touchplateType;
    const command = selectedCommand(settings);
    $('status').textContent = statusText();
    for (const b of document.querySelectorAll('[data-mode]')) setPressed(b, b.dataset.mode === settings.mode);
    // Tool change works in machine mm whatever the units
    $('units-row').hidden = machine.link === 'joined' || settings.mode === 'toolChange';
    for (const b of document.querySelectorAll('[data-units]')) setPressed(b, b.dataset.units === settings.previewUnits);

    const select = $('plate');
    if (!select.options.length) {
        select.replaceChildren(...PLATE_TYPES.map((t) => new Option(t, t)));
    }
    if (select.value !== plate) select.value = plate;

    const touch = $('touch');
    touch.dataset.touch = machine.touch;
    touch.dataset.link = portReady() ? 'on' : 'off';
    $('touch-text').textContent = portReady() ? TOUCH_LABELS[machine.touch] : 'No device connected';
    $('connectivity-test').checked = Boolean(settings.probe.connectivityTest);

    // Tool length probes a fixed toolsetter: the plate and its routines do not apply
    $('plate-row').hidden = settings.mode !== 'zero';
    $('zero').hidden = settings.mode !== 'zero';
    $('tool-length').hidden = settings.mode !== 'toolLength';
    // Tool change's tap gates are the connection test, done by the controller
    $('tool-change').hidden = settings.mode !== 'toolChange';
    $('connectivity-row').hidden = settings.mode === 'toolChange';

    renderCommands();
    $('corner-row').hidden = plate === TOUCHPLATE_TYPE_ZERO;
    for (const b of document.querySelectorAll('[data-direction]')) setPressed(b, Number(b.dataset.direction) === Number(settings.probe.direction));
    $('diameter-row').hidden = !command.tool;
    renderDiameter();
    const image = new URL(`./assets/${probeImage(plate, command.id)}`, import.meta.url).href;
    if ($('probe-image').src !== image) $('probe-image').src = image;

    const zero = zeroRoutine(settings, routineMachine());
    $('probe-open').disabled = !clickable() || Boolean(zero.reason);
    // the feeder drains long before a block of rapids ends, so Stop also stays while one is followed
    $('stop').hidden = machine.feeder !== 'busy' && ui.tcAction === 'none';
    renderRunPanel(command);

    const toolLength = toolLengthRoutine(settings);
    renderToolLength(toolLength);
    const toolChange = toolChangeRoutine();
    if (settings.mode === 'toolChange') renderToolChange(toolChange);

    renderFields();

    const message = $('message');
    message.hidden = !ui.message;
    message.className = `message alert alert-${ui.message?.kind ?? 'info'}`;
    message.textContent = ui.message?.text ?? '';

    renderCode(zero, toolLength, toolChange);
}

// Assigned only on change: CNCjs status reports re-render several times a second,
// and rewriting the text would clear a selection in the preview.
const setText = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
};
function renderCode(zero, toolLength, toolChange) {
    const assumed = machine.link === 'joined' ? '' : ` Without a machine this assumes Grbl in ${settings.previewUnits === METRIC_UNITS ? 'G21' : 'G20'}, G90.`;
    if (settings.mode === 'zero') {
        setText($('code-note'), zero.reason ?? `Sent to CNCjs when you start the probe.${assumed}`);
        setText($('gcode'), zero.lines ? zero.lines.join('\n') : '');
        return;
    }
    if (settings.mode === 'toolChange') {
        setText($('code-note'), toolChange.reason ?? 'Each button sends its block as shown, in machine mm. The controller evaluates the [#…] parameters and the o100 interlock; CNCjs passes them through.');
        // the buttons' blocks; the widget's own $# read is not one
        setText($('gcode'), toolChange.reason ? '' : Object.entries(TC_ACTIONS)
            .filter(([id]) => toolChange.blocks[id])
            .flatMap(([id, action], i) => [...(i ? [''] : []), `; ${action.label}`, ...toolChange.blocks[id]])
            .join('\n'));
        return;
    }
    setText($('code-note'), toolLength.reason ?? ['Each step sends its block. G-code expressions are evaluated by CNCjs.', toolLength.note].filter(Boolean).join(' '));
    if (toolLength.reason) {
        setText($('gcode'), '');
        return;
    }
    setText($('gcode'), [
        '; Start', ...toolLength.start,
        '', '; Probe tool length', ...toolLength.probe,
        '', '; Resume', ...toolLength.resume,
    ].join('\n'));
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
document.querySelectorAll('[data-units]').forEach((b) => b.addEventListener('click', () => update({ ...settings, previewUnits: b.dataset.units })));
$('plate').addEventListener('change', (e) => update(withPlateType(settings, e.target.value)));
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
$('diameter').addEventListener('change', (e) => {
    const value = e.target.value;
    const tool = settings.tools.find((t) => String(t[diameterKey()]) === value) ?? settings.tool;
    update(withDiameterChoice(settings, value, tool));
});
const addDiameter = () => {
    const input = $('diameter-new');
    const n = Number(input.value);
    if (!input.value.trim() || !Number.isFinite(n) || n <= 0) {
        input.setAttribute('aria-invalid', 'true');
        return;
    }
    input.removeAttribute('aria-invalid');
    input.value = '';
    const existing = settings.tools.find((t) => t[diameterKey()] === n);
    if (existing) {
        update(withDiameterChoice(settings, String(n), existing));
        return;
    }
    const tool = newTool(n, units());
    update(withDiameterChoice({ ...settings, tools: [...settings.tools, tool] }, String(n), tool));
};
$('diameter-add').addEventListener('click', addDiameter);
$('diameter-new').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addDiameter();
});
$('diameter-delete').addEventListener('click', () => update(withoutTool(settings, diameterValue(), units())));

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
    const routine = zeroRoutine(settings, routineMachine());
    if (routine.reason || ui.connectivity !== 'confirmed' || !clickable()) return;
    ui.run = 'closed';
    const sent = send(routine.lines);
    // the routine moves the head, and its Z, XYZ, XY... set work offsets with G10 L20
    if (sent) otherRoutineSent({ setsWorkZero: true });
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
    const toolLength = abortToolLengthStep(why);
    const toolChange = interruptToolChange(why, 'stop');
    if (!toolLength && !toolChange) say('Probing stopped: the machine is in feed hold. Reset or resume it from CNCjs.', 'warning');
    render();
});

// A Zero routine or a tool length step moved the head, so a parked head or an M6
// measurement no longer stands; a Zero routine also changes work offsets, so the
// last $# no longer says what G54 holds.
function otherRoutineSent({ setsWorkZero }) {
    ui.tcDone = 'none';
    ui.m6 = m6After(ui.m6, { type: 'interrupted' });
    if (!setsWorkZero) return;
    ui.reference = emptyReference();
    ui.tcResult = null;
    // read $# again once the routine has run: not queued behind it in the feeder
    ui.autoRead = 'after-routine';
}

// The wizard advances when a step is sent. A step that then does not finish (Stop,
// alarm, reset, port closed) leaves what it saves missing or stale: an unfinished
// Start goes back to ready, an unfinished Probe back to started, keeping Start's
// saved position, spindle and modes. Returns whether a step was interrupted.
function abortToolLengthStep(why) {
    if (ui.tlPending === 'none') return false;
    ui.toolLength = ui.tlPending.startsWith('start') ? 'ready' : 'started';
    ui.tlPending = 'none';
    const next = ui.toolLength === 'ready' ? 'run the tool length wizard again from Start' : 'probe the tool again; Start\'s saved position is kept';
    say(`${why} The tool length step did not finish: ${next}.`, 'warning');
    return true;
}

// A sent step is running once the feeder is busy with it and done when it drains.
function followToolLengthFeed(feeder) {
    if (feeder === 'busy' && ui.tlPending.endsWith('-sent')) ui.tlPending = ui.tlPending.replace('-sent', '-running');
    if (feeder === 'idle' && ui.tlPending.endsWith('-running')) ui.tlPending = 'none';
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
};

// No block is followed any more.
function clearToolChangeBlock() {
    ui.tcAction = 'none';
    ui.tcBlock = null;
    ui.tcGateLine = -1;
    ui.tcGateWindow = 'none';
    ui.tcGate = 'none';
}

// A tool change block that does not finish (Stop, alarm, error line, reset, port
// closed, CNCjs connection lost) stored nothing the widget can trust. kind:
// 'stop' | 'alarm' | 'error' | 'reset' | 'close' | 'disconnect'. Returns whether
// a block was interrupted.
function abortToolChangeStep(why, kind) {
    if (ui.tcAction === 'none') return false;
    const action = ui.tcAction;
    clearToolChangeBlock();
    const hint = kind === 'alarm' ? TC_ALARM_HINTS[action]?.(settings.toolChange) : null;
    say([why, `${TC_ACTIONS[action].label} did not finish.`, hint, TC_AFTER[kind]].filter(Boolean).join(' '), 'warning');
    return true;
}

// Stop, an alarm, a failed block, a reset or a lost connection: the head may not
// be where Go left it, nor G54 what Measure set, whether or not a block was running.
function interruptToolChange(why, kind) {
    ui.tcDone = 'none';
    ui.m6 = m6After(ui.m6, { type: 'interrupted' });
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
// after the next status report, which may still show the tap held. Later probe
// moves in the block, such as Z zero's setter touch, are not the tap.
function followTapGateWindow() {
    if (ui.tcGateLine < 0) return;
    const block = ui.tcBlock;
    const out = block.written > ui.tcGateLine;
    // the feeder writes the next line on the gate's ack; a last line's ack moves the block past written
    const acked = ui.tcGateLine === block.lines - 1
        ? ![BLOCK_SENT, BLOCK_WRITTEN].includes(block.phase)
        : block.written > ui.tcGateLine + 1;
    if (ui.tcGateWindow === 'none' && out) ui.tcGateWindow = 'open';
    if (ui.tcGateWindow === 'open' && acked) ui.tcGateWindow = 'closing';
}

// A tap gate block: the first touch seen while the gate is open (or in the report
// right after it closed) says which input fired. An input already touched when
// the block was sent ('held') has to read untouched first (the controller refuses
// that probe move anyway, ALARM 4). CNCjs reports status about every 250 ms, so a
// quick tap may not be seen at all.
function followToolChangeTouch(touch) {
    const gate = TC_ACTIONS[ui.tcAction]?.gate;
    if (!gate) return;
    if (ui.tcGate === 'held' && touch === TOUCH_NONE) ui.tcGate = 'waiting';
    if (!['open', 'closing'].includes(ui.tcGateWindow)) return;
    if (ui.tcGateWindow === 'closing') ui.tcGateWindow = 'closed';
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
    // a $# reply read after the block was sent
    const fresh = ui.reference.reads > ui.tcSent.reads;
    const reference = fresh ? referenceState(ui.reference) : REFERENCE_UNKNOWN;
    clearToolChangeBlock();
    // reading the offsets moves nothing
    if (action === 'read') return;
    ui.tcDone = action;
    ui.m6 = m6After(ui.m6, { type: 'done', action, reference });
    if (action === 'measure' && fresh) ui.tcResult = { before: ui.tcSent.g54z, after: ui.reference.g54?.[2] ?? null };
    const unread = fresh ? '' : ' No $# reply was seen;';
    const notOk = `${unread} the reference reads ${reference}: check the $# lines in the console.`;
    if (action === 'pressTest' && gate === 'touched') say('Setter press test passed: the toolsetter stopped Z.', 'success');
    if (action === 'pressTest' && gate === 'wrong') say('The 3D probe stopped Z, not the setter, so the setter is not proven. Run the press test again pressing only the setter plunger.', 'warning');
    if (action === 'pressTest' && ['waiting', 'held'].includes(gate)) {
        say('The press test ended without an alarm, but the widget did not see which input fired (it sees status about every 250 ms). Check the console shows [PRB:…:1], and repeat it watching the indicator if unsure.', 'info');
    }
    if (action === 'zeroReference') say(reference === 'ok' ? 'Work Z0 and setter reference stored.' : `Z zero + setter reference finished, but${notOk}`, reference === 'ok' ? 'success' : 'warning');
    if (action === 'reference') say(reference === 'ok' ? 'Setter reference stored.' : `Setter reference finished, but${notOk}`, reference === 'ok' ? 'success' : 'warning');
    if (action === 'measure') say(reference === 'ok' ? 'Tool measured: work Z0 moved with the tool length.' : `Measure tool finished, but${notOk}`, reference === 'ok' ? 'success' : 'warning');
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
    clearToolChangeBlock();
    ui.tcAction = id;
    ui.tcBlock = sentBlock(marker, lines.length);
    if (TC_ACTIONS[id].gate) {
        ui.tcGateLine = tapGateLine(lines);
        ui.tcGate = machine.touch === TOUCH_NONE ? 'waiting' : 'held';
        // what the prompt says is what was sent, whatever the settings say later
        ui.tcWait = tapGateSeconds(settings.toolChange);
    }
    ui.tcSent = { reads: ui.reference.reads, g54z: ui.reference.g54?.[2] ?? null };
    return true;
}

const toolChangeStep = (id) => {
    const routine = toolChangeRoutine();
    if (!tcEnabled(id, routine) || !startBlock(id, routine.blocks[id])) return;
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
// port and after a Zero routine changed work offsets. It waits for the controller
// settings, which say whether $# is in inches ($13). Returns whether it sent.
function readOffsetsIfDue() {
    // a Zero routine is read after once the machine was seen moving and is Idle again
    if (ui.autoRead === 'after-routine' && machine.activeState && machine.activeState !== 'Idle') ui.autoRead = 'routine-running';
    if (ui.autoRead === 'routine-running' && machine.activeState === 'Idle') ui.autoRead = 'due';
    if (settings.mode !== 'toolChange' || ui.autoRead !== 'due' || !machine.settings || !clickable()) return false;
    // CNCjs sends no workflow:state when a port is opened again: null is idle
    if (![null, 'idle'].includes(machine.workflowState) && !m6Active(ui.m6)) return false;
    if (!startBlock('read', READ_OFFSETS)) return false;
    ui.autoRead = 'done';
    return true;
}
document.querySelectorAll('[data-tc]').forEach((b) => b.addEventListener('click', () => toolChangeStep(b.dataset.tc)));
$('tc-resume').addEventListener('click', () => {
    if (!link || !canResume(ui.m6, referenceState(ui.reference)) || !clickable()) return;
    // what CNCjs's own toolbar Resume sends
    link.command('gcode:resume');
    ui.m6 = m6After(ui.m6, { type: 'resume' });
    ui.tcDone = 'none';
    say('Program resumed.', 'info');
    render();
});

// Grbl, grblHAL and FluidNC greet with this after a reset (Ctrl-X).
const RESET_BANNER = /^Grbl(HAL)? \d/i;

// data-tl: 'x' | 'y' | 'z' (sensor location) | 'safeZ', all machine mm
const tlValue = (key) => (key === 'safeZ' ? settings.safeZ : settings.toolChangePosition[key]);
const withTlValue = (key, n) => (key === 'safeZ'
    ? { ...settings, safeZ: n }
    : { ...settings, toolChangePosition: { ...settings.toolChangePosition, [key]: n } });
document.querySelectorAll('[data-tl]').forEach((input) => input.addEventListener('input', () => {
    const text = input.value.trim();
    const n = Number(text);
    if (!text || !Number.isFinite(n)) {
        input.setAttribute('aria-invalid', 'true');
        return;
    }
    input.removeAttribute('aria-invalid');
    update(withTlValue(input.dataset.tl, n));
}));
document.querySelectorAll('[data-tl]').forEach((input) => input.addEventListener('focusout', () => render()));
$('tl-zrange').addEventListener('change', (e) => update({ ...settings, zRange: e.target.value }));
$('tl-here').addEventListener('click', () => {
    // status MPos is in report units: inches when $13=1
    const scale = reported().$13 === '1' ? 25.4 : 1;
    const at = (axis) => Number((Number(machine.mpos?.[axis]) * scale).toFixed(3));
    const position = { x: at('x'), y: at('y'), z: at('z') };
    if (![position.x, position.y, position.z].every(Number.isFinite)) return;
    update({ ...settings, toolChangePosition: position });
});
const toolLengthStep = (step) => {
    const routine = toolLengthRoutine(settings);
    if (routine.reason || !clickable()) return;
    const context = toolchangeContext(machine.parserstate);
    if (step === 'start') {
        if (ui.toolLength !== 'ready' || !send(routine.start, context)) return;
        ui.toolLength = 'started';
        ui.tlPending = 'start-sent';
        restartConnectivityTest();
        say('Tool probe initiated.', 'info');
    }
    if (step === 'probe') {
        if (ui.connectivity !== 'confirmed' || !send(routine.probe, context)) return;
        ui.toolLength = 'probed';
        ui.tlPending = 'probe-sent';
        say('Probing tool length.', 'info');
    }
    if (step === 'resume') {
        if (!send(routine.resume, context)) return;
        ui.toolLength = 'ready';
        ui.tlPending = 'none';
        say('Returning to the starting position.', 'info');
    }
    // the wizard moves the head (it leaves G54 alone)
    otherRoutineSent({ setsWorkZero: false });
    render();
};
$('tl-start').addEventListener('click', () => toolLengthStep('start'));
$('tl-probe').addEventListener('click', () => toolLengthStep('probe'));
$('tl-resume').addEventListener('click', () => toolLengthStep('resume'));
// Leaves the wizard without sending anything, so Start can store a new position.
$('tl-cancel').addEventListener('click', () => {
    ui.toolLength = 'ready';
    ui.tlPending = 'none';
    say(null);
    render();
});

// ---------- CNCjs ----------
function onCncjs(name, ...args) {
    if (name === 'link') {
        const [state, message] = args;
        machine = { ...machine, link: state, linkMessage: message };
        // while the socket is down CNCjs's writes and acks for a block are lost
        if (state !== 'joined' && ui.tcAction !== 'none') interruptToolChange('The connection to CNCjs was lost.', 'disconnect');
    }
    if (name === 'serialport:open') {
        machine = { ...machine, portState: 'open' };
        ui.autoRead = 'due';
        // the port was opened again under a block: its acks went to the old connection
        if (ui.tcAction !== 'none') interruptToolChange('The port was opened again.', 'disconnect');
    }
    if (name === 'serialport:close') {
        // nothing CNCjs or the controller said about the closed port stands
        machine = { ...machine, portState: 'closed', activeState: null, touch: TOUCH_NONE, workflowState: null, sender: null, feeder: 'idle', feederQueue: 0 };
        abortToolLengthStep('The port closed.');
        abortToolChangeStep('The port closed.', 'close');
        ui.m6 = m6After(ui.m6, { type: 'reset' });
        ui.reference = emptyReference();
        ui.tcDone = 'none';
        ui.tcResult = null;
    }
    if (name === 'controller:settings') {
        machine = { ...machine, settings: args[1] ?? { settings: {} } };
        syncMachineStore();
    }
    if (name === 'controller:state') {
        const [type, state] = args;
        machine = {
            ...machine,
            type,
            activeState: state?.status?.activeState ?? null,
            mpos: state?.status?.mpos ?? {},
            modalUnits: state?.parserstate?.modal?.units,
            distance: state?.parserstate?.modal?.distance,
            parserstate: state?.parserstate ?? null,
            touch: touchFromPinState(state?.status?.pinState),
        };
        setMachinePosition(machine.mpos);
        const watching = ui.run === 'open' || ui.toolLength === 'started';
        if (watching) ui.connectivity = connectivityAfter({ connectivityTest: settings.probe.connectivityTest, confirmed: ui.connectivity, touch: machine.touch });
        followToolChangeTouch(machine.touch);
    }
    if (name === 'controller:state' && machine.activeState === 'Alarm') {
        abortToolLengthStep('The machine went into alarm.');
        interruptToolChange('The machine went into alarm.', 'alarm');
    }
    if (name === 'controller:state') followToolChangeBlock({ type: 'state', activeState: machine.activeState });
    if (name === 'serialport:write') {
        // every line written to the controller; only the followed block's matter
        if (ui.tcAction === 'none' || !followToolChangeBlock({ type: 'write', context: args[1] })) return;
    }
    if (name === 'serialport:read') {
        // every controller line comes here: $# offsets, alarms, errors, the reset
        // banner, acks and the status report a followed block asks for
        const line = String(args[0] ?? '').trim();
        const reference = referenceAfter(ui.reference, line, mmPerReportUnit());
        // an alarm, whatever raised it, or a line of a followed block that failed
        const alarm = /^ALARM:/i.test(line);
        const failed = /^error:/i.test(line);
        const fault = alarm || (failed && ui.tcAction !== 'none');
        const tlFault = failed && ui.tlPending !== 'none';
        const reset = RESET_BANNER.test(line);
        const drained = feederDrainedBy(line);
        if (reference === ui.reference && !fault && !tlFault && !reset && !drained && ui.tcAction === 'none') return;
        ui.reference = reference;
        // before the drain below, which would take a failed last line for a finished step
        if (tlFault) abortToolLengthStep(`The controller answered "${line}".`);
        if (drained) {
            machine = { ...machine, feeder: 'idle', feederQueue: 0 };
            followToolLengthFeed(machine.feeder);
        }
        if (fault) interruptToolChange(`The controller answered "${line}".`, alarm ? 'alarm' : 'error');
        else followToolChangeBlock({ type: 'read', line });
        if (reset) {
            abortToolLengthStep('The controller was reset.');
            interruptToolChange('The controller was reset.', 'reset');
        }
    }
    if (name === 'workflow:state') machine = { ...machine, workflowState: args[0] };
    if (name === 'sender:status') machine = { ...machine, sender: args[0] ?? null };
    if (name === 'workflow:state' || name === 'sender:status') {
        ui.m6 = m6After(ui.m6, { type: 'observe', workflowState: machine.workflowState, pause: m6PauseOf(machine.workflowState, machine.sender) });
    }
    if (name === 'feeder:status') {
        const status = args[0] ?? {};
        const queue = Number(status.queue) || 0;
        machine = { ...machine, feeder: queue > 0 || status.pending ? 'busy' : 'idle', feederQueue: queue };
        followToolLengthFeed(machine.feeder);
    }
    readOffsetsIfDue();
    render();
}

function usePort(port) {
    if (port === machine.port && link) return;
    if (link) link.close();
    link = null;
    ui.run = 'closed';
    ui.toolLength = 'ready';
    ui.tlPending = 'none';
    // another machine: nothing read or measured on this one carries over
    clearToolChangeBlock();
    ui.tcDone = 'none';
    ui.tcResult = null;
    ui.reference = emptyReference();
    ui.m6 = initialM6();
    ui.autoRead = 'due';
    machine = { ...NO_MACHINE, port, link: port ? 'connecting' : 'no-port' };
    syncMachineStore();
    setMachinePosition({});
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

syncMachineStore();
render();
