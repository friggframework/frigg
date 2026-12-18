const core = require('../../../index');
const { RateLimitError } = require('../../../errors');
const rateLimit = require('./index');
const deadline = require('../../../core/invocation-deadline');
const stateStore = {
    ...require('../../../rate-limit/repositories/rate-limit-state-repository-interface'),
    ...require('../../../rate-limit/repositories/rate-limit-state-repository-memory'),
};

describe('rate-limit public API', () => {
    it('exports the error class from the package root', () => {
        expect(core.RateLimitError).toBe(RateLimitError);
    });

    it.each([
        'classifyRateLimit',
        'parseRetryAfter',
        'parseResetHeaders',
        'parseIetfRateLimit',
        'RateLimitPacer',
        'getRateLimitPacer',
        'setRateLimitPacer',
    ])('exports %s from the package root', (name) => {
        expect(core[name]).toBe(rateLimit[name]);
    });

    it.each([
        'RateLimitStateRepositoryInterface',
        'RateLimitStateRepositoryMemory',
    ])('exports the store port %s from the package root', (name) => {
        expect(core[name]).toBe(stateStore[name]);
    });

    it('exports the value that reserveSlot returns when the slots are full', () => {
        expect(core.RATE_LIMIT_SLOTS_FULL).toBe(stateStore.SLOTS_FULL);
    });

    it('lets a store that extends the port pace through the shared path', async () => {
        class CountingStore extends core.RateLimitStateRepositoryInterface {
            constructor() {
                super();
                this.inner = new core.RateLimitStateRepositoryMemory();
                this.calls = 0;
            }
            read(location) {
                this.calls += 1;
                return this.inner.read(location);
            }
            block(location, until) {
                return this.inner.block(location, until);
            }
            reserveSlot(location, options) {
                return this.inner.reserveSlot(location, options);
            }
            reserveCallSlot(location, options) {
                this.calls += 1;
                return this.inner.reserveCallSlot(location, options);
            }
        }
        const store = new CountingStore();
        const pacer = new core.RateLimitPacer({ sharedStore: store, env: {} });

        const gate = await pacer.acquire({
            scopeKey: 'acme:entity:1',
            policy: {
                shared: true,
                windows: [{ name: 'burst', limit: 100, perMs: 10_000 }],
            },
            budgetMs: 1_000,
        });

        expect(gate).toMatchObject({ granted: true, shared: true });
        expect(store.calls).toBeGreaterThan(0);
    });

    it.each(['runWithInvocationDeadline', 'remainingInvocationMs'])(
        'exports %s from the package root',
        (name) => {
            expect(core[name]).toBe(deadline[name]);
        }
    );
});
