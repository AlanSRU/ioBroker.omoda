/*
 * telemetry.ts — mutual-TLS MQTT connection to the car's EMQX broker (coordinator._connect_car
 * + _on_car_message). ONE client per account: the clientId and topic are account-level, and a
 * second client with the same clientId makes the broker drop the first (MQTT 3.1.1). Each push is
 * routed to its vehicle (routePush); that vehicle's controller turns it into state writes.
 *
 *   client_id = "app_<channelId>_<tUserId>"      username = <tUserId>
 *   password  = md5(<tUserId> + CAR_SEED)         topic    = app/<ch>/<tUserId>/account/msgCenter/msg
 *   TLS: pinned CA chain validated, hostname check skipped (vendor CN mismatch).
 */
import { createHash } from 'node:crypto';
import mqtt, { type MqttClient } from 'mqtt';
import { CAR_SEED } from './constants';
import type { CertSet } from './certs';
import type { Logger } from './types';
import { mask, str } from './util';

/** Command-confirmation meta-fields — NOT vehicle telemetry (coordinator.CMD_CONFIRM_META). */
const CMD_CONFIRM_META = new Set(['result', 'resultTime', 'seq', 'reason', 'hasAsy']);

/** Reconnect backoff: 10s doubling to 2min, matching the HA integration's reconnect_delay_set. */
const RECONNECT_BASE_MS = 10_000;
const RECONNECT_MAX_MS = 120_000;
/** A connection has to survive this long to count as healthy and reset the backoff. */
const RECONNECT_STABLE_MS = 60_000;

/** What one vehicle does with the pushes routed to it. */
export interface TelemetryHandlers {
    /** Vehicle state fields from a 5A02 (or the state part of a confirmation) push. */
    onFields(fields: Record<string, string>): void;
    /** GPS geolocation from a 1301 push. */
    onGeo(data: Record<string, unknown>): void;
    /** A command-confirmation push (has `result`/`seq`). */
    onConfirmation(data: Record<string, unknown>): void;
    /** First push after the car was idle (edge) — used to trigger a realtime probe. */
    onWake(): void;
}

export interface TelemetryRouter {
    /** The handlers of the vehicle a push is about; undefined = drop the push (see routePush). */
    forPush(vin: string | undefined): TelemetryHandlers | undefined;
    /** MQTT connection state changes (the one connection serves every vehicle). */
    onConnected(connected: boolean): void;
}

/**
 * Which vehicle a push belongs to. With a single vehicle on the account it is always that one, as
 * before, whatever the push carries. With several, the push's VIN decides; a push without one, or
 * with a VIN that isn't ours, can't be placed and is dropped rather than written to the wrong car.
 *
 * @param vin the VIN the push names, if any
 * @param vehicles the account's vehicles keyed by upper-case VIN
 */
export function routePush<T>(vin: string | undefined, vehicles: ReadonlyMap<string, T>): T | undefined {
    if (vehicles.size === 1) {
        return vehicles.values().next().value;
    }
    return vin ? vehicles.get(vin.trim().toUpperCase()) : undefined;
}

/** The VIN a push names: on the envelope (content.vin), else inside its data. */
export function pushVin(content: Record<string, unknown>, data: Record<string, unknown>): string | undefined {
    const v = str(content.vin ?? data.vin).trim();
    return v || undefined;
}

function isObj(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

export class MqttTelemetry {
    private client: MqttClient | null = null;
    /** Last push per vehicle: the awake edge (onWake) is per car, not per connection. */
    private readonly lastMsgTs = new Map<TelemetryHandlers, number>();
    private readonly awakeWindowMs: number;
    private dropWarned = false;

    constructor(
        private readonly opts: {
            host: string;
            port: number;
            channelId: string;
            tuserId: string;
            certs: CertSet;
            awakeWindowSec: number;
            /** Framework-managed timers (never bare setTimeout — repochecker S5005). */
            setTimer: (cb: () => void, ms: number) => ioBroker.Timeout | undefined;
            clearTimer: (t: ioBroker.Timeout | undefined) => void;
        },
        private readonly log: Logger,
        private readonly router: TelemetryRouter,
    ) {
        this.awakeWindowMs = opts.awakeWindowSec * 1000;
    }

    connect(): void {
        const { host, port, channelId, tuserId, certs } = this.opts;
        const password = createHash('md5').update(`${tuserId}${CAR_SEED}`).digest('hex');
        const clientId = `app_${channelId}_${tuserId}`;
        const topic = `app/${channelId}/${tuserId}/account/msgCenter/msg`;

        const client = mqtt.connect(`mqtts://${host}:${port}`, {
            clientId,
            username: tuserId,
            password,
            protocolVersion: 4, // MQTT 3.1.1
            clean: false,
            keepalive: 60,
            reconnectPeriod: 10000,
            connectTimeout: 30000,
            ca: certs.ca,
            cert: certs.cert,
            key: certs.key,
            // Validate the chain against the pinned CA, but skip hostname verification —
            // the broker cert CN does not match the host (coordinator tls_insecure_set).
            // checkServerIdentity is a pass-through TLS option not in mqtt's typings.
            rejectUnauthorized: true,
            checkServerIdentity: () => undefined,
        } as mqtt.IClientOptions);

        // Reconnect backoff state. mqtt.js has no built-in backoff: it reads
        // options.reconnectPeriod inside its OWN 'close' handling (_setupReconnect), which is
        // registered in the constructor and therefore runs BEFORE this listener. So the value has
        // to be correct *before* a close happens — writing it in our 'close' handler would only
        // take effect one drop later. Hence: escalate on connect (pessimistic, covers an immediate
        // drop) and reset once the connection has proven itself (optimistic).
        let reconnectMs = RECONNECT_BASE_MS;
        let errorLogged = false;
        let stableTimer: ioBroker.Timeout | undefined;
        // Whether the broker accepted a CONNECT since the last attempt. Escalating only on
        // 'connect' would never fire for a connection that never completes — stale pinned certs, a
        // wrong mqttHost, a firewall, a rejected CONNACK — leaving a 10s TLS retry running forever.
        let sawConnect = false;

        const setPeriod = (ms: number): void => {
            reconnectMs = ms;
            client.options.reconnectPeriod = ms;
        };

        client.on('connect', () => {
            // If this connection drops straight away, mqtt will arm the escalated delay. This is
            // what stops a fixed 10s flap when another client holds the same clientId — the
            // official app, or a second integration on the same account.
            sawConnect = true;
            setPeriod(Math.min(reconnectMs * 2, RECONNECT_MAX_MS));
            this.opts.clearTimer(stableTimer);
            stableTimer = this.opts.setTimer(() => {
                stableTimer = undefined;
                setPeriod(RECONNECT_BASE_MS); // healthy link → next drop retries promptly
            }, RECONNECT_STABLE_MS);
            // Never log the raw topic/tuserId — the topic embeds the tUserId (MQTT username,
            // from which the MQTT password is derived). Mask it.
            this.log.info(`[${mask(tuserId)}] car MQTT connected → subscribing account/msgCenter/msg`);
            this.router.onConnected(true);
            client.subscribe(topic, { qos: 1 }, err => {
                if (err) {
                    this.log.warn(`car MQTT subscribe failed: ${err.message}`);
                }
            });
        });
        client.on('reconnect', () => this.log.debug(`car MQTT reconnecting… (retry delay ${reconnectMs / 1000}s)`));
        client.on('close', () => {
            this.router.onConnected(false);
            // The retry for THIS close was already armed by mqtt from options.reconnectPeriod, so
            // anything set here applies from the next drop onwards — which is exactly right for an
            // attempt that never connected: the delay then grows 10, 20, 40, 80, 120s.
            this.opts.clearTimer(stableTimer);
            stableTimer = undefined;
            if (!sawConnect) {
                setPeriod(Math.min(reconnectMs * 2, RECONNECT_MAX_MS));
            }
            sawConnect = false;
        });
        client.on('error', err => {
            // A permanently failing connection would otherwise emit a warn per attempt (~8600/day).
            if (errorLogged) {
                this.log.debug(`car MQTT error: ${err.message}`);
            } else {
                errorLogged = true;
                this.log.warn(`car MQTT error: ${err.message} — further occurrences logged at debug level`);
            }
        });
        client.on('message', (_t, payload) => this.onMessage(payload));

        this.client = client;
    }

    private onMessage(payload: Buffer): void {
        let obj: unknown;
        try {
            obj = JSON.parse(payload.toString('utf-8'));
        } catch (err) {
            this.log.debug(`undecodable MQTT payload: ${(err as Error).message}`);
            return;
        }
        const content = isObj(obj) && isObj(obj.content) ? obj.content : isObj(obj) ? obj : {};
        const data = isObj(content.data) ? content.data : {};
        const svc = content.serviceType != null ? str(content.serviceType) : '';
        const vin = pushVin(content, data);
        this.log.debug(`push ${svc || '?'} for ${vin ? mask(vin) : 'no VIN'}`);
        const handlers = this.router.forPush(vin);
        if (!handlers) {
            const why = `car MQTT push (${svc || '?'}) ${vin ? `for unknown vehicle ${mask(vin)}` : 'without a VIN'} dropped: with several vehicles it can't be placed`;
            if (this.dropWarned) {
                this.log.debug(why);
            } else {
                this.dropWarned = true;
                this.log.warn(`${why} — further occurrences logged at debug level`);
            }
            return;
        }

        const now = Date.now();
        const last = this.lastMsgTs.get(handlers) ?? 0;
        const wasAwake = last > 0 && now - last < this.awakeWindowMs;
        this.lastMsgTs.set(handlers, now);

        if (svc === '1301' && 'lat' in data && 'lon' in data) {
            handlers.onGeo(data);
        }

        const isConfirmation = 'result' in data || 'seq' in data;

        // State fields = everything except "time" and the confirmation meta-fields.
        const fields: Record<string, string> = {};
        for (const [k, v] of Object.entries(data)) {
            if (k !== 'time' && !CMD_CONFIRM_META.has(k)) {
                fields[k] = str(v);
            }
        }
        if (Object.keys(fields).length) {
            handlers.onFields(fields);
        }
        if (isConfirmation) {
            handlers.onConfirmation(data);
        }
        if (!wasAwake) {
            handlers.onWake();
        }
    }

    /** Graceful shutdown (force=false lets in-flight publishes drain). */
    async close(): Promise<void> {
        const c = this.client;
        this.client = null;
        if (!c) {
            return;
        }
        await new Promise<void>(resolve => {
            c.end(false, {}, () => resolve());
        });
    }
}
