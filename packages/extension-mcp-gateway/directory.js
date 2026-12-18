'use strict';

const { listTools, resolveTool } = require('./policy');

const hasId = (value) => typeof value === 'string' && value.trim().length > 0;

// These are normalized, host-authenticated snapshots. No raw credentials or
// request headers enter this module. Read the current snapshot on every call.
function applicable(grant, actor, connector) {
    const kind = connector.kind === 'native' ? 'api' : 'mcp';
    return grant.instanceId === actor.instanceId &&
        grant.orgId === actor.orgId &&
        grant.connectorId === connector.id &&
        grant.moduleName === connector.moduleName &&
        grant.kind === kind;
}

function active(grant, now) {
    if (grant.status !== 'active' || !hasId(grant.entityId) || !hasId(grant.version)) return false;
    if (grant.expiresAtMs === undefined) return true;
    return Number.isSafeInteger(grant.expiresAtMs) && grant.expiresAtMs > now;
}

function choose(rows, now) {
    // Ambiguous connections require a binding decision by the host.
    if (rows.length !== 1 || !active(rows[0], now)) return null;
    return rows[0].owner;
}

function ownerFor(snapshot, connector) {
    const { actor, grants, nowMs, audience } = snapshot;
    const matches = grants.filter((g) => applicable(g, actor, connector));
    const own = matches.filter((g) => g.owner === 'user' && g.userId === actor.userId);
    // An explicit binding must not silently change accounts on expiry.
    if (own.length) return choose(own, nowMs);
    if (audience !== 'organization' || connector.allowOrganization !== true) return null;
    // Stored connectors always require the acting user's own upstream grant.
    if (!['native', 'curated'].includes(connector.kind)) return null;
    const shared = matches.filter((g) => g.owner === 'organization' && g.userId == null);
    return choose(shared, nowMs);
}

function inAudience(c, actor, audience) {
    if (c.kind === 'native' || c.kind === 'curated') return true;
    if (c.orgId !== actor.orgId) return false;
    if (c.kind === 'organization') return audience === 'organization';
    return c.kind === 'personal' && c.userId === actor.userId;
}

function collectReplacements(tools, superseded) {
    for (const tool of tools) {
        if (!tool.allowed || !tool.supersedes) continue;
        const { connectorId, name } = tool.supersedes;
        if (!hasId(connectorId) || !hasId(name)) throw new Error('invalid_supersedes');
        superseded.add(JSON.stringify([connectorId, name]));
    }
}

function validateSnapshot({ actor, nowMs, audience }) {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('invalid_clock');
    if (!['personal', 'organization'].includes(audience)) throw new Error('invalid_audience');
    if (!hasId(actor?.instanceId) || !hasId(actor.orgId) || !hasId(actor.userId)) throw new Error('invalid_actor');
}

function project(snapshot) {
    validateSnapshot(snapshot);
    const { actor, connectors, audience, stored } = snapshot;
    const owners = new Map();
    const superseded = new Set();
    const ids = new Set();
    const projected = [];
    for (const c of connectors) {
        if (c.instanceId !== actor.instanceId) continue;
        // Preserve disabled prefixes for collision checks in the catalog.
        if (c.enabled !== true) {
            projected.push({ ...c, tools: [] });
            continue;
        }
        if (!inAudience(c, actor, audience)) continue;
        if (!hasId(c.id) || !hasId(c.moduleName) || ids.has(c.id)) throw new Error('invalid_connector');
        ids.add(c.id);
        const owner = ownerFor(snapshot, c);
        if (c.kind === 'native') collectReplacements(c.tools, superseded);
        // allowed, delegated and supersedes are pinned host policy. Never copy
        // those fields from an upstream tools/list response.
        const tools = c.tools.filter((t) => t.delegated === true).map((t) => ({
            ...t, granted: owner !== null,
        }));
        projected.push({ ...c, tools });
        if (['native', 'curated'].includes(c.kind)) owners.set(c.name, owner);
    }
    for (const c of projected.filter((row) => row.kind === 'curated')) {
        c.tools = c.tools.filter((t) => !superseded.has(JSON.stringify([c.id, t.name])));
    }
    return { policy: { actor, stored, connectors: projected }, owners };
}

function directoryTools(snapshot) {
    return listTools(project(snapshot).policy);
}

function directoryLookup(snapshot, toolName) {
    const { policy, owners } = project(snapshot);
    const result = resolveTool(policy, toolName);
    if (result.code) return result;
    const meta = result._meta.frigg;
    const ownership = meta.ownerKind ? 'user' : owners.get(meta.connector);
    return { ...result, ownership };
}

module.exports = { directoryTools, directoryLookup };
