'use strict';

const { expect } = require('@iobroker/testing/node_modules/chai');
const { collectIdsFromDevices } = require('./udsScan');

describe('udsScan.js => collectIdsFromDevices()', () => {
    it('returns an empty set for no devices', () => {
        expect(collectIdsFromDevices([])).to.deep.equal(new Set());
    });

    it('returns an empty set for undefined/null input', () => {
        expect(collectIdsFromDevices(undefined)).to.deep.equal(new Set());
        // @ts-expect-error deliberately testing the null case too, not just undefined
        expect(collectIdsFromDevices(null)).to.deep.equal(new Set());
    });

    it('collects a single numeric collectCanId per device', () => {
        const table = [{ collectCanId: '0x693' }, { collectCanId: '0x451' }];
        expect(collectIdsFromDevices(table)).to.deep.equal(new Set([0x693, 0x451]));
    });

    it('splits a comma-separated collectCanId into multiple IDs', () => {
        const table = [{ collectCanId: '0x451,0x441' }];
        expect(collectIdsFromDevices(table)).to.deep.equal(new Set([0x451, 0x441]));
    });

    it('ignores devices with an empty collectCanId', () => {
        const table = [{ collectCanId: '' }, { collectCanId: '0x693' }];
        expect(collectIdsFromDevices(table)).to.deep.equal(new Set([0x693]));
    });

    it('ignores non-numeric and non-positive entries in the comma list', () => {
        const table = [{ collectCanId: '0x693,not-a-number,0,-5' }];
        expect(collectIdsFromDevices(table)).to.deep.equal(new Set([0x693]));
    });

    it('deduplicates the same ID reported by multiple devices', () => {
        const table = [{ collectCanId: '0x693' }, { collectCanId: '0x693' }];
        expect(collectIdsFromDevices(table)).to.deep.equal(new Set([0x693]));
    });

    it('tolerates stray whitespace around comma-separated IDs', () => {
        const table = [{ collectCanId: ' 0x693 , 0x451 ' }];
        expect(collectIdsFromDevices(table)).to.deep.equal(new Set([0x693, 0x451]));
    });
});

// ── gatewayScanExistence(): failures of the gateway during its scan ──────────

describe('udsScan.js => udsScan.gatewayScanExistence()', () => {
    const { udsScan } = require('./udsScan');

    /** @returns {{ctx: any, errors: string[]}} */
    function makeCtx() {
        const errors = [];
        const ctx = {
            config: { canExtGatewayUrl: 'http://gateway.test' },
            log: { error: msg => errors.push(msg), warn: () => {}, info: () => {}, debug: () => {}, silly: () => {} },
            setScanStatus: async () => {},
            setTimeout: (fn, ms) => setTimeout(fn, ms),
        };
        return { ctx, errors };
    }

    /**
     * @param {Function} statusFn  Called for each GET /api/status: returns the status object or throws
     * @param {object} [extra]  Answers for other paths, e.g. {'/api/crash': {...}}
     * @returns {Function}  Restores global.fetch
     */
    function stubGateway(statusFn, extra = {}) {
        const original = global.fetch;
        global.fetch = async url => {
            const path = new URL(String(url)).pathname;
            if (path === '/api/scan') {
                return { ok: true, status: 200, json: async () => ({}) };
            }
            if (path === '/api/status') {
                const st = await statusFn();
                return { ok: true, json: async () => st };
            }
            if (path in extra) {
                return { ok: true, json: async () => extra[path] };
            }
            throw new Error(`unexpected request ${path}`);
        };
        return () => {
            global.fetch = original;
        };
    }

    function makeScanner() {
        const scanner = new udsScan();
        scanner.sleep = async () => {};
        return scanner;
    }

    it('detects a restart of the gateway (uptime going back) and reports the reset reason', async () => {
        const uptimes = [100, 101, 3];
        const restore = stubGateway(
            () => ({ uptimeS: uptimes.shift(), scan: { phase: 'dids' } }),
            { '/api/crash': { reason: 'Absturz', dump: null } },
        );
        const { ctx, errors } = makeCtx();
        const res = await makeScanner().gatewayScanExistence(ctx);
        restore();

        expect(res.ok).to.equal(false);
        expect(res.addrs).to.deep.equal([]);
        expect(res.error).to.include('restarted during the scan');
        expect(res.error).to.include('Absturz');
        expect(errors).to.have.lengthOf(1);
    });

    it('tolerates a short period without answer and completes the scan', async () => {
        let n = 0;
        const restore = stubGateway(
            () => {
                n++;
                if (n === 2 || n === 3) {
                    throw new Error('The operation was aborted due to timeout');
                }
                return { uptimeS: 100 + n, scan: { phase: n >= 5 ? 'done' : 'dids' } };
            },
            { '/api/system': { devices: [{ addr: 0x680, addrHex: '0x680', dids: [[256, 36]] }] } },
        );
        const { ctx, errors } = makeCtx();
        const res = await makeScanner().gatewayScanExistence(ctx);
        restore();

        expect(res.ok).to.equal(true);
        expect(res.addrs).to.deep.equal([0x680]);
        expect(errors).to.deep.equal([]);
    });

    it('gives up when the gateway does not answer for longer than the grace period', async () => {
        const restore = stubGateway(() => {
            throw new Error('The operation was aborted due to timeout');
        });
        const { ctx } = makeCtx();
        const scanner = makeScanner();
        scanner.gatewayStatusGraceMs = 20;
        scanner.sleep = () => new Promise(resolve => setTimeout(resolve, 5));
        const res = await scanner.gatewayScanExistence(ctx);
        restore();

        expect(res.ok).to.equal(false);
        expect(res.error).to.include('no answer from the gateway');
    });

    it('reports a scan failure reported by the gateway', async () => {
        const restore = stubGateway(() => ({ uptimeS: 100, scan: { phase: 'failed', message: 'bus off' } }));
        const { ctx } = makeCtx();
        const res = await makeScanner().gatewayScanExistence(ctx);
        restore();

        expect(res.ok).to.equal(false);
        expect(res.error).to.include('bus off');
    });
});
