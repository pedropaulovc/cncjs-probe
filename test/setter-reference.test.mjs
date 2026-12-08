// Tool change mode: the setter-reference blocks, the $# reading and the M6 pause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import {
    BLOCK_MARKER,
    DEFAULT_TOOL_CHANGE,
    M6_MEASURED,
    M6_NONE,
    M6_PARKED,
    M6_PAUSED,
    M6_RESUMED,
    canResume,
    emptyReference,
    initialM6,
    m6After,
    m6PauseOf,
    parseOffsetLine,
    referenceAfter,
    referenceState,
    blockAfter,
    sentBlock,
    setterSearchLine,
    tapGateLine,
    tapGateSeconds,
    toolChangeBlocks,
    toolChangeProblems,
} from '../web/lib/setter-reference.js';
import { defaultSettings } from '../web/lib/model.js';

const require = createRequire(import.meta.url);
const translateExpression = require('./vendor/cncjs/server/lib/translate-expression.js').default;

const MACROS = {
    zeroReference: '0-z-zero-setter-reference.nc',
    status: '1-probe-status.nc',
    check: '2-setter-check.nc',
    reference: '3-setter-reference.nc',
    go: '4-tool-change-go.nc',
    measure: '5-tool-change-measure.nc',
    pressTest: '6-setter-press-test.nc',
};
const macro = async (file) => (await readFile(new URL(`./fixtures/setter-macros/${file}`, import.meta.url), 'utf8'))
    .split(/\r?\n/)
    .map((line) => line.replace(/\([^)]*\)/g, '').trim())
    .filter(Boolean);

test('with the default settings every block is its validated macro, comments removed', async () => {
    const { blocks, reason } = toolChangeBlocks(defaultSettings().toolChange);
    assert.equal(reason, undefined);
    assert.deepEqual(Object.keys(blocks).sort(), Object.keys(MACROS).sort());
    for (const [action, file] of Object.entries(MACROS)) {
        assert.deepEqual(blocks[action], await macro(file), file);
    }
});

test('CNCjs\'s feeder passes every line through translate-expression unchanged', () => {
    // CNCjs cannot evaluate the controller's #parameters, so it leaves [#…] as it was
    const odd = { ...DEFAULT_TOOL_CHANGE, setterX: -12.34567, setterY: 0.0001, swapZ: -60.5, backOff: 1.25, slowFeed: 12 };
    for (const tc of [DEFAULT_TOOL_CHANGE, odd]) {
        const { blocks } = toolChangeBlocks(tc);
        for (const line of Object.values(blocks).flat()) {
            const context = { global: {}, posx: 1, posy: 2, posz: 3, mposx: -1, mposy: -2, mposz: -3, params: {} };
            assert.equal(translateExpression(line, context), line);
        }
    }
});

test('positions are written with at most 3 decimals and no -0', () => {
    const { blocks } = toolChangeBlocks({ ...DEFAULT_TOOL_CHANGE, setterX: -12.34567, setterY: -0.0001, swapZ: -60.5 });
    assert.ok(blocks.go.includes('G53 G0 X-12.346 Y0'), blocks.go.join('\n'));
    assert.equal(blocks.go.at(-1), 'G53 G0 Z-60.5');
});

test('$# lines: G54, G59.3 and TLO are read, anything else is not', () => {
    assert.deepEqual(parseOffsetLine('[G54:0.000,0.000,-180.594]'), { name: 'G54', values: [0, 0, -180.594] });
    assert.deepEqual(parseOffsetLine(' [G59.3:-180.594,1.000,-30.644]\r'), { name: 'G59.3', values: [-180.594, 1, -30.644] });
    assert.deepEqual(parseOffsetLine('[TLO:0.000]'), { name: 'TLO', values: [0] });
    assert.deepEqual(parseOffsetLine('[TLO:0.000,0.000,0.000]'), { name: 'TLO', values: [0, 0, 0] });
    for (const line of ['[G55:0.000,0.000,0.000]', '[G59:1,2,3]', '[PRB:-531.006,-150.781,-211.238:1]', '[G54:0.000,,1.000]', '[G54:a,b,c]', 'ok', '[MSG:G54]']) {
        assert.equal(parseOffsetLine(line), null, line);
    }
});

const read = (...lines) => lines.reduce((reference, line) => referenceAfter(reference, line), emptyReference());

test('reference state: unknown until read, then missing, stale or ok', () => {
    assert.equal(referenceState(emptyReference()), 'unknown');
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.594]')), 'unknown');
    assert.equal(referenceState(read('[G59.3:-180.594,1.000,-30.644]')), 'unknown');
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.594]', '[G59.3:-180.594,1.000,-30.644]')), 'ok');
    // never stored, or cleared
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.594]', '[G59.3:0.000,0.000,0.000]')), 'missing');
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.594]', '[G59.3:-180.594,2.000,-30.644]')), 'missing');
    // work Z0 moved by the Axes widget, the pendant or another probe routine
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.593]', '[G59.3:-180.594,1.000,-30.644]')), 'stale');
    // compared at 3 decimals
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.5940]', '[G59.3:-180.594,1.000,-30.644]')), 'ok');
    // a setter level with the stock top is a valid reference
    const flush = read('[G54:0.000,0.000,-0.000]', '[G59.3:0.000,1.000,0.000]');
    assert.equal(referenceState(flush), 'ok');
    assert.equal(flush.g593[2], 0);
    // the latest line wins: a new G54 after a measure
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.594]', '[G59.3:-180.594,1.000,-30.644]', '[G54:0.000,0.000,-165.500]')), 'stale');
});

test('reference read in inches ($13=1) is kept in mm', () => {
    const reference = ['[G54:0.0000,0.0000,-7.1100]', '[G59.3:-7.1100,0.0394,-1.2065]']
        .reduce((r, line) => referenceAfter(r, line, 25.4), emptyReference());
    assert.equal(referenceState(reference), 'ok');
    assert.equal(reference.g593[2].toFixed(3), '-30.645');
});

test('each $# reply counts as a new reading', () => {
    const once = read('[G54:0,0,-1]', '[G59.3:-1,1,0]', '[TLO:0]', 'ok');
    assert.equal(once.reads, 1);
    assert.equal(referenceAfter(once, 'ok'), once);
    assert.equal(referenceAfter(once, '[G59.3:-1,1,0]').reads, 2);
});

test('settings validation', () => {
    const problems = (change, zTravel) => toolChangeProblems({ ...DEFAULT_TOOL_CHANGE, ...change }, zTravel);
    assert.deepEqual(problems({}), {});
    assert.deepEqual(Object.keys(problems({ travelZ: 0.5 })), ['travelZ']);
    // Measure's interlock moves 0.1 up from the travel Z, which must stay below Z 0
    assert.deepEqual(Object.keys(problems({ travelZ: -0.05 })), ['travelZ']);
    assert.deepEqual(problems({ travelZ: -0.1, swapZ: -91 }), {});
    assert.deepEqual(Object.keys(problems({ swapZ: -356.1 })), ['swapZ']);
    // the setter search must end inside Z travel: -85 - 271 = -356
    assert.deepEqual(problems({ setterSearch: 271 }), {});
    assert.deepEqual(Object.keys(problems({ setterSearch: 271.001 })), ['setterSearch']);
    // the exact boundary holds whatever binary floats make of it: -85.2 - 114.9 = -200.10000000000002
    assert.deepEqual(problems({ swapZ: -85.2, setterSearch: 114.9 }, 200.1), {});
    // the Z range follows the controller's $132
    assert.deepEqual(Object.keys(problems({ swapZ: -85 }, 80)), ['swapZ']);
    assert.match(problems({ swapZ: -4 }).swapZ, /at or below the travel Z/);
    assert.deepEqual(problems({ swapZ: -5 }), {});
    for (const key of ['setterSearch', 'setterFeed', 'stockSearch', 'stockFeed', 'slowFeed', 'backOff', 'tapGate', 'tapGateFeed']) {
        assert.deepEqual(Object.keys(problems({ [key]: 0 })), [key], `${key} 0`);
        assert.deepEqual(Object.keys(problems({ [key]: -1 })), [key], `${key} -1`);
        // sent rounded to 3 decimals, so this would be 0
        assert.deepEqual(Object.keys(problems({ [key]: 0.0004 })), [key], `${key} 0.0004`);
    }
    assert.deepEqual(Object.keys(problems({ setterX: Number.NaN, setterY: 1e6 })), ['setterX', 'setterY']);
    // the slow touch searches 5 mm below the back-off point; checked as sent, 3 decimals
    assert.deepEqual(Object.keys(problems({ backOff: 5 })), ['backOff']);
    assert.deepEqual(Object.keys(problems({ backOff: 4.9999 })), ['backOff']);
    assert.deepEqual(problems({ backOff: 4.999 }), {});
    // the press test creeps up from machine Z -12
    assert.deepEqual(Object.keys(problems({ tapGate: 12 })), ['tapGate']);
    assert.deepEqual(Object.keys(problems({ tapGate: 11.9996 })), ['tapGate']);
    // machine coordinates may sit anywhere
    assert.deepEqual(problems({ setterX: 10, setterY: -1000 }), {});
    const { blocks, reason } = toolChangeBlocks({ ...DEFAULT_TOOL_CHANGE, swapZ: -2 });
    assert.equal(blocks, undefined);
    assert.match(reason, /Swap Z/);
});

const PAUSE_A = { line: 120, msg: 'M6 T2' };
const PAUSE_B = { line: 480, msg: 'M6 T3' };
const run = (events, from = initialM6()) => events.reduce(m6After, from);
const pausedAt = (pause) => ({ type: 'observe', workflowState: 'paused', pause });

test('M6: Resume only after a Measure that finished with the reference OK', () => {
    let m6 = run([pausedAt(PAUSE_A)]);
    assert.equal(m6.state, M6_PAUSED);
    assert.equal(canResume(m6, 'ok'), false);
    m6 = run([{ type: 'done', action: 'go' }], m6);
    assert.equal(m6.state, M6_PARKED);
    assert.equal(canResume(m6, 'ok'), false);
    // the interlock stopped it, or no $# reply was read: Measure ends at the travel Z
    for (const reference of ['stale', 'missing', 'unknown']) {
        assert.equal(run([{ type: 'done', action: 'measure', reference }], m6).state, M6_PAUSED, reference);
    }
    // sending Go or Measure leaves the swap position before they finish
    for (const action of ['go', 'measure']) assert.equal(run([{ type: 'sent', action }], m6).state, M6_PAUSED, action);
    m6 = run([{ type: 'done', action: 'measure', reference: 'ok' }], m6);
    assert.equal(m6.state, M6_MEASURED);
    assert.equal(canResume(m6, 'ok'), true);
    // work Z0 changed after the measurement
    assert.equal(canResume(m6, 'stale'), false);
    // checks that leave the offsets alone keep the measurement
    assert.equal(run([{ type: 'sent', action: 'status' }, { type: 'done', action: 'status', reference: 'ok' }], m6).state, M6_MEASURED);
    // going back to the swap position or measuring again needs a new measurement
    for (const action of ['go', 'measure']) assert.equal(canResume(run([{ type: 'sent', action }], m6), 'ok'), false, action);
    // Measure without Go is fine: the head may already be over the setter
    assert.equal(run([pausedAt(PAUSE_A), { type: 'done', action: 'measure', reference: 'ok' }]).state, M6_MEASURED);
    // a Stop, an alarm or a controller reset in between
    assert.equal(run([{ type: 'interrupted' }], m6).state, M6_PAUSED);
    // resumed
    m6 = run([{ type: 'resume' }], m6);
    assert.equal(m6.state, M6_RESUMED);
    assert.equal(canResume(m6, 'ok'), false);
});

test('M6: a new pause starts over; repeated reports of the same pause do not', () => {
    const measured = run([pausedAt(PAUSE_A), { type: 'done', action: 'measure', reference: 'ok' }]);
    assert.equal(run([pausedAt({ ...PAUSE_A })], measured).state, M6_MEASURED);
    const next = run([pausedAt(PAUSE_B)], measured);
    assert.equal(next.state, M6_PAUSED);
    assert.deepEqual(next.pause, PAUSE_B);
    // CNCjs still reports the pause just resumed until it says running
    const resumed = run([{ type: 'resume' }, pausedAt({ ...PAUSE_A })], measured);
    assert.equal(resumed.state, M6_RESUMED);
    // the next M6 after a resume
    const again = run([{ type: 'observe', workflowState: 'running', pause: null }, pausedAt(PAUSE_B)], resumed);
    assert.equal(again.state, M6_PAUSED);
    assert.equal(canResume(again, 'ok'), false);
    // a pause reported without a line count is never the same pause
    const unnumbered = run([pausedAt({ line: null, msg: 'M6' }), { type: 'done', action: 'measure', reference: 'ok' }]);
    assert.equal(run([pausedAt({ line: null, msg: 'M6' })], unnumbered).state, M6_PAUSED);
});

test('M6: stopping the program or closing the port resets', () => {
    const measured = run([pausedAt(PAUSE_A), { type: 'done', action: 'measure', reference: 'ok' }]);
    assert.deepEqual(run([{ type: 'observe', workflowState: 'idle', pause: null }], measured), initialM6());
    assert.deepEqual(run([{ type: 'reset' }], measured), initialM6());
    // the workflow pauses before the sender reports the hold: nothing changes yet
    assert.equal(run([{ type: 'observe', workflowState: 'paused', pause: null }], measured).state, M6_MEASURED);
    // resumed from CNCjs's own toolbar
    assert.equal(run([{ type: 'observe', workflowState: 'running', pause: null }], measured).state, M6_RESUMED);
    // without a pause, tool change steps do not start one
    assert.equal(run([{ type: 'done', action: 'measure', reference: 'ok' }, { type: 'interrupted' }]).state, M6_NONE);
});

test('M6: only CNCjs holding a paused program for M6 counts', () => {
    const sender = (data) => ({ hold: true, holdReason: { data, msg: 'M6 T2' }, sent: 120 });
    assert.deepEqual(m6PauseOf('paused', sender('M6')), PAUSE_A);
    assert.equal(m6PauseOf('running', sender('M6')), null);
    assert.equal(m6PauseOf('paused', sender('M0')), null);
    assert.equal(m6PauseOf('paused', { hold: true, holdReason: { err: true, msg: 'error:9' }, sent: 3 }), null);
    assert.equal(m6PauseOf('paused', { hold: false, holdReason: null, sent: 120 }), null);
    assert.equal(m6PauseOf('paused', null), null);
});

test('the tap gate wait follows its distance and feed', () => {
    assert.equal(tapGateSeconds(DEFAULT_TOOL_CHANGE), 30);
    assert.equal(tapGateSeconds({ ...DEFAULT_TOOL_CHANGE, tapGate: 4, tapGateFeed: 12 }), 20);
    const { blocks } = toolChangeBlocks(DEFAULT_TOOL_CHANGE);
    assert.equal(tapGateLine(blocks.pressTest), 3);
    assert.equal(tapGateLine(blocks.zeroReference), 2);
});

test('the setter search is the downward G91 search, not the stock search or a tap gate', () => {
    const { blocks } = toolChangeBlocks(DEFAULT_TOOL_CHANGE);
    // Z zero probes the stock (absolute G38.2 Z-20) before it searches for the setter
    assert.equal(blocks.zeroReference[4], 'G38.2 Z-20 F150');
    assert.equal(setterSearchLine(blocks.zeroReference), 12);
    assert.equal(blocks.zeroReference[12], 'G91 G38.2 Z-265 F800');
    // Measure's interlock (G91 G38.2 Z0.1) comes first and is not it
    assert.equal(setterSearchLine(blocks.measure), 9);
    assert.equal(setterSearchLine(blocks.reference), blocks.reference.indexOf('G91 G38.2 Z-265 F800'));
    assert.equal(setterSearchLine(blocks.check), 5);
    // the press test's creep up and the blocks that move no probe search nothing
    for (const id of ['pressTest', 'go', 'status']) assert.equal(setterSearchLine(blocks[id]), -1, id);
});

// What CNCjs shows for the block marked 'b1' (3 lines), as serialport:write/read.
const write = (marker = 'b1') => ({ type: 'write', context: { [BLOCK_MARKER]: marker, source: 'feeder' } });
const readLine = (line) => ({ type: 'read', line });
const follow = (events) => events.reduce(blockAfter, sentBlock('b1', 3)).phase;

test('a block ends on its last ack and an Idle report after it, not on the feeder', () => {
    const acked = [write(), readLine('ok'), write(), readLine('ok'), write(), readLine('ok')];
    // rapids: acked while still moving
    assert.equal(follow([...acked, readLine('<Run|MPos:-200.000,-100.000,-5.000|FS:0,0>')]), 'moving');
    assert.equal(follow([...acked, readLine('<Run|MPos:-200.000,-100.000,-5.000|FS:0,0>'), { type: 'state', activeState: 'Idle' }]), 'done');
    assert.equal(follow([...acked, readLine('<Run|MPos:0,0,0>'), readLine('<Idle|MPos:-531.006,-150.781,-85.000|FS:0,0>')]), 'done');
    // already there when asked
    assert.equal(follow([...acked, readLine('<Idle|MPos:-531.006,-150.781,-85.000|FS:0,0>')]), 'done');
    // an Idle state CNCjs had before the report it asked for may predate the last line
    assert.equal(follow([...acked, { type: 'state', activeState: 'Idle' }]), 'confirming');
    assert.equal(follow([...acked, { type: 'state', activeState: 'Run' }, { type: 'state', activeState: 'Idle' }]), 'done');
});

test('a block waits for all its own lines before an ack counts', () => {
    // acks of earlier lines, and of other widgets' or the console's lines
    assert.equal(follow([write(), readLine('ok'), write(), readLine('ok')]), 'sent');
    assert.equal(follow([write(), write('other'), write(), readLine('ok'), readLine('<Idle|MPos:0,0,0>')]), 'sent');
    assert.equal(follow([write(), write(), write()]), 'written');
    // $# replies before the ack, status reports before the ack
    assert.equal(follow([write(), write(), write(), readLine('[G54:0,0,-1]'), readLine('<Idle|MPos:0,0,0>'), { type: 'state', activeState: 'Idle' }]), 'written');
    assert.equal(follow([write(), write(), write(), readLine('[G59.3:-1,1,0]'), readLine('ok')]), 'confirming');
    // a write without CNCjs's context
    assert.equal(blockAfter(sentBlock('b1', 1), { type: 'write', context: undefined }).phase, 'sent');
});
