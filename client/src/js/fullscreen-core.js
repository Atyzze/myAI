export const FULLSCREEN_WAVEFORM = 'waveform';
export const FULLSCREEN_TRANSCRIPT = 'transcript';

export const TILT_SETTLE_MS = 300;
export const TILT_REACH_DEG = 30;
export const TILT_MIN_LEAN = 0.5;

export function fullscreenAfterTap(showing, view, browserFullscreen = false) {
    if (showing === view) return null;
    if (showing) return view;
    return browserFullscreen ? null : view;
}

export function fullscreenAfterHidden(showing, hidden) {
    if (hidden === FULLSCREEN_WAVEFORM) return null;
    return showing === hidden ? null : showing;
}

// The turn, in degrees clockwise, that makes a view drawn for the phone held upright read upright
// as it is held now: 90 with its left edge down, -90 with its right edge down, 0 upright or upside
// down, and null when it lies too flat or between two of those to say.
export function phoneTurn(beta, gamma) {
    if (beta == null || gamma == null) return null;
    const b = Number(beta) * Math.PI / 180;
    const g = Number(gamma) * Math.PI / 180;
    if (!Number.isFinite(b) || !Number.isFinite(g)) return null;
    const towardRight = Math.sin(g) * Math.cos(b);
    const towardTop = -Math.sin(b);
    if (Math.hypot(towardRight, towardTop) < TILT_MIN_LEAN) return null;
    const down = Math.atan2(towardRight, -towardTop) * 180 / Math.PI;
    if (Math.abs(down) <= TILT_REACH_DEG || Math.abs(down) >= 180 - TILT_REACH_DEG) return 0;
    if (Math.abs(down - 90) <= TILT_REACH_DEG) return -90;
    if (Math.abs(down + 90) <= TILT_REACH_DEG) return 90;
    return null;
}

export function restingTilt() {
    return { turn: 0, pending: null, since: 0 };
}

export function followTilt(tilt, turn, now) {
    if (turn === null || turn === tilt.turn) {
        return tilt.pending === null ? tilt : { turn: tilt.turn, pending: null, since: 0 };
    }
    if (turn !== tilt.pending) return { turn: tilt.turn, pending: turn, since: now };
    return now - tilt.since >= TILT_SETTLE_MS ? { turn, pending: null, since: 0 } : tilt;
}

// The screen's own angle is how far the system has already turned the page; only what is left is
// turned here, so a screen that turns by itself is never turned twice.
export function viewTurn(phone, screenAngle) {
    const turned = ((Number(screenAngle) || 0) % 360 + 360) % 360;
    const left = (((phone || 0) - turned) % 360 + 540) % 360 - 180;
    return left === 90 || left === -90 ? left : 0;
}
