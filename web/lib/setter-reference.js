// Tool change mode: the setter-reference workflow, kept apart from the page so it
// can be tested without a browser.
//
// Work Z0 lives in the active work coordinate system (G54-G59; #5220 is 1-6 and
// its Z offset is #[5203 + #5220 * 20]). The setter reference R = setter trigger
// - work Z0 lives in G59.3 Z, with a copy of work Z0 in G59.3 X and G59.3 Y set
// to #5220 (1-6) marking which WCS the reference belongs to. Measuring a new tool
// shifts the Z of every WCS G54-G59 by the length difference (setter trigger - R
// - active WCS Z), so the active WCS Z becomes setter trigger - R (G10 L2 P0) and
// the other WCSs stay right for the new tool. Every motion block
// saves the controller's unit mode (#<_metric>) before switching to G21 and
// restores G20/G21 at the end. The safety logic stays in the controller's G-code:
// the o-word interlock in Measure, the trigger height latched in #5063, and the
// tap gate, a slow G38.2 creep up that ends in ALARM 5 unless the probe or setter
// is touched (CNCjs polls status about every 250 ms, so the page could miss a
// quick tap).

// Machine-coordinate mm and mm/min.
export const DEFAULT_TOOL_CHANGE = Object.freeze({
    setterX: -531.006,
    setterY: -150.781,
    // every XY move happens at travelZ; the swap and the setter search start at swapZ
    travelZ: -5,
    swapZ: -85,
    setterSearch: 265,
    setterFeed: 800,
    stockSearch: 20,
    stockFeed: 150,
    slowFeed: 30,
    backOff: 2,
    tapGate: 5,
    tapGateFeed: 10,
});

// Fixed parts of the validated macros.
// The slow touch searches this far below the back-off point.
export const SLOW_TOUCH = 5;
// Setter press test: machine Z it starts the tap gate from, at the current XY.
export const PRESS_TEST_Z = -12;
// Z travel when the controller does not report $132 (this machine's FluidNC).
export const DEFAULT_Z_TRAVEL = 356;

// One number per G-code word: at most 3 decimals, no exponent, no "-0".
const n = (value) => String(Number(value.toFixed(3)));
const MAX_VALUE = 100000;
// Measure's interlock moves this far up from the travel Z (G91 G38.2 Z0.1).
export const INTERLOCK_RISE = 0.1;

// -> { [key]: message } for every setting that is wrong; {} when all are usable.
// zTravel: machine Z runs from -zTravel (bottom) up to 0 (the Z switch). Values
// are checked as sent, rounded to 3 decimals.
export const toolChangeProblems = (tc, zTravel = DEFAULT_Z_TRAVEL) => {
    const problems = {};
    const v = {};
    for (const key of Object.keys(DEFAULT_TOOL_CHANGE)) {
        if (!Number.isFinite(tc[key])) problems[key] = 'Enter a number.';
        // no machine is this large; also keeps toFixed() from writing an exponent
        else if (Math.abs(tc[key]) >= MAX_VALUE) problems[key] = `Must be less than ${MAX_VALUE}.`;
        else v[key] = Number(tc[key].toFixed(3));
    }
    const top = -INTERLOCK_RISE;
    if (!problems.travelZ && v.travelZ > top) problems.travelZ = `Must be at or below machine Z ${top}: Measure's interlock moves ${INTERLOCK_RISE} mm up from it.`;
    for (const key of ['travelZ', 'swapZ']) {
        if (problems[key]) continue;
        if (v[key] > 0) problems[key] = 'Must be at or below machine Z 0.';
        else if (v[key] < -zTravel) problems[key] = `Must be at or above the bottom of Z travel (${-zTravel}).`;
    }
    if (!problems.travelZ && !problems.swapZ && v.swapZ > v.travelZ) problems.swapZ = 'Must be at or below the travel Z.';
    for (const key of ['setterSearch', 'setterFeed', 'stockSearch', 'stockFeed', 'slowFeed', 'backOff', 'tapGate', 'tapGateFeed']) {
        if (!problems[key] && v[key] <= 0) problems[key] = 'Must be more than 0.';
    }
    // compared as sent, 3 decimals: binary floats would reject an exact boundary
    const searchRoom = Number((v.swapZ + zTravel).toFixed(3));
    if (!problems.setterSearch && !problems.swapZ && v.setterSearch > searchRoom) {
        problems.setterSearch = `Must end inside Z travel: from the swap Z (${v.swapZ}) at most ${searchRoom} mm.`;
    }
    if (!problems.backOff && v.backOff >= SLOW_TOUCH) problems.backOff = `Must be less than the ${SLOW_TOUCH} mm slow touch, or the slow touch cannot reach.`;
    if (!problems.tapGate && PRESS_TEST_Z + v.tapGate >= 0) problems.tapGate = `Must be less than ${-PRESS_TEST_Z} mm: the press test creeps up from machine Z ${PRESS_TEST_Z}.`;
    return problems;
};

// The tap gate's longest wait in seconds: it creeps tapGate mm at tapGateFeed mm/min.
export const tapGateSeconds = (tc) => Math.round((tc.tapGate / tc.tapGateFeed) * 60);

// Index of a block's tap gate (a G38.2 creep up that is not an o-word interlock), or -1.
export const tapGateLine = (lines) => lines.findIndex((line, i) => /^G91 G38\.2 Z\d/.test(line) && !/^o\d+\s+if\b/i.test(lines[i - 1] ?? ''));

// Index of a block's setter search (a relative G38.2 down from the swap Z), or -1.
export const setterSearchLine = (lines) => lines.findIndex((line) => /^G91 G38\.2 Z-/.test(line));

export const WCS_NAMES = Object.freeze(['G54', 'G55', 'G56', 'G57', 'G58', 'G59']);

// Controller-side save/restore of G20/G21, WCS bounds guard, and active WCS Z lookup.
const SAVE_UNITS = '#<_probe_metric>=#<_metric>';
const RESTORE_UNITS = 'G[20 + #<_probe_metric>]';
// #5220 is 1..6 for G54..G59; WCS offsets are 20 apart (#5223, #5243, ..., #5323).
const ACTIVE_WCS_Z = '#[5203 + #5220 * 20]';
const WCS_GUARD = ['o100 if [[#5220 LT 1] OR [#5220 GT 6]]', `G91 G38.2 Z${n(INTERLOCK_RISE)} F10`, 'o100 endif', 'G90'];
// Measure: the length difference, worked out once from the latched setter trigger
// before any offset is written. The active WCS Z is set first, to setter trigger -
// R, so an abort after any write leaves it unequal to the G59.3 X copy and the
// interlock refuses a retry that would shift the other WCSs twice. Then every WCS
// of G54-G59 (P1-P6) gets the difference times [#5220 NE n]: the active one adds 0.
// No o-word branch here, so a Stop or lost connection never leaves FluidNC
// skipping lines. The copy is refreshed last.
const TOOL_DELTA = '#<_probe_tool_delta>';
const SHIFT_ALL_WCS_Z = [
    `${TOOL_DELTA}=[#5063 - #5383 - ${ACTIVE_WCS_Z}]`,
    'G10 L2 P0 Z[#5063 - #5383]',
    ...WCS_NAMES.map((_, i) => `G10 L2 P${i + 1} Z[#${5223 + i * 20} + ${TOOL_DELTA} * [#5220 NE ${i + 1}]]`),
];

// Volatile FluidNC global parameter used to confirm the controller did not reboot
// since the last Setter press test (only set when pressTest passes, never by 3D probes).
export const SETTER_MARKER_PARAM = '#<_cncjs_setter_ok>';
export const setterMarkerAssign = (token) => `${SETTER_MARKER_PARAM}=${token}`;
export const VERIFY_SETTER_AND_READ = [
    `o100 if [EXISTS[${SETTER_MARKER_PARAM}]]`,
    `D${SETTER_MARKER_PARAM}`,
    'o100 endif',
    '$#',
];

// Parses FluidNC's `D<expr>` debug output (`[MSG:INFO: Value is 123456.000]`) -> number or null.
const DEBUG_VALUE = /^\[MSG:INFO:\s*Value is ([^\]]+)\]$/i;
export const parseDebugValue = (line) => {
    const match = DEBUG_VALUE.exec(String(line ?? '').trim());
    if (!match) return null;
    const text = match[1].trim();
    if (text === '') return null;
    const value = Number(text);
    return Number.isFinite(value) ? value : null;
};

// True when a manually sent G-code line sets modal G20 (inches), ignoring Grbl/FluidNC
// `$` commands (such as non-modal `$J=G91 G20` jogs or `$N0=G20`), comments `(...)`/`;...`,
// and lines that also contain G21.
export const isManualG20 = (line) => {
    const code = String(line ?? '')
        .split(/\r?\n/)
        .map((part) => part.replace(/\([^)\r\n]*\)|;[^\r\n]*/g, '').trim())
        .filter((part) => part && !part.startsWith('$'))
        .join('\n');
    if (!code) return false;
    if (/(^|[^A-Z])G0*21(?![0-9.])/i.test(code)) return false;
    return /(^|[^A-Z])G0*20(?![0-9.])/i.test(code);
};

// The blocks each action sends. restoreUnits: 'none' | 'G20' (when an earlier
// aborted block left a G20 machine in G21, restore G20 directly). -> { blocks } or { reason }.
export const toolChangeBlocks = (tc, zTravel = DEFAULT_Z_TRAVEL, { restoreUnits = 'none' } = {}) => {
    const problems = Object.entries(toolChangeProblems(tc, zTravel));
    if (problems.length) {
        const [key, message] = problems[0];
        return { reason: `Tool change setting ${TOOL_CHANGE_LABELS[key]}: ${message}` };
    }
    const travel = `G53 G0 Z${n(tc.travelZ)}`;
    const overSetter = [travel, `G53 G0 X${n(tc.setterX)} Y${n(tc.setterY)}`, `G53 G0 Z${n(tc.swapZ)}`];
    const slowTouch = [`G0 Z${n(tc.backOff)}`, `G38.2 Z-${n(SLOW_TOUCH)} F${n(tc.slowFeed)}`];
    // relative from swapZ; #5063 latches the slow trigger height
    const setterTouch = [`G91 G38.2 Z-${n(tc.setterSearch)} F${n(tc.setterFeed)}`, ...slowTouch, 'G90'];
    const storeReference = `G10 L2 P9 X${ACTIVE_WCS_Z} Y#5220 Z[#5063 - ${ACTIVE_WCS_Z}]`;
    const tapGate = `G91 G38.2 Z${n(tc.tapGate)} F${n(tc.tapGateFeed)}`;
    const save = restoreUnits === 'G20' ? [] : [SAVE_UNITS];
    const restore = restoreUnits === 'G20' ? 'G20' : RESTORE_UNITS;
    const statusModal = restoreUnits === 'G20' ? 'G20 G94 G90 G49' : 'G94 G90 G49';
    return {
        blocks: {
            pressTest: ['M5', ...save, 'G21 G94 G90 G49', `G53 G0 Z${n(PRESS_TEST_Z)}`, tapGate, 'G90 G0', restore],
            zeroReference: [
                'M5', ...save, 'G21 G94 G90 G49',
                ...WCS_GUARD,
                tapGate, 'G4 P2',
                `G38.2 Z-${n(tc.stockSearch)} F${n(tc.stockFeed)}`, ...slowTouch, 'G90',
                'G10 L2 P0 Z[#5063]',
                ...overSetter, ...setterTouch,
                storeReference, travel, restore, '$#',
            ],
            reference: ['M5', ...save, 'G21 G94 G90 G49', travel, ...WCS_GUARD, ...overSetter.slice(1), ...setterTouch, storeReference, travel, restore, '$#'],
            go: ['M5', ...save, 'G21 G94 G90 G49', ...overSetter, restore],
            measure: [
                'M5', ...save, 'G21 G94 G90 G49', travel,
                // interlock: ALARM 5 when active WCS is outside G54-G59, active WCS Z changed since the reference, or reference is missing / for another WCS
                `o100 if [[#5220 LT 1] OR [#5220 GT 6] OR [#5381 NE ${ACTIVE_WCS_Z}] OR [#5382 NE #5220]]`, `G91 G38.2 Z${n(INTERLOCK_RISE)} F10`, 'o100 endif', 'G90',
                ...overSetter.slice(1), ...setterTouch,
                ...SHIFT_ALL_WCS_Z, `G10 L2 P9 X${ACTIVE_WCS_Z}`, travel, restore, '$#',
            ],
            check: ['M5', ...save, 'G21 G94 G90 G49', ...overSetter, ...setterTouch.slice(0, -1), ...slowTouch, ...slowTouch, 'G90', travel, restore],
            // no $G: CNCjs hides its ok and the feeder would wait forever; restores G20 only after an aborted G20 block
            status: [statusModal, 'G0', '$/probe', '$#'],
        },
    };
};

export const TOOL_CHANGE_LABELS = {
    setterX: 'Setter X',
    setterY: 'Setter Y',
    travelZ: 'Travel Z',
    swapZ: 'Swap Z',
    setterSearch: 'Setter search',
    setterFeed: 'Setter search feed',
    stockSearch: 'Stock search',
    stockFeed: 'Stock search feed',
    slowFeed: 'Slow touch feed',
    backOff: 'Back-off',
    tapGate: 'Tap gate',
    tapGateFeed: 'Tap gate feed',
};

// ---------- following a sent block to its end ----------
//
// CNCjs's feeder is no measure of a block's end: it writes the next line as soon
// as the controller acks the last one, and Grbl acks a move once it is planned,
// so a block of rapids drains within a status tick (feeder:status, sent every
// 250 ms and only on change, may never show it busy) while the machine is still
// moving. Instead the widget tags the block's feeder context with a marker and:
// sent -> written (CNCjs reported writing every line, serialport:write carrying
// the marker) -> confirming (the next `ok`, the ack of the last line; the page
// then asks for a status report) -> moving (a report after the ack is not Idle)
// -> done (Idle). A report after the ack that is already Idle is done at once.
// Every serialport:read after the ack was read from the controller after it, so
// the status it reports is the machine's state after the last line.
export const BLOCK_SENT = 'sent';
export const BLOCK_WRITTEN = 'written';
export const BLOCK_CONFIRMING = 'confirming';
export const BLOCK_MOVING = 'moving';
export const BLOCK_DONE = 'done';

// The key a block's context carries (CNCjs hands it back in serialport:write).
export const BLOCK_MARKER = 'cncjsProbeBlock';

export const sentBlock = (marker, lines) => ({ marker, lines, written: 0, phase: BLOCK_SENT });

// A raw Grbl status report, `<Idle|MPos:…>` (1.1) or `<Idle,MPos:…>` (0.9) -> its state.
const STATUS_REPORT = /^<([A-Za-z]+)[|,:>]/;
export const statusReportState = (line) => STATUS_REPORT.exec(String(line ?? '').trim())?.[1] ?? null;

// event: { type: 'write', context } for serialport:write; { type: 'read', line } for
// serialport:read; { type: 'state', activeState } for controller:state.
export const blockAfter = (block, event) => {
    if (event.type === 'write' && block.phase === BLOCK_SENT && event.context?.[BLOCK_MARKER] === block.marker) {
        const written = block.written + 1;
        return { ...block, written, phase: written >= block.lines ? BLOCK_WRITTEN : BLOCK_SENT };
    }
    if (event.type === 'read' && block.phase === BLOCK_WRITTEN && /^ok\b/i.test(event.line)) {
        return { ...block, phase: BLOCK_CONFIRMING };
    }
    if (event.type === 'read' && [BLOCK_CONFIRMING, BLOCK_MOVING].includes(block.phase)) {
        const report = STATUS_REPORT.exec(event.line);
        if (report) return { ...block, phase: report[1] === 'Idle' ? BLOCK_DONE : BLOCK_MOVING };
    }
    if (event.type === 'state' && [BLOCK_CONFIRMING, BLOCK_MOVING].includes(block.phase)) {
        // an Idle that CNCjs emits before the report asked for may predate the ack
        if (block.phase === BLOCK_MOVING && event.activeState === 'Idle') return { ...block, phase: BLOCK_DONE };
        if (event.activeState && event.activeState !== 'Idle') return { ...block, phase: BLOCK_MOVING };
    }
    return block;
};

// ---------- the controller's $# reply ----------

// Grbl reports `[G54:x,y,z]`..`[G59:x,y,z]`, `[G59.3:x,y,z]` and `[TLO:z]`
// (FluidNC: `[TLO:x,y,z]`), in report units ($13). -> { name, values } or null.
const OFFSET_LINE = /^\[(G5[4-9]|G59\.3|TLO):([^\]]+)\]$/;
export const parseOffsetLine = (line) => {
    const match = OFFSET_LINE.exec(String(line).trim());
    if (!match) return null;
    const values = match[2].split(',').map((v) => (v.trim() === '' ? NaN : Number(v)));
    if (!values.every(Number.isFinite)) return null;
    return { name: match[1], values };
};

// What the last $# said, in mm. wcs: { G54..G59: [x, y, z] }; g593: [x, y, z] | null;
// tlo: number[] | null; reads counts the G59.3 lines seen, so a step can tell a reading came after it.
export const emptyReference = () => ({ wcs: {}, g593: null, tlo: null, reads: 0 });

// -> the reference after one controller line (the same object when it is not a
// $# line). mmPerUnit is 25.4 when the controller reports inches ($13=1).
export const referenceAfter = (reference, line, mmPerUnit = 1) => {
    const parsed = parseOffsetLine(line);
    if (!parsed) return reference;
    const scaled = parsed.values.map((v) => v * mmPerUnit);
    if (WCS_NAMES.includes(parsed.name)) return { ...reference, wcs: { ...reference.wcs, [parsed.name]: scaled } };
    if (parsed.name === 'G59.3') return { ...reference, g593: scaled, reads: reference.reads + 1 };
    return { ...reference, tlo: scaled };
};

const sameAt3 = (a, b) => Number(a.toFixed(3)) === Number(b.toFixed(3));

export const REFERENCE_OK = 'ok';
export const REFERENCE_STALE = 'stale';
export const REFERENCE_WRONG_WCS = 'wrong-wcs';
export const REFERENCE_MISSING = 'missing';
export const REFERENCE_UNKNOWN = 'unknown';

// Which WCS (G54..G59) the stored reference belongs to (G59.3 Y = 1..6), or null.
export const referenceWcs = (reference) => {
    const { g593 } = reference;
    if (!g593 || g593.length < 3) return null;
    const index = Math.round(g593[1]);
    // an inch report rounds Y=1..6 mm to 0.0394..0.2362 in, within 0.005 mm after scaling
    if (index < 1 || index > WCS_NAMES.length || Math.abs(g593[1] - index) >= 0.005) return null;
    return WCS_NAMES[index - 1];
};

// -> 'unknown' (not read yet, or activeWcs not confirmed) | 'missing' (G59.3 Y is not 1..6) |
// 'wrong-wcs' (activeWcs outside G54-G59, or stored for a different WCS than activeWcs) |
// 'stale' (G59.3 X is not active WCS Z, to 3 decimals) | 'ok'
export const referenceState = (reference, activeWcs) => {
    const { wcs, g593 } = reference;
    if (!g593 || g593.length < 3 || !activeWcs) return REFERENCE_UNKNOWN;
    if (!WCS_NAMES.includes(activeWcs)) return REFERENCE_WRONG_WCS;
    const storedWcs = referenceWcs(reference);
    const target = wcs[activeWcs];
    if (!storedWcs) return target && target.length >= 3 ? REFERENCE_MISSING : REFERENCE_UNKNOWN;
    if (storedWcs !== activeWcs) return REFERENCE_WRONG_WCS;
    if (!target || target.length < 3) return REFERENCE_UNKNOWN;
    if (!sameAt3(g593[0], target[2])) return REFERENCE_STALE;
    return REFERENCE_OK;
};

// ---------- M6: a program paused for a tool change ----------
//
// CNCjs (Tool Change Policy "Ignore M6 commands") comments the M6 out, pauses the
// workflow and holds its sender with { data: 'M6', msg }. Its sender:status
// reports that as { hold: true, holdReason: { data: 'M6', msg }, sent }.
//
// none -> paused (program held at an M6) -> parked (Go finished: the head is at
// the swap Z) -> measured (Measure finished with the reference ok) -> resumed.
// Sending Go or Measure, a failed Measure or an interruption goes back to paused.
// Resume is only offered from measured.
export const M6_NONE = 'none';
export const M6_PAUSED = 'paused';
export const M6_PARKED = 'parked';
export const M6_MEASURED = 'measured';
export const M6_RESUMED = 'resumed';

const M6_ACTIVE = [M6_PAUSED, M6_PARKED, M6_MEASURED];

export const initialM6 = () => ({ state: M6_NONE, pause: null });
export const m6Active = (m6) => M6_ACTIVE.includes(m6.state);

// -> { line, msg, name, total } when CNCjs holds the program at an M6, else null.
// `line`, `msg`, `name` and `total` tell one M6 pause from another across reloads.
export const m6PauseOf = (workflowState, sender) => {
    if (workflowState !== 'paused' || !sender?.hold || sender.holdReason?.data !== 'M6') return null;
    return {
        line: sender.sent ?? null,
        msg: String(sender.holdReason.msg ?? ''),
        name: typeof sender.name === 'string' ? sender.name : null,
        total: Number.isFinite(sender.total) ? sender.total : null,
    };
};

// event: { type: 'observe', workflowState, pause, senderStatus } after workflow:state
// or sender:status (senderStatus: 'pending' | 'seen'); { type: 'sent', action };
// { type: 'done', action, reference }; { type: 'resume' }; { type: 'interrupted' } on
// Stop, an alarm, a failed line, a controller reset or another routine moving the head;
// { type: 'reset' } when the port closes.
export const m6After = (m6, event) => {
    if (event.type === 'reset') return initialM6();
    // the head may not be where Go left it, nor work Z what Measure set: start over
    if (event.type === 'interrupted') return m6Active(m6) ? { ...m6, state: M6_PAUSED } : m6;
    if (event.type === 'observe') {
        const { workflowState, pause, senderStatus = 'pending' } = event;
        if (pause) {
            // a pause CNCjs reported without a line count is never known to be the same one
            const samePause = pause.line !== null
                && m6.pause?.line === pause.line
                && m6.pause?.msg === pause.msg
                && (m6.pause?.name ?? null) === (pause.name ?? null)
                && (m6.pause?.total ?? null) === (pause.total ?? null)
                && (m6Active(m6) || m6.state === M6_RESUMED);
            // still held at the pause just resumed: CNCjs has not said running yet
            return samePause ? { ...m6, pause } : { state: M6_PAUSED, pause };
        }
        // stopped, or the program ended
        if (workflowState === 'idle') return initialM6();
        // sender:status arrived and confirmed this pause is not an M6 hold (e.g. M0 or manual pause)
        if (workflowState === 'paused' && senderStatus === 'seen') return initialM6();
        // resumed from CNCjs's own toolbar
        if (workflowState === 'running' && m6Active(m6)) return { ...m6, state: M6_RESUMED };
        return m6;
    }
    if (!m6Active(m6)) return m6;
    // the head leaves the swap position, and a new measurement is needed
    if (event.type === 'sent' && ['go', 'measure'].includes(event.action)) return { ...m6, state: M6_PAUSED };
    if (event.type === 'done' && event.action === 'go') return { ...m6, state: M6_PARKED };
    // Measure ends at the travel Z, measured or not
    if (event.type === 'done' && event.action === 'measure') {
        return { ...m6, state: event.reference === REFERENCE_OK ? M6_MEASURED : M6_PAUSED };
    }
    if (event.type === 'resume' && m6.state === M6_MEASURED) return { ...m6, state: M6_RESUMED };
    return m6;
};

export const canResume = (m6, reference) => m6.state === M6_MEASURED && reference === REFERENCE_OK;
