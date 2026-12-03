'use strict';

const { expect } = require('@iobroker/testing/node_modules/chai');
const { BusGuard, classify, describe: describeStatus, NONE, UDS, CRITICAL, HOLD_MS } = require('./busGuard');

/**
 * @param {string} s  Hex string
 * @returns {number[]} Bytes
 */
function bytes(s) {
    return Array.from(Buffer.from(s, 'hex'));
}

/** Fake clock: wall clock and monotonic clock advance together, sleep advances both. */
class Clock {
    /** @param {number} start  Wall clock start in ms */
    constructor(start = 1_800_000_000_000) {
        this.wall = start;
        this.mono = 1000;
        this.slept = 0;
    }
    /** @param {number} ms  Milliseconds */
    advance(ms) {
        this.wall += ms;
        this.mono += ms;
    }
}

/**
 * @param {Clock} c  Fake clock
 * @param {object} [opts]  Further options
 * @returns {BusGuard} Guard using the fake clock
 */
function makeGuard(c, opts = {}) {
    return new BusGuard({
        clock: () => c.wall,
        monotonic: () => c.mono,
        sleep: async ms => {
            c.slept += ms;
            c.advance(ms);
        },
        startupObserveMs: 0,
        ...opts,
    });
}

describe('busGuard', () => {
    describe('classify()', () => {
        // Table of the briefing, identical to open3e tests/test_busguard.py and open3e-esp32 test/test_busguard.c
        const cases = [
            [0x69c, '0471010203', CRITICAL, 'RoutineControl reply'],
            [0x69c, '025101', CRITICAL, 'ECUReset reply'],
            [0x69c, '0474200FFA', CRITICAL, 'RequestDownload reply'],
            [0x69c, '027601', CRITICAL, 'TransferData reply'],
            [0x68c, '0431010203', CRITICAL, 'RoutineControl request'],
            [0x68c, '021101', CRITICAL, 'ECUReset request'],
            [0x68c, '100B340044000100', CRITICAL, 'RequestDownload, first frame'],
            [0x68c, '1102360100112233', CRITICAL, 'TransferData, first frame (sid 0x36)'],
            [0x68c, '0137', CRITICAL, 'RequestTransferExit'],
            [0x68c, '021002', CRITICAL, 'programming session'],
            [0x68c, '021083', CRITICAL, 'extended session, reply suppressed'],
            [0x69c, '065003003201F4', CRITICAL, 'session reply'],
            [0x69c, '037F3433', CRITICAL, 'refused download'],
            [0x69c, '037F3178', CRITICAL, 'routine pending'],
            [0x680, '0322010C', UDS, 'read request'],
            [0x690, '0562010C1234', UDS, 'read reply'],
            [0x690, '1027620100AABBCC', UDS, 'read reply, first frame'],
            [0x680, '052E018C0102', UDS, 'write request'],
            [0x680, '1009770204011122', UDS, 'service 77'],
            [0x690, '0177', UDS, '0x77 as reply is no end of download'],
            [0x680, '021001', UDS, 'default session'],
            [0x680, '023E80', UDS, 'tester present'],
            [0x690, '037F2231', UDS, 'refused read'],
            [0x68c, '2136343536373811', NONE, 'consecutive frame'],
            [0x69c, '300000', NONE, 'flow control'],
            [0x693, '21010C0512340000', NONE, 'collect stream'],
            [0x68c, '0731', NONE, 'SF longer than the frame'],
            [0x68c, '1005340000000000', NONE, 'FF with total length < 8'],
            [0x451, '021101', NONE, 'out of range'],
            [0x700, '021101', NONE, 'out of range'],
            [0x68c, '02', NONE, 'one byte only'],
        ];
        for (const [id, frame, expected, meaning] of cases) {
            it(`0x${id.toString(16)}#${frame} (${meaning})`, () => {
                expect(classify(id, bytes(frame)).cls).to.equal(expected);
            });
        }

        it('returns the service byte', () => {
            expect(classify(0x68c, bytes('100B340044000100')).sid).to.equal(0x34);
            expect(classify(0x690, bytes('037F2231')).sid).to.equal(0x7f);
            expect(classify(0x69c, bytes('300000')).sid).to.equal(null);
        });

        it('accepts a Buffer', () => {
            expect(classify(0x69c, Buffer.from('027601', 'hex')).cls).to.equal(CRITICAL);
        });
    });

    describe('hold', () => {
        it('holds after a critical frame, extends with each one and ends after the hold time', () => {
            const c = new Clock();
            const g = makeGuard(c);
            expect(g.blocked()).to.equal(false);
            g.note(0x69c, bytes('027601'));
            expect(g.blocked()).to.equal(true);
            c.advance(HOLD_MS - 1000);
            g.note(0x69c, bytes('0471010203'));
            c.advance(HOLD_MS - 1000);
            expect(g.blocked()).to.equal(true);
            c.advance(1000);
            expect(g.blocked()).to.equal(false);
            const st = g.status();
            expect(st.holds).to.equal(1);
            expect(st.critical).to.equal(2);
            expect(st.id).to.equal('0x69C');
            expect(st.sid).to.equal('0x71');
        });

        it('reports id, sid, since, until and remaining while held', () => {
            const c = new Clock();
            const g = makeGuard(c);
            const t0 = c.wall;
            g.note(0x68c, bytes('100B340044000100'));
            c.advance(60_000);
            const st = g.status();
            expect(st.state).to.equal('hold');
            expect(st.id).to.equal('0x68C');
            expect(st.sid).to.equal('0x34');
            expect(st.since).to.equal(t0);
            expect(st.until).to.equal(t0 + HOLD_MS);
            expect(st.remaining).to.equal((HOLD_MS - 60_000) / 1000);
        });

        it('can be released by hand; a new critical frame holds again', () => {
            const c = new Clock();
            const g = makeGuard(c);
            g.note(0x69c, bytes('025101'));
            c.advance(1000);
            g.release();
            expect(g.blocked()).to.equal(false);
            c.advance(1000);
            g.note(0x69c, bytes('025101'));
            expect(g.blocked()).to.equal(true);
            expect(g.status().holds).to.equal(2);
        });

        it('switched off: counts, but does not hold; switching on again ignores frames seen meanwhile', () => {
            const c = new Clock();
            const g = makeGuard(c, { enabled: false });
            g.note(0x69c, bytes('025101'));
            expect(g.blocked()).to.equal(false);
            expect(g.status().critical).to.equal(1);
            expect(g.status().holds).to.equal(0);
            c.advance(1000);
            g.setEnabled(true);
            expect(g.blocked()).to.equal(false);
            c.advance(1000);
            g.note(0x69c, bytes('025101'));
            expect(g.blocked()).to.equal(true);
            g.setEnabled(false);
            expect(g.blocked()).to.equal(false);
        });

        it('uses a configurable hold time', () => {
            const c = new Clock();
            const g = makeGuard(c, { holdMs: 60_000 });
            g.note(0x69c, bytes('025101'));
            c.advance(59_999);
            expect(g.blocked()).to.equal(true);
            c.advance(1);
            expect(g.blocked()).to.equal(false);
        });

        it('reports changes between free and hold once', () => {
            const c = new Clock();
            const changes = [];
            const g = makeGuard(c, { onChange: st => changes.push(st.state) });
            g.note(0x69c, bytes('025101'));
            g.note(0x69c, bytes('025101'));
            g.tick();
            c.advance(HOLD_MS);
            g.tick();
            g.tick();
            expect(changes).to.deep.equal(['hold', 'free']);
        });

        it('survives a restart via snapshot() and restore()', () => {
            const c = new Clock();
            const g1 = makeGuard(c);
            g1.note(0x69c, bytes('027601'));
            c.advance(120_000);
            const snap = JSON.parse(JSON.stringify(g1.snapshot()));
            const g2 = makeGuard(c);
            g2.restore(snap);
            expect(g2.blocked()).to.equal(true);
            expect(g2.status().remaining).to.equal((HOLD_MS - 120_000) / 1000);
            expect(g2.status().id).to.equal('0x69C');
            c.advance(HOLD_MS - 120_000);
            expect(g2.blocked()).to.equal(false);
        });

        it('restores a release, and ignores broken snapshots', () => {
            const c = new Clock();
            const g1 = makeGuard(c);
            g1.note(0x69c, bytes('027601'));
            c.advance(1000);
            g1.release();
            const g2 = makeGuard(c);
            g2.restore(g1.snapshot());
            expect(g2.blocked()).to.equal(false);
            const g3 = makeGuard(c);
            g3.restore(null);
            g3.restore({ lastCritical: 'x', released: null });
            expect(g3.blocked()).to.equal(false);
        });
    });

    describe('acquire()', () => {
        it('the first request waits for a gap after start', async () => {
            const c = new Clock();
            const g = makeGuard(c);
            expect(await g.acquire(0x680)).to.equal(true);
            expect(c.slept).to.be.within(150, 152);
        });

        it('waits for the listening time after start', async () => {
            const c = new Clock();
            const g = makeGuard(c, { startupObserveMs: 2000 });
            expect(await g.acquire(0x680)).to.equal(true);
            expect(c.slept).to.equal(2000);
            expect(g.uptimeMs()).to.equal(2000);
        });

        it('waits after foreign traffic to the same device only', async () => {
            const c = new Clock();
            const g = makeGuard(c);
            c.advance(10_000);
            g.note(0x690, bytes('0562010C1234')); // foreign reply of 0x680
            c.slept = 0;
            expect(await g.acquire(0x68c)).to.equal(true);
            expect(c.slept).to.equal(0);
            expect(await g.acquire(0x680)).to.equal(true);
            expect(c.slept).to.be.within(150, 152);
            expect(g.status().settled).to.equal(1);
        });

        it('waits before a request to 0x68C after foreign traffic on 0x69C', async () => {
            const c = new Clock();
            const g = makeGuard(c);
            c.advance(10_000);
            g.note(0x69c, bytes('0562010C1234'));
            c.advance(50);
            c.slept = 0;
            expect(await g.acquire(0x68c)).to.equal(true);
            expect(c.slept).to.be.within(100, 102);
        });

        it('the wait is bounded', async () => {
            const c = new Clock();
            // A controller asking all the time: every sleep brings a new foreign frame.
            const g = new BusGuard({
                clock: () => c.wall,
                monotonic: () => c.mono,
                startupObserveMs: 0,
                sleep: async ms => {
                    c.slept += ms;
                    c.advance(ms);
                    g.note(0x680, bytes('0322010C'));
                },
            });
            c.advance(10_000);
            g.note(0x680, bytes('0322010C'));
            c.slept = 0;
            expect(await g.acquire(0x680)).to.equal(true);
            expect(c.slept).to.be.within(1500, 1502);
        });

        it('refuses while held', async () => {
            const c = new Clock();
            const g = makeGuard(c);
            c.advance(10_000);
            g.note(0x69c, bytes('027601'));
            expect(await g.acquire(0x680)).to.equal(false);
            expect(g.status().refused).to.equal(1);
        });

        it('refuses if a hold starts during the wait', async () => {
            const c = new Clock();
            const g = new BusGuard({
                clock: () => c.wall,
                monotonic: () => c.mono,
                startupObserveMs: 0,
                sleep: async ms => {
                    c.advance(ms);
                    g.note(0x69c, bytes('027601'));
                },
            });
            c.advance(10_000);
            g.note(0x690, bytes('0562010C1234'));
            expect(await g.acquire(0x680)).to.equal(false);
        });

        it('switched off: no wait, no refusal', async () => {
            const c = new Clock();
            const g = makeGuard(c, { enabled: false });
            g.note(0x69c, bytes('027601'));
            expect(await g.acquire(0x680)).to.equal(true);
            expect(c.slept).to.equal(0);
        });
    });

    describe('own replies', () => {
        it('cause no wait', async () => {
            const c = new Clock();
            const g = makeGuard(c);
            g.registerOwn(0x690);
            c.advance(10_000);
            g.note(0x690, bytes('0562010C1234'));
            c.slept = 0;
            expect(await g.acquire(0x680)).to.equal(true);
            expect(c.slept).to.equal(0);
            expect(g.status().foreign).to.equal(0);
        });

        it('can be recognized by a callback', () => {
            const c = new Clock();
            const g = makeGuard(c, { isOwnRx: id => id === 0x690 });
            g.note(0x690, bytes('0562010C1234'));
            expect(g.status().foreign).to.equal(0);
            g.note(0x69c, bytes('0562010C1234'));
            expect(g.status().foreign).to.equal(1);
            g.note(0x690, bytes('027601'));
            expect(g.blocked()).to.equal(true);
        });

        it('a critical frame on an own reply ID still holds', () => {
            const c = new Clock();
            const g = makeGuard(c);
            g.registerOwn(0x69c);
            g.note(0x69c, bytes('027601'));
            expect(g.blocked()).to.equal(true);
        });

        it('registration is counted', async () => {
            const c = new Clock();
            const g = makeGuard(c);
            g.registerOwn(0x690);
            g.registerOwn(0x690);
            g.unregisterOwn(0x690);
            c.advance(10_000);
            g.note(0x690, bytes('0562010C1234'));
            expect(g.status().foreign).to.equal(0);
            g.unregisterOwn(0x690);
            g.note(0x690, bytes('0562010C1234'));
            expect(g.status().foreign).to.equal(1);
        });
    });

    it('timeline of open3e discussion #413', async () => {
        // Reconstructed from the open3e log in discussion #413: the controller of a
        // Vitocal 200-A ie updated its outdoor unit 0x68C during commissioning, while
        // 0x680 was read at :00 and 0x68C at :10 of every minute. With the guard, no
        // request after the first foreign critical reply goes out until ten minutes
        // after the last one.
        const at = hms => {
            const [h, m, s] = hms.split(':').map(Number);
            return 1_800_000_000_000 + (h * 3600 + m * 60 + s) * 1000;
        };
        const foreign = [
            ['07:48:13', '0471010203'],
            ['07:48:13', '025101'],
            ['07:50:10', '027601'],
            ['07:50:11', '0471010203'],
            ['07:51:13', '0177'], // RequestTransferExit reply: 0x77 alone does not hold
            ['07:54:13', '0474200FFA'],
            ['07:54:14', '0471010203'],
            ['07:56:13', '0471010203'],
            ['07:58:13', '0471010203'],
            ['07:59:13', '025101'],
        ];
        const events = foreign.map(([t, f]) => ({ t: at(t), kind: 'foreign', what: f }));
        for (let minute = 45; minute < 60 + 15; minute++) {
            const h = 7 + Math.floor(minute / 60);
            const m = String(minute % 60).padStart(2, '0');
            events.push({ t: at(`0${h}:${m}:00`), kind: 'request', what: 0x680 });
            events.push({ t: at(`0${h}:${m}:10`), kind: 'request', what: 0x68c });
        }
        events.sort((a, b) => a.t - b.t);
        const c = new Clock(events[0].t - 1000);
        const g = makeGuard(c);
        const sent = [];
        const refused = [];
        for (const e of events) {
            if (e.t > c.wall) {
                c.advance(e.t - c.wall);
            }
            if (e.kind === 'foreign') {
                g.note(0x69c, bytes(e.what));
            } else if (await g.acquire(e.what)) {
                sent.push(e.t);
            } else {
                refused.push(e.t);
            }
        }
        const firstCritical = at('07:48:13');
        const lastCritical = at('07:59:13');
        expect(sent.every(t => t < firstCritical || t >= lastCritical + HOLD_MS)).to.equal(true);
        expect(refused[0]).to.equal(at('07:49:00'));
        expect(refused[refused.length - 1]).to.equal(at('08:09:10'));
        expect(sent).to.include(at('08:10:00'));
        expect(g.status().holds).to.equal(1);
    });

    it('describe()', () => {
        const c = new Clock();
        const g = makeGuard(c);
        expect(describeStatus(g.status())).to.equal('Bus guard: bus is free again');
        g.note(0x68c, bytes('100B340044000100'));
        expect(describeStatus(g.status())).to.match(
            /^Bus guard: service 0x34 seen on 0x68C at \d\d:\d\d:\d\d, nothing is sent before \d\d:\d\d:\d\d$/,
        );
    });
});
