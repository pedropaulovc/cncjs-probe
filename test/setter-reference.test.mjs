// Tool change mode: the setter-reference blocks, the $# reading and the M6 pause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import {
    BLOCK_MARKER,
    DEFAULT_TOOL_CHANGE,
    INTERLOCK_RISE,
    M6_MEASURED,
    M6_NONE,
    M6_PARKED,
    M6_PAUSED,
    M6_RESUMED,
    VERIFY_SETTER_AND_READ,
    canResume,
    emptyReference,
    initialM6,
    isManualG20,
    m6After,
    m6PauseOf,
    parseDebugValue,
    parseOffsetLine,
    referenceAfter,
    referenceState,
    referenceWcs,
    blockAfter,
    sentBlock,
    setterMarkerAssign,
    setterSearchLine,
    statusReportState,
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

const WCS_GUARD = ['o100 if [[#5220 LT 1] OR [#5220 GT 6]]', 'G91 G38.2 Z0.1 F10', 'o100 endif', 'G90'];

// Transforms one of the original G54/G21-only fixture macros into its current
// active-WCS, unit-preserving block so we verify the motion core stays aligned.
const expectedFromFixture = (action, lines) => {
    if (action === 'status') return lines.map((line) => (line === 'G21 G94 G90 G49' ? 'G94 G90 G49' : line));
    const out = [];
    for (const line of lines) {
        if (line === 'G21 G94 G90 G49' || line === 'G21 G94 G90 G49 G54') {
            out.push('#<_probe_metric>=#<_metric>', 'G21 G94 G90 G49');
            if (action === 'zeroReference') out.push(...WCS_GUARD);
            continue;
        }
        if (action === 'reference' && line === 'G53 G0 Z-5' && out.at(-1) === 'G21 G94 G90 G49') {
            out.push(line, ...WCS_GUARD);
            continue;
        }
        if (line === 'G10 L2 P1 Z[#5063]') {
            out.push('G10 L2 P0 Z[#5063]');
            continue;
        }
        if (line === 'G10 L2 P1 Z[#5063 - #5383]') {
            // Measure sets the active WCS Z first, then shifts every other WCS of G54-G59 by the length difference
            out.push('#<_probe_tool_delta>=[#5063 - #5383 - #[5203 + #5220 * 20]]', 'G10 L2 P0 Z[#5063 - #5383]');
            for (let wcs = 1; wcs <= 6; wcs += 1) {
                out.push(`G10 L2 P${wcs} Z[#${5203 + wcs * 20} + #<_probe_tool_delta> * [#5220 NE ${wcs}]]`);
            }
            continue;
        }
        if (line === 'G10 L2 P9 X[#5223]') {
            out.push('G10 L2 P9 X#[5203 + #5220 * 20]');
            continue;
        }
        if (line === 'G10 L2 P9 X[#5223] Y1 Z[#5063 - #5223]') {
            out.push('G10 L2 P9 X#[5203 + #5220 * 20] Y#5220 Z[#5063 - #[5203 + #5220 * 20]]');
            continue;
        }
        if (line === 'o100 if [[#5381 NE #5223] OR [#5382 NE 1]]') {
            out.push('o100 if [[#5220 LT 1] OR [#5220 GT 6] OR [#5381 NE #[5203 + #5220 * 20]] OR [#5382 NE #5220]]');
            continue;
        }
        if (line === '$#') {
            out.push('G[20 + #<_probe_metric>]', '$#');
            continue;
        }
        out.push(line);
    }
    if (lines.at(-1) !== '$#') out.push('G[20 + #<_probe_metric>]');
    return out;
};

test('with the default settings every block matches its validated core, preserving units and active WCS', async () => {
    const { blocks, reason } = toolChangeBlocks(defaultSettings().toolChange);
    assert.equal(reason, undefined);
    assert.deepEqual(Object.keys(blocks).sort(), Object.keys(MACROS).sort());
    for (const [action, file] of Object.entries(MACROS)) {
        assert.deepEqual(blocks[action], expectedFromFixture(action, await macro(file)), file);
        // no block hardcodes G54 or P1, except Measure shifting G54 when it is not the active WCS
        for (const line of blocks[action]) {
            if (action === 'measure' && line === 'G10 L2 P1 Z[#5223 + #<_probe_tool_delta> * [#5220 NE 1]]') continue;
            assert.doesNotMatch(line, /\b(G54|P1)\b/, `${action}: ${line}`);
        }
    }
    // Status leaves G20/G21 alone; every motion block saves and restores units
    assert.equal(blocks.status.some((l) => /G2[01]/.test(l)), false);
    for (const action of ['pressTest', 'zeroReference', 'reference', 'go', 'measure', 'check']) {
        assert.equal(blocks[action][1], '#<_probe_metric>=#<_metric>', action);
        assert.ok(blocks[action].includes('G[20 + #<_probe_metric>]'), action);
    }
    // restoreUnits G20 restores G20 directly on Status and every motion block
    const g20 = toolChangeBlocks(defaultSettings().toolChange, undefined, { restoreUnits: 'G20' }).blocks;
    assert.equal(g20.status[0], 'G20 G94 G90 G49');
    for (const action of ['pressTest', 'zeroReference', 'reference', 'go', 'measure', 'check']) {
        assert.equal(g20[action].includes('#<_probe_metric>=#<_metric>'), false, action);
        assert.ok(g20[action].includes('G20'), action);
    }
});

// The few FluidNC expressions the blocks use: numbers, #n, #[expr], #<name>, [ ],
// * above + - above EQ NE LT GT LE GE above AND OR; comparisons give 1 or 0.
const COMPARE = { EQ: (a, b) => a === b, NE: (a, b) => a !== b, LT: (a, b) => a < b, GT: (a, b) => a > b, LE: (a, b) => a <= b, GE: (a, b) => a >= b };
const evaluate = (text, params) => {
    let at = 0;
    const skip = () => { while (text[at] === ' ') at += 1; };
    const word = (names) => names.find((name) => text.startsWith(`${name} `, at));
    const operand = () => {
        skip();
        if (text[at] === '-') { at += 1; return -operand(); }
        if (text[at] === '[') {
            at += 1;
            const value = logic();
            skip();
            assert.equal(text[at], ']', text);
            at += 1;
            return value;
        }
        if (text[at] === '#') {
            at += 1;
            if (text[at] === '<') {
                const end = text.indexOf('>', at);
                assert.ok(end > at, text);
                const name = text.slice(at + 1, end);
                at = end + 1;
                assert.ok(name in params, `#<${name}> is not set`);
                return params[name];
            }
            const id = Math.trunc(operand());
            assert.ok(id in params, `#${id} is not set`);
            return params[id];
        }
        const number = /^\d+(\.\d+)?/.exec(text.slice(at));
        assert.ok(number, text);
        at += number[0].length;
        return Number(number[0]);
    };
    const product = () => {
        let value = operand();
        for (skip(); text[at] === '*'; skip()) { at += 1; value *= operand(); }
        return value;
    };
    const sum = () => {
        let value = product();
        for (skip(); text[at] === '+' || text[at] === '-'; skip()) {
            const op = text[at];
            at += 1;
            value = op === '+' ? value + product() : value - product();
        }
        return value;
    };
    const comparison = () => {
        let value = sum();
        for (let op = word(Object.keys(COMPARE)); op; op = word(Object.keys(COMPARE))) {
            at += op.length;
            value = Number(COMPARE[op](value, sum()));
        }
        return value;
    };
    const logic = () => {
        let value = comparison();
        for (let op = word(['AND', 'OR']); op; op = word(['AND', 'OR'])) {
            at += op.length;
            const right = comparison();
            value = Number(Boolean(op === 'AND' ? value && right : value || right));
        }
        return value;
    };
    const value = logic();
    assert.equal(at, text.length, text);
    return value;
};

// Runs a block's o-word ifs, parameter assignments and G10 L2 writes against a
// parameter table (G54-G59 Z at #5223..#5323, G59.3 at #5381-#5383, #5220 the
// active WCS). `open` is FluidNC's o-word state carried over from lines that ran
// before (a Stop or lost connection does not clear it). An interlock creep that
// runs ends the block with { alarm: true }. -> { ...params, open, alarm? }.
const applyOffsetWrites = (lines, params, open = []) => {
    const p = { ...params };
    const flows = [...open];
    for (const line of lines) {
        const flow = /^o(\d+) (if|endif)\b ?(.*)$/.exec(line);
        const running = flows.every((f) => f.taken);
        if (flow?.[2] === 'if') { flows.push({ id: flow[1], taken: running && Boolean(evaluate(flow[3], p)) }); continue; }
        if (flow?.[2] === 'endif') {
            assert.equal(flow[3], '', line);
            assert.equal(flows.pop()?.id, flow[1], line);
            continue;
        }
        if (!running) continue;
        if (line === `G91 G38.2 Z${INTERLOCK_RISE} F10`) return { ...p, open: flows, alarm: true };
        const assign = /^#<(\w+)>=(.+)$/.exec(line);
        if (assign) { p[assign[1]] = evaluate(assign[2], p); continue; }
        if (!line.startsWith('G10')) continue;
        const g10 = /^G10 L2 P(\d) ([XYZ])(.+)$/.exec(line);
        assert.ok(g10, line);
        const system = Number(g10[1]) === 0 ? p[5220] : Number(g10[1]);
        p[5201 + system * 20 + 'XYZ'.indexOf(g10[2])] = evaluate(g10[3], p);
    }
    return { ...p, open: flows };
};

// G55 active; work Z0 and the reference were set in G55 with the old tool (R = -30).
// The new tool sticks out 3 mm further: the setter triggers 3 mm higher (-150.25 -> -147.25).
const WCS_Z = { 5223: -180.594, 5243: -120.25, 5263: -50, 5283: 0, 5303: 12.5, 5323: -7 };
const BEFORE_MEASURE = { _metric: 1, 5220: 2, 5063: -147.25, 5381: -120.25, 5382: 2, 5383: -30, ...WCS_Z };

test('Measure tool shifts the Z of every WCS G54-G59 by the length difference, after the interlock', () => {
    const { measure } = toolChangeBlocks(DEFAULT_TOOL_CHANGE).blocks;
    // nothing is written before the interlock and the setter touch latch #5063
    const firstWrite = measure.findIndex((line) => /^G10\b/.test(line) || (/^#</.test(line) && line !== '#<_probe_metric>=#<_metric>'));
    const interlock = measure.findIndex((line) => line.startsWith('o100 if'));
    const slowTouch = measure.lastIndexOf(`G38.2 Z-5 F${DEFAULT_TOOL_CHANGE.slowFeed}`);
    assert.ok(interlock >= 0 && interlock < firstWrite, `interlock ${interlock}, first write ${firstWrite}`);
    assert.ok(slowTouch >= 0 && slowTouch < firstWrite, `slow touch ${slowTouch}, first write ${firstWrite}`);
    const after = applyOffsetWrites(measure, BEFORE_MEASURE);
    assert.equal(after.alarm, undefined);
    for (const [id, z] of Object.entries(WCS_Z)) assert.equal(after[id].toFixed(3), (z + 3).toFixed(3), `#${id}`);
    // active WCS Z is exactly trigger - R; the reference copy follows it, R and its WCS stay
    assert.equal(after[5243], BEFORE_MEASURE[5063] - BEFORE_MEASURE[5383]);
    assert.equal(after[5381], after[5243]);
    assert.equal(after[5382], 2);
    assert.equal(after[5383], -30);
    // a shorter tool lowers every WCS by the same amount, in any active WCS
    for (const wcs of [1, 2, 6]) {
        const active = 5203 + wcs * 20;
        const trigger = WCS_Z[active] - 30 - 2;
        const shorter = applyOffsetWrites(measure, { ...BEFORE_MEASURE, 5220: wcs, 5381: WCS_Z[active], 5382: wcs, 5063: trigger });
        for (const [id, z] of Object.entries(WCS_Z)) assert.equal(shorter[id].toFixed(3), (z - 2).toFixed(3), `G${53 + wcs} #${id}`);
        assert.equal(shorter[active], trigger + 30);
    }
    // the reference belongs to G55: measured in G54 the interlock stops it and nothing is written
    const other = applyOffsetWrites(measure, { ...BEFORE_MEASURE, 5220: 1 });
    assert.equal(other.alarm, true);
    for (const id of Object.keys(WCS_Z)) assert.equal(other[id], WCS_Z[id]);
});

test('Measure tool stopped after any offset write cannot shift the other WCSs twice on a retry', () => {
    const { measure } = toolChangeBlocks(DEFAULT_TOOL_CHANGE).blocks;
    const offsets = (p) => [...Object.keys(WCS_Z), 5381, 5382, 5383].map((id) => p[id]);
    const same = (a, b) => offsets(a).every((value, i) => value === offsets(b)[i]);
    for (let wcs = 1; wcs <= 6; wcs += 1) {
        const active = 5203 + wcs * 20;
        const initial = { ...BEFORE_MEASURE, 5220: wcs, 5381: WCS_Z[active], 5382: wcs, 5063: WCS_Z[active] - 30 + 3 };
        const final = applyOffsetWrites(measure, initial);
        let partialCuts = 0;
        for (let cut = 1; cut < measure.length; cut += 1) {
            // Stop or a lost connection after the first `cut` lines ran: FluidNC keeps its o-word state
            const stopped = applyOffsetWrites(measure.slice(0, cut), initial);
            if (same(stopped, initial) || same(stopped, final)) continue;
            partialCuts += 1;
            // the retry starts in whatever o-word state the stop left, and the interlock must refuse it
            const retry = applyOffsetWrites(measure, stopped, stopped.open);
            assert.equal(retry.alarm, true, `G${53 + wcs}, stopped before line ${cut}: ${measure[cut]}`);
            assert.ok(same(retry, stopped), `G${53 + wcs}, stopped before line ${cut}`);
        }
        assert.ok(partialCuts > 0, `G${53 + wcs}`);
    }
});

test('CNCjs\'s feeder passes every line through translate-expression unchanged', () => {
    // CNCjs cannot evaluate the controller's #parameters, so it leaves [#…] as it was
    const odd = { ...DEFAULT_TOOL_CHANGE, setterX: -12.34567, setterY: 0.0001, swapZ: -60.5, backOff: 1.25, slowFeed: 12 };
    const context = { global: {}, posx: 1, posy: 2, posz: 3, mposx: -1, mposy: -2, mposz: -3, params: {} };
    for (const tc of [DEFAULT_TOOL_CHANGE, odd]) {
        const { blocks } = toolChangeBlocks(tc);
        for (const line of Object.values(blocks).flat()) {
            assert.equal(translateExpression(line, context), line);
        }
    }
    for (const line of [...VERIFY_SETTER_AND_READ, setterMarkerAssign(482917)]) {
        assert.equal(translateExpression(line, context), line);
    }
});

test('positions are written with at most 3 decimals and no -0', () => {
    const { blocks } = toolChangeBlocks({ ...DEFAULT_TOOL_CHANGE, setterX: -12.34567, setterY: -0.0001, swapZ: -60.5 });
    assert.ok(blocks.go.includes('G53 G0 X-12.346 Y0'), blocks.go.join('\n'));
    assert.equal(blocks.go.at(-2), 'G53 G0 Z-60.5');
    assert.equal(blocks.go.at(-1), 'G[20 + #<_probe_metric>]');
});

test('$# lines: G54-G59, G59.3 and TLO are read; FluidNC D debug values are parsed', () => {
    assert.deepEqual(parseOffsetLine('[G54:0.000,0.000,-180.594]'), { name: 'G54', values: [0, 0, -180.594] });
    assert.deepEqual(parseOffsetLine('[G55:1.000,2.000,-120.000]'), { name: 'G55', values: [1, 2, -120] });
    assert.deepEqual(parseOffsetLine('[G59:1,2,3]'), { name: 'G59', values: [1, 2, 3] });
    assert.deepEqual(parseOffsetLine(' [G59.3:-180.594,1.000,-30.644]\r'), { name: 'G59.3', values: [-180.594, 1, -30.644] });
    assert.deepEqual(parseOffsetLine('[TLO:0.000]'), { name: 'TLO', values: [0] });
    assert.deepEqual(parseOffsetLine('[TLO:0.000,0.000,0.000]'), { name: 'TLO', values: [0, 0, 0] });
    assert.equal(parseDebugValue('[MSG:INFO: Value is 482917.000]'), 482917);
    assert.equal(parseDebugValue('[MSG:INFO: Value is 0.000]'), 0);
    for (const line of ['[G28:0,0,0]', '[PRB:-531.006,-150.781,-211.238:1]', '[G54:0.000,,1.000]', '[G54:a,b,c]', 'ok', '[MSG:G54]']) {
        assert.equal(parseOffsetLine(line), null, line);
    }
    for (const line of ['[MSG:INFO: Value is nope]', '[MSG:INFO: Value is ]', '[MSG:INFO: Value is   ]', '[G54:0,0,0]', 'ok']) {
        assert.equal(parseDebugValue(line), null, line);
    }
});

const read = (...lines) => lines.reduce((reference, line) => referenceAfter(reference, line), emptyReference());

test('reference state: unknown until read and WCS confirmed, then missing, wrong-wcs, stale or ok', () => {
    assert.equal(referenceState(emptyReference(), 'G54'), 'unknown');
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.594]'), 'G54'), 'unknown');
    assert.equal(referenceState(read('[G59.3:-180.594,1.000,-30.644]'), 'G54'), 'unknown');
    // activeWcs must be confirmed: undefined returns unknown, unsupported G59.1-G59.3 returns wrong-wcs
    const g54 = read('[G54:0.000,0.000,-180.594]', '[G59.3:-180.594,1.000,-30.644]');
    assert.equal(referenceState(g54), 'unknown');
    assert.equal(referenceState(g54, 'G59.1'), 'wrong-wcs');
    assert.equal(referenceState(g54, 'G59.3'), 'wrong-wcs');
    assert.equal(referenceState(g54, 'G54'), 'ok');
    // active WCS G55 with a G55 reference (G59.3 Y = 2)
    const g55 = read('[G54:0.000,0.000,-180.594]', '[G55:0.000,0.000,-120.250]', '[G59.3:-120.250,2.000,-30.644]');
    assert.equal(referenceWcs(g55), 'G55');
    assert.equal(referenceState(g55, 'G55'), 'ok');
    assert.equal(referenceState(g55, 'G54'), 'wrong-wcs');
    // never stored, or cleared / out of 1..6 range
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.594]', '[G59.3:0.000,0.000,0.000]'), 'G54'), 'missing');
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.594]', '[G59.3:-180.594,7.000,-30.644]'), 'G54'), 'missing');
    // work Z0 moved by the Axes widget, the pendant or another probe routine
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.593]', '[G59.3:-180.594,1.000,-30.644]'), 'G54'), 'stale');
    // compared at 3 decimals
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.5940]', '[G59.3:-180.594,1.000,-30.644]'), 'G54'), 'ok');
    // a setter level with the stock top is a valid reference
    const flush = read('[G54:0.000,0.000,-0.000]', '[G59.3:0.000,1.000,0.000]');
    assert.equal(referenceState(flush, 'G54'), 'ok');
    assert.equal(flush.g593[2], 0);
    // the latest line wins: a new G54 after a measure
    assert.equal(referenceState(read('[G54:0.000,0.000,-180.594]', '[G59.3:-180.594,1.000,-30.644]', '[G54:0.000,0.000,-165.500]'), 'G54'), 'stale');
});

test('reference read in inches ($13=1) is kept in mm across G54-G59', () => {
    const g54 = ['[G54:0.0000,0.0000,-7.1100]', '[G59.3:-7.1100,0.0394,-1.2065]']
        .reduce((r, line) => referenceAfter(r, line, 25.4), emptyReference());
    assert.equal(referenceWcs(g54), 'G54');
    assert.equal(referenceState(g54, 'G54'), 'ok');
    assert.equal(g54.g593[2].toFixed(3), '-30.645');
    // G55 stores Y=2 mm, reported as 0.0787 in -> 1.99898 mm
    const g55 = ['[G55:0.0000,0.0000,-4.7343]', '[G59.3:-4.7343,0.0787,-1.2065]']
        .reduce((r, line) => referenceAfter(r, line, 25.4), emptyReference());
    assert.equal(referenceWcs(g55), 'G55');
    assert.equal(referenceState(g55, 'G55'), 'ok');
    assert.equal(referenceState(g55, 'G54'), 'wrong-wcs');
});

test('statusReportState reads raw Grbl status lines including Home', () => {
    assert.equal(statusReportState('<Home|MPos:0,0,0>'), 'Home');
    assert.equal(statusReportState('<Idle,MPos:0,0,0>'), 'Idle');
    assert.equal(statusReportState('ok'), null);
});

test('isManualG20 matches modal G20 lines and ignores jogs, $ commands, comments and G21', () => {
    for (const line of ['G20', 'g20', 'G020', 'G90G20', 'N10G20', 'G20 (was G21)', 'G20 ; G21', '(note; ok) G20', '; (note\nG20 (in)']) {
        assert.equal(isManualG20(line), true, line);
    }
    for (const line of [
        '$J=G91 G20 X1 F100', '$N0=G20', '(G20)', '; G20', '; G20\n', '; G20\nG0 X0',
        'G20 (note; ok) G21', 'G20 ; (note\nG21 (mm)', 'G0 X0\n$J=G91 G20 X1 F100', 'G0 X0\n$N0=G20',
        'G0 X0 (G20)', 'G20 G21', 'G20.1', 'G21', '',
    ]) {
        assert.equal(isManualG20(line), false, line);
    }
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

const PAUSE_A = { line: 120, msg: 'M6 T2', name: 'job.nc', total: 900 };
const PAUSE_B = { line: 480, msg: 'M6 T3', name: 'job.nc', total: 900 };
const run = (events, from = initialM6()) => events.reduce(m6After, from);
const pausedAt = (pause) => ({ type: 'observe', workflowState: 'paused', pause, senderStatus: 'seen' });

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
    const unnumbered = run([pausedAt({ line: null, msg: 'M6', name: 'job.nc', total: 900 }), { type: 'done', action: 'measure', reference: 'ok' }]);
    assert.equal(run([pausedAt({ line: null, msg: 'M6', name: 'job.nc', total: 900 })], unnumbered).state, M6_PAUSED);
    // a different job or message at the same line number is a new pause
    assert.equal(run([pausedAt({ ...PAUSE_A, name: 'other.nc' })], measured).state, M6_PAUSED);
    assert.equal(run([pausedAt({ ...PAUSE_A, msg: 'M6 T5' })], measured).state, M6_PAUSED);
});

test('M6: stopping the program, a non-M6 pause or closing the port resets', () => {
    const measured = run([pausedAt(PAUSE_A), { type: 'done', action: 'measure', reference: 'ok' }]);
    assert.deepEqual(run([{ type: 'observe', workflowState: 'idle', pause: null }], measured), initialM6());
    assert.deepEqual(run([{ type: 'reset' }], measured), initialM6());
    // the workflow pauses before the sender reports the hold: nothing changes yet
    assert.equal(run([{ type: 'observe', workflowState: 'paused', pause: null, senderStatus: 'pending' }], measured).state, M6_MEASURED);
    // once sender:status arrives confirming a non-M6 pause (e.g. M0), M6 resets
    assert.deepEqual(run([{ type: 'observe', workflowState: 'paused', pause: null, senderStatus: 'seen' }], measured), initialM6());
    // resumed from CNCjs's own toolbar
    assert.equal(run([{ type: 'observe', workflowState: 'running', pause: null }], measured).state, M6_RESUMED);
    // without a pause, tool change steps do not start one
    assert.equal(run([{ type: 'done', action: 'measure', reference: 'ok' }, { type: 'interrupted' }]).state, M6_NONE);
});

test('M6: only CNCjs holding a paused program for M6 counts', () => {
    const sender = (data) => ({ hold: true, holdReason: { data, msg: 'M6 T2' }, sent: 120, name: 'job.nc', total: 900 });
    assert.deepEqual(m6PauseOf('paused', sender('M6')), PAUSE_A);
    assert.equal(m6PauseOf('running', sender('M6')), null);
    assert.equal(m6PauseOf('paused', sender('M0')), null);
    assert.equal(m6PauseOf('paused', { hold: true, holdReason: { err: true, msg: 'error:9' }, sent: 3 }), null);
    assert.equal(m6PauseOf('paused', { hold: false, holdReason: null, sent: 120 }), null);
    assert.equal(m6PauseOf('paused', null), null);
});

test('the tap gate wait follows its distance and feed, skipping o-word interlocks', () => {
    assert.equal(tapGateSeconds(DEFAULT_TOOL_CHANGE), 30);
    assert.equal(tapGateSeconds({ ...DEFAULT_TOOL_CHANGE, tapGate: 4, tapGateFeed: 12 }), 20);
    const { blocks } = toolChangeBlocks(DEFAULT_TOOL_CHANGE);
    assert.equal(tapGateLine(blocks.pressTest), 4);
    assert.equal(tapGateLine(blocks.zeroReference), 7);
    assert.equal(blocks.zeroReference[7], 'G91 G38.2 Z5 F10');
    assert.equal(tapGateLine(blocks.measure), -1);
    assert.equal(tapGateLine(blocks.reference), -1);
});

test('the setter search is the downward G91 search, not the stock search or a tap gate', () => {
    const { blocks } = toolChangeBlocks(DEFAULT_TOOL_CHANGE);
    // Z zero probes the stock (absolute G38.2 Z-20) before it searches for the setter
    assert.equal(blocks.zeroReference[9], 'G38.2 Z-20 F150');
    assert.equal(setterSearchLine(blocks.zeroReference), 17);
    assert.equal(blocks.zeroReference[17], 'G91 G38.2 Z-265 F800');
    // Measure's interlock (G91 G38.2 Z0.1) comes first and is not it
    assert.equal(setterSearchLine(blocks.measure), 10);
    assert.equal(setterSearchLine(blocks.reference), blocks.reference.indexOf('G91 G38.2 Z-265 F800'));
    assert.equal(setterSearchLine(blocks.check), 6);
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
