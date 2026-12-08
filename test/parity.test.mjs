// Golden parity: the ported modules emit exactly what gSender emits, line for
// line, for the same inputs. Upstream is the vendored source in test/upstream,
// pinned to gSender e73082afb83ee2377ed2077537c45fec33efaba0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadUpstream, resetGsender } from './helpers/upstream.mjs';
import * as probing from '../web/lib/probing.js';
import * as units from '../web/lib/units.js';
import * as softLimits from '../web/lib/soft-limits.js';
import { setControllerSettings, setMachinePosition } from '../web/lib/machine-store.js';
import { DEFAULT_PROBE_SETTINGS, PROBE_COMMANDS, generateProbeCommands } from '../web/lib/probe-options.js';

const upstream = await loadUpstream();

// the 3D probe's XY, X and Y routines, the ones the widget keeps
const AXES = PROBE_COMMANDS.map((c) => c.axes);
const DIRECTIONS = [0, 1, 2, 3];
const UNITS = ['mm', 'in'];
// homing off; on with room below Z; on close to the bottom of Z travel (clamps the probe distance)
const MACHINES = [
    { homing: false, $132: undefined, mposZ: undefined },
    { homing: true, $132: '120', mposZ: '-10.000' },
    { homing: true, $132: '80', mposZ: '-62.500' },
];
const FIRMWARE = ['Grbl', 'grblHAL'];
// the defaults, and odd values for what the operator can set
const PROBES = [
    { ...DEFAULT_PROBE_SETTINGS },
    { ...DEFAULT_PROBE_SETTINGS, probeFeedrate: 40, probeFastFeedrate: 300, retractionDistance: 3.5, tipDiameter3D: 1.5, xyRetract3D: 7.25 },
];
// gSender's defaults for what XY, X and Y only write into their preamble
const PREAMBLE_ONLY = { zProbeDistance: 30, zRetractNormal: 2, probe3D: 0 };
const toInch = (v) => Number((v / 25.4).toFixed(3));

// The ProbingOptions gSender's Probe widget (index.tsx generateProbeCommands)
// builds for the 3D Probe plate.
const probingOptions = ({ axes, unit, machineCase, firmware, probe }) => {
    const metric = unit === 'mm';
    const length = (mm) => (metric ? mm : toInch(mm));
    return {
        axes,
        modal: metric ? '21' : '20',
        probeFast: length(probe.probeFastFeedrate),
        probeSlow: length(probe.probeFeedrate),
        units: unit,
        retract: length(probe.retractionDistance),
        zRetractNormal: length(PREAMBLE_ONLY.zRetractNormal),
        zRetractAuto: 1,
        toolDiameter: 6.35,
        zThickness: { standardBlock: length(15), autoZero: 5, zProbe: length(15), probe3D: length(PREAMBLE_ONLY.probe3D) },
        xyThickness: length(10),
        plateType: '3D Probe',
        $13: '0',
        probeDistances: metric ? { x: 30, y: 30, z: PREAMBLE_ONLY.zProbeDistance } : { x: 1.2, y: 1.2, z: toInch(PREAMBLE_ONLY.zProbeDistance) },
        probeType: 'Diameter',
        homingEnabled: machineCase.homing,
        tipDiameter3D: length(probe.tipDiameter3D),
        xyRetract3D: length(probe.xyRetract3D),
        probeMovementSpeed: 0,
        probeMovementSpeedAuto: 0,
        firmware,
    };
};

const useMachine = (machineCase) => {
    const settings = { settings: machineCase.$132 === undefined ? {} : { $132: machineCase.$132 } };
    const mpos = machineCase.mposZ === undefined ? {} : { x: '-100.000', y: '-50.000', z: machineCase.mposZ };
    resetGsender({ redux: { controller: { settings, mpos } } });
    setControllerSettings(settings);
    setMachinePosition(mpos);
};

function* cases() {
    for (const axes of AXES)
        for (const direction of DIRECTIONS)
            for (const unit of UNITS)
                for (const machineCase of MACHINES)
                    for (const firmware of FIRMWARE)
                        for (const probe of PROBES)
                            yield { axes, direction, unit, machineCase, firmware, probe };
}

test('the 3D probe\'s XY, X and Y routines match gSender, and so does the options builder', (t) => {
    let count = 0;
    for (const c of cases()) {
        useMachine(c.machineCase);
        const options = probingOptions(c);
        const expected = upstream.probing.getProbeCode(structuredClone(options), c.direction);
        assert.ok(expected.length > 0);
        assert.deepStrictEqual(probing.getProbeCode(structuredClone(options), c.direction), expected, `differs for ${JSON.stringify(c)}`);
        // what the widget hands getProbeCode is what index.tsx hands it
        const built = generateProbeCommands({
            probeCommand: { axes: c.axes },
            units: c.unit,
            probe: c.probe,
            direction: c.direction,
            $22: c.machineCase.homing ? '1' : '0',
            firmware: c.firmware,
            distance: 'G90',
        });
        assert.deepStrictEqual(built, [...expected, 'G90'], `options differ for ${JSON.stringify(c)}`);
        count += 1;
    }
    t.diagnostic(`${count} cases, 0 diffs`);
});

test('the exported probing helpers match gSender', () => {
    for (const d of [0, 1, 2, 3, 4]) {
        assert.deepStrictEqual(probing.getProbeDirections(d), upstream.probing.getProbeDirections(d));
    }
    for (const axis of ['x', 'y', 'X', 'Y']) {
        assert.deepStrictEqual(probing.getSingleAxisStandardRoutine(axis), upstream.probing.getSingleAxisStandardRoutine(axis, false));
    }
});

test('unit conversions and soft limits match gSender', () => {
    for (const v of [0, 1, 2.5, 6.35, 15.5, 25.4, 30, 150, 0.125, 1.2, -3.3]) {
        assert.equal(units.mm2in(v), upstream.units.mm2in(v));
        assert.equal(units.in2mm(v), upstream.units.in2mm(v));
        assert.equal(units.convertToImperial(v), upstream.units.convertToImperial(v));
    }
    for (const machineCase of MACHINES) {
        useMachine(machineCase);
        assert.deepStrictEqual(softLimits.getZTravels(), upstream.softLimits.getZTravels());
        for (const d of [5, 25, 30, 200]) assert.equal(softLimits.getZDownTravel(d), upstream.softLimits.getZDownTravel(d));
    }
});
