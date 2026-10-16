const { v4: uuid } = require('uuid');
const { validateConfigPatch } = require('../../repositories/config-patch-shared');
const { matchesAnyClause } = require('../../../modules/tests/doubles/ownership-matching');

class TestIntegrationRepository {
    constructor() {
        this.store = new Map();
        this.operationHistory = [];
    }

    async createIntegration(entities, userId, config, tenancy = {}) {
        const id = uuid();
        const record = {
            id,
            _id: id,
            entitiesIds: entities,
            userId: userId,
            organizationId: tenancy.organizationId ?? null,
            config,
            version: '0.0.0',
            status: 'IN_CREATION',
            messages: {},
            createdAt: new Date(),
        };
        this.store.set(id, record);
        this.operationHistory.push({ operation: 'create', id, userId, config });
        return record;
    }

    async findIntegrationById(id) {
        const rec = this.store.get(id);
        this.operationHistory.push({ operation: 'findById', id, found: !!rec });
        if (!rec) return null;
        return rec;
    }

    async findIntegrationsByUserId(userId) {
        const results = Array.from(this.store.values()).filter(r => r.userId === userId);
        this.operationHistory.push({ operation: 'findByUserId', userId, count: results.length });
        return results;
    }

    // Answers the way a database does for the clauses a use case hands it.
    async findIntegrationsByOwnership(clauses) {
        const results = Array.from(this.store.values()).filter((r) =>
            matchesAnyClause(r, clauses)
        );
        this.operationHistory.push({ operation: 'findByOwnership', clauses, count: results.length });
        return results;
    }

    async findIntegrations(filter = {}) {
        const { type, status } = filter;
        const results = Array.from(this.store.values()).filter((r) => {
            if (type && r.config?.type !== type) return false;
            if (status && r.status !== status) return false;
            return true;
        });
        this.operationHistory.push({ operation: 'findAll', count: results.length });
        return results;
    }

    async findIntegrationByUserId(userId) {
        const record = Array.from(this.store.values()).find((r) => r.userId === userId);
        this.operationHistory.push({
            operation: 'findSingleByUserId',
            userId,
            found: !!record,
        });
        return record || null;
    }

    async findIntegrationsByEntityId(entityId) {
        const target = String(entityId);
        const results = Array.from(this.store.values()).filter((r) =>
            (r.entitiesIds || []).map(String).includes(target)
        );
        this.operationHistory.push({
            operation: 'findByEntityId',
            entityId: target,
            count: results.length,
        });
        return results;
    }

    async updateIntegrationMessages(id, type, item, { keepLast }) {
        const rec = this.store.get(id);
        if (!rec) {
            this.operationHistory.push({ operation: 'updateMessages', id, success: false });
            return false;
        }
        if (!rec.messages[type]) rec.messages[type] = [];
        rec.messages[type].push(item);
        rec.messages[type] = rec.messages[type].slice(-keepLast);
        this.operationHistory.push({ operation: 'updateMessages', id, type, success: true });
        return true;
    }

    async findIntegrationMessages(id, type) {
        const rec = this.store.get(id);
        this.operationHistory.push({
            operation: 'findMessages',
            id,
            type,
            found: !!rec,
        });
        if (!rec) throw new Error(`Integration ${id} not found`);
        return [...(rec.messages[type] ?? [])];
    }

    async appendRateLimitMessage(id, type, item, { retryAtFrom, retryAtTo, keepLast }) {
        const rec = this.store.get(id);
        if (!rec) return false;
        const stored = rec.messages[type] ?? [];
        const sameLimit = stored.some(
            (kept) =>
                kept?.code === item.code &&
                kept.module === item.module &&
                kept.retryAt >= retryAtFrom &&
                kept.retryAt <= retryAtTo
        );
        if (sameLimit) return false;
        rec.messages[type] = [...stored, item].slice(-keepLast);
        this.operationHistory.push({ operation: 'appendRateLimitMessage', id, type });
        return true;
    }

    async updateIntegrationConfig(id, config) {
        if (config === null || config === undefined) {
            throw new Error('Config parameter is required');
        }
        const rec = this.store.get(id);
        if (!rec) {
            this.operationHistory.push({ operation: 'updateConfig', id, success: false });
            throw new Error(`Integration with id ${id} not found`);
        }
        rec.config = config;
        this.operationHistory.push({ operation: 'updateConfig', id, success: true });
        return rec;
    }

    async patchIntegrationConfig(id, patch) {
        validateConfigPatch(patch);
        if (!this.store.has(id)) {
            this.operationHistory.push({ operation: 'patchConfig', id, success: false });
            throw new Error(`Integration with id ${id} not found`);
        }
        // Simulates the DB round trip real adapters make: the merge reads
        // the record fresh at write time rather than off a snapshot taken
        // before the await, so concurrent patches to the same id can't lose
        // each other's keys — same guarantee as `config || $1::jsonb` in
        // postgres or a mongo/documentdb findAndModify.
        await Promise.resolve();
        const rec = this.store.get(id);
        rec.config = { ...rec.config, ...patch };
        this.operationHistory.push({ operation: 'patchConfig', id, success: true });
        return rec;
    }

    async deleteIntegrationById(id) {
        const existed = this.store.has(id);
        const result = this.store.delete(id);
        this.operationHistory.push({ operation: 'delete', id, existed, success: result });
        return result;
    }

    async updateIntegrationStatus(id, status) {
        const rec = this.store.get(id);
        if (rec) {
            rec.status = status;
            this.operationHistory.push({ operation: 'updateStatus', id, status, success: true });
        } else {
            this.operationHistory.push({ operation: 'updateStatus', id, status, success: false });
        }
        return !!rec;
    }

    getOperationHistory() {
        return [...this.operationHistory];
    }

    clearHistory() {
        this.operationHistory = [];
    }
}

module.exports = { TestIntegrationRepository }; 
