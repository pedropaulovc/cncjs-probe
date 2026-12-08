/*
 * Ported from gSender: src/app/src/features/Probe/index.tsx (Run gating)
 * https://github.com/Sienci-Labs/gsender/tree/e73082afb83ee2377ed2077537c45fec33efaba0/src
 * Copyright (C) 2021 Sienci Labs Inc.
 *
 * This file is part of cncjs-probe and, like gSender, is free software: you
 * can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, under version
 * 3 of the License. It is distributed WITHOUT ANY WARRANTY; see LICENSE.
 *
 * Modified: ported to JS (browser ES module); the React component's state is
 * passed in as plain arguments instead of hooks and gSender's stores.
 */
import {
    GRBL,
    GRBLHAL,
    GRBL_ACTIVE_STATE_IDLE,
    WORKFLOW_STATE_RUNNING,
} from './constants.js';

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
