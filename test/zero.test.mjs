// Zero mode's 3D probe routines: gSender's moves, with work X/Y set from the
// latched trigger (#5061/#5062) instead of where the probe stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ZERO_COMMANDS, ZERO_DEFAULTS, zeroBlock, zeroProblems } from '../web/lib/zero.js';

const require = createRequire(import.meta.url);
const translateExpression = require('./vendor/cncjs/server/lib/translate-expression.js').default;

const command = (id) => ZERO_COMMANDS.find((c) => c.id === id);
const block = (id, direction, probe = {}, options) => zeroBlock({ ...ZERO_DEFAULTS, ...probe, direction }, command(id), options).lines;

test('XY from the bottom left: gSender\'s moves, active WCS from the triggers, units restored', () => {
    assert.deepEqual(block('XY Touch', 0), [
        '#<_probe_metric>=#<_metric>',
        'G21 G94',
        'o100 if [[#5220 LT 1] OR [#5220 GT 6]]',
        'G91 G38.2 X-0.1 F10',
        'o100 endif',
        // off the edge, then beside the stock for X (XY retract + retraction + radius)
        'G91 G0 X-2',
        'G91 G0 Y13.451',
        'G91 G38.2 X30 F150',
        'G91 G0 X-2',
        'G91 G38.2 X3 F30',
        'G90',
        'G10 L2 P0 X[#5061 + 1.4515]',
        'G91 G0 X-2',
        // around the corner for Y
        'G91 G0 Y-19.451',
        'G91 G0 X13.451',
        'G91 G38.2 Y30 F150',
        'G91 G0 Y-2',
        'G91 G38.2 Y3 F30',
        'G90',
        'G10 L2 P0 Y[#5062 + 1.4515]',
        'G91 G0 Y-2',
        'G90 G0',
        'G[20 + #<_probe_metric>]',
    ]);
});

test('XY from the top right probes toward -X and -Y, so the edge is a radius back', () => {
    assert.deepEqual(block('XY Touch', 2, { effectiveTipDiameter: 3, retractionDistance: 1.5, xyRetract3D: 7.25, probeFastFeedrate: 300, probeFeedrate: 40 }), [
        '#<_probe_metric>=#<_metric>',
        'G21 G94',
        'o100 if [[#5220 LT 1] OR [#5220 GT 6]]',
        'G91 G38.2 X0.1 F10',
        'o100 endif',
        'G91 G0 X1.5',
        'G91 G0 Y-10.25',
        'G91 G38.2 X-30 F300',
        'G91 G0 X1.5',
        'G91 G38.2 X-2.5 F40',
        'G90',
        'G10 L2 P0 X[#5061 - 1.5]',
        'G91 G0 X1.5',
        'G91 G0 Y16.25',
        'G91 G0 X-10.25',
        'G91 G38.2 Y-30 F300',
        'G91 G0 Y1.5',
        'G91 G38.2 Y-2.5 F40',
        'G90',
        'G10 L2 P0 Y[#5062 - 1.5]',
        'G91 G0 Y1.5',
        'G90 G0',
        'G[20 + #<_probe_metric>]',
    ]);
});

test('X and Y alone probe only their axis, from the corner\'s side', () => {
    assert.deepEqual(block('X Touch', 3), [
        '#<_probe_metric>=#<_metric>',
        'G21 G94',
        'o100 if [[#5220 LT 1] OR [#5220 GT 6]]',
        'G91 G38.2 X0.1 F10',
        'o100 endif',
        'G91 G38.2 X-30 F150',
        'G91 G0 X2',
        'G91 G38.2 X-3 F30',
        'G90',
        'G10 L2 P0 X[#5061 - 1.4515]',
        'G91 G0 X2',
        'G90 G0',
        'G[20 + #<_probe_metric>]',
    ]);
    assert.deepEqual(block('Y Touch', 1), [
        '#<_probe_metric>=#<_metric>',
        'G21 G94',
        'o100 if [[#5220 LT 1] OR [#5220 GT 6]]',
        'G91 G38.2 Y0.1 F10',
        'o100 endif',
        'G91 G38.2 Y-30 F150',
        'G91 G0 Y2',
        'G91 G38.2 Y-3 F30',
        'G90',
        'G10 L2 P0 Y[#5062 - 1.4515]',
        'G91 G0 Y2',
        'G90 G0',
        'G[20 + #<_probe_metric>]',
    ]);
});

test('restoreUnits G20 skips saving stuck G21 and restores G20 directly', () => {
    const lines = block('X Touch', 0, {}, { restoreUnits: 'G20' });
    assert.equal(lines[0], 'G21 G94');
    assert.equal(lines.at(-1), 'G20');
});

test('the tip radius is added probing toward + and taken off probing toward -, per corner', () => {
    // corner: bottom left, top left, top right, bottom right
    const expected = [['+', '+'], ['+', '-'], ['-', '-'], ['-', '+']];
    for (const [corner, [x, y]] of expected.entries()) {
        const lines = block('XY Touch', corner);
        assert.ok(lines.includes(`G10 L2 P0 X[#5061 ${x} 1.4515]`), `corner ${corner} X`);
        assert.ok(lines.includes(`G10 L2 P0 Y[#5062 ${y} 1.4515]`), `corner ${corner} Y`);
        // the search runs toward the side the radius is added on
        assert.ok(lines.includes(`G91 G38.2 X${x === '+' ? '' : '-'}30 F150`), `corner ${corner} X search`);
        assert.ok(lines.includes(`G91 G38.2 Y${y === '+' ? '' : '-'}30 F150`), `corner ${corner} Y search`);
    }
});

test('the routines leave Z, WCS selection, G59.3 and TLO alone, restore units, and use no stop position', () => {
    for (const { id } of ZERO_COMMANDS) {
        for (const corner of [0, 1, 2, 3]) {
            const lines = block(id, corner);
            assert.equal(lines[0], '#<_probe_metric>=#<_metric>');
            assert.equal(lines[1], 'G21 G94');
            assert.equal(lines.at(-2), 'G90 G0');
            assert.equal(lines.at(-1), 'G[20 + #<_probe_metric>]');
            for (const line of lines) {
                assert.doesNotMatch(line, /Z|G5[4-9]|G10 L20|P[1-9]|G43|G49|G4 |\$G|G80|%/, `${id} corner ${corner}: ${line}`);
            }
            assert.ok(lines.filter((l) => l.startsWith('G10')).every((l) => /^G10 L2 P0 [XY]\[#506[12] [+-] [\d.]+\]$/.test(l)));
        }
    }
});

test('a setting that would send F0, a zero move, an exponent or NaN stops the routine', () => {
    assert.deepEqual(zeroProblems(ZERO_DEFAULTS), {});
    const bad = {
        probeFeedrate: 0.0004, // F0
        retractionDistance: 0.0001, // G0 X0, then the slow touch starts on the stock
        probeFastFeedrate: 1e25, // F1e+25
        xyRetract3D: Number.NaN,
        effectiveTipDiameter: -2.903,
    };
    const problems = zeroProblems({ ...ZERO_DEFAULTS, ...bad });
    assert.deepEqual(Object.keys(problems).sort(), Object.keys(bad).sort());
    assert.match(problems.probeFastFeedrate, /less than 100000/);
    assert.match(problems.xyRetract3D, /Enter a number/);
    // the tip goes out as a radius with 4 decimals
    assert.deepEqual(zeroProblems({ ...ZERO_DEFAULTS, effectiveTipDiameter: 0.0002 }), {});
    assert.ok(zeroProblems({ ...ZERO_DEFAULTS, effectiveTipDiameter: 0.00009 }).effectiveTipDiameter);
    assert.deepEqual(zeroBlock({ ...ZERO_DEFAULTS, probeFeedrate: 0.0004 }, command('X Touch')), { reason: 'Zero setting Slow find: Must be more than 0 as sent, with 3 decimals.' });
});

test('CNCjs\'s feeder passes every line through translate-expression unchanged', () => {
    // CNCjs cannot evaluate the controller's #parameters, so it leaves [#…] as it was
    const context = { global: {}, posx: 1, posy: 2, posz: 3, mposx: -1, mposy: -2, mposz: -3, params: {} };
    const odd = { effectiveTipDiameter: 2.12345, retractionDistance: 0.5, xyRetract3D: 3.3333, probeFastFeedrate: 123.4567, probeFeedrate: 9.9 };
    for (const { id } of ZERO_COMMANDS) {
        for (const corner of [0, 1, 2, 3]) {
            for (const probe of [{}, odd]) {
                for (const line of block(id, corner, probe)) assert.equal(translateExpression(line, context), line);
            }
        }
    }
});
