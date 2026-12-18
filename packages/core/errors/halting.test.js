const { isHaltingError, isPermanentHttpError } = require('./halting');
const { HaltError } = require('./halt-error');

describe('isPermanentHttpError', () => {
    it.each([400, 401, 403, 404, 422, '404'])(
        'is true for %s',
        (statusCode) => {
            expect(isPermanentHttpError({ statusCode })).toBe(true);
        }
    );

    it.each([408, 429, 500, 503, undefined, null, 'abc'])(
        'is false for %s',
        (statusCode) => {
            expect(isPermanentHttpError({ statusCode })).toBe(false);
        }
    );

    it('is false for a rate limit, whatever its status', () => {
        expect(
            isPermanentHttpError({ statusCode: 403, isRateLimited: true })
        ).toBe(false);
    });
});

describe('isHaltingError', () => {
    it('is true for a HaltError without a status', () => {
        expect(isHaltingError(new HaltError('stop'))).toBe(true);
    });

    it('is true for a permanent 4xx and false for a 5xx', () => {
        expect(isHaltingError({ statusCode: 404 })).toBe(true);
        expect(isHaltingError({ statusCode: 500 })).toBe(false);
    });
});
