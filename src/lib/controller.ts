/*
 * controller.ts — per-VIN runtime: owns the MQTT telemetry client, the REST probe/wake,
 * the polling timers, and the command runner. The ioBroker equivalent of coordinator.py,
 * condensed for the MVP scope (read-only telemetry + lock + climate + charge + charge schedule + locate + find car + refresh).
 *
 * Timers use the adapter's framework-managed setInterval/setTimeout so they are tracked and
 * cleared on unload; stop() also clears them explicitly and closes MQTT.
 */
import { EP, TIMING } from './constants';
import { OmodaClient } from './client';
import { MqttTelemetry } from './telemetry';
import { clampTemperature, chooseAirDuration, climateSwitchFromRunning } from './climate';
import { CommandRunner, CommandError, schedulePlanParams } from './commands';
import type { SignParams } from './crypto/sign';
import type { CertSet } from './certs';
import { DISTANCE_IDS, GEO_MAP, MQTT_MAP, RT_MAP, isDegradedFrame, totalRange, toDistanceUnit } from './objects';
import type { RuntimeConfig, Vehicle } from './types';
import { CLOCK_KEYS, str, telemetryFingerprint } from './util';

/** Consecutive failed session checks before info.connection is reported false. */
const SESSION_FAIL_MAX = 2;
/** Wanted climate run time in minutes; adjusted to the car's allowed set before sending. */
const CLIMATE_DURATION_MIN = 15;

/** Same strictness as objects.toNumStrict: null/'' mean "not reported", never 0. */
function toNum(v: unknown): number | undefined {
    if (v == null || (typeof v === 'string' && v.trim() === '')) {
        return undefined;
    }
    const n = Number(v);
    return Number.isNaN(n) ? undefined : n;
}
/**
 * Charge plug connected when chargeGunState is present and non-zero (entity.field_on).
 *
 * @param v
 */
function fieldOn(v: unknown): boolean {
    const n = toNum(v);
    return n !== undefined && n !== 0;
}

export class VehicleController {
    private mqtt: MqttTelemetry | null = null;
    private readonly cmd: CommandRunner;
    private keepaliveTimer?: ioBroker.Interval;
    private normalTimer?: ioBroker.Interval;
    private followTimer?: ioBroker.Timeout;
    private followCount = 0;
    private followActive = false;
    private lastWakeMs = 0;
    /** The last climate command and when it was sent (climateSwitchFromRunning). */
    private lastClimateCmd?: { on: boolean; at: number };
    private stopped = false;
    private sessionFailures = 0;
    /** Content fingerprint of the last realtime frame; undefined until the first probe. */
    private lastFingerprint?: string;

    constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly client: OmodaClient,
        private readonly cfg: RuntimeConfig,
        private readonly vehicle: Vehicle,
        private readonly certs: CertSet,
    ) {
        this.cmd = new CommandRunner(
            client,
            { vin: vehicle.vin, pin: cfg.pin, channelId: cfg.channelId },
            adapter.log,
            ms => this.adapter.delay(ms),
        );
    }

    /** Real VIN (backend/API + display). */
    get vin(): string {
        return this.vehicle.vin;
    }

    /** Sanitized id segment used in ioBroker object paths. */
    get id(): string {
        return this.vehicle.id;
    }

    /**
     * Start MQTT + initial probe + polling. `tuserId` comes from a successful bffLogin.
     *
     * @param tuserId
     */
    async start(tuserId: string): Promise<void> {
        // Idempotent: a re-login (confirmOtp after controllers already exist) calls start()
        // again — tear down the previous MQTT client + timers first, or they leak.
        if (this.mqtt || this.keepaliveTimer || this.normalTimer) {
            await this.stop();
        }
        this.stopped = false;
        this.sessionFailures = 0;
        this.mqtt = new MqttTelemetry(
            {
                host: this.cfg.mqttHost,
                port: this.cfg.mqttPort,
                channelId: this.cfg.channelId,
                tuserId,
                certs: this.certs,
                awakeWindowSec: TIMING.awakeWindowSec,
                setTimer: (cb, ms) => this.adapter.setTimeout(cb, ms),
                clearTimer: t => {
                    if (t) {
                        this.adapter.clearTimeout(t);
                    }
                },
            },
            this.adapter.log,
            {
                onFields: f => this.applyFields(f),
                onGeo: d => this.applyGeo(d),
                onConfirmation: d => this.applyConfirmation(d),
                onConnected: c => this.setOnline(c),
                onWake: () => void this.probe().catch(() => undefined),
            },
        );
        this.mqtt.connect();

        // Initial read so a parked car shows last-known values at startup.
        void this.probe().catch(e => this.adapter.log.debug(`initial probe failed: ${(e as Error).message}`));

        // Keepalive + liveness. checkSession() attempts the real BFF/TSP login (refreshing the
        // OAuth token on the way), so it detects the failures that matter: the official app logging
        // in on the same account, an unshared vehicle, or a wrong deptId. A bare refreshToken()
        // call would not — the OAuth refresh can keep succeeding while tspLogin returns nothing,
        // leaving info.connection stuck true while every poll silently returns null.
        this.keepaliveTimer = this.adapter.setInterval(() => {
            void this.client
                .checkSession()
                .then(r => this.reportSession(r.ok, r.detail))
                .catch(e => this.reportSession(false, `network error: ${(e as Error).name}`));
        }, this.cfg.sessionEverySec * 1000);

        // Normal poll: wake + realtime + GPS (for parked telemetry). 0 disables.
        const normalMs = this.cfg.pollNormalMin > 0 ? this.cfg.pollNormalMin * 60 * 1000 : 0;
        if (normalMs > 0) {
            this.normalTimer = this.adapter.setInterval(() => {
                void this.wakeAndProbe().catch(() => undefined);
            }, normalMs);
        }
    }

    async stop(): Promise<void> {
        this.stopped = true;
        for (const t of [this.keepaliveTimer, this.normalTimer]) {
            if (t) {
                this.adapter.clearInterval(t);
            }
        }
        this.keepaliveTimer = this.normalTimer = undefined;
        this.stopFollow();
        await this.mqtt?.close();
        this.mqtt = null;
    }

    // ── state writers ────────────────────────────────────────────────────────────
    /**
     * All state writes funnel through here so a single `stopped` check covers them.
     * A checkSession()/probe() can still be in flight for up to the 25s axios timeout when the
     * instance is stopped or re-logs in; without this guard those resolve after onUnload has
     * already written info.connection=false and write stale values back — and under compact mode
     * the host process survives, so the flag would stay wrong.
     */
    private set(id: string, val: ioBroker.StateValue): void {
        if (this.stopped) {
            return;
        }
        if (typeof val === 'number' && DISTANCE_IDS.has(id)) {
            val = toDistanceUnit(val, this.cfg.distanceUnit);
        }
        void this.adapter.setState(`${this.vehicle.id}.${id}`, { val, ack: true });
        if (id === 'climate.running' && typeof val === 'boolean') {
            const c = this.lastClimateCmd;
            const sw = climateSwitchFromRunning(val, c && { on: c.on, msAgo: Date.now() - c.at });
            if (sw !== undefined) {
                void this.adapter.setState(`${this.vehicle.id}.commands.climateOn`, { val: sw, ack: true });
            }
        }
    }

    private setOnline(connected: boolean): void {
        this.set('info.online', connected);
    }

    /**
     * Adapter-level connection indicator. The session is shared by every vehicle (one account), so
     * info.connection is a global state, not a per-VIN one.
     *
     * Requires SESSION_FAIL_MAX consecutive failures before reporting disconnected: a single failed
     * check is just as likely to be a network blip or a 25s axios timeout as a dead session, and
     * flipping on the first one would tell the user to redo the OTP while telemetry still flows.
     */
    private reportSession(ok: boolean, detail: string): void {
        if (this.stopped) {
            return; // in-flight check resolving after stop() — see set()
        }
        this.sessionFailures = ok ? 0 : this.sessionFailures + 1;
        if (ok) {
            void this.adapter.setState('info.connection', { val: true, ack: true });
            this.set('info.sessionStatus', detail || 'Session active');
            return;
        }
        this.adapter.log.debug(`session check failed (${this.sessionFailures}/${SESSION_FAIL_MAX}): ${detail}`);
        if (this.sessionFailures >= SESSION_FAIL_MAX) {
            void this.adapter.setState('info.connection', { val: false, ack: true });
            this.set('info.sessionStatus', detail);
        }
    }

    private applyStatus(fields: Record<string, unknown>): void {
        for (const [key, target] of Object.entries(MQTT_MAP)) {
            if (key in fields) {
                const v = target.conv(fields[key]);
                if (v !== undefined) {
                    this.set(target.id, v);
                }
            }
        }
    }

    private applyFields(fields: Record<string, string>): void {
        this.applyStatus(fields);
        // A 5A02 push is the car itself speaking now, never a cloud cache — so it is fresh by
        // definition, unlike the realtime probe (updateFreshness).
        this.set('info.lastUpdate', Date.now());
        this.maybeStartFollow(fields);
    }

    private applyGeo(data: Record<string, unknown>): void {
        for (const [key, target] of Object.entries(GEO_MAP)) {
            if (key in data) {
                const v = target.conv(data[key]);
                if (v !== undefined) {
                    this.set(target.id, v);
                }
            }
        }
        const ptime = data.positionTime ?? data.gpsTime;
        if (ptime !== undefined) {
            const n = toNum(ptime);
            if (n !== undefined) {
                this.set('location.positionTime', n);
            }
        }
    }

    private applyRealtime(payload: Record<string, unknown>): void {
        const isBev = this.vehicle.powerType === 0;
        const degraded = isDegradedFrame(payload);
        for (const [key, target] of Object.entries(RT_MAP)) {
            if (isBev && target.id.startsWith('fuel.')) {
                continue; // no fuel objects on a BEV (ensureObjects)
            }
            if (degraded && (target.id === 'battery.soc' || target.id === 'battery.rangeElectric')) {
                continue; // placeholder frame: keep the last real SoC/range (isDegradedFrame)
            }
            if (key in payload) {
                const v = target.conv(payload[key]);
                if (v !== undefined) {
                    this.set(target.id, v);
                }
            } else if (target.volatile) {
                this.set(target.id, null); // absent = no longer applicable, not "unchanged"
            }
        }
        // Doors/windows/lock etc. ride along in the 5A02 encoding (upstream f4bf0cd): the only
        // source for a parked car. Not from a placeholder frame, whose zeros would read as
        // "locked". The frame's timestamps can't order it against a push: they lag the content
        // by days (seen on our car), so a "newer than the last push" check blocked every frame.
        if (!degraded) {
            this.applyStatus(payload);
        }
        // Total range = electric + petrol range (HA _range_totale); electric-only on a BEV.
        // electricRange() keeps RT_MAP's precedence (dynamicPureElectricRange wins): taking
        // pureElectricRange first produced a "total" BELOW the electric range.
        const total = totalRange(payload, isBev);
        if (total !== undefined) {
            this.set('battery.rangeTotal', total);
        }
        this.updateFreshness(payload);
    }

    /**
     * info.lastUpdate = when the car's data last CHANGED. The cloud answers the realtime probe
     * from cache, so a parked car returned the same frame every poll and Date.now() made hours-old
     * data look fresh; resultTime is no better — upstream measured it lagging while values really
     * changed (upstream 3c7ced3). So compare content, ignoring the clock fields.
     */
    private updateFreshness(payload: Record<string, unknown>): void {
        const fp = telemetryFingerprint(payload);
        if (this.lastFingerprint === undefined) {
            // First frame since start: nothing to compare with. Use the car's own timestamp (ms)
            // rather than passing possibly hours-old data off as "now".
            for (const k of CLOCK_KEYS) {
                const ts = toNum(payload[k]);
                if (ts) {
                    this.set('info.lastUpdate', Math.trunc(ts));
                    break;
                }
            }
        } else if (fp !== this.lastFingerprint) {
            this.set('info.lastUpdate', Date.now());
        }
        this.lastFingerprint = fp;
    }

    private applyConfirmation(data: Record<string, unknown>): void {
        this.cmd.confirmationReceived(); // releases the command queue (see CommandRunner.send)
        const result = str(data.result).trim();
        const reason = Array.isArray(data.reason) ? data.reason : [];
        // The backend lists the climate module (modelId 0) in `reason` even on success — a code
        // arrives on nearly every OFF command — so a climate-only reason is NOT a failure and
        // must not raise the alarm. A malformed reason stays cautious and counts as a failure.
        const climateOnly =
            reason.length > 0 &&
            reason.every(r => !!r && typeof r === 'object' && str((r as Record<string, unknown>).modelId) === '0');
        let suffix = '';
        if (reason.length && !climateOnly) {
            suffix = ' — check failed';
        } else if (climateOnly) {
            // Keep the raw codes for diagnosis, but say plainly that this is expected.
            const codes = reason
                .map(r => str((r as Record<string, unknown>).code))
                .filter(Boolean)
                .join(', ');
            suffix = codes ? ` (climate module reported code ${codes} — this is normal)` : '';
        }
        this.set('commands.result', `car reported result=${result || '?'}${suffix}`);
    }

    // ── REST probe / wake ────────────────────────────────────────────────────────
    /** Read realtime telemetry + GPS location (read-only, no wake). */
    async probe(): Promise<Record<string, unknown> | null> {
        const { userToken } = await this.client.bffLogin();
        if (!userToken) {
            return null;
        }
        const vin = this.vehicle.vin;
        const rt = await this.client.signedTspPost(userToken, EP.realtime, { vin });
        const rtPayload = OmodaClient.payload(rt);
        if (rtPayload) {
            this.applyRealtime(rtPayload);
        }
        const loc = await this.client.signedTspPost(userToken, EP.vehicleLocation, { vin });
        const locPayload = OmodaClient.payload(loc);
        if (locPayload) {
            this.applyGeo(locPayload);
        }
        return rtPayload;
    }

    /** Wake the car (rate-limited smsAwaken), wait, then probe. Used by the normal poll + refresh. */
    async wakeAndProbe(): Promise<void> {
        const now = Date.now();
        if (now - this.lastWakeMs >= this.cfg.wakeCooldownSec * 1000) {
            const { userToken } = await this.client.bffLogin();
            if (userToken) {
                this.lastWakeMs = now;
                const r = await this.client.signedTspPost(userToken, EP.smsAwaken, { vin: this.vehicle.vin });
                this.adapter.log.debug(`smsAwaken → ${r.code}`);
                await this.adapter.delay(TIMING.pollWakeWaitSec * 1000);
            }
        }
        await this.probe();
    }

    // ── driving/charging fast-follow (read-only realtime bursts) ───────────────────
    private maybeStartFollow(fields: Record<string, string>): void {
        const driving = toNum(fields.engineState) === 1 || (toNum(fields.vehicleSpeed) ?? 0) > 0;
        const plugged = fieldOn(fields.chargeGunState);
        if ((driving || plugged) && !this.followActive) {
            this.startFollow(plugged);
        }
    }

    private startFollow(charging: boolean): void {
        this.followActive = true;
        this.followCount = 0;
        const everyMs = (charging ? TIMING.chargingPollEverySec : TIMING.hvOnPollEverySec) * 1000;
        const cap = charging ? TIMING.chargingPollMax : TIMING.hvOnPollMax;
        this.adapter.log.debug(
            `starting ${charging ? 'charging' : 'HV'} follow (every ${everyMs / 1000}s, cap ${cap})`,
        );
        // self-scheduling timeout (not setInterval) so a slow probe can never overlap the next one
        const scheduleNext = (): void => {
            this.followTimer = this.adapter.setTimeout(() => {
                this.followTimer = undefined;
                void (async () => {
                    this.followCount++;
                    const payload = await this.probe().catch(() => null);
                    const hvOn = payload ? toNum(payload.hVoltageState) === 1 : false;
                    if (this.stopped || this.followCount >= cap || !hvOn) {
                        this.stopFollow();
                    } else {
                        scheduleNext();
                    }
                })();
            }, everyMs);
        };
        scheduleNext();
    }

    private stopFollow(): void {
        if (this.followTimer) {
            this.adapter.clearTimeout(this.followTimer);
            this.followTimer = undefined;
        }
        this.followActive = false;
    }

    // ── commands (MVP) ─────────────────────────────────────────────────────────────
    async lock(shouldLock: boolean): Promise<string> {
        return this.cmd.send(shouldLock ? 'blocca' : 'sblocca');
    }

    async climate(on: boolean, temperatureC?: number): Promise<string> {
        const v = this.vehicle;
        // `times` must be one of the car's allowed durations, not just <= a maximum (upstream 97b3edf).
        const params: SignParams = { times: String(chooseAirDuration(CLIMATE_DURATION_MIN, v.climateDurations)) };
        if (on && temperatureC != null) {
            // The state's min/max only guide UIs — a script can still write anything, so clamp here.
            const t = clampTemperature(temperatureC, v.climateMinTemp, v.climateMaxTemp);
            params.temperature = t.toFixed(1);
        }
        this.lastClimateCmd = { on, at: Date.now() };
        return this.cmd.send(on ? 'clima_on' : 'clima_off', params);
    }

    async charge(start: boolean): Promise<string> {
        const out = await this.cmd.send(start ? 'ricarica_start' : 'ricarica_stop');
        // charging.state/power only move with the next realtime read, so follow the result.
        if (!this.followActive) {
            this.startFollow(true);
        }
        return out;
    }

    /**
     * Turn the car's charging schedule on (every day, from `start` for `durationMin`) or off.
     *
     * @param on
     * @param start - 'HH:MM', local time
     * @param durationMin
     */
    async chargeSchedule(on: boolean, start: string, durationMin: number): Promise<string> {
        return this.cmd.send(on ? 'ricarica_prog_on' : 'ricarica_prog_off', schedulePlanParams(on, start, durationMin));
    }

    async locate(): Promise<string> {
        return this.cmd.send('locate_car');
    }

    async findCar(): Promise<string> {
        return this.cmd.send('find_car');
    }

    /**
     * Surface a command outcome/failure to commands.result.
     *
     * @param text
     */
    reportCommandResult(text: string): void {
        this.set('commands.result', text);
    }

    isCommandError(e: unknown): e is CommandError {
        return e instanceof CommandError;
    }
}
