const parsers = require('./parsers');
const policy = require('./policy');
const pacer = require('./pacer');
const state = require('../../../rate-limit/repositories/rate-limit-state-repository-factory');
const {
    RateLimitStateRepositoryInterface,
    SLOTS_FULL,
} = require('../../../rate-limit/repositories/rate-limit-state-repository-interface');

module.exports = {
    ...parsers,
    ...policy,
    ...pacer,
    ...state,
    RateLimitStateRepositoryInterface,
    RATE_LIMIT_SLOTS_FULL: SLOTS_FULL,
};
