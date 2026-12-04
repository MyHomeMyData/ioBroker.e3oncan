'use strict';

const { expect } = require('@iobroker/testing/node_modules/chai');
const { busGuardService, gatewayStatus } = require('./busGuardService');

/**
 * Minimal adapter mock: states in a Map, timers not started.
 *
 * @returns {any} Adapter context
 */
function makeCtx() {
    const states = new Map();
    const logs = { info: [], warn: [], debug: [] };
    return {
        namespace: 'e3oncan.0',
        states,
        logs,
        log: {
            info: msg => logs.info.push(msg),
            warn: msg => logs.warn.push(msg),
            debug: msg => logs.debug.push(msg),
            error: () => {},
            silly: () => {},
        },
        E3UdsWorkers: {},
        E3UdsSID77Workers: {},
        udsScanWorker: { workers: {} },
        extendObject: async () => {},
        subscribeStates: () => {},
        setInterval: () => null,
        clearInterval: () => {},
        delays: [],
        delay: async function (ms) {
            this.delays.push(ms);
        },
        getStateAsync: async id => states.get(id) ?? null,
        setStateAsync: async (id, st) => {
            states.set(id, st);
        },
        setStateChangedAsync: async (id, st) => {
            states.set(id, st);
        },
    };
}

/**
 * @param {any} handler  Replacement for global.fetch for the duration of one test
 * @returns {() => void} Call to restore the original global.fetch
 */
function stubFetch(handler) {
    const original = global.fetch;
    global.fetch = handler;
    return () => {
        global.fetch = original;
    };
}

/**
 * @param {any} body  Parsed JSON body
 * @returns {any} Response
 */
function jsonResponse(body) {
    return { ok: true, status: 200, json: async () => body };
}

const FREE = { enabled: true, active: false, remainingS: 0, holds: 0, critical: 0, foreign: 3, refused: 0, settled: 1 };
const HOLD = {
    enabled: true,
    active: true,
    remainingS: 540,
    holds: 1,
    critical: 4,
    foreign: 9,
    refused: 2,
    settled: 1,
    lastId: 0x69c,
    lastSid: 0x76,
};

describe('busGuardService', () => {
    it('gatewayStatus() maps the guard block of the gateway', () => {
        const now = 1_800_000_000_000;
        const st = gatewayStatus(HOLD, now, now - 60_000);
        expect(st.state).to.equal('hold');
        expect(st.id).to.equal('0x69C');
        expect(st.sid).to.equal('0x76');
        expect(st.until).to.equal(now + 540_000);
        expect(st.remaining).to.equal(540);
        expect(st.since).to.equal(now - 60_000);
        expect(st.refused).to.equal(2);
        const free = gatewayStatus(FREE, now, null);
        expect(free.state).to.equal('free');
        expect(free.until).to.equal(null);
        expect(free.id).to.equal(null);
    });

    describe('gateway transport', () => {
        it('shows the state of the gateway and logs a change once', async () => {
            const ctx = makeCtx();
            let guard = FREE;
            const restore = stubFetch(async () => jsonResponse({ guard }));
            const svc = new busGuardService(ctx);
            await svc.start({ transport: 'gateway', gatewayUrl: 'http://gw' });
            expect(svc.blocked()).to.equal(false);
            expect(ctx.states.get('info.busguard.source').val).to.equal('gateway');
            guard = HOLD;
            await svc.pollGateway();
            await svc.pollGateway();
            await svc.update();
            restore();
            expect(svc.blocked()).to.equal(true);
            expect(ctx.states.get('info.busguard.state').val).to.equal('hold');
            expect(ctx.states.get('info.busguard.sid').val).to.equal('0x76');
            expect(ctx.logs.warn).to.have.lengthOf(1);
            expect(ctx.logs.warn[0]).to.match(/^\(gateway\) Bus guard: service 0x76 seen on 0x69C/);
            expect(svc.text()).to.match(/^Bus guard of the gateway: service 0x76/);
            expect(ctx.busGuard).to.equal(undefined); // no local guard
        });

        it('a refusal of the gateway holds at once, even if the gateway does not answer the query', async () => {
            const ctx = makeCtx();
            const restore = stubFetch(async () => {
                throw new Error('timeout');
            });
            const svc = new busGuardService(ctx);
            await svc.start({ transport: 'gateway', gatewayUrl: 'http://gw' });
            expect(svc.blocked()).to.equal(false);
            await svc.onGatewayRefused();
            restore();
            expect(svc.blocked()).to.equal(true);
        });

        it('readyForScan() reports a hold of the gateway', async () => {
            const ctx = makeCtx();
            const restore = stubFetch(async () => jsonResponse({ guard: HOLD }));
            const svc = new busGuardService(ctx);
            await svc.start({ transport: 'gateway', gatewayUrl: 'http://gw' });
            const reason = await svc.readyForScan();
            restore();
            expect(reason).to.match(/^Bus guard of the gateway: service 0x76/);
        });

        it('release is forwarded to the gateway', async () => {
            const ctx = makeCtx();
            const calls = [];
            const restore = stubFetch(async (url, init) => {
                calls.push(`${init?.method ?? 'GET'} ${url}`);
                return jsonResponse({ ok: true, guard: FREE });
            });
            const svc = new busGuardService(ctx);
            await svc.start({ transport: 'gateway', gatewayUrl: 'http://gw' });
            expect(svc.onStateChange('e3oncan.0.info.busguard.release', { val: true, ack: false })).to.equal(true);
            await new Promise(resolve => setImmediate(resolve));
            await svc.release();
            restore();
            expect(calls).to.include('POST http://gw/api/guard/release');
            expect(svc.onStateChange('e3oncan.0.dev.x', { val: 1, ack: false })).to.equal(false);
        });
    });

    describe('local transport', () => {
        it('feeds frames to the guard and provides it to the UDS workers', async () => {
            const ctx = makeCtx();
            const svc = new busGuardService(ctx);
            await svc.start({ transport: 'local', holdMin: 5 });
            expect(ctx.busGuard).to.equal(svc.guard);
            expect(svc.guard.holdMs).to.equal(5 * 60 * 1000);
            svc.note({ id: 0x69c, data: Buffer.from('027601', 'hex') });
            expect(svc.blocked()).to.equal(true);
            expect(ctx.logs.warn[0]).to.match(/^Bus guard: service 0x76 seen on 0x69C/);
            expect(await svc.readyForScan()).to.match(/^Bus guard: service 0x76/);
            await svc.release();
            expect(svc.blocked()).to.equal(false);
            await svc.stop();
        });

        it('readyForScan() waits with the delay of the adapter while the guard listens', async () => {
            const ctx = makeCtx();
            const svc = new busGuardService(ctx);
            await svc.start({ transport: 'local' });
            const waits = [];
            expect(await svc.readyForScan(async text => waits.push(text))).to.equal('');
            expect(waits[0]).to.match(/^Bus guard: listening to the bus for \d+ s/);
            expect(ctx.delays).to.have.length(1);
            expect(ctx.delays[0]).to.be.greaterThan(0);
            await svc.stop();
        });

        it('replies to own workers are no foreign traffic', async () => {
            const ctx = makeCtx();
            ctx.E3UdsWorkers[0x690] = {};
            const svc = new busGuardService(ctx);
            await svc.start({ transport: 'local' });
            svc.note({ id: 0x690, data: Buffer.from('0562010C1234', 'hex') });
            svc.note({ id: 0x69c, data: Buffer.from('0562010C1234', 'hex') });
            expect(svc.status().foreign).to.equal(1);
            await svc.stop();
        });

        it('a hold survives a restart of the adapter', async () => {
            const ctx = makeCtx();
            const svc1 = new busGuardService(ctx);
            await svc1.start({ transport: 'local' });
            svc1.note({ id: 0x68c, data: Buffer.from('100B340044000100', 'hex') });
            await svc1.stop();
            const svc2 = new busGuardService(ctx);
            await svc2.start({ transport: 'local' });
            expect(svc2.blocked()).to.equal(true);
            expect(svc2.status().sid).to.equal('0x34');
            await svc2.stop();
        });

        it('switched off: nothing is held', async () => {
            const ctx = makeCtx();
            const svc = new busGuardService(ctx);
            await svc.start({ transport: 'local', enabled: false });
            svc.note({ id: 0x69c, data: Buffer.from('027601', 'hex') });
            expect(svc.blocked()).to.equal(false);
            expect(await ctx.busGuard.acquire(0x680)).to.equal(true);
            await svc.stop();
        });
    });
});
