const uds = require('./canUds');
const udsGateway = require('./canUdsGateway');
const E3DidsDict = require('./didsE3.json');
const E3DidsVarDict = require('./didsE3var.json');
const E3DidsWritable = require('./didsE3Writables.json');
const { variableLengthDef } = require('./storage');
const { buildTopologySummary, TOPOLOGY_DIDS } = require('./topologyAnalysis');
const {
    buildPlantProfile,
    buildPlantHtml,
    decodeScanValue,
    PLANT_DIDS,
    PLANT_PENDING_NOTE,
} = require('./plantProfile');

/**
 * Collect CAN-IDs suggested by the confirmed UDS device table
 * (devices found on the master bus, each with its own device-type-derived
 * `collectCanId`, possibly comma-separated). Shared between the scan's own
 * Collect-device detection listener and main.js's gateway raw-relay setup,
 * so both agree on what counts as a candidate collect ID.
 *
 * @param {Array} [tableUdsDevices]  ctx.config.tableUdsDevices, if any exists yet
 * @returns {Set<number>}  Candidate collect CAN-IDs, deduplicated
 */
function collectIdsFromDevices(tableUdsDevices) {
    const ids = new Set();
    for (const dev of Object.values(tableUdsDevices || {})) {
        if (dev.collectCanId) {
            for (const raw of String(dev.collectCanId).split(',')) {
                const n = Number(raw.trim());
                if (!isNaN(n) && n > 0) {
                    ids.add(n);
                }
            }
        }
    }
    return ids;
}

/**
 * Scan status indicators used by tab.html to show warnings:
 *
 * | State                                      | anyScanMissing | collectScanDone | scan-warning | rescan-hint |
 * |--------------------------------------------|----------------|-----------------|--------------|-------------|
 * | No scan done                               | true           | false           | shown        | —           |
 * | Old scan (pre-v1.x), no collect data       | false          | false           | —            | shown       |
 * | New v1.x scan, no collect devices found    | false          | true            | —            | —           |
 * | New v1.x scan, collect devices found       | false          | true            | —            | —           |
 *
 * anyScanMissing:  any device has didsScanDone=false (storage.js: Object.keys(didsWritable).length === 0)
 * collectScanDone: info.collect exists in v1.x format (detectedIds array) — set in main.js on adapter start
 */

// Time the gateway may not answer status requests during its scan before the scan is given up (ms)
const GATEWAY_STATUS_GRACE_MS = 30000;

/**
 * fetch() a URL and parse the response body as JSON, with an explicit return
 * type so callers don't each need their own type annotation for what
 * Response.json() otherwise infers as unknown.
 *
 * @param {string} url  URL to fetch
 * @param {object} [init]  fetch() options
 * @returns {Promise<object>}  Parsed JSON response body
 */
async function fetchJson(url, init) {
    const res = await fetch(url, init);
    return res.json();
}

/**
 *  Perform scan for devices or scan for data points of a specific device
 */
class udsScan {
    /**
     * Init
     */
    constructor() {
        this.callbackBusy = false;
        this.gatewayStatusGraceMs = GATEWAY_STATUS_GRACE_MS; // see gatewayScanExistence()
        this.udsMaxTrialsDevScan = 2; // Number of trials during UDS device scan
        this.udsMaxTrialsDidScan = 4; // Number of trials during UDS dids scan
        this.udsTimeoutDevScan = 1500; // Timeout (ms) for UDS devive scan
        this.udsTimeoutDidScan = 2500; // Timeout (ms) for UDS dids scan

        // UDS device name → Collect CAN ID mapping.
        this.udsDevName2CanId = {
            HPMUMASTER: '0x693',
            EMCUMASTER: '0x451',
        };
        this.workers = {};
        this.udsCntNewDevs = 0; // New devices found during scan
        this.cntUdsScansActive = 0;
        this.udsScanAddrSpan = 0x10;
        this.udsScanAddrRange = [0x680, 0x6a0, 0x6c0, 0x6e0];
        this.cntUdsScansActive = 0;
        this.udsScanDids = {};
        this.udsScanDidsCntSuccess = 0;
        this.udsScanDidsCntTotal = 0;
        this.udsScanDidsCntDone = 0;
        this.udsScanDidsCntRetries = 0;
    }

    /**
     * UDS scanning only ever runs on the external bus, so its transport
     * alone decides which worker class a scan worker needs to be.
     *
     * @param {object} ctx  Caller context
     */
    udsWorkerClass(ctx) {
        return ctx.config.canExtTransport === 'gateway' ? udsGateway.udsGateway : uds.uds;
    }

    /**
     * Delegate device/DID existence discovery to the gateway's own scan
     * engine instead of sweeping candidate addresses/DIDs via individual
     * rawread calls - see docs/raw-gateway-api.md section 5. Sweeping
     * ourselves would fire many requests against the gateway's single
     * bus-owner queue at once, most of which would exceed our own
     * per-request timeout waiting their turn rather than the bus's.
     *
     * Caches the per-ECU found-DID lists on ctx.gatewayScanResult (keyed by
     * hex address, e.g. "0x680") for scanUdsDids() to use afterwards without
     * a second firmware scan.
     *
     * Failures are returned, not swallowed: a scan that did not complete must
     * not look like "no devices found". The status poll tolerates the gateway
     * not answering for a while (GATEWAY_STATUS_GRACE_MS) and detects a restart
     * of the gateway during the scan (uptime going back), e.g. after a crash
     * of its firmware.
     *
     * @param {object} ctx  Adapter context
     * @returns {Promise<{ok: boolean, addrs: number[], error?: string}>}  Numeric ECU addresses the gateway found, or the reason of the failure
     */
    async gatewayScanExistence(ctx) {
        const base = ctx.config.canExtGatewayUrl;
        const fail = async error => {
            await ctx.log.error(`UDS device scan: ${error}`);
            return { ok: false, addrs: [], error };
        };
        try {
            const startRes = await fetch(`${base}/api/scan`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode: 'known' }),
                signal: AbortSignal.timeout(5000),
            });
            if (!startRes.ok) {
                return await fail(`Gateway scan could not be started - HTTP ${startRes.status}.`);
            }

            // "known" mode is normally done in well under a minute per ECU;
            // this is only a ceiling against a stuck/unreachable gateway, not
            // an expected duration.
            const tsAbort = Date.now() + 20 * 60 * 1000;
            let lastLog = 0;
            let lastUptime = -1; // Uptime of gateway at last answer
            let tsNoAnswer = 0; // Start of a period without answer of the gateway
            for (;;) {
                let status;
                try {
                    status = await fetchJson(`${base}/api/status`, { signal: AbortSignal.timeout(5000) });
                } catch (e) {
                    // The gateway is busy or restarting - keep asking for a while
                    if (!tsNoAnswer) {
                        tsNoAnswer = Date.now();
                        await ctx.log.warn(`UDS device scan: Gateway does not answer (${e.message}). Waiting.`);
                    }
                    if (Date.now() - tsNoAnswer > this.gatewayStatusGraceMs) {
                        return await fail(
                            `Gateway scan failed: no answer from the gateway for ${Math.round(this.gatewayStatusGraceMs / 1000)} s.`,
                        );
                    }
                    await this.sleep(ctx, 1000);
                    continue;
                }
                tsNoAnswer = 0;
                const uptime = Number(status.uptimeS ?? -1);
                if (lastUptime >= 0 && uptime >= 0 && uptime < lastUptime) {
                    // The gateway was restarted during the scan, its scan is lost
                    const reason = await this.gatewayResetReason(base);
                    return await fail(
                        `Gateway scan failed: the gateway restarted during the scan (uptime ${uptime} s` +
                            `${reason ? `, reset reason "${reason}"` : ''}). ` +
                            'This is a problem of the gateway (open3e-esp32), not of the adapter.',
                    );
                }
                lastUptime = uptime;
                if (status.guard?.active === true) {
                    // The gateway would wait for the end of the hold. Abort instead, like a local scan.
                    try {
                        await fetch(`${base}/api/scan/abort`, { method: 'POST', signal: AbortSignal.timeout(5000) });
                    } catch {
                        // The scan of the gateway is not used anyway
                    }
                    await ctx.busGuardSvc?.onGatewayRefused();
                    return await fail(
                        'Gateway scan aborted: the bus guard of the gateway holds, another device is programming a control unit.',
                    );
                }
                const scan = status.scan || {};
                if (scan.phase === 'done') {
                    break;
                }
                if (scan.phase === 'failed') {
                    return await fail(`Gateway scan failed. ${scan.message || ''}`);
                }
                if (Date.now() - lastLog >= 5000) {
                    lastLog = Date.now();
                    // The firmware reuses "curDid" for two different things
                    // depending on phase: during "ecus" it is the candidate
                    // ECU CAN address currently being probed (e.g. 1665 ==
                    // 0x681), only during "dids" is it an actual DID number.
                    const curLabel =
                        scan.phase === 'ecus'
                            ? `CAN address 0x${Number(scan.curDid ?? 0).toString(16)}`
                            : `DID ${scan.curDid ?? '?'}`;
                    await ctx.log.info(
                        `UDS device scan: Gateway scan running (${scan.phase}, ${scan.ecus ?? 0} ECU(s) found, ` +
                            `probing ${curLabel}, ${scan.probed ?? 0}/${scan.total ?? 0} probed).`,
                    );
                    await ctx.setScanStatus(
                        scan.phase === 'ecus'
                            ? `Device scan running: searching devices, ${scan.probed ?? 0}/${scan.total ?? 0} addresses probed, ${scan.ecus ?? 0} found.`
                            : `Device scan running: checking data points of ${scan.ecus ?? 0} device(s), ${scan.probed ?? 0}/${scan.total ?? 0} probed.`,
                    );
                }
                if (Date.now() > tsAbort) {
                    return await fail('Gateway scan timed out waiting for completion.');
                }
                await this.sleep(ctx, 1000);
            }

            const { addrs, didsByAddr } = await this.gatewayFetchScanResult(ctx);
            ctx.gatewayScanResult = didsByAddr;
            return { ok: true, addrs };
        } catch (e) {
            return await fail(`Gateway scan failed: ${e.message}`);
        }
    }

    /**
     * Reason of the last restart of the gateway (GET /api/crash, read only).
     *
     * @param {string} base  Base URL of the gateway
     * @returns {Promise<string>}  Reason as reported by the gateway, '' if not available
     */
    async gatewayResetReason(base) {
        try {
            const crash = await fetchJson(`${base}/api/crash`, { signal: AbortSignal.timeout(5000) });
            return typeof crash?.reason === 'string' ? crash.reason : '';
        } catch {
            return '';
        }
    }

    /**
     * Fetch the gateway's last completed scan result (GET /api/system) -
     * the firmware persists it on its own storage partition independently of
     * this adapter's process lifecycle, so this is also the fallback
     * scanUdsDids() uses when ctx.gatewayScanResult is missing (e.g. the
     * adapter restarted between the device scan and the DID scan, which
     * saving the confirmed device table in the admin UI normally triggers).
     *
     * @param {object} ctx  Adapter context
     * @returns {Promise<object>}  {addrs: number[], didsByAddr: {[hex]: number[]}}
     */
    async gatewayFetchScanResult(ctx) {
        const base = ctx.config.canExtGatewayUrl;
        try {
            const sys = await fetchJson(`${base}/api/system`, { signal: AbortSignal.timeout(10000) });
            const addrs = [];
            const didsByAddr = {};
            for (const dev of sys.devices || []) {
                // addrHex comes back uppercase ("0x6A1") from the firmware;
                // normalize to lowercase so it matches the hex strings this
                // adapter builds everywhere else (JS's toString(16) is always
                // lowercase) - otherwise every address containing a hex
                // letter would silently look up an empty DID list.
                didsByAddr[dev.addrHex.toLowerCase()] = (dev.dids || []).map(pair => pair[0]);
                addrs.push(dev.addr);
            }
            return { addrs, didsByAddr };
        } catch (e) {
            await ctx.log.error(`Could not fetch the gateway's scan result: ${e.message}`);
            return { addrs: [], didsByAddr: {} };
        }
    }

    /**
     * Callback function for scan for devices
     *
     * @param {object} ctx  Adapter context
     * @param {object} ctxWorker  Worker context
     * @param {Array} _args  Optional arguments
     */
    async scanDevCallback(ctx, ctxWorker, _args) {
        async function mergeDev(dev) {
            let newDev = true;
            await ctx.log.silly(`UDS Device Scan found device: ${String(dev.devStateName)}`);
            for (const d of Object(ctx.udsDevices).values()) {
                if (d.devName == dev.devStateName.split('_0x')[0] && d.devAddr == dev.devAddr) {
                    await ctx.log.silly('Device is already known. No change applied.');
                    newDev = false;
                    dev.devStateName = d.devStateName;
                    dev.collectCanId = d.collectCanId;
                    dev.devUnits = d.devUnits;
                    break;
                }
            }
            if (newDev) {
                await ctx.log.info(`UDS Device Scan found NEW device: ${String(dev.devStateName)}`);
                await ctx.udsDevices.push(dev);
                ctx.udsScanWorker.udsCntNewDevs += 1;
            }
        }
        async function setDevUnits(devAddr, devUnits) {
            for (const d of Object(ctx.udsDevices).values()) {
                if (d.devAddr == devAddr) {
                    await ctx.log.debug(`Set format of units for device ${String(devAddr)} to "${devUnits}"`);
                    d.devUnits = devUnits;
                    if (devAddr == ctx.udsMasterDevAddr) {
                        // Store Units and Formats of master device. Will be used for devices not providing own confiuraion of units and formats.
                        ctx.udsMasterDevUnits = devUnits;
                    }
                }
            }
        }
        const response = _args[0];
        const result = _args[1];
        switch (response) {
            case 'ok':
                if (result) {
                    if (result.did == String(ctx.udsDidForScan)) {
                        const devName = result.val.DeviceProperty.Text;
                        const busAddress = `00${String(result.val.BusAddress)}`;
                        await mergeDev({
                            devName: devName,
                            devStateName: `${devName}_${String(ctxWorker.canIDhex)}`,
                            devUnits: 'n/a',
                            devAddr: String(ctxWorker.canIDhex),
                            collectCanId:
                                devName in ctx.udsScanWorker.udsDevName2CanId
                                    ? ctx.udsScanWorker.udsDevName2CanId[devName]
                                    : '',
                            devTopName: `${devName.replace('MASTER', '')}_CAN${busAddress.slice(-2)}`,
                        });
                        // Collect BusIdentification for topology analysis:
                        ctx.topologyData ??= {};
                        ctx.topologyData[ctxWorker.canIDhex] ??= { matrices: [] };
                        ctx.topologyData[ctxWorker.canIDhex].busId = result.val;
                    } else {
                        if (result.did == String(ctx.udsDidForUnits)) {
                            await ctx.log.silly(
                                `UDS Device Scan got UnitsAndFormats for ${String(ctxWorker.canIDhex)}: ${JSON.stringify(result.val)}`,
                            );
                            let devUnits;
                            try {
                                devUnits = `${result.val.Units.Text} / ${result.val.DateFormat.Text} / ${result.val.TimeFormat.Text}`;
                            } catch {
                                devUnits = 'n/a';
                            }
                            await setDevUnits(String(ctxWorker.canIDhex), devUnits);
                        } else {
                            await ctx.log.error(
                                `UDS Device Scan: ${String(ctxWorker.canIDhex)} got unexpected data point: ${response.did}`,
                            );
                        }
                    }
                } else {
                    await ctx.log.error(`UDS Device Scan: ${String(ctxWorker.canIDhex)} got ok, but empty response!`);
                }
                break;
            case 'timeout':
                if (ctxWorker.stat.cntCommTimeout < ctx.udsScanWorker.udsMaxTrialsDevScan) {
                    if (result.did == ctx.udsDidForScan) {
                        await ctxWorker.pushCmnd(ctx, 'read', [ctx.udsDidForScan]);
                        ctx.udsScanWorker.udsScanDidsCntRetries += 1;
                    }
                }
                await ctx.log.silly(`UDS Device Scan: ${String(ctxWorker.canIDhex)} ${response}`);
                break;
            case 'negative response':
                if (result.did == ctx.udsDidForUnits) {
                    await setDevUnits(String(ctxWorker.canIDhex), 'n/a');
                }
                await ctx.log.silly(`UDS Device Scan: ${String(ctxWorker.canIDhex)} ${response}`);
                break;
            default:
                await ctx.log.silly(`UDS Device Scan: ${String(ctxWorker.canIDhex)} ${response}`);
        }
        if (ctxWorker.cmndsQueue.length == 0) {
            await ctxWorker.setCallback(null); // Scan worker completed. Reset callback.
            ctx.udsScanWorker.cntUdsScansActive -= 1;
        }
    }

    /**
     * Callback function for scan for data points of a specific device
     *
     * @param {object} ctx  Adapter context
     * @param {object} ctxWorker  Worker context
     * @param {Array} _args  Optional arguments
     */
    async scanDidsCallback(ctx, ctxWorker, _args) {
        if (ctx.udsScanWorker.callbackBusy) {
            ctx.log.error(`UDS dids scan: ${ctxWorker.config.stateBase} -  callback busy!`);
            return;
        }
        ctx.udsScanWorker.callbackBusy = true;
        const response = _args[0];
        const result = _args[1];
        if (result) {
            const did = await Number(result.did);
            const didLen = Number(result.didInfo.len);
            switch (response) {
                case 'ok':
                case 'negative response':
                    if (response == 'ok') {
                        var acc = ''; // Default value for access mode
                        if (result.common) {
                            // The device matches the common definition now. A device specific entry taken from
                            // the variants does no longer apply (e.g. circuit name 631 with variable length after
                            // the common length was changed to 40). Entries defined or protected by the user stay.
                            const staleSpec = ctxWorker.storage.storageDids.didsDictDevSpec[did];
                            if (
                                staleSpec &&
                                !staleSpec.protected &&
                                String(staleSpec.source ?? '').startsWith('didsE3var_')
                            ) {
                                ctx.log.debug(
                                    `Variant Did ${ctxWorker.config.stateBase}_${did}: device matches common definition. Variant removed.`,
                                );
                                delete ctxWorker.storage.storageDids.didsDictDevSpec[did];
                            }
                            ctxWorker.storage.storageDids.didsDictDevCom[did] = result.didInfo;
                            if ('acc' in result.didInfo.args) {
                                acc = result.didInfo.args.acc;
                            }
                        } else {
                            // Device specific did. Check, if definition is available in variant dids list:
                            // exact length first, then a variant with variable length (len 0)
                            const varDef =
                                (did in E3DidsVarDict && E3DidsVarDict[did][didLen]) || variableLengthDef(did, didLen);
                            if (varDef) {
                                const existingSpec = ctxWorker.storage.storageDids.didsDictDevSpec[did];
                                if (existingSpec?.protected) {
                                    // User has protected this definition — use it as-is
                                    const reason = existingSpec.reason ? ` Reason: "${existingSpec.reason}"` : '';
                                    ctx.log.debug(
                                        `Variant Did ${ctxWorker.config.stateBase}_${did}: protected by user. Update skipped.${reason}`,
                                    );
                                    ctxWorker.storage.storageDids.didsDictDevCom[did] = existingSpec;
                                    _args[1].didInfo = existingSpec;
                                    if ('acc' in existingSpec.args) {
                                        acc = existingSpec.args.acc;
                                    }
                                } else {
                                    // Definition is available. Use it as device specific definition. Override it, if it already exists.
                                    ctx.log.debug(`Variant Did ${ctxWorker.config.stateBase}_${did} found.`);
                                    // Remark: No backup of actual data point definition is done during scan. If needed, a backup was already performed during startup of adapter.
                                    ctxWorker.storage.storageDids.didsDictDevSpec[did] = varDef;
                                    ctxWorker.storage.storageDids.didsDictDevCom[did] = varDef; // Also valid as common did for this device
                                    _args[1].didInfo = varDef; // Pass new definition of state back to caller
                                    if ('acc' in varDef.args) {
                                        acc = varDef.args.acc;
                                    }
                                    // Remember version of source:
                                    ctxWorker.storage.storageDids.didsDictDevSpec[did]['source'] =
                                        `didsE3var_${E3DidsVarDict.Version}`;
                                }
                            } else {
                                // Device specific did. Do not override previous data
                                if (!(did in ctxWorker.storage.storageDids.didsDictDevSpec)) {
                                    ctxWorker.storage.storageDids.didsDictDevSpec[did] = result.didInfo;
                                }
                            }
                        }
                        if (did in E3DidsWritable || acc == 'rw') {
                            // Did is writable according to white list or codec info (acc). Add it to device specific list of writable dids:
                            ctxWorker.storage.storageDids.didsWritable[did] = result.didInfo.id;
                        }
                        ctx.udsScanWorker.udsScanDidsCntSuccess += 1;
                        // Collect topology matrix DIDs for topology analysis:
                        if (TOPOLOGY_DIDS.has(did) && (result.val?.Count ?? 0) > 0) {
                            ctx.topologyData ??= {};
                            ctx.topologyData[ctxWorker.canIDhex] ??= { matrices: [] };
                            ctx.topologyData[ctxWorker.canIDhex].matrices.push(result.val);
                        }
                        // Collect BusIdentification for topology analysis (covers the case where the
                        // device scan was not run in this adapter lifecycle, e.g. after a restart):
                        if (did === Number(ctx.udsDidForScan) && result.val?.DeviceProperty?.ID != null) {
                            ctx.topologyData ??= {};
                            ctx.topologyData[ctxWorker.canIDhex] ??= { matrices: [] };
                            ctx.topologyData[ctxWorker.canIDhex].busId ??= result.val;
                        }
                        // Collect found DIDs and the values the plant profile needs (independent of state storage):
                        ctx.plantData ??= {};
                        ctx.plantData[ctxWorker.canIDhex] ??= { found: new Set(), vals: {} };
                        ctx.plantData[ctxWorker.canIDhex].found.add(did);
                        if (PLANT_DIDS.has(did)) {
                            ctx.plantData[ctxWorker.canIDhex].vals[did] = decodeScanValue(
                                result.val,
                                result.didInfo,
                                result.common,
                            );
                        }
                    }
                    ctx.udsScanWorker.udsScanDidsCntDone += 1;
                    ctx.udsScanWorker.udsScanDids[ctxWorker.canIDhex] -= 1;
                    await ctx.log.silly(
                        `UDS dids scan: ${ctxWorker.config.stateBase}.${String(ctxWorker.data.did)}: ${response}`,
                    );
                    break;
                case 'timeout':
                case 'did mismatch SF':
                case 'did mismatch MF':
                case 'bad MF frame':
                case 'bad CF frame':
                    if (response == 'timeout') {
                        ctx.log.silly(
                            `UDS dids scan: Timeout on ${ctxWorker.config.stateBase}.${String(
                                ctxWorker.data.did,
                            )} cnt: ${String(ctxWorker.stat.cntCommFailedPerDid[ctxWorker.data.did])}`,
                        );
                        ctx.log.silly(`UDS dids scan: ${ctxWorker.config.stateBase} ${response}`);
                    } else {
                        ctx.log.debug(
                            `UDS dids scan: ${ctxWorker.config.stateBase} - communication failed: ${response}`,
                        );
                    }
                    if (
                        ctxWorker.stat.cntCommFailedPerDid[ctxWorker.data.did] < ctx.udsScanWorker.udsMaxTrialsDidScan
                    ) {
                        ctxWorker.pushCmnd(ctx, 'read', [ctxWorker.data.did]);
                        ctx.udsScanWorker.udsScanDidsCntRetries += 1;
                    }
                    break;
                default:
                    await ctx.log.warn(
                        `UDS dids scan: ${ctxWorker.config.stateBase} - callback received unknown status: ${String(
                            response,
                        )}`,
                    );
            }
            if (ctx.udsScanWorker.udsScanDids[ctxWorker.canIDhex] == 0) {
                ctx.udsScanWorker.cntUdsScansActive -= 1;
            }
            if (ctx.udsScanWorker.cntUdsScansActive == -1) {
                await ctx.log.error(
                    `UDS dids scan: ${
                        ctxWorker.config.stateBase
                    } - number of active dids got negative - this should not happen.`,
                );
            }
            if (ctx.udsScanWorker.udsScanDids[ctxWorker.canIDhex] == -1) {
                await ctx.log.error(
                    `UDS dids scan: ${
                        ctxWorker.config.stateBase
                    } - number of remaining dids got negative - this should not happen.`,
                );
            }
        } else {
            await ctx.log.error(
                `UDS dids scan: ${ctxWorker.config.stateBase} - callback received empty result. response=${String(
                    response,
                )}`,
            );
        }
        ctx.udsScanWorker.callbackBusy = false;
    }

    /**
     * Start an UDS worker for scan
     *
     * @param {object} ctx  Adapter context
     * @param {object} worker  UDS Worker
     * @param {string} opMode  Operation mode of worker
     */
    async startupUdsWorker(ctx, worker, opMode) {
        const rxAddr = Number(worker.config.canID) + Number(0x10);
        ctx.udsScanWorker.workers[rxAddr] = worker;
        await worker.initStates(ctx, opMode);
        await worker.startup(ctx, opMode);
        //await ctx.log.debug(ctx.udsScanWorker.workers[rxAddr].canIDhex+': '+await this.workers[rxAddr].storage.getOpMode());
    }

    /**
     * Start an UDS device for scan
     *
     * @param {object} ctx  Adapter context
     * @param {string} addr  Address of device
     */
    async startupScanUdsDevice(ctx, addr) {
        const WorkerClass = this.udsWorkerClass(ctx);
        const udsWorker = new WorkerClass({
            canID: Number(addr),
            stateBase: 'udsScanAddr',
            devUnits: 'n/a',
            device: 'common',
            delay: 0,
            active: true,
            channel: ctx.channelExt,
            gatewayBaseUrl: ctx.config.canExtGatewayUrl,
            timeout: this.udsTimeoutDevScan,
        });
        await udsWorker.initStates(ctx, 'udsDevScan');
        await udsWorker.setCallback(this.scanDevCallback);
        await this.startupUdsWorker(ctx, udsWorker, 'udsDevScan');
        await udsWorker.pushCmnd(ctx, 'read', [ctx.udsDidForScan, ctx.udsDidForUnits]);
        this.cntUdsScansActive += 1;
    }

    /**
     * Start a set of an UDS devices for scan
     *
     * @param {object} ctx  Adapter context
     */
    async scanUdsDevices(ctx) {
        function range(size, startAt = 0) {
            return [...Array(size).keys()].map(i => i + startAt);
        }

        await ctx.log.info('UDS device scan - start');
        await ctx.setScanStatus('Device scan running: starting.');
        this.workers = {};
        this.udsCntNewDevs = 0;
        ctx.udsDevices = ctx.config.tableUdsDevices;
        ctx.topologyData = {};

        // Stop all running workers to avoid communication conflicts:
        for (const worker of Object.values(ctx.E3UdsWorkers)) {
            await worker.stop(ctx);
        }

        const canExtActivated = ctx.config.canExtActivated;
        const canExtName = ctx.config.canExtName;
        const canExtTransport = ctx.config.canExtTransport || 'local';
        const canExtGatewayConfig = {
            brokerUrl: ctx.config.canExtGatewayMqttUrl,
            username: ctx.config.canExtGatewayMqttUser,
            password: ctx.config.canExtGatewayMqttPassword,
        };
        // What currently identifies "the same connection, no need to reconnect" -
        // the interface name for a local bus, the broker URL for a gateway one.
        // Comparing a gateway's channelExtName (a broker URL) against canExtName
        // (a leftover local-interface field) would always look "different" and
        // force a pointless reconnect on every scan.
        const canExtIdentity = canExtTransport === 'gateway' ? canExtGatewayConfig.brokerUrl : canExtName;

        // Startup CAN:
        if (canExtActivated) {
            if (ctx.channelExt && ctx.channelExtName != canExtIdentity) {
                // CAN is different from running CAN. Stop actual CAN first.
                [ctx.channelExt, ctx.channelExtName] = await ctx.disconnectFromCan(ctx.channelExt, ctx.channelExtName);
            }
            [ctx.channelExt, ctx.channelExtName] = await ctx.connectToCan(
                ctx.channelExt,
                canExtTransport,
                canExtName,
                canExtGatewayConfig,
                ctx.onCanMsgExt,
                ctx.onCanExtStopped,
            );
            if (!ctx.channelExt) {
                await ctx.log.error(`UDS device scan: Could not connect to CAN Adapter ${canExtName}. Aborting.`);
                await ctx.setScanStatus(
                    'Device scan aborted: could not connect to the UDS CAN adapter. See log.',
                    'error',
                );
                return false;
            }
        } else {
            await ctx.log.error('UDS device scan: External CAN not activated! Aborting.');
            await ctx.setScanStatus('Device scan aborted: the UDS CAN adapter is not activated.', 'error');
            return false;
        }

        // Bus guard: no scan while another device programs a control unit. If the UDS bus was
        // not connected at adapter start, its guard starts now and listens before the scan.
        if (ctx.busGuardSvc && !ctx.busGuardSvc.started) {
            await ctx.busGuardSvc.start({
                transport: canExtTransport,
                gatewayUrl: ctx.config.canExtGatewayUrl,
                enabled: ctx.config.busGuardEnabled !== false,
                holdMin: ctx.config.busGuardHoldMin,
            });
        }
        let guardError = ctx.busGuardSvc
            ? await ctx.busGuardSvc.readyForScan(text => ctx.setScanStatus(`Device scan running: ${text}`))
            : '';
        const guardHolds = () => {
            if (!guardError && ctx.busGuardSvc?.blocked()) {
                guardError = ctx.busGuardSvc.text();
            }
            return guardError !== '';
        };

        // Start energy meter detection in parallel with device scan (both channels):
        const detectedMeters = { e380_98: '', e380_97: '', e3100cb: '' };
        let energyMeterListening = true;
        const makeEnergyMeterListener = channel => msg => {
            if (!energyMeterListening) {
                return;
            }
            if (msg.id === 0x250 && msg.data.length === 8 && !detectedMeters.e380_98) {
                detectedMeters.e380_98 = channel;
            }
            if (msg.id === 0x251 && msg.data.length === 8 && !detectedMeters.e380_97) {
                detectedMeters.e380_97 = channel;
            }
            if (msg.id === 0x569 && msg.data.length === 8 && !detectedMeters.e3100cb) {
                detectedMeters.e3100cb = channel;
            }
        };
        await ctx.channelExt.addListener('onMessage', makeEnergyMeterListener('ext'));
        if (ctx.channelInt) {
            await ctx.channelInt.addListener('onMessage', makeEnergyMeterListener('int'));
        }

        this.udsScanDidsCntRetries = 0;
        this.cntUdsScansActive = 0;
        let gatewayError = ''; // Reason, if the scan of the gateway did not complete
        if (guardError) {
            // Nothing is sent
        } else if ((ctx.config.canExtTransport || 'local') === 'gateway') {
            const res = await this.gatewayScanExistence(ctx);
            const addrs = res.ok ? res.addrs : [];
            gatewayError = res.ok ? '' : res.error || 'Gateway scan failed.';
            if (res.ok) {
                await ctx.log.info(`UDS device scan: Gateway scan found ${addrs.length} device(s).`);
            }
            for (const addr of addrs) {
                await this.startupScanUdsDevice(ctx, addr);
                await this.sleep(ctx, ctx.udsTimeDelta);
            }
        } else {
            const total = this.udsScanAddrRange.length * this.udsScanAddrSpan;
            let probed = 0;
            probing: for (const baseAddr of Object(this.udsScanAddrRange).values()) {
                await ctx.setScanStatus(`Device scan running: searching devices, ${probed}/${total} addresses probed.`);
                for (const addr of Object(range(Number(this.udsScanAddrSpan), Number(baseAddr))).values()) {
                    if (guardHolds()) {
                        break probing;
                    }
                    await this.startupScanUdsDevice(ctx, addr);
                    await this.sleep(ctx, ctx.udsTimeDelta);
                    probed++;
                }
            }
        }
        const tsAbort = new Date().getTime() + this.udsMaxTrialsDevScan * this.udsTimeoutDevScan + 250;
        await ctx.log.info('UDS device scan: Waiting for scans to complete.');
        await ctx.setScanStatus('Device scan running: waiting for the last answers.');
        while (this.cntUdsScansActive > 0 && new Date().getTime() < tsAbort && !guardHolds()) {
            await this.sleep(ctx, 100);
        }

        // Stop all scan workers:
        for (const worker of Object.values(this.workers)) {
            await worker.stop(ctx);
        }
        this.workers = {};

        if (gatewayError || guardHolds()) {
            // Scan did not complete: keep list of devices and result of energy meter detection unchanged
            energyMeterListening = false;
            for (const worker of Object.values(ctx.E3UdsWorkers)) {
                await worker.startup(ctx, 'normal');
                await this.sleep(ctx, ctx.udsTimeDelta);
            }
            if (gatewayError) {
                await ctx.setScanStatus(
                    `Device scan failed: ${gatewayError} List of devices not changed. See log.`,
                    'error',
                );
            } else {
                await ctx.log.warn(`UDS device scan aborted. ${guardError}`);
                await ctx.setScanStatus(
                    `Device scan aborted: ${guardError}. List of devices not changed. Please repeat the scan later.`,
                    'error',
                );
            }
            await ctx.log.info('UDS device scan - aborted');
            return false;
        }

        // Stop energy meter detection and store results:
        energyMeterListening = false;
        const chanLabel = ch => (ch === 'int' ? '2nd CAN' : 'UDS CAN');
        const meterList = [
            detectedMeters.e380_97 ? `E380 at CAN address 97 (${chanLabel(detectedMeters.e380_97)})` : null,
            detectedMeters.e380_98 ? `E380 at CAN address 98 (${chanLabel(detectedMeters.e380_98)})` : null,
            detectedMeters.e3100cb ? `E3100CB (${chanLabel(detectedMeters.e3100cb)})` : null,
        ].filter(Boolean);
        await ctx.log.info(
            `UDS device scan: Energy meters detected: ${meterList.length > 0 ? meterList.join(', ') : 'none'}`,
        );
        ctx.detectedEnergyMeters = detectedMeters;
        let emState = {};
        try {
            const s = await ctx.getStateAsync('info.energyMeter');
            if (s && s.val) {
                emState = JSON.parse(s.val);
            }
        } catch {
            /* keep empty */
        }
        const emJson = {
            ...emState,
            e380_97: detectedMeters.e380_97,
            e380_98: detectedMeters.e380_98,
            e3100cb: detectedMeters.e3100cb,
            // Preserve active/delay: from emState if present, otherwise from runtime (migration path loaded old states)
            e380Active: emState.e380Active ?? ctx.e380Active,
            e380Delay: emState.e380Delay ?? ctx.e380Delay,
            e3100cbActive: emState.e3100cbActive ?? ctx.e3100cbActive,
            e3100cbDelay: emState.e3100cbDelay ?? ctx.e3100cbDelay,
        };
        await ctx.extendObject('info.energyMeter', {
            type: 'state',
            common: { name: 'info.energyMeter', type: 'string', role: 'json', read: true, write: true },
            native: {},
        });
        await ctx.setStateAsync('info.energyMeter', { val: JSON.stringify(emJson), ack: true });

        // Restart all previously running workers:
        for (const worker of Object.values(ctx.E3UdsWorkers)) {
            await worker.startup(ctx, 'normal');
            await this.sleep(ctx, ctx.udsTimeDelta);
        }

        if (this.cntUdsScansActive < 0) {
            await ctx.log.warn(
                `UDS scan finished. Number of retries / active UDS scans (should be 0): ${String(
                    this.udsScanDidsCntRetries,
                )} / ${String(this.cntUdsScansActive)}`,
            );
        }
        await ctx.log.info(
            `UDS device scan found ${String(this.udsCntNewDevs)} new of total ${String(
                ctx.udsDevices.length,
            )} devices: ${JSON.stringify(ctx.udsDevices)}`,
        );

        await ctx.log.debug(
            `UDS device scan: Units and Formats of master device (0x${Number(ctx.udsMasterDevAddr).toString(16)}) set to "${ctx.udsMasterDevUnits}"`,
        );

        await ctx.log.info('UDS device scan - done');

        return true;
    }

    /**
     * Start an UDS device for scan of data points
     *
     * @param {object} ctx  Adapter context
     * @param {string} addr  Address of device
     * @param {Array} dids  List of DIDs to be scanned
     */
    async startupScanUdsDids(ctx, addr, dids) {
        const hexAddr = `0x${Number(addr).toString(16)}`;
        const devInfo = ctx.config.tableUdsDevices.filter(item => item.devAddr == hexAddr);
        let devName = '';
        let devUnits = 'n/a';
        if (devInfo.length > 0) {
            devName = devInfo[0].devStateName;
            devUnits = devInfo[0].devUnits ? devInfo[0].devUnits : 'n/a';
        } else {
            devName = hexAddr;
            devUnits = 'n/a';
        }
        const WorkerClass = this.udsWorkerClass(ctx);
        const udsWorker = await new WorkerClass({
            canID: Number(addr),
            stateBase: devName,
            devUnits: devUnits,
            device: 'common',
            delay: 0,
            active: true,
            channel: ctx.channelExt,
            gatewayBaseUrl: ctx.config.canExtGatewayUrl,
            timeout: this.udsTimeoutDidScan,
        });
        await udsWorker.setCallback(this.scanDidsCallback);
        this.udsScanDids[udsWorker.canIDhex] = dids.length;
        this.udsScanDidsCntTotal += dids.length;
        await this.startupUdsWorker(ctx, udsWorker, 'udsDidScan');
        if (dids.length === 0) {
            // E.g. no data points of this device in the scan result of the gateway. Nothing to
            // wait for: counting it as active would let the scan end as stalled.
            await ctx.log.info(`UDS dids scan: No data points to scan on ${udsWorker.canIDhex}.`);
            return;
        }
        this.cntUdsScansActive += 1;
        await udsWorker.pushCmnd(ctx, 'read', dids);
    }

    /**
     * Derive the plant profile from the data collected during the scan and store it
     * as JSON in info.plantProfile. A scan limited to selected data points cannot tell
     * which parts are missing, so it keeps the stored profile.
     *
     * @param {object} ctx  Adapter context
     * @param {boolean} fullScan  true if all data points were scanned
     * @returns {Promise<string>}  HTML section for the topology summary (a note if there is no profile)
     */
    async updatePlantProfile(ctx, fullScan) {
        let profile = null;
        let note = PLANT_PENDING_NOTE;
        try {
            if (fullScan) {
                const didNames = Object.fromEntries(
                    Object.entries(E3DidsDict)
                        .filter(([, v]) => typeof v === 'object' && v?.id)
                        .map(([k, v]) => [k, typeof v === 'object' ? v.id : '']),
                );
                profile = buildPlantProfile(ctx.plantData, ctx.topologyData, didNames);
                if (profile) {
                    profile.scanTime = new Date().toISOString();
                }
                await ctx.extendObject('info.plantProfile', {
                    type: 'state',
                    common: { name: 'Plant profile (JSON)', type: 'string', role: 'json', read: true, write: false },
                    native: {},
                });
                await ctx.setStateAsync('info.plantProfile', {
                    val: profile ? JSON.stringify(profile) : '',
                    ack: true,
                });
                if (!profile) {
                    note = 'No plant profile: the scan found neither a heat generator nor an energy storage system.';
                }
                await ctx.log.info(
                    profile
                        ? `UDS dids scan: Plant profile written (${profile.model || profile.kind}).`
                        : `UDS dids scan: ${note}`,
                );
            } else {
                const state = await ctx.getStateAsync('info.plantProfile');
                profile = state?.val ? JSON.parse(String(state.val)) : null;
            }
        } catch (e) {
            await ctx.log.warn(`UDS dids scan: Could not build plant profile: ${String(e)}`);
            return '';
        }
        return buildPlantHtml(profile, note);
    }

    /**
     * Perform scan of data points for a set of devices
     *
     * @param {object} ctx  Adapter context
     * @param {Array} udsAddrs  List of device addresses to be scanned
     * @param {object} udsDidsLimits  Numerical limits of dids to be scanned
     */
    async scanUdsDids(ctx, udsAddrs, udsDidsLimits) {
        function range(size, startAt = 0) {
            return [...Array(size).keys()].map(i => i + startAt);
        }
        async function logStatus(ctx, ctxScan) {
            await ctx.log.info(
                `UDS dids scan status (retries/found/done/total): (${String(ctxScan.udsScanDidsCntRetries)}/${String(
                    ctxScan.udsScanDidsCntSuccess,
                )}/${String(ctxScan.udsScanDidsCntDone)}/${String(
                    ctxScan.udsScanDidsCntTotal,
                )}), remaining: ${JSON.stringify(ctxScan.udsScanDids)}`,
            );
            await ctx.setScanStatus(
                `Data point scan running: ${ctxScan.udsScanDidsCntDone}/${ctxScan.udsScanDidsCntTotal} checked, ` +
                    `${ctxScan.udsScanDidsCntSuccess} found.`,
            );
        }

        await ctx.log.info('UDS dids scan - start');
        await ctx.setScanStatus('Data point scan running: starting.');
        const tsStart = Date.now();
        let stalled = false;

        // Bus guard: no scan while another device programs a control unit. If the bus is held
        // during the scan, the scan is aborted and nothing is stored: the workers continue
        // with the data points of the last complete scan.
        let guardError = ctx.busGuardSvc
            ? await ctx.busGuardSvc.readyForScan(text => ctx.setScanStatus(`Data point scan running: ${text}`))
            : '';
        if (guardError) {
            await ctx.log.warn(`UDS dids scan not started. ${guardError}`);
            await ctx.setScanStatus(
                `Data point scan not started: ${guardError}. Please repeat the scan later.`,
                'error',
            );
            ctx.suppressStateStorage = false;
            return;
        }

        if (ctx.suppressStateStorage) {
            await ctx.log.info(
                'UDS dids scan: Storing of data point values in object tree is restricted to existing objects.',
            );
        }
        this.workers = {};
        this.udsScanDids = {};
        ctx.plantData = {};

        // Stop all running UDS workers to avoid communication conflicts:
        for (const worker of Object.values(ctx.E3UdsWorkers)) {
            await worker.stop(ctx);
        }

        // Stop all running Collect workers on extternal bus to avoid data storage conflicts:
        for (const worker of Object.values(ctx.E3CollectExt)) {
            await worker.stop(ctx);
        }

        // Build set of Collect CAN IDs from device configuration (collectCanId may be comma-separated):
        const collectIds = collectIdsFromDevices(ctx.config.tableUdsDevices);
        // Detect Collect-capable devices by listening for periodic messages:
        // DID 506 time message (21 FA 01 B3) or DID 954 message (21 BA 03 B0)
        let collectListening = true;
        const onCollectMsg = function (msg) {
            if (!collectListening) {
                return;
            }
            if (
                collectIds.has(msg.id) &&
                msg.data.length >= 4 &&
                ((msg.data[0] === 0x21 && msg.data[1] === 0xfa && msg.data[2] === 0x01 && msg.data[3] === 0xb3) ||
                    (msg.data[0] === 0x21 && msg.data[1] === 0xba && msg.data[2] === 0x03 && msg.data[3] === 0xb0))
            ) {
                if (!ctx.detectedCollectCanIds.has(msg.id)) {
                    ctx.log.info(`UDS dids scan: Collect-capable device detected on CAN ID 0x${msg.id.toString(16)}`);
                }
                ctx.detectedCollectCanIds.add(msg.id);
            }
        };
        ctx.detectedCollectCanIds = new Set();
        await ctx.channelExt.addListener('onMessage', onCollectMsg);
        if (ctx.channelInt) {
            await ctx.channelInt.addListener('onMessage', onCollectMsg);
        }

        this.cntUdsScansActive = 0;
        this.udsScanDidsCntTotal = 0;
        this.udsScanDidsCntRetries = 0;
        this.udsScanDidsCntSuccess = 0;
        this.udsScanDidsCntDone = 0;
        if ((ctx.config.canExtTransport || 'local') === 'gateway') {
            // suppressStateStorage does NOT mean "don't read" - reading and
            // decoding is what detects device-specific variants (by response
            // length) and builds/updates the known-DID metadata
            // (storeKnownDids() below), regardless of whether new state
            // objects get created. That "don't create new objects, only
            // update existing ones" distinction is already handled deeper
            // in storage.js (storeObjectTree()'s own suppressStateStorage
            // check) - transport-agnostic, nothing to duplicate here.
            if (!ctx.gatewayScanResult || Object.keys(ctx.gatewayScanResult).length === 0) {
                // Nothing cached from a device scan in this adapter lifetime
                // (e.g. the adapter restarted since - saving the confirmed
                // device table in the admin UI does that). The gateway kept
                // its result on its own storage partition regardless, so
                // just fetch it again instead of asking for a rescan.
                await ctx.log.info(
                    'UDS dids scan: No cached gateway scan result - fetching the current one from the gateway.',
                );
                const { didsByAddr } = await this.gatewayFetchScanResult(ctx);
                ctx.gatewayScanResult = didsByAddr;
            }
            for (const addr of Object(udsAddrs).values()) {
                const hex = `0x${Number(addr).toString(16)}`;
                let dids = ctx.gatewayScanResult?.[hex] || [];
                if (udsDidsLimits.dids) {
                    const wanted = new Set(udsDidsLimits.dids);
                    dids = dids.filter(d => wanted.has(d));
                }
                await this.startupScanUdsDids(ctx, addr, dids);
                // More generous than the local sweep's 50 ms: each address
                // gets its own worker with its own queue against the same
                // gateway, so starting several close together still adds up,
                // just far less than sweeping candidates would.
                await this.sleep(ctx, 500);
            }
        } else {
            const dids = udsDidsLimits.dids
                ? [...udsDidsLimits.dids]
                : range(udsDidsLimits.max - udsDidsLimits.min + 1, udsDidsLimits.min);
            for (const addr of Object(udsAddrs).values()) {
                await this.startupScanUdsDids(ctx, addr, dids);
                await this.sleep(ctx, 50);
            }
        }
        let cntDoneLast = -1;
        await logStatus(ctx, this);
        let ts = new Date().getTime();
        const tsAbort = ts + this.udsScanDidsCntTotal * 500;
        while (this.cntUdsScansActive > 0 && new Date().getTime() < tsAbort) {
            await this.sleep(ctx, 100);
            if (ctx.busGuardSvc?.blocked()) {
                guardError = ctx.busGuardSvc.text();
                await ctx.log.warn(`UDS dids scan aborted. ${guardError}`);
                break;
            }
            if (new Date().getTime() - ts >= 10000) {
                ts += 10000;
                await logStatus(ctx, this);
                const cnt = this.udsScanDidsCntDone + this.udsScanDidsCntRetries;
                if (cntDoneLast == cnt) {
                    // No progress in last 10 seconds
                    await ctx.log.warn('UDS dids scan stalled. Aborting');
                    stalled = true;
                    break;
                }
                cntDoneLast = cnt;
            }
        }
        await logStatus(ctx, this);

        // Build and persist topology summary including the plant profile:
        if (!guardError && ctx.topologyData && Object.keys(ctx.topologyData).length > 0) {
            try {
                const plantHtml = await this.updatePlantProfile(ctx, !udsDidsLimits.dids);
                const { json, html } = buildTopologySummary(
                    ctx.topologyData,
                    ctx.detectedEnergyMeters ?? {},
                    plantHtml,
                );
                await ctx.extendObject('info.topology', {
                    type: 'state',
                    common: { name: 'Topology summary (JSON)', type: 'string', role: 'json', read: true, write: false },
                    native: {},
                });
                await ctx.setStateAsync('info.topology', { val: JSON.stringify(json), ack: true });
                await ctx.extendObject('info.topologyHtml', {
                    type: 'state',
                    common: { name: 'Topology summary (HTML)', type: 'string', role: 'html', read: true, write: false },
                    native: {},
                });
                await ctx.setStateAsync('info.topologyHtml', { val: html, ack: true });
                await ctx.log.info(
                    `UDS dids scan: Topology summary written (${json.udsDevices.length} UDS devices, ${json.topologyElements.length} topology elements).`,
                );
            } catch (e) {
                await ctx.log.warn(`UDS dids scan: Could not build topology summary: ${String(e)}`);
            }
        }

        // Store dids found and stop all scan workers:
        for (const worker of Object.values(this.workers)) {
            if (!guardError) {
                worker.storage.storageDids.didsDictDevCom['Version'] = E3DidsDict.Version;
                await worker.storage.storageDids.storeKnownDids(ctx);
            }
            await worker.stop(ctx);
        }
        this.workers = {};
        ctx.suppressStateStorage = false;

        // Stop Collect detection, log result and persist to states:
        collectListening = false;
        if (guardError) {
            await ctx.setScanStatus(
                `Data point scan aborted: ${guardError}. Data points not changed. Please repeat the scan later.`,
                'error',
            );
            await this.restartWorkersAfterDidScan(ctx);
            return;
        }
        await ctx.log.info(
            `UDS dids scan: Collect-capable devices detected on CAN IDs: ${
                ctx.detectedCollectCanIds.size > 0
                    ? [...ctx.detectedCollectCanIds].map(id => `0x${id.toString(16)}`).join(', ')
                    : 'none'
            }`,
        );
        const collectJson = {
            detectedIds: [...ctx.detectedCollectCanIds],
        };
        await ctx.extendObject('info.collect', {
            type: 'state',
            common: { name: 'info.collect', type: 'string', role: 'json', read: true, write: false },
            native: {},
        });
        await ctx.setStateAsync('info.collect', { val: JSON.stringify(collectJson), ack: true });

        if (this.cntUdsScansActive < 0) {
            await ctx.log.warn(
                `UDS dids scan finished. Number of active UDS scans (should be 0): ${String(this.cntUdsScansActive)}`,
            );
        }
        await ctx.log.info(
            `UDS dids scan found ${String(
                this.udsScanDidsCntSuccess,
            )} dids. See channel "info" at device objects for details.`,
        );
        const secs = Math.round((Date.now() - tsStart) / 1000);
        const duration = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} min`;
        await ctx.setScanStatus(
            stalled
                ? `Data point scan stopped (no progress for 10 s) after ${duration}: ` +
                      `${this.udsScanDidsCntDone}/${this.udsScanDidsCntTotal} checked, ${this.udsScanDidsCntSuccess} found. See log.`
                : `Data point scan done: ${this.udsScanDidsCntSuccess} data points found on ` +
                      `${Object(udsAddrs).length} device(s) in ${duration}.`,
            stalled ? 'error' : 'ok',
        );

        await this.restartWorkersAfterDidScan(ctx);
    }

    /**
     * Restart all workers stopped for the data point scan
     *
     * @param {object} ctx  Adapter context
     */
    async restartWorkersAfterDidScan(ctx) {
        // Collect workers:
        for (const worker of Object.values(ctx.E3CollectExt)) {
            await worker.startup(ctx);
        }

        // UDS workers:
        for (const worker of Object.values(ctx.E3UdsWorkers)) {
            // The scan may have changed the data point lists (writables, common and
            // device specific definitions). Reload them, otherwise the worker keeps
            // the lists it read at adapter startup.
            await worker.storage.storageDids.readKnownDids(ctx, 'standby');
            await worker.startup(ctx, 'normal');
            await this.sleep(ctx, ctx.udsTimeDelta);
        }
    }

    /**
     * Wait for a specified time
     *
     * @param {object} ctx  Caller context
     * @param {number} milliseconds  Waiting time (ms)
     */
    sleep(ctx, milliseconds) {
        return new Promise(resolve => ctx.setTimeout(resolve, milliseconds));
    }
}

module.exports = {
    udsScan,
    collectIdsFromDevices,
    fetchJson,
};
