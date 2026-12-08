/*
 * Ported from gSender: src/app/src/lib/Probing.ts
 * https://github.com/Sienci-Labs/gsender/blob/e73082afb83ee2377ed2077537c45fec33efaba0/src/app/src/lib/Probing.ts
 * Copyright (C) 2025 Sienci Labs Inc.
 *
 * This file is part of cncjs-probe and, like gSender, is free software: you
 * can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, under version
 * 3 of the License. It is distributed WITHOUT ANY WARRANTY; see LICENSE.
 *
 * Modified: ported to JS (browser ES module), and cut down to the 3D probe's
 * XY, X and Y routines: the other touch plates, the Z routines and the
 * AutoZero and BitZero routines are gone, and so are the branches for them.
 * Function names, structure and the G-code these routines emit are unchanged.
 */
import { GRBLHAL, METRIC_UNITS } from './constants.js';
import { mm2in } from './units.js';
import { getZDownTravel } from './soft-limits.js';

const BL = 0;
const TL = 1;
const TR = 2;
const BR = 3;

// Returns which direction to probe in for X and Y - positive or negative
export const getProbeDirections = (
    corner,
) => {
    if (corner === BL) {
        return [1, 1];
    } else if (corner === TL) {
        return [1, -1];
    } else if (corner === TR) {
        return [-1, -1];
    } else if (corner === BR) {
        return [-1, 1];
    }
    return [0, 0];
};

// Setup variables for probing. XY, X and Y read only the X and Y ones; the Z
// ones and PROBE_MOVE_FEED are emitted as gSender emits them.
export const getPreamble = (options) => {
    let {
        modal,
        xRetractModifier,
        yRetractModifier,
        axes,
        xProbeDistance,
        yProbeDistance,
        zProbeDistance,
        probeFast,
        probeSlow,
        zThickness: zThicknesses,
        xThickness,
        yThickness,
        xRetract,
        yRetract,
        zRetract,
        zRetractNormal,
        firmware,
        xyPositionAdjust,
        zPositionAdjust,
        homingEnabled,
        probeMovementSpeed = 0,
    } = options;
    let initialOffsets = 'G10 L20 P0 ';

    const probeDelay = firmware === GRBLHAL ? 0.05 : 0.15;

    const zThickness = zThicknesses.probe3D;

    // Add axes to initial zeroing
    Object.keys(axes).forEach((axis) => {
        if (axes[axis]) {
            initialOffsets += `${axis.toUpperCase()}0`;
        }
    });

    // Soft limits handling - how far can we go down
    if (homingEnabled) {
        zProbeDistance = getZDownTravel(Math.abs(zProbeDistance)) * -1;
    }

    return [
        '; Initial Probe setup',
        '%UNITS=modal.units',
        `%Z_ADJUST=${zPositionAdjust}`,
        `%X_ADJUST=${xyPositionAdjust}`,
        `%Y_ADJUST=${xyPositionAdjust}`,
        `%X_PROBE_DISTANCE=${xProbeDistance}`,
        `%Y_PROBE_DISTANCE=${yProbeDistance}`,
        `%Z_PROBE_DISTANCE=${zProbeDistance}`,
        `%PROBE_FAST_FEED=${probeFast}`,
        `%PROBE_SLOW_FEED=${probeSlow}`,
        `%X_RETRACT_DISTANCE=${xRetract}`,
        `%Y_RETRACT_DISTANCE=${yRetract}`,
        `%Z_RETRACT_DISTANCE=${zRetract}`,
        `%Z_RETRACT_FINAL=${zRetractNormal}`,
        `%Z_THICKNESS=${zThickness}`,
        `%X_THICKNESS=${xThickness}`,
        `%Y_THICKNESS=${yThickness}`,
        `%PROBE_DELAY=${probeDelay}`,
        `%Y_RETRACT_DIRECTION=${yRetractModifier}`,
        `%X_RETRACT_DIRECTION=${xRetractModifier}`,
        `%PROBE_MOVE_FEED=${probeMovementSpeed}`,
        `${initialOffsets}`,
        `G91 G${modal}`,
    ];
};

/*
    Variables:
    PROBE_DISTANCE: Distance to probe in a direction
    PROBE_FAST_SPEED: Fast Speed
    PROBE_SLOW_SPEED: Slow speed
    PROBE_RETRACT - Distance to retract after touch
    XY_THICKNESS - Probe XY offset - PRE COMPENSATE FOR TIP DIAMETER
    UNITS - prior units
 */
const updateOptionsForDirection = (
    options,
    direction,
) => {
    const { units } = options;
    const diameter = options.tipDiameter3D;
    options.direction = direction;
    const zThickness = options.zThickness.probe3D;

    const [xProbeDir, yProbeDir] = getProbeDirections(direction);
    const xRetractModifier = xProbeDir * -1;
    const yRetractModifier = yProbeDir * -1;
    options.xRetractModifier = xRetractModifier;
    options.yRetractModifier = yRetractModifier;

    // Setup probe directions and distances
    options.xProbeDistance = options.probeDistances.x * xProbeDir;
    options.zProbeDistance = options.probeDistances.z * -1;
    options.yProbeDistance = options.probeDistances.y * yProbeDir;

    // Setup retractions to be opposite of probe direction
    options.xRetract = options.retract * xRetractModifier;
    options.yRetract = options.retract * yRetractModifier;
    options.zRetract = options.retract;

    // Alter thickness for X and Y by the tip diameter (the 3D probe has no plate thickness)
    const toolRadius = diameter / 2;
    const toolCompensatedXY = Number((-1 * toolRadius).toFixed(3));
    options.yThickness = toolCompensatedXY * yProbeDir;
    options.xThickness = toolCompensatedXY * xProbeDir;

    //Via Chris - xyMovement should be xyThickness + retraction distance + tool Radius
    const xyMovement = options.xyRetract3D + options.retract + toolRadius;

    options.xyPositionAdjust = xyMovement; // All units already compensated

    // Via Chris - Z adjust should be block thickness + retraction
    const probe3dOffset =
        units === METRIC_UNITS ? 5 : Number(mm2in(5).toFixed(3));

    options.zPositionAdjust = options.retract + zThickness + probe3dOffset;

    return options;
};

export const getSingleAxisStandardRoutine = (axis) => {
    axis = axis.toUpperCase();
    const p = 'P0';
    const axisRetract = `${axis}_RETRACT_DISTANCE`;
    return [
        `; ${axis}-probe`,
        `G38.2 ${axis}[${axis}_PROBE_DISTANCE] F[PROBE_FAST_FEED]`,
        `G91 G0 ${axis}[${axisRetract}]`,
        `%retractSign=Math.sign(${axisRetract})`,
        `G38.2 ${axis}[(Math.abs(${axisRetract}) + 1) * (retractSign * -1)] F[PROBE_SLOW_FEED]`,
        'G4 P[PROBE_DELAY]',
        `G10 L20 ${p} ${axis}[${axis}_THICKNESS]`,
        `G91 G0 ${axis}[${axisRetract}]`,
    ];
};

// XY: X from beside the corner, then around it for Y
export const get3AxisStandardRoutine = (
    options,
) => {
    const code = [];

    code.push(...getPreamble(options));
    const { units } = options;

    // Extra movement to compensate for variation in bit placement informed by starting circle diameter
    // Adjustment based on Chris' suggestions
    const initialPositionAdjustment =
        units === METRIC_UNITS ? 6 : mm2in(6).toFixed(3);

    // Move into position for X
    code.push(
        'G91 G0 X[X_RETRACT_DISTANCE]',
        'G91 G0 Y[Y_ADJUST * -1 * Y_RETRACT_DIRECTION]',
    );

    // Probe X
    code.push(...getSingleAxisStandardRoutine('X'));

    // Move into position for Y
    code.push(
        `G91 G0 Y[(Y_ADJUST + ${initialPositionAdjustment}) * Y_RETRACT_DIRECTION]`,
        'G91 G0 X[X_ADJUST * -1 * X_RETRACT_DIRECTION]',
    );

    // Probe Y
    code.push(...getSingleAxisStandardRoutine('Y'));
    return code;
};

// Master function - given selected routine, determine which probe code to return for a specific direction
export const getProbeCode = (
    options,
    direction = 0,
) => {
    options = updateOptionsForDirection(options, direction);
    const { axes } = options;

    if (axes.x && axes.y) {
        return get3AxisStandardRoutine(options);
    } else if (axes.y) {
        return [...getPreamble(options), ...getSingleAxisStandardRoutine('Y')];
    } else if (axes.x) {
        return [...getPreamble(options), ...getSingleAxisStandardRoutine('X')];
    }

    // Default do nothing bc we don't recognize the options
    return [];
};
