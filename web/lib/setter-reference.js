// Tool change mode: the setter-reference workflow, kept apart from the page so it
// can be tested without a browser.
//
// Work Z0 lives in G54 Z. The setter reference R = setter trigger - G54 Z lives in
// G59.3 Z, with a copy of G54 Z in G59.3 X and G59.3 Y = 1 marking that a
// reference was stored. Measuring a new tool sets G54 Z = setter trigger - R. The
// safety logic stays in the controller's G-code: the o-word interlock in Measure,
// the trigger height latched in #5063, and the tap gate, a slow G38.2 creep up
// that ends in ALARM 5 unless the probe or setter is touched (CNCjs polls status
// about every 250 ms, so the page could miss a quick tap).
//
// With the default settings every block equals one of the macros validated on
// the machine (test/fixtures/setter-macros), comments removed.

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

// Index of a block's tap gate (a G38.2 creep up), or -1.
export const tapGateLine = (lines) => lines.findIndex((line) => /^G91 G38\.2 Z\d/.test(line));

// Index of a block's setter search (a relative G38.2 down from the swap Z), or -1.
export const setterSearchLine = (lines) => lines.findIndex((line) => /^G91 G38\.2 Z-/.test(line));

// The blocks each action sends. -> { blocks: { [action]: lines } } or { reason }.
export const toolChangeBlocks = (tc, zTravel = DEFAULT_Z_TRAVEL) => {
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
    const storeReference = 'G10 L2 P9 X[#5223] Y1 Z[#5063 - #5223]';
    const tapGate = `G91 G38.2 Z${n(tc.tapGate)} F${n(tc.tapGateFeed)}`;
    return {
        blocks: {
            pressTest: ['M5', 'G21 G94 G90 G49', `G53 G0 Z${n(PRESS_TEST_Z)}`, tapGate, 'G90 G0'],
            zeroReference: [
                'M5', 'G21 G94 G90 G49 G54',
                tapGate, 'G4 P2',
                `G38.2 Z-${n(tc.stockSearch)} F${n(tc.stockFeed)}`, ...slowTouch, 'G90',
                'G10 L2 P1 Z[#5063]',
                ...overSetter, ...setterTouch,
                storeReference, travel, '$#',
            ],
            reference: ['M5', 'G21 G94 G90 G49 G54', ...overSetter, ...setterTouch, storeReference, travel, '$#'],
            go: ['M5', 'G21 G94 G90 G49', ...overSetter],
            measure: [
                'M5', 'G21 G94 G90 G49 G54', travel,
                // interlock: ALARM 5 when G54 Z changed since the reference, or none was stored
                'o100 if [[#5381 NE #5223] OR [#5382 NE 1]]', 'G91 G38.2 Z0.1 F10', 'o100 endif', 'G90',
                ...overSetter.slice(1), ...setterTouch,
                'G10 L2 P1 Z[#5063 - #5383]', 'G10 L2 P9 X[#5223]', travel, '$#',
            ],
            check: ['M5', 'G21 G94 G90 G49', ...overSetter, ...setterTouch.slice(0, -1), ...slowTouch, ...slowTouch, 'G90', travel],
            // no $G: CNCjs hides its ok and the feeder would wait forever
            status: ['G21 G94 G90 G49', 'G0', '$/probe', '$#'],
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

// Grbl reports `[G54:x,y,z]`, `[G59.3:x,y,z]` and `[TLO:z]` (FluidNC: `[TLO:x,y,z]`),
// in report units ($13). -> { name, values } or null for any other line.
const OFFSET_LINE = /^\[(G54|G59\.3|TLO):([^\]]+)\]$/;
export const parseOffsetLine = (line) => {
    const match = OFFSET_LINE.exec(String(line).trim());
    if (!match) return null;
    const values = match[2].split(',').map((v) => (v.trim() === '' ? NaN : Number(v)));
    if (!values.every(Number.isFinite)) return null;
    return { name: match[1], values };
};

// What the last $# said, in mm. g54/g593: [x, y, z] | null; tlo: number[] | null;
// reads counts the G59.3 lines seen, so a step can tell a reading came after it.
export const emptyReference = () => ({ g54: null, g593: null, tlo: null, reads: 0 });

const REFERENCE_KEYS = { G54: 'g54', 'G59.3': 'g593', TLO: 'tlo' };
// -> the reference after one controller line (the same object when it is not a
// $# line). mmPerUnit is 25.4 when the controller reports inches ($13=1).
export const referenceAfter = (reference, line, mmPerUnit = 1) => {
    const parsed = parseOffsetLine(line);
    if (!parsed) return reference;
    const next = { ...reference, [REFERENCE_KEYS[parsed.name]]: parsed.values.map((v) => v * mmPerUnit) };
    if (parsed.name === 'G59.3') next.reads = reference.reads + 1;
    return next;
};

const sameAt3 = (a, b) => Number(a.toFixed(3)) === Number(b.toFixed(3));

export const REFERENCE_OK = 'ok';
export const REFERENCE_STALE = 'stale';
export const REFERENCE_MISSING = 'missing';
export const REFERENCE_UNKNOWN = 'unknown';

// -> 'unknown' (not read yet) | 'missing' (G59.3 Y is not 1) |
// 'stale' (G59.3 X is not G54 Z, to 3 decimals) | 'ok'
export const referenceState = (reference) => {
    const { g54, g593 } = reference;
    if (!g54 || !g593 || g54.length < 3 || g593.length < 3) return REFERENCE_UNKNOWN;
    // an inch report rounds Y1 to 0.0394 in, 1.0008 mm
    if (Math.abs(g593[1] - 1) >= 0.005) return REFERENCE_MISSING;
    if (!sameAt3(g593[0], g54[2])) return REFERENCE_STALE;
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

// -> { line, msg } when CNCjs holds the program at an M6, else null. `line` (lines
// sent so far) tells one M6 from the next.
export const m6PauseOf = (workflowState, sender) => {
    if (workflowState !== 'paused' || !sender?.hold || sender.holdReason?.data !== 'M6') return null;
    return { line: sender.sent ?? null, msg: String(sender.holdReason.msg ?? '') };
};

// event: { type: 'observe', workflowState, pause } after workflow:state or sender:status;
// { type: 'sent', action }; { type: 'done', action, reference }; { type: 'resume' };
// { type: 'interrupted' } on Stop, an alarm, a failed line, a controller reset or
// another routine moving the head; { type: 'reset' } when the port closes.
export const m6After = (m6, event) => {
    if (event.type === 'reset') return initialM6();
    // the head may not be where Go left it, nor G54 what Measure set: start over
    if (event.type === 'interrupted') return m6Active(m6) ? { ...m6, state: M6_PAUSED } : m6;
    if (event.type === 'observe') {
        const { workflowState, pause } = event;
        if (pause) {
            // a pause CNCjs reported without a line count is never known to be the same one
            const samePause = pause.line !== null && m6.pause?.line === pause.line && (m6Active(m6) || m6.state === M6_RESUMED);
            // still held at the pause just resumed: CNCjs has not said running yet
            return samePause ? { ...m6, pause } : { state: M6_PAUSED, pause };
        }
        // stopped, or the program ended
        if (workflowState === 'idle') return initialM6();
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
