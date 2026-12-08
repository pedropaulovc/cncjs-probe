/*
 * Ported from gSender: src/app/src/constants/index.ts (firmware and state
 * names used by the Probe tool's Run gating)
 * https://github.com/Sienci-Labs/gsender/tree/e73082afb83ee2377ed2077537c45fec33efaba0/src/app/src
 * Copyright (C) 2021 Sienci Labs Inc.
 *
 * This file is part of cncjs-probe and, like gSender, is free software: you
 * can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, under version
 * 3 of the License. It is distributed WITHOUT ANY WARRANTY; see LICENSE.
 *
 * Modified: ported to JS (browser ES module); only the constants canClick uses
 * are kept.
 */

export const GRBL = 'Grbl';
export const GRBLHAL = 'grblHAL';
export const WORKFLOW_STATE_RUNNING = 'running';
export const GRBL_ACTIVE_STATE_IDLE = 'Idle';
