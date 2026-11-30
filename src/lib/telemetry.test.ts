import { expect } from 'chai';
import { pushVin, routePush } from './telemetry';

describe('telemetry/routePush (one MQTT connection per account)', () => {
    it('gives every push to the only vehicle, whatever VIN it names (single-car behaviour unchanged)', () => {
        const one = new Map([['LNNAAA1', 'car A']]);
        expect(routePush(undefined, one)).to.equal('car A');
        expect(routePush('LNNAAA1', one)).to.equal('car A');
        expect(routePush('SOMETHINGELSE', one)).to.equal('car A');
    });

    it('routes by VIN when the account has several vehicles', () => {
        const two = new Map([
            ['LNNAAA1', 'car A'],
            ['LNNBBB2', 'car B'],
        ]);
        expect(routePush('LNNAAA1', two)).to.equal('car A');
        expect(routePush('LNNBBB2', two)).to.equal('car B');
        expect(routePush(' lnnbbb2 ', two), 'case and spaces do not matter').to.equal('car B');
    });

    it('drops a push it cannot place rather than write it to the wrong car', () => {
        const two = new Map([
            ['LNNAAA1', 'car A'],
            ['LNNBBB2', 'car B'],
        ]);
        expect(routePush(undefined, two)).to.equal(undefined);
        expect(routePush('LNNCCC3', two)).to.equal(undefined);
    });
});

describe('telemetry/pushVin', () => {
    it('reads the VIN from the envelope, else from the data', () => {
        expect(pushVin({ vin: 'LNNAAA1' }, {})).to.equal('LNNAAA1');
        expect(pushVin({}, { vin: 'LNNBBB2' })).to.equal('LNNBBB2');
        expect(pushVin({ vin: 'LNNAAA1' }, { vin: 'LNNBBB2' }), 'envelope wins').to.equal('LNNAAA1');
    });

    it('treats a missing or empty VIN as none', () => {
        expect(pushVin({}, {})).to.equal(undefined);
        expect(pushVin({ vin: '' }, {})).to.equal(undefined);
        expect(pushVin({ vin: null }, {})).to.equal(undefined);
    });
});
