'use strict';

/**
 * Bus guard of the adapter: one guard for the UDS bus.
 *
 * - Local CAN interface: a BusGuard (lib/busGuard.js) watches the frames received on
 *   the UDS channel. The UDS workers ask it before sending a request (ctx.busGuard).
 * - open3e-esp32 gateway: the gateway has its own bus guard and refuses requests while
 *   it holds. The adapter does not watch the bus itself, it shows the gateway's state
 *   (GET /api/status, block "guard") and forwards a release (POST /api/guard/release).
 *
 * In both cases the state is shown in info.busguard.* and info.busguard.release ends a
 * hold by hand. A local hold survives a restart of the adapter (info.busguard.snapshot).
 */

const { BusGuard, describe, HOLD_MS } = require('./busGuard');

const UPDATE_MS = 5000; // update of the states
const GATEWAY_POLL_MS = 10000; // query of the gateway's guard
const GATEWAY_HOLD_MS = 10 * 60 * 1000; // hold time of the gateway (BUS_GUARD_HOLD_MS of open3e-esp32)
const SCAN_OBSERVE_MS = 10000; // the guard must have listened this long before a scan starts
const BASE = 'info.busguard';

/**
 * @param {number|null|undefined} n  Number
 * @param {number} digits  Number of hex digits
 * @returns {string} e.g. 0x68C, empty if not available
 */
function hex(n, digits) {
    return typeof n === 'number' && n > 0 ? `0x${n.toString(16).toUpperCase().padStart(digits, '0')}` : '';
}

/**
 * Status of the gateway's guard in the format of BusGuard.status().
 *
 * @param {object} g  Block "guard" of the gateway's /api/status
 * @param {number} now  Wall clock
 * @param {number|null} since  Start of the hold as noticed by the adapter
 * @returns {object} Status
 */
function gatewayStatus(g, now, since) {
    const held = g.active === true;
    const remaining = held ? Number(g.remainingS) || 0 : 0;
    const until = now + remaining * 1000;
    return {
        state: held ? 'hold' : 'free',
        enabled: g.enabled !== false,
        id: hex(g.lastId, 3) || null,
        sid: hex(g.lastSid, 2) || null,
        since: held ? since : null,
        // The gateway reports the remaining time only; the hold ends GATEWAY_HOLD_MS after the last critical frame.
        last: held ? until - GATEWAY_HOLD_MS : null,
        until: held ? until : null,
        remaining,
        critical: Number(g.critical) || 0,
        foreign: Number(g.foreign) || 0,
        holds: Number(g.holds) || 0,
        refused: Number(g.refused) || 0,
        settled: Number(g.settled) || 0,
    };
}

/**
 * Bus guard of the adapter (local guard or mirror of the gateway's guard), states and release
 */
class busGuardService {
    /**
     * @param {object} ctx  Adapter
     */
    constructor(ctx) {
        this.ctx = ctx;
        this.guard = null; // local guard, null for gateway transport
        this.gatewayBase = null;
        this.gatewayGuard = null; // last status of the gateway's guard
        this.gatewaySince = null;
        this.gatewayReported = false; // hold of the gateway already logged
        this.gatewayPollRunning = false;
        this.updateHandle = null;
        this.pollHandle = null;
        this.lastSnapshot = '';
        this.started = false;
    }

    /**
     * @param {object} opts  Options
     * @param {string} opts.transport  'local' or 'gateway'
     * @param {string} [opts.gatewayUrl]  REST base URL of the gateway
     * @param {boolean} [opts.enabled]  Local guard active (default true)
     * @param {number} [opts.holdMin]  Hold time of the local guard in minutes (default 10)
     */
    async start(opts) {
        const ctx = this.ctx;
        if (this.started) {
            return;
        }
        this.started = true;
        await this.initStates();
        if (opts.transport === 'gateway') {
            this.gatewayBase = opts.gatewayUrl;
            await ctx.setStateChangedAsync(`${BASE}.source`, { val: 'gateway', ack: true });
            await this.pollGateway();
            this.pollHandle = ctx.setInterval(() => this.pollGateway(), GATEWAY_POLL_MS);
        } else {
            const holdMin = Number(opts.holdMin);
            this.guard = new BusGuard({
                enabled: opts.enabled !== false,
                holdMs: holdMin >= 1 ? holdMin * 60 * 1000 : HOLD_MS,
                sleep: ms => ctx.delay(ms),
                // Replies to our own requests are not foreign traffic. Workers are stored by reply identifier.
                isOwnRx: id =>
                    !!(ctx.E3UdsWorkers[id] || ctx.E3UdsSID77Workers[id] || ctx.udsScanWorker?.workers?.[id]),
                onChange: st => this.logChange(st),
            });
            try {
                const snap = await ctx.getStateAsync(`${BASE}.snapshot`);
                if (snap && typeof snap.val === 'string' && snap.val) {
                    this.guard.restore(JSON.parse(snap.val));
                    this.lastSnapshot = snap.val;
                }
            } catch (e) {
                ctx.log.warn(`Bus guard: could not restore the stored state: ${e.message}`);
            }
            ctx.busGuard = this.guard;
            await ctx.setStateChangedAsync(`${BASE}.source`, { val: 'adapter', ack: true });
            if (!this.guard.enabled) {
                ctx.log.info('Bus guard is switched off in the settings.');
            }
        }
        ctx.subscribeStates(`${BASE}.release`);
        await this.update();
        this.updateHandle = ctx.setInterval(() => this.update(), UPDATE_MS);
    }

    /**
     * Stop timers and store the state of a local hold
     */
    async stop() {
        const ctx = this.ctx;
        this.started = false;
        if (this.updateHandle) {
            ctx.clearInterval(this.updateHandle);
            this.updateHandle = null;
        }
        if (this.pollHandle) {
            ctx.clearInterval(this.pollHandle);
            this.pollHandle = null;
        }
        if (this.guard) {
            await this.storeSnapshot();
        }
    }

    /**
     * Feed a frame received on the UDS channel (local transport only).
     *
     * @param {{id: number, data: ArrayLike<number>}} msg  CAN message
     */
    note(msg) {
        if (this.guard) {
            this.guard.note(msg.id, msg.data);
        }
    }

    /**
     * @returns {object|null} Status in the format of BusGuard.status()
     */
    status() {
        if (this.guard) {
            return this.guard.status();
        }
        if (this.gatewayGuard) {
            return gatewayStatus(this.gatewayGuard, Date.now(), this.gatewaySince);
        }
        return null;
    }

    /**
     * @returns {boolean} true while nothing may be sent
     */
    blocked() {
        if (this.guard) {
            return this.guard.blocked();
        }
        return this.gatewayGuard?.active === true;
    }

    /**
     * @returns {number} Milliseconds the guard has been listening to the bus
     */
    uptimeMs() {
        return this.guard ? this.guard.uptimeMs() : Infinity;
    }

    /**
     * @returns {string} Description of the current state, e.g. for logs
     */
    text() {
        const st = this.status();
        if (!st) {
            return 'Bus guard: state not known';
        }
        const text = describe(st);
        return this.guard ? text : text.replace('Bus guard:', 'Bus guard of the gateway:');
    }

    /**
     * Check before a scan: the bus must not be held, and a local guard must have listened
     * for a while (it may just have been started, e.g. by a device scan connecting the bus).
     *
     * @param {(text: string) => Promise<void>} [onWait]  Called once if the scan has to wait for the guard
     * @returns {Promise<string>} '' if the scan may start, otherwise the reason
     */
    async readyForScan(onWait) {
        if (!this.started) {
            return '';
        }
        if (this.gatewayBase) {
            await this.pollGateway();
        }
        if (this.blocked()) {
            return this.text();
        }
        const waitMs = SCAN_OBSERVE_MS - this.uptimeMs();
        if (waitMs > 0 && this.guard?.enabled) {
            if (onWait) {
                await onWait(
                    `Bus guard: listening to the bus for ${Math.ceil(waitMs / 1000)} s before the scan starts.`,
                );
            }
            await this.ctx.delay(waitMs);
            if (this.blocked()) {
                return this.text();
            }
        }
        return '';
    }

    /**
     * The gateway refused a request because its bus guard holds. Query its state at once.
     */
    async onGatewayRefused() {
        if (this.gatewayGuard?.active !== true) {
            // Known from the refusal already (e.g. a running scan must stop at once, even if
            // the gateway does not answer the query); the details follow with the query.
            this.gatewayGuard = { ...(this.gatewayGuard ?? {}), active: true };
            this.gatewaySince = Date.now();
        }
        await this.pollGateway();
    }

    /**
     * End a hold by hand.
     */
    async release() {
        const ctx = this.ctx;
        if (this.guard) {
            ctx.log.info('Bus guard: hold released by hand.');
            this.guard.release();
            await this.storeSnapshot();
        } else if (this.gatewayBase) {
            try {
                const res = await fetch(`${this.gatewayBase}/api/guard/release`, {
                    method: 'POST',
                    signal: AbortSignal.timeout(5000),
                });
                if (!res.ok) {
                    throw new Error(`HTTP ${res.status}`);
                }
                ctx.log.info('Bus guard of the gateway: hold released by hand.');
            } catch (e) {
                ctx.log.warn(`Bus guard: could not release the hold of the gateway: ${e.message}`);
            }
            await this.pollGateway();
        }
        await this.update();
    }

    /**
     * Handle a change of a subscribed state
     *
     * @param {string} id  State id
     * @param {ioBroker.State | null | undefined} state  State
     * @returns {boolean} true if the state belongs to the bus guard
     */
    onStateChange(id, state) {
        if (id !== `${this.ctx.namespace}.${BASE}.release`) {
            return false;
        }
        if (state && !state.ack && state.val) {
            this.release().catch(e => this.ctx.log.warn(`Bus guard: release failed: ${e.message}`));
        }
        return true;
    }

    /**
     * @param {object} st  Status
     */
    logChange(st) {
        if (st.state === 'hold') {
            this.ctx.log.warn(`${this.guard ? '' : '(gateway) '}${describe(st)}`);
        } else {
            this.ctx.log.info(`${this.guard ? '' : '(gateway) '}${describe(st)}`);
        }
    }

    /**
     * Query the state of the gateway's bus guard
     */
    async pollGateway() {
        if (!this.gatewayBase || this.gatewayPollRunning) {
            return;
        }
        this.gatewayPollRunning = true;
        try {
            const res = await fetch(`${this.gatewayBase}/api/status`, { signal: AbortSignal.timeout(5000) });
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }
            const body = Object(await res.json());
            const g = body && typeof body.guard === 'object' ? body.guard : null;
            if (!g) {
                return; // firmware without bus guard
            }
            const wasActive = this.gatewayGuard?.active === true;
            if (g.active === true && !wasActive) {
                this.gatewaySince = Date.now();
            }
            this.gatewayGuard = g;
            if ((g.active === true) !== this.gatewayReported) {
                this.gatewayReported = g.active === true;
                this.logChange(gatewayStatus(g, Date.now(), this.gatewaySince));
            }
        } catch (e) {
            this.ctx.log.debug(`Bus guard: could not query the gateway: ${e.message}`);
        } finally {
            this.gatewayPollRunning = false;
        }
    }

    /**
     * Store the state of a local hold, so it survives a restart of the adapter
     */
    async storeSnapshot() {
        if (!this.guard) {
            return;
        }
        const snap = JSON.stringify(this.guard.snapshot());
        if (snap !== this.lastSnapshot) {
            this.lastSnapshot = snap;
            await this.ctx.setStateAsync(`${BASE}.snapshot`, { val: snap, ack: true });
        }
    }

    /**
     * Update the states info.busguard.*
     */
    async update() {
        const ctx = this.ctx;
        try {
            if (this.guard) {
                this.guard.tick();
                await this.storeSnapshot();
            }
            const st = this.status();
            if (!st) {
                return;
            }
            const values = {
                state: st.state,
                enabled: st.enabled,
                id: st.id ?? '',
                sid: st.sid ?? '',
                since: st.since ?? 0,
                until: st.until ?? 0,
                remaining: st.remaining,
                critical: st.critical,
                foreign: st.foreign,
                holds: st.holds,
                refused: st.refused,
                settled: st.settled,
            };
            for (const [key, val] of Object.entries(values)) {
                await ctx.setStateChangedAsync(`${BASE}.${key}`, { val, ack: true });
            }
        } catch (e) {
            ctx.log.debug(`Bus guard: could not update states: ${e.message}`);
        }
    }

    /**
     * Create the states info.busguard.*
     */
    async initStates() {
        const ctx = this.ctx;
        await ctx.extendObject(BASE, {
            type: 'channel',
            common: { name: 'Bus guard: no requests while another device programs a control unit' },
            native: {},
        });
        const ro = { read: true, write: false };
        const defs = {
            state: { name: 'State of the bus guard (free/hold)', type: 'string', role: 'text', ...ro },
            source: { name: 'Bus guard of adapter or gateway', type: 'string', role: 'text', ...ro },
            enabled: { name: 'Bus guard switched on', type: 'boolean', role: 'indicator', ...ro },
            id: { name: 'CAN ID of the last critical frame', type: 'string', role: 'text', ...ro },
            sid: { name: 'Service of the last critical frame', type: 'string', role: 'text', ...ro },
            since: { name: 'Start of the hold', type: 'number', role: 'date', ...ro },
            until: { name: 'End of the hold', type: 'number', role: 'date', ...ro },
            remaining: { name: 'Remaining time of the hold', type: 'number', role: 'value', unit: 's', ...ro },
            critical: { name: 'Number of critical frames seen', type: 'number', role: 'value', ...ro },
            foreign: { name: 'Number of foreign UDS frames seen', type: 'number', role: 'value', ...ro },
            holds: { name: 'Number of holds', type: 'number', role: 'value', ...ro },
            refused: { name: 'Number of requests not sent during a hold', type: 'number', role: 'value', ...ro },
            settled: { name: 'Number of requests delayed for a gap', type: 'number', role: 'value', ...ro },
            snapshot: { name: 'Stored state of the hold (restored on start)', type: 'string', role: 'json', ...ro },
            release: { name: 'End the hold now', type: 'boolean', role: 'button', read: false, write: true },
        };
        for (const [key, common] of Object.entries(defs)) {
            await ctx.extendObject(`${BASE}.${key}`, { type: 'state', common, native: {} });
        }
    }
}

module.exports = { busGuardService, gatewayStatus };
