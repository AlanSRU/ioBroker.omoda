/*
 * ioBroker.omoda — Omoda / Jaecoo (Chery) vehicle adapter.
 * Ported from the Home Assistant integration JackRonan/omoda-jaecoo-ha.
 */
import * as utils from '@iobroker/adapter-core';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { OmodaClient } from './lib/client';
import { TokenStore } from './lib/tokenStore';
import { VehicleController } from './lib/controller';
import { solveCaptcha } from './lib/captcha';
import { availableRegions, decryptRegion, loadStore, type CertSet } from './lib/certs';
import { ensureObjects } from './lib/objects';
import { MqttTelemetry, routePush } from './lib/telemetry';
import { TIMING } from './lib/constants';
import type { RuntimeConfig } from './lib/types';
import { clamp, mask, str } from './lib/util';

/**
 * Duration setpoint → minutes. A number or a numeric string converts; nothing set means the default.
 * Anything else ('' or true, which Number() would turn into 0 or 1) is NaN, which chargeSchedule refuses.
 *
 * @param v
 */
function scheduleMinutes(v: ioBroker.StateValue | undefined): number {
    if (v == null) {
        return 420;
    }
    if (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) {
        return Number(v);
    }
    return NaN;
}

class Omoda extends utils.Adapter {
    private client!: OmodaClient;
    private tokens!: TokenStore;
    private runtimeCfg!: RuntimeConfig;
    private controllers = new Map<string, VehicleController>();
    /** The account's one car-MQTT connection, shared by every vehicle (see telemetry.ts). */
    private mqtt: MqttTelemetry | null = null;
    private starting = false;
    private unloaded = false;
    /** A state write is not awaited: log its failure instead of leaving an unhandled rejection. */
    private readonly writeFailed = (e: unknown): void => this.log.warn(`State write failed: ${(e as Error).message}`);

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'omoda' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private buildConfig(): RuntimeConfig {
        const c = this.config;
        return {
            bff: c.bff,
            tspHost: c.tspHost,
            mqttHost: c.mqttHost,
            mqttPort: Number(c.mqttPort) || 8083,
            tenant: c.tenant,
            channelId: c.channelId,
            countryId: c.countryId,
            deptId: c.deptId,
            language: c.language || 'en-GB',
            email: (c.email || '').trim(),
            pin: c.pin || '',
            // Clamp in code (jsonConfig min/max is not sufficient). 0 = off for the polls;
            // caps keep every derived setTimeout/Interval well under 2^31 ms.
            pollNormalMin: c.pollNormalMin ? clamp(Number(c.pollNormalMin), 5, 10080, 60) : 0,
            sessionEverySec: clamp(Number(c.sessionEverySec), 60, 86400, 900),
            wakeCooldownSec: clamp(Number(c.wakeCooldownSec), 60, 86400, 300),
            distanceUnit: c.distanceUnit === 'mi' ? 'mi' : 'km',
        };
    }

    /** Locate the bundled region cert store (data/certs-store.json) beside the compiled code. */
    private async certStorePath(): Promise<string> {
        const candidates = [
            path.join(__dirname, '..', 'data', 'certs-store.json'),
            path.join(__dirname, '..', '..', 'data', 'certs-store.json'),
        ];
        for (const p of candidates) {
            try {
                await fs.access(p);
                return p;
            } catch {
                /* try next */
            }
        }
        return candidates[0];
    }

    private async loadCerts(): Promise<CertSet | null> {
        try {
            const store = await loadStore(await this.certStorePath());
            const certs = decryptRegion(store, this.runtimeCfg.mqttHost);
            if (!certs) {
                this.log.error(
                    `No MQTT certificates bundled for region "${this.runtimeCfg.mqttHost}". ` +
                        `Available: ${availableRegions(store).join(', ')}`,
                );
            }
            return certs;
        } catch (e) {
            this.log.error(`Failed to load cert store: ${(e as Error).message}`);
            return null;
        }
    }

    private async onReady(): Promise<void> {
        this.setState('info.connection', false, true).catch(this.writeFailed);
        this.runtimeCfg = this.buildConfig();

        const dataDir = utils.getAbsoluteInstanceDataDir(this);
        this.tokens = new TokenStore(dataDir, this.log);
        this.client = new OmodaClient(this.runtimeCfg, this.tokens, this.log);

        this.subscribeStates('*.commands.*');
        this.subscribeStates('*.climate.targetTemperature');
        this.subscribeStates('*.charging.scheduleStart');
        this.subscribeStates('*.charging.scheduleDuration');

        await this.tokens.load();
        if (!this.tokens.hasToken()) {
            this.log.warn('No session token yet — open the adapter settings and complete the OTP login.');
            return;
        }
        await this.startVehicles();
    }

    /** Discover vehicles and start a controller per VIN. Safe to call again after OTP login. */
    private async startVehicles(): Promise<void> {
        if (this.starting || this.unloaded) {
            return;
        }
        this.starting = true;
        try {
            const { userToken, tUserId } = await this.client.bffLogin();
            if (!userToken || !tUserId) {
                // Probe queryList directly (Bearer access token, independent of the failed
                // TSP userToken) to tell "empty garage" apart from "token/account rejected".
                await this.client.probeQueryList();
                this.log.warn('Session invalid — request a new OTP code in the adapter settings.');
                return;
            }
            const certs = await this.loadCerts();
            if (!certs) {
                return;
            }
            const vehicles = await this.client.discoverVehicles();
            if (this.unloaded) {
                return;
            }
            if (!vehicles.length) {
                this.log.warn('No vehicles found on this account (queryList empty).');
                return;
            }
            for (const v of vehicles) {
                // Re-check after every await: this loop runs for tens of seconds (each REST call
                // can take the full 25s axios timeout) and confirmOtp launches it un-awaited, so
                // the instance can be stopped or restarted underneath us. onUnload has already
                // cleared this.controllers, so without the guard we would build a NEW controller
                // whose timers nothing would ever stop, and then open a real MQTT session for it —
                // under compact:true the host process survives, and that orphan then fights the
                // restarted instance for the same clientId in a permanent reconnect flap.
                if (this.unloaded) {
                    return;
                }
                await ensureObjects(this, v, this.runtimeCfg.distanceUnit);
                // ensureObjects is ~61 sequential extendObject round-trips against the objects DB,
                // so unload can easily land inside it — re-check before constructing a controller.
                if (this.unloaded) {
                    return;
                }
                let ctrl = this.controllers.get(v.id);
                if (!ctrl) {
                    ctrl = new VehicleController(this, this.client, this.runtimeCfg, v);
                    this.controllers.set(v.id, ctrl);
                }
                ctrl.start();
                this.setState(`${v.id}.info.sessionStatus`, { val: 'Session active', ack: true }).catch(
                    this.writeFailed,
                );
            }
            // Re-login: replace the previous connection (the tUserId may have changed).
            await this.mqtt?.close();
            this.mqtt = null;
            if (this.unloaded) {
                return;
            }
            this.openMqtt(tUserId, certs);
            this.setState('info.connection', true, true).catch(this.writeFailed);
            this.log.info(`Started ${vehicles.length} vehicle(s): ${vehicles.map(v => mask(v.vin)).join(', ')}`);
        } catch (e) {
            this.log.error(`Startup failed: ${(e as Error).message}`);
        } finally {
            this.starting = false;
        }
    }

    /**
     * One MQTT connection for the account: its clientId and topic are account-level, so one per
     * vehicle made the broker drop each in turn and wrote one car's pushes to another.
     *
     * @param tuserId from the successful bffLogin
     * @param certs the region's client certificates
     */
    private openMqtt(tuserId: string, certs: CertSet): void {
        const byVin = new Map([...this.controllers.values()].map(c => [c.vin.trim().toUpperCase(), c]));
        this.mqtt = new MqttTelemetry(
            {
                host: this.runtimeCfg.mqttHost,
                port: this.runtimeCfg.mqttPort,
                channelId: this.runtimeCfg.channelId,
                tuserId,
                certs,
                awakeWindowSec: TIMING.awakeWindowSec,
                setTimer: (cb, ms) => this.setTimeout(cb, ms),
                clearTimer: t => {
                    if (t) {
                        this.clearTimeout(t);
                    }
                },
            },
            this.log,
            {
                forPush: vin => routePush(vin, byVin)?.telemetry,
                onConnected: c => byVin.forEach(ctrl => ctrl.setOnline(c)),
            },
        );
        this.mqtt.connect();
    }

    /**
     * Split a full state id into { vin, rel } within this namespace.
     *
     * @param id
     */
    private splitId(id: string): { vehicleId: string; rel: string } | null {
        const local = id.startsWith(`${this.namespace}.`) ? id.slice(this.namespace.length + 1) : id;
        const dot = local.indexOf('.');
        if (dot < 0) {
            return null;
        }
        return { vehicleId: local.slice(0, dot), rel: local.slice(dot + 1) };
    }

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!state || state.ack) {
            return;
        }
        const parts = this.splitId(id);
        if (!parts) {
            return;
        }
        const ctrl = this.controllers.get(parts.vehicleId);
        if (!ctrl) {
            return;
        }
        void this.dispatchCommand(ctrl, id, parts.rel, state);
    }

    private async dispatchCommand(
        ctrl: VehicleController,
        id: string,
        rel: string,
        state: ioBroker.State,
    ): Promise<void> {
        try {
            let result: string | null = null;
            switch (rel) {
                case 'commands.lock': {
                    // switch.lock spec polarity: true = open the lock (unlock), false = close it.
                    const open = Boolean(state.val);
                    result = await ctrl.lock(!open);
                    this.setState(id, { val: open, ack: true }).catch(this.writeFailed);
                    break;
                }
                case 'commands.climateOn': {
                    const t = await this.getStateAsync(`${ctrl.id}.climate.targetTemperature`);
                    const temp = typeof t?.val === 'number' ? t.val : undefined;
                    result = await ctrl.climate(Boolean(state.val), temp);
                    this.setState(id, { val: Boolean(state.val), ack: true }).catch(this.writeFailed);
                    break;
                }
                case 'commands.chargeStart':
                case 'commands.chargeStop':
                    if (state.val) {
                        result = await ctrl.charge(rel === 'commands.chargeStart');
                    }
                    this.setState(id, { val: false, ack: true }).catch(this.writeFailed);
                    break;
                case 'commands.chargeSchedule': {
                    const start = await this.getStateAsync(`${ctrl.id}.charging.scheduleStart`);
                    const dur = await this.getStateAsync(`${ctrl.id}.charging.scheduleDuration`);
                    // Convert, don't substitute: a script may write '60' or 2130, and silently sending
                    // the defaults instead would program a window the user never set. chargeSchedule
                    // validates the converted values and refuses anything unusable.
                    result = await ctrl.chargeSchedule(
                        Boolean(state.val),
                        start?.val == null ? '00:00' : String(start.val),
                        scheduleMinutes(dur?.val),
                    );
                    this.setState(id, { val: Boolean(state.val), ack: true }).catch(this.writeFailed);
                    break;
                }
                case 'commands.locate':
                    if (state.val) {
                        result = await ctrl.locate();
                    }
                    this.setState(id, { val: false, ack: true }).catch(this.writeFailed);
                    break;
                case 'commands.findCar':
                    if (state.val) {
                        result = await ctrl.findCar();
                    }
                    this.setState(id, { val: false, ack: true }).catch(this.writeFailed);
                    break;
                case 'commands.refreshStatus':
                    if (state.val) {
                        await ctrl.wakeAndProbe();
                        result = 'Full status refreshed';
                    }
                    this.setState(id, { val: false, ack: true }).catch(this.writeFailed);
                    break;
                case 'climate.targetTemperature':
                case 'charging.scheduleStart':
                case 'charging.scheduleDuration':
                    // Setpoints only — applied on the next climate ON / chargeSchedule.
                    this.setState(id, { val: state.val, ack: true }).catch(this.writeFailed);
                    return;
                default:
                    return;
            }
            if (result) {
                ctrl.reportCommandResult(result);
                this.log.info(result);
            }
        } catch (e) {
            const msg = (e as Error).message;
            ctrl.reportCommandResult(msg);
            if (ctrl.isCommandError(e) && e.reason === 'reauth') {
                this.log.warn(`${msg} (request a new OTP in the adapter settings)`);
            } else {
                this.log.warn(`Command failed: ${msg}`);
            }
        }
    }

    private onMessage(obj: ioBroker.Message): void {
        if (typeof obj !== 'object' || !obj.command) {
            return;
        }
        void this.handleMessage(obj);
    }

    private async handleMessage(obj: ioBroker.Message): Promise<void> {
        const reply = (payload: Record<string, unknown>): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
        };
        const msg = (obj.message ?? {}) as Record<string, unknown>;
        try {
            switch (obj.command) {
                case 'requestOtp': {
                    if (!this.client) {
                        this.runtimeCfg = this.buildConfig();
                        this.client = new OmodaClient(
                            this.runtimeCfg,
                            new TokenStore(utils.getAbsoluteInstanceDataDir(this), this.log),
                            this.log,
                        );
                    }
                    const email = (str(msg.email) || this.runtimeCfg.email).trim();
                    if (!email) {
                        return reply({ error: 'Enter your account email first.' });
                    }
                    const cv = await solveCaptcha(this.client, this.log, ms => this.delay(ms));
                    if (!cv) {
                        return reply({ error: 'Captcha could not be solved — try again.' });
                    }
                    const r = await this.client.sendMailCode(email, cv);
                    return reply(
                        r.ok
                            ? { result: `OTP code sent to ${email}. Enter it below and press "Confirm OTP".` }
                            : {
                                  error:
                                      r.key === 'email.not.exists'
                                          ? 'Email not recognised as an account.'
                                          : r.msg || 'Failed to send OTP.',
                              },
                    );
                }
                case 'confirmOtp': {
                    const email = (str(msg.email) || this.runtimeCfg.email).trim();
                    const code = str(msg.code).trim();
                    if (!email || !code) {
                        return reply({ error: 'Email and OTP code are required.' });
                    }
                    const r = await this.client.mintToken(email, code);
                    if (!r.ok) {
                        return reply({ error: r.detail || 'OTP code rejected.' });
                    }
                    void this.startVehicles();
                    return reply({ result: 'Login successful — vehicles are being set up.' });
                }
                case 'checkSession': {
                    const r = await this.client.checkSession();
                    return reply(r.ok ? { result: r.detail } : { error: r.detail });
                }
                default:
                    return reply({ error: `Unknown command: ${obj.command}` });
            }
        } catch (e) {
            reply({ error: (e as Error).message });
        }
    }

    private onUnload(callback: () => void): void {
        void (async () => {
            // Set before awaiting anything: an in-flight startVehicles() must not resurrect
            // controllers behind us (see the guards in startVehicles).
            this.unloaded = true;
            try {
                this.controllers.forEach(c => c.stop());
                this.controllers.clear();
                await this.mqtt?.close();
                this.mqtt = null;
                this.setState('info.connection', false, true).catch(this.writeFailed);
            } catch (e) {
                this.log.debug(`unload error: ${(e as Error).message}`);
            } finally {
                callback();
            }
        })();
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Omoda(options);
} else {
    (() => new Omoda())();
}
