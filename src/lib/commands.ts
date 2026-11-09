/*
 * commands.ts — catalog + dispatch of Omoda / Jaecoo car commands (tspconsole REST).
 * Port of core/commands.py. Preserves the safety-critical behaviour:
 *   - taskId minted via queryList → setVecDefault → checkPassword(sm4(md5(pin)), scene=0)
 *   - taskId cache/TTL + one re-mint retry on A00089/A00546/A00567
 *   - PIN ANTI-LOCKOUT: stop after N wrong checkPassword within a window (a wrong command PIN
 *     can lock the Chery account) — never guess the PIN
 *   - command QUEUE: the car runs one command at a time (A00082), so sends are serialized, and
 *     after a successful send the next one waits for the car's MQTT confirmation (max 15 s)
 *
 * ⚠️ Every send() with a valid taskId ACTS on the car — only invoke on explicit user intent.
 */
import { createHash } from 'node:crypto';
import { EP, FAILURE_CODES, codeMeaning } from './constants';
import { sm4Code } from './crypto/sm4';
import type { SignParams } from './crypto/sign';
import type { OmodaClient } from './client';
import type { Logger } from './types';
import { str } from './util';

export type CommandReason = 'pin' | 'reauth' | 'config' | null;

/**
 * A command the backend/car REFUSED (not executed). `reason` routes the remedy.
 *
 * There is deliberately no `retryable` flag: "car busy" (A00082) already tells the user to retry
 * through its CODE_MEANING text, and a flag nothing reads is just dead weight.
 */
export class CommandError extends Error {
    readonly code: string | null;
    readonly reason: CommandReason;
    constructor(message: string, code: string | null = null, reason: CommandReason = null) {
        super(message);
        this.name = 'CommandError';
        this.code = code;
        this.reason = reason;
    }
}

interface CommandDef {
    endpoint?: string; // under /asc/vehicleControl/
    path?: string; // absolute path on the TSP host (e.g. /act/…)
    body: SignParams;
    name: string;
    group: string;
}

/**
 * Full catalog (ported 1:1). Only `sblocca`/`blocca`, `clima_on`/`clima_off`, `ricarica_start`/`ricarica_stop`,
 * `ricarica_prog_on`/`ricarica_prog_off`, `locate_car` and `find_car` are reachable today — via
 * VehicleController.lock/climate/charge/chargeSchedule/locate/findCar and their writable states. Every
 * entry marked "future" below is a verified endpoint recipe kept for a later release; it is
 * intentionally not dead code, just not yet exposed as a state.
 */
export const COMMAND_CATALOG: Record<string, CommandDef> = {
    // Doors / locks
    sblocca: { endpoint: 'lockControl', body: { lockType: '1' }, name: 'Unlock doors', group: 'Access' },
    blocca: { endpoint: 'lockControl', body: { lockType: '0' }, name: 'Lock doors', group: 'Access' },
    // future — trunk not yet exposed
    baule_apri: { endpoint: 'powerLiftgateControl', body: { controlType: '1' }, name: 'Open trunk', group: 'Access' },
    baule_chiudi: {
        endpoint: 'powerLiftgateControl',
        body: { controlType: '0' },
        name: 'Close trunk',
        group: 'Access',
    },
    // Climate
    clima_on: {
        endpoint: 'airControl',
        body: { airControlType: '1', airType: '1', temperature: '21.0', times: '15' },
        name: 'Climate ON',
        group: 'Climate',
    },
    clima_off: {
        endpoint: 'airControl',
        body: { airControlType: '0', airType: '1', temperature: '21.0', times: '15' },
        name: 'Climate OFF',
        group: 'Climate',
    },
    // Windows / roof — future, not yet exposed
    finestrini_apri: { endpoint: 'windowControl', body: { controlType: '1' }, name: 'Open windows', group: 'Windows' },
    finestrini_chiudi: {
        endpoint: 'windowControl',
        body: { controlType: '0' },
        name: 'Close windows',
        group: 'Windows',
    },
    ventilate_windows: {
        endpoint: 'windowControl',
        body: { controlType: '2' },
        name: 'Ventilate windows',
        group: 'Windows',
    },
    tetto_apri: {
        endpoint: 'skylightControl',
        body: { controlType: '1', skylightType: '1' },
        name: 'Open sunroof',
        group: 'Windows',
    },
    tetto_chiudi: {
        endpoint: 'skylightControl',
        body: { controlType: '0', skylightType: '1' },
        name: 'Close sunroof',
        group: 'Windows',
    },
    // EV charging (immediate start/stop; bean CVChargeStartStopBean: controlType only, 1 = start, 0 = stop)
    ricarica_start: {
        endpoint: 'chargeStartStopControl',
        body: { controlType: '1' },
        name: 'Start charging',
        group: 'Charging',
    },
    ricarica_stop: {
        endpoint: 'chargeStartStopControl',
        body: { controlType: '0' },
        name: 'Stop charging',
        group: 'Charging',
    },
    // Scheduled charging: body carries a NESTED plan array (signed via flattenValue). The plan is
    // supplied per send through `params`; these bodies are upstream's defaults. cycleData must be
    // all seven days — a custom cycle is a separate permission (upstream: [1,3,5] → A00084).
    // startTime = minutes after LOCAL midnight, timeConsuming = minutes.
    ricarica_prog_on: {
        endpoint: 'chargeAppointControl',
        body: {
            mainSwitch: 1,
            chargeAppointPlans: [
                { cycleData: [1, 2, 3, 4, 5, 6, 7], startTime: 480, switchStatus: 1, timeConsuming: 360 },
            ],
        },
        name: 'Scheduled charging ON',
        group: 'Charging',
    },
    ricarica_prog_off: {
        endpoint: 'chargeAppointControl',
        body: {
            mainSwitch: 0,
            chargeAppointPlans: [
                { cycleData: [1, 2, 3, 4, 5, 6, 7], startTime: 480, switchStatus: 0, timeConsuming: 360 },
            ],
        },
        name: 'Scheduled charging OFF',
        group: 'Charging',
    },
    // Other
    find_car: { endpoint: 'findCar', body: {}, name: 'Find car (flash)', group: 'Other' },
    locate_car: { endpoint: 'vehicleLocation', body: {}, name: 'Locate car (GPS)', group: 'Other' },
};

/**
 * chargeAppointControl params for scheduled charging ON (every day, from `start` for `durationMin`) or OFF.
 * ON refuses an unusable start or duration; OFF never does — it needs neither, so a bad setpoint
 * must not stop the user turning the schedule off.
 *
 * @param on
 * @param start - 'HH:MM', local time
 * @param durationMin
 */
export function schedulePlanParams(on: boolean, start: string, durationMin: number): SignParams {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(start.trim());
    if (on && !m) {
        throw new CommandError(`Scheduled charging: start time '${start}' is not HH:MM`, null, 'config');
    }
    if (on && !Number.isFinite(durationMin)) {
        throw new CommandError('Scheduled charging: duration is not a number of minutes', null, 'config');
    }
    const plan = {
        cycleData: [1, 2, 3, 4, 5, 6, 7],
        startTime: m ? Number(m[1]) * 60 + Number(m[2]) : 0,
        switchStatus: on ? 1 : 0,
        // The state's min/max only guide UIs — a script can still write anything, so clamp here.
        timeConsuming: Number.isFinite(durationMin) ? Math.min(1440, Math.max(1, Math.round(durationMin))) : 420,
    };
    return { mainSwitch: on ? 1 : 0, chargeAppointPlans: [plan] };
}

/** Session/token expiry — not the PIN's fault, so it must not count towards the lockout. */
const SESSION_CODES = new Set(['A00000']);
/**
 * Vehicle-permission and request-construction rejections. These are a configuration problem, not
 * a wrong PIN, so they must not burn anti-lockout attempts either — counting them would push the
 * account towards a real lockout over something the PIN cannot fix.
 */
const CONFIG_CODES = new Set(['A00084', 'A00374', 'A00554', 'A00567', 'A00604', 'A00643', 'A00757']);
/**
 * checkPassword answers that are the car or backend refusing for now (busy, asleep, wake quota,
 * taskId churn) or an "OK" with no taskId. None says the PIN is wrong, so none may burn an
 * anti-lockout attempt. Only codes outside every known set count — a wrong PIN has no reliable
 * code of its own (upstream routing.py, 46ab54e).
 */
const NOT_PIN_CODES = new Set(['000000', 'A00079', 'A00082', 'A07312', 'A07900', 'A00089', 'A00546']);
const TASKID_TTL_MS = 600 * 1000;
const PIN_FAIL_MAX = 2;
const PIN_FAIL_WINDOW_MS = 600 * 1000;
/** Pause after a REFUSED command (no confirmation will come). */
const SETTLE_MS = 5 * 1000;
/**
 * Max pause after a successful command while waiting for the car's confirmation push. Upstream
 * (a316a23) measured confirmations at 8-14 s for comfort commands; a fixed 5 s always ran out
 * first, so the next queued command hit a still-busy car (A00082).
 */
const SETTLE_MAX_MS = 15 * 1000;

export interface CommandConfig {
    vin: string;
    pin: string;
    channelId: string;
}

export class CommandRunner {
    private taskId: {
        tid: string | null;
        ts: number;
    } = { tid: null, ts: 0 };
    private pinFail = { n: 0, ts: 0 };
    private queue: Promise<unknown> = Promise.resolve();
    private confirmWaiters: Array<() => void> = [];

    constructor(
        private readonly client: OmodaClient,
        private readonly cfg: CommandConfig,
        private readonly log: Logger,
        /** Framework-managed delay (adapter.delay) so the settle pause is tracked/cancellable. */
        private readonly delay: (ms: number) => Promise<void>,
    ) {}

    /** Called for every command-confirmation push: the car is free for the next command. */
    confirmationReceived(): void {
        const waiters = this.confirmWaiters;
        this.confirmWaiters = [];
        waiters.forEach(w => w());
    }

    /**
     * Hold the queue until the car confirms a command, or SETTLE_MAX_MS. Only confirmations
     * arriving from now on count (upstream anchors the same way): telemetry does not, since an
     * awake car pushes it every few seconds whatever it is busy with.
     */
    private settleAfterSuccess(): Promise<void> {
        return new Promise(resolve => {
            const finish = (): void => {
                this.confirmWaiters = this.confirmWaiters.filter(w => w !== finish);
                resolve();
            };
            this.confirmWaiters.push(finish);
            void this.delay(SETTLE_MAX_MS).then(finish, finish);
        });
    }

    invalidateTaskId(): void {
        this.taskId = { tid: null, ts: 0 };
    }

    private async mintTaskId(tuid: string): Promise<string> {
        if (!this.cfg.pin.trim()) {
            throw new CommandError('Command PIN not configured — set it in the adapter settings', null, 'pin');
        }
        const now = Date.now();
        if (this.pinFail.n >= PIN_FAIL_MAX && now - this.pinFail.ts < PIN_FAIL_WINDOW_MS) {
            throw new CommandError(
                `Command PIN temporarily blocked (${this.pinFail.n} wrong attempts) — reconfigure the PIN, then retry`,
                null,
                'pin',
            );
        }
        await this.client.bffPostJson(EP.vmcList, {});
        await this.client.bffPostJson(EP.setVecDefault, { vin: this.cfg.vin });
        const md5pin = createHash('md5').update(this.cfg.pin, 'utf-8').digest('hex'); // API-required PIN encoding
        const password = sm4Code(md5pin, 'padRight32');
        const j = await this.client.bffPostJson(EP.checkPassword, {
            vin: this.cfg.vin,
            tUserId: tuid,
            channelId: this.cfg.channelId,
            password,
            needDecode: 0,
            scene: 0,
            type: 0,
        });
        const data = j.data && typeof j.data === 'object' ? (j.data as Record<string, unknown>) : {};
        const tid = (data.taskId ?? j.taskId) as string | undefined;
        if (tid) {
            this.pinFail.n = 0; // success resets the anti-lockout counter
            return str(tid);
        }
        const code = j.code != null ? str(j.code) : null;
        // The raw code/message is the only way to tell a wrong PIN from anything else — the
        // lockout below is an inference. Neither field carries the PIN or a token.
        const msg = str(j.message ?? j.msg ?? '').slice(0, 100);
        this.log.warn(`checkPassword returned no taskId: code=${code ?? 'none'}${msg ? ` '${msg}'` : ''}`);
        if (code && SESSION_CODES.has(code)) {
            throw new CommandError('Session expired — request a new OTP from the adapter settings', code, 'reauth');
        }
        if (code && CONFIG_CODES.has(code)) {
            throw new CommandError(
                `Command rejected — not a PIN problem: ${codeMeaning(code, 'vehicle permission or request problem')}`,
                code,
                'config',
            );
        }
        if (code && NOT_PIN_CODES.has(code)) {
            throw new CommandError(
                `Command not accepted right now — not a PIN problem: ${codeMeaning(code, 'try again later')}`,
                code,
            );
        }
        this.pinFail.n += 1;
        this.pinFail.ts = now;
        throw new CommandError('Wrong command PIN — reconfigure it in the adapter settings', code, 'pin');
    }

    private async getTaskId(tuid: string, allowCache: boolean): Promise<string> {
        if (allowCache && this.taskId.tid && Date.now() - this.taskId.ts < TASKID_TTL_MS) {
            return this.taskId.tid;
        }
        const tid = await this.mintTaskId(tuid);
        this.taskId = { tid, ts: Date.now() };
        return tid;
    }

    /**
     * Send a catalog command (serialized). `params` overrides the catalog body (e.g. temperature).
     *
     * @param cmdKey
     * @param params
     */
    async send(cmdKey: string, params?: SignParams): Promise<string> {
        const run = this.queue.then(
            () => this.sendInner(cmdKey, params),
            () => this.sendInner(cmdKey, params), // run even if a previous queued command failed
        );
        // Keep the chain alive but swallow its result/errors for the NEXT queued item, and
        // don't hit the car while it is still busy (A00082): after a success wait for its
        // confirmation, after a refusal just pause briefly.
        this.queue = run.then(
            () => this.settleAfterSuccess(),
            () => this.delay(SETTLE_MS),
        );
        return run;
    }

    private async sendInner(cmdKey: string, params?: SignParams): Promise<string> {
        const c = COMMAND_CATALOG[cmdKey];
        if (!c) {
            throw new CommandError(`Unknown command: ${cmdKey}`);
        }
        const { userToken, tUserId } = await this.client.bffLogin();
        if (!userToken || !tUserId) {
            throw new CommandError('Session expired — request a new OTP from the adapter settings', null, 'reauth');
        }
        const path = c.path ?? `${EP.vehicleControl}${c.endpoint}`;

        for (const attempt of [1, 2]) {
            const taskId = await this.getTaskId(tUserId, attempt === 1);
            const ts = Date.now();
            const body: SignParams = {
                ...c.body,
                ...(params ?? {}),
                clientType: '1',
                seq: `${this.cfg.vin}-${ts}`,
                taskId,
                vin: this.cfg.vin,
            };
            this.log.debug(`sending ${c.name} (attempt ${attempt})`);
            const res = await this.client.signedTspPost(userToken, path, body, 'okhttp/4.9.2');
            const code = res.code;

            // Cached taskId no longer valid → drop it and re-mint once. A00567 belongs here too in
            // reply to a COMMAND ("taskId invalid"); only from checkPassword is it a config fault
            // (upstream routing.py).
            if ((code === 'A00089' || code === 'A00546' || code === 'A00567') && attempt === 1) {
                this.invalidateTaskId();
                continue;
            }

            const out = `${c.name}: HTTP ${res.status} ${code ?? ''} — ${codeMeaning(code, '')}`;
            if (code && FAILURE_CODES.has(code)) {
                const reason: CommandReason = code === 'A00000' ? 'reauth' : null;
                throw new CommandError(out, code, reason);
            }
            return out;
        }
        // Both attempts exhausted without success (only reachable via repeated A00089/A00546/A00567).
        throw new CommandError(`${c.name}: taskId rejected twice`, 'A00089', 'pin');
    }
}
