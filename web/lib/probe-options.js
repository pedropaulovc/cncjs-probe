/*
 * Ported from gSender:
 *   src/app/src/features/Probe/index.tsx (probe routines on offer, the options
 *     handed to getProbeCode, Run gating)
 *   src/app/src/store/defaultState/index.ts (probe defaults)
 *   src/server/controllers/Grbl/GrblController.js ('gcode:safe' command)
 * https://github.com/Sienci-Labs/gsender/tree/e73082afb83ee2377ed2077537c45fec33efaba0/src
 * Copyright (C) 2021 Sienci Labs Inc.
 *
 * This file is part of cncjs-probe and, like gSender, is free software: you
 * can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, under version
 * 3 of the License. It is distributed WITHOUT ANY WARRANTY; see LICENSE.
 *
 * Modified: ported to JS (browser ES module) and cut down to the 3D probe's
 * XY, X and Y routines. The React component's state is passed in as plain
 * arguments instead of hooks and gSender's stores; CNCjs has no 'gcode:safe'
 * command, so gcodeSafe() builds the same line list on the client for a plain
 * 'gcode' command.
 */
import {
    GRBL,
    GRBLHAL,
    GRBL_ACTIVE_STATE_IDLE,
    METRIC_UNITS,
    WORKFLOW_STATE_RUNNING,
} from './constants.js';
import { getProbeCode } from './probing.js';
import { convertToImperial } from './units.js';

// store/defaultState/index.ts: widgets.probe, the settings the 3D probe's XY,
// X and Y routines read (direction is the corner, connectivityTest the check
// before Start). The tip is the WP-500's stock φ3 ruby ball (gSender: 2).
export const DEFAULT_PROBE_SETTINGS = {
    connectivityTest: true,
    probeFeedrate: 75,
    probeFastFeedrate: 150,
    retractionDistance: 2,
    direction: 0,
    tipDiameter3D: 3,
    xyRetract3D: 10,
};

// gSender's defaults for the values XY, X and Y only write into their preamble
// (the Z variables and PROBE_MOVE_FEED) and never read, so the G-code stays
// gSender's.
const PREAMBLE_ONLY = {
    zProbeDistance: 30,
    zRetractNormal: 2,
    zOffset3D: 0,
};

// index.tsx: actions.generatePossibleProbeCommands for the 3D probe, without Z and XYZ
export const PROBE_COMMANDS = [
    { id: 'XY Touch', axes: { x: true, y: true, z: false } },
    { id: 'X Touch', axes: { x: true, y: false, z: false } },
    { id: 'Y Touch', axes: { x: false, y: true, z: false } },
];

// index.tsx: generateProbeCommands. Lengths and feeds in `probe` are stored in
// mm as gSender stores them; `units` is the units the routine runs in ('mm' or
// 'in').
export const generateProbeCommands = ({
    probeCommand,
    units,
    probe,
    direction,
    $22,
    firmware,
    distance,
}) => {
    const metric = units === METRIC_UNITS;
    const length = (mm) => (metric ? mm : convertToImperial(mm));
    const options = {
        axes: probeCommand.axes,
        modal: metric ? '21' : '20',
        probeFast: length(probe.probeFastFeedrate),
        probeSlow: length(probe.probeFeedrate),
        units,
        retract: length(probe.retractionDistance),
        zRetractNormal: length(PREAMBLE_ONLY.zRetractNormal),
        zThickness: { probe3D: length(PREAMBLE_ONLY.zOffset3D) },
        probeDistances: metric
            ? { x: 30, y: 30, z: PREAMBLE_ONLY.zProbeDistance }
            : { x: 1.2, y: 1.2, z: convertToImperial(PREAMBLE_ONLY.zProbeDistance) },
        homingEnabled: $22 !== '0',
        tipDiameter3D: length(probe.tipDiameter3D),
        xyRetract3D: length(probe.xyRetract3D),
        probeMovementSpeed: 0,
        firmware,
    };

    const code = getProbeCode(options, direction);
    code.push(distance);

    return code;
};

// GrblController.js 'gcode:safe': run the commands in the preferred units and
// put the machine back in its own units afterwards. Returns null when the
// machine's units are unknown (upstream logs and sends nothing).
export const gcodeSafe = (commands, prefUnits, deviceUnits) => {
    let code = [];

    if (!deviceUnits) {
        return null;
    }
    // Force command in preferred units
    if (prefUnits !== deviceUnits) {
        code.push(prefUnits);
    }
    code = code.concat(commands);
    // return modal to previous state if they were different previously
    if (prefUnits !== deviceUnits) {
        code = code.concat(deviceUnits);
    }
    return code;
};

// index.tsx: canClick. 'connected' means a port is open in CNCjs.
export const canClick = ({ connected, workflowState, type, activeState }) => {
    if (!connected) {
        return false;
    }
    if (workflowState === WORKFLOW_STATE_RUNNING) {
        return false;
    }
    if (![GRBL, GRBLHAL].includes(type)) {
        return false;
    }
    return activeState === GRBL_ACTIVE_STATE_IDLE;
};
