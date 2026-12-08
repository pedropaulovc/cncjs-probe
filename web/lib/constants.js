/*
 * Ported from gSender: src/app/src/constants/index.ts (units, firmware and
 * state names used by the Probe tool)
 * https://github.com/Sienci-Labs/gsender/tree/e73082afb83ee2377ed2077537c45fec33efaba0/src/app/src
 * Copyright (C) 2021 Sienci Labs Inc.
 *
 * This file is part of cncjs-probe and, like gSender, is free software: you
 * can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, under version
 * 3 of the License. It is distributed WITHOUT ANY WARRANTY; see LICENSE.
 *
 * Modified: ported to JS (browser ES module); only the constants the 3D
 * probe's routines use are kept.
 */

export const IMPERIAL_UNITS = 'in';
export const METRIC_UNITS = 'mm';
export const GRBL = 'Grbl';
export const GRBLHAL = 'grblHAL';
export const WORKFLOW_STATE_RUNNING = 'running';
export const GRBL_ACTIVE_STATE_IDLE = 'Idle';
