'use strict';

/**
 * Bus guard: keep quiet while somebody else is programming a control unit.
 *
 * The request identifier of an E3 control unit says who is addressed, not who is
 * asking. On the internal CAN bus of some devices (e.g. Vitocal 200-A ie) the
 * device's own controller uses UDS as well: during commissioning and software
 * updates it opens sessions, starts routines, resets units and downloads data to
 * them. A request of e3oncan in the middle of such a segmented transfer lands in
 * the same ISO-TP receiver and may disturb it (refer to open3e discussion #413).
 *
 * The guard watches all frames in the diagnostic range 0x680..0x6FF received on
 * the UDS channel and answers two questions before e3oncan sends a request:
 * - Is a programming-type exchange going on? Then nothing is sent until the bus
 *   has been free of such frames for the hold time (default 10 minutes).
 * - Did somebody else just talk to the same device? Then wait for a short gap
 *   first (150 ms), bounded (1.5 s), so a controller polling all day cannot
 *   silence e3oncan.
 *
 * Frames sent by e3oncan itself are not received on the same socket (SocketCAN
 * default), so they are never seen here. Frames of other programs on the same
 * host (e.g. open3e) are seen and count as foreign, which is intended.
 *
 * Classification and parameters follow bus_guard.c of open3e-esp32 (boonkerz)
 * and Open3EbusGuard.py of open3e. Difference: open3e and open3e-esp32 wait for
 * a gap after any foreign UDS frame, e3oncan only after frames on the request or
 * reply identifier of the addressed device, because it talks to several devices
 * in parallel. Critical frames hold the whole bus in all three projects.
 */

const NONE = 0; // not the start of a diagnostic message
const UDS = 1; // somebody else's ordinary request or reply
const CRITICAL = 2; // session change, reset, routine, download

const ID_FIRST = 0x680;
const ID_LAST = 0x6ff;

const HOLD_MS = 10 * 60 * 1000; // silence after the last programming-type frame
const SETTLE_MS = 150; // gap to leave after an ordinary foreign message ...
const SETTLE_MAX_MS = 1500; // ... and the longest a request of ours is delayed for it
const STARTUP_OBSERVE_MS = 2000; // listen before the first request after start

/**
 * ECUReset, RoutineControl, RequestDownload, RequestUpload, TransferData, RequestTransferExit.
 * 0x77 is the positive reply to RequestTransferExit, but also Viessmann's own write
 * service (service 77). So its reply is not counted; a download is caught by everything
 * around it.
 *
 * @param {number} sid  Service byte
 * @returns {boolean} true for a programming-type service
 */
function criticalRequest(sid) {
    return sid === 0x11 || sid === 0x31 || (sid >= 0x34 && sid <= 0x37);
}

/**
 * Classify a received CAN frame. Pure.
 *
 * @param {number} canId  CAN identifier (11 bit)
 * @param {ArrayLike<number>} data  Frame data
 * @returns {{cls: number, sid: number|null}} Class (NONE, UDS, CRITICAL) and service byte
 */
function classify(canId, data) {
    if (canId < ID_FIRST || canId > ID_LAST || !data || data.length < 2) {
        return { cls: NONE, sid: null };
    }
    // Only the frame starting a message carries the service byte. Consecutive and
    // flow control frames belong to a message already seen, and the collect stream
    // in the same identifier range consists of frames starting with 0x21 and up.
    const pci = data[0] >> 4;
    let sid;
    let sub = null;
    if (pci === 0) {
        // single frame
        const n = data[0] & 0x0f;
        if (n < 1 || n > 7 || n > data.length - 1) {
            return { cls: NONE, sid: null };
        }
        sid = data[1];
        if (n >= 2) {
            sub = data[2];
        }
    } else if (pci === 1) {
        // first frame
        const total = ((data[0] & 0x0f) << 8) | data[1];
        if (total < 8 || data.length < 8) {
            return { cls: NONE, sid: null };
        }
        sid = data[2];
        sub = data[3];
    } else {
        return { cls: NONE, sid: null };
    }
    // The same identifier may be one unit's reply and another unit's request,
    // so the service byte decides, in both directions.
    if (criticalRequest(sid)) {
        return { cls: CRITICAL, sid };
    }
    if (sid >= 0x40 && sid !== 0x77 && sid !== 0x7f && criticalRequest(sid - 0x40)) {
        return { cls: CRITICAL, sid };
    }
    // Session control: 0x01 is the default session. Anything else is somebody
    // settling in for more. Bit 7 suppresses the positive reply.
    if ((sid === 0x10 || sid === 0x50) && sub !== null && (sub & 0x7f) !== 0x01) {
        return { cls: CRITICAL, sid };
    }
    // A refusal of a critical service still means somebody tried.
    if (sid === 0x7f && sub !== null && criticalRequest(sub)) {
        return { cls: CRITICAL, sid };
    }
    return { cls: UDS, sid };
}

/**
 * @param {number|null} n  Number
 * @param {number} digits  Number of hex digits
 * @returns {string|null} e.g. 0x68C
 */
function hex(n, digits) {
    return n === null || n === undefined ? null : `0x${n.toString(16).toUpperCase().padStart(digits, '0')}`;
}

/**
 * Guard of one CAN interface.
 *
 * Times of critical frames and releases are wall clock values (they are stored in
 * states to survive a restart of the adapter). The gap after ordinary traffic uses
 * a monotonic clock.
 */
class BusGuard {
    /**
     * @param {object} opts  Options
     * @param {boolean} [opts.enabled]  Guard active (default true)
     * @param {number} [opts.holdMs]  Hold time after the last critical frame
     * @param {number} [opts.settleMs]  Gap after foreign traffic to the same device
     * @param {number} [opts.settleMaxMs]  Longest wait for such a gap
     * @param {number} [opts.startupObserveMs]  Listening time before the first request
     * @param {() => number} [opts.clock]  Wall clock in ms (default Date.now)
     * @param {() => number} [opts.monotonic]  Monotonic clock in ms (default performance.now)
     * @param {(ms: number) => Promise<void>} opts.sleep  Sleep function, e.g. adapter.delay (required)
     * @param {(status: object) => void} [opts.onChange]  Called when the state changes between free and hold
     * @param {(canId: number) => boolean} [opts.isOwnRx]  Further check for reply identifiers of own workers
     */
    constructor(opts) {
        this.enabled = opts.enabled !== false;
        this.holdMs = opts.holdMs ?? HOLD_MS;
        this.settleMs = opts.settleMs ?? SETTLE_MS;
        this.settleMaxMs = opts.settleMaxMs ?? SETTLE_MAX_MS;
        this.startupObserveMs = opts.startupObserveMs ?? STARTUP_OBSERVE_MS;
        this._clock = opts.clock ?? (() => Date.now());
        this._mono = opts.monotonic ?? (() => performance.now());
        if (typeof opts?.sleep !== 'function') {
            // No fallback on a plain timer: it would keep running after the adapter has stopped.
            throw new Error('BusGuard: opts.sleep is required');
        }
        this._sleep = opts.sleep;
        this.onChange = opts.onChange ?? null;
        this.isOwnRx = opts.isOwnRx ?? null;

        this.lastCritical = 0; // wall clock of the last critical frame
        this.lastId = null;
        this.lastSid = null;
        this.holdSince = 0; // wall clock of the first critical frame of the current hold
        this.released = 0; // wall clock of the last release (by hand or by switching on)
        // A guard that has just started knows nothing about the bus yet: the first
        // request waits for a gap.
        this.startedMono = this._mono();
        // Monotonic time of the last foreign UDS frame per CAN ID:
        this.lastForeign = new Map();
        // Reply identifiers of e3oncan's own workers (with count): replies to our own requests
        // are not somebody else's traffic and must not cause a gap before the next request.
        this.ownRx = new Map();
        this.counters = { critical: 0, foreign: 0, holds: 0, refused: 0, settled: 0 };
        this.reportedHold = false;
    }

    /**
     * Feed a received frame.
     *
     * @param {number} canId  CAN identifier
     * @param {ArrayLike<number>} data  Frame data
     */
    note(canId, data) {
        const { cls, sid } = classify(canId, data);
        if (cls === NONE) {
            return;
        }
        if (cls === UDS && (this.ownRx.has(canId) || (this.isOwnRx && this.isOwnRx(canId)))) {
            return; // most likely the reply to our own request. Critical frames always count.
        }
        this.counters.foreign += 1;
        this.lastForeign.set(canId, this._mono());
        if (cls === CRITICAL) {
            const now = this._clock();
            this.counters.critical += 1;
            if (this.enabled && !this._held(now)) {
                this.counters.holds += 1;
                this.holdSince = now;
            }
            this.lastCritical = now;
            this.lastId = canId;
            this.lastSid = sid;
            this.tick();
        }
    }

    /**
     * A worker of e3oncan receives its replies on rxId.
     *
     * @param {number} rxId  Reply identifier
     */
    registerOwn(rxId) {
        this.ownRx.set(rxId, (this.ownRx.get(rxId) ?? 0) + 1);
    }

    /**
     * @param {number} rxId  Reply identifier
     */
    unregisterOwn(rxId) {
        const n = (this.ownRx.get(rxId) ?? 0) - 1;
        if (n > 0) {
            this.ownRx.set(rxId, n);
        } else {
            this.ownRx.delete(rxId);
        }
    }

    /**
     * @param {number} now  Wall clock
     * @returns {boolean} true while held
     */
    _held(now) {
        return this.enabled && this.lastCritical > this.released && now - this.lastCritical < this.holdMs;
    }

    /**
     * @returns {boolean} true while nothing may be sent
     */
    blocked() {
        return this._held(this._clock());
    }

    /**
     * @returns {number} Milliseconds the guard has been listening
     */
    uptimeMs() {
        return this._mono() - this.startedMono;
    }

    /**
     * Milliseconds still to wait after foreign traffic to the device with request
     * identifier target (its replies are on target + 0x10); 0 means go.
     *
     * @param {number} target  Request identifier of the device to be addressed
     * @returns {number} Milliseconds
     */
    settleRemaining(target) {
        if (!this.enabled) {
            return 0;
        }
        const last = Math.max(
            this.startedMono,
            this.lastForeign.get(target) ?? -Infinity,
            this.lastForeign.get(target + 0x10) ?? -Infinity,
        );
        return Math.max(0, this.settleMs - (this._mono() - last));
    }

    /**
     * Call right before sending a request (single frame or first frame) to target.
     * Waits for the listening time after start and for a gap after foreign traffic
     * to the same device. Never throws.
     *
     * @param {number} target  Request identifier of the device to be addressed
     * @returns {Promise<boolean>} true: send now; false: bus is held, do not send
     */
    async acquire(target) {
        if (!this.enabled) {
            return true;
        }
        if (this.blocked()) {
            return this._refuse();
        }
        const observe = this.startupObserveMs - this.uptimeMs();
        if (observe > 0) {
            await this._sleep(observe);
            if (this.blocked()) {
                return this._refuse();
            }
        }
        const start = this._mono();
        let settled = false;
        for (;;) {
            const gap = this.settleRemaining(target);
            const waited = this._mono() - start;
            if (gap <= 0 || waited >= this.settleMaxMs) {
                break;
            }
            if (!settled) {
                settled = true;
                this.counters.settled += 1;
            }
            await this._sleep(Math.min(gap, this.settleMaxMs - waited) + 1);
        }
        if (this.blocked()) {
            return this._refuse();
        }
        return true;
    }

    /**
     * @returns {boolean} false
     */
    _refuse() {
        this.counters.refused += 1;
        this.tick();
        return false;
    }

    /**
     * End a hold early: the person at the device knows the commissioning run is
     * over. The next critical frame starts a new hold.
     */
    release() {
        this.released = this._clock();
        this.tick();
    }

    /**
     * @param {boolean} on  Switch guard on or off. Frames seen while switched off do not hold.
     */
    setEnabled(on) {
        if (on && !this.enabled) {
            this.released = this._clock();
        }
        this.enabled = on;
        this.tick();
    }

    /**
     * Report a change between free and hold via onChange. Call periodically to
     * notice the end of a hold.
     */
    tick() {
        const held = this.blocked();
        if (held !== this.reportedHold) {
            this.reportedHold = held;
            if (this.onChange) {
                this.onChange(this.status());
            }
        }
    }

    /**
     * @returns {{state: string, enabled: boolean, id: string|null, sid: string|null, since: number|null,
     *   last: number|null, until: number|null, remaining: number, critical: number, foreign: number,
     *   holds: number, refused: number, settled: number}} Status
     */
    status() {
        const now = this._clock();
        const held = this._held(now);
        return {
            state: held ? 'hold' : 'free',
            enabled: this.enabled,
            id: hex(this.lastId, 3),
            sid: hex(this.lastSid, 2),
            since: held ? this.holdSince : null,
            last: this.lastCritical || null,
            until: held ? this.lastCritical + this.holdMs : null,
            remaining: held ? Math.round((this.lastCritical + this.holdMs - now) / 1000) : 0,
            ...this.counters,
        };
    }

    /**
     * @returns {{lastCritical: number, id: number|null, sid: number|null, holdSince: number, released: number}}
     *   Data to be stored, so a hold survives a restart of the adapter
     */
    snapshot() {
        return {
            lastCritical: this.lastCritical,
            id: this.lastId,
            sid: this.lastSid,
            holdSince: this.holdSince,
            released: this.released,
        };
    }

    /**
     * Restore a stored snapshot. A hold continues with the remaining time.
     *
     * @param {object} snap  Result of snapshot()
     */
    restore(snap) {
        if (!snap || typeof snap !== 'object') {
            return;
        }
        const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
        if (num(snap.lastCritical) > this.lastCritical) {
            this.lastCritical = num(snap.lastCritical);
            this.lastId = typeof snap.id === 'number' ? snap.id : null;
            this.lastSid = typeof snap.sid === 'number' ? snap.sid : null;
            this.holdSince = num(snap.holdSince) || this.lastCritical;
        }
        this.released = Math.max(this.released, num(snap.released));
        this.tick();
    }
}

/**
 * Human readable text of a status, e.g. for logs.
 *
 * @param {object} status  Result of BusGuard.status()
 * @returns {string} Text
 */
function describe(status) {
    if (status.state !== 'hold') {
        return 'Bus guard: bus is free again';
    }
    const hms = t => (t ? new Date(t).toTimeString().slice(0, 8) : '?');
    return (
        `Bus guard: service ${status.sid ?? '?'} seen on ${status.id ?? '?'} at ${hms(status.last)}, ` +
        `nothing is sent before ${hms(status.until)}`
    );
}

module.exports = {
    BusGuard,
    classify,
    describe,
    NONE,
    UDS,
    CRITICAL,
    HOLD_MS,
    SETTLE_MS,
    SETTLE_MAX_MS,
    STARTUP_OBSERVE_MS,
};
