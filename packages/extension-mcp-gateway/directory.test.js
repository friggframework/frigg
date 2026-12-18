const test = require('node:test');
const assert = require('node:assert/strict');
const { toolDigest } = require('./policy');
const { directoryTools, directoryLookup } = require('./directory');

const native = 'calendar__list';
const remote = 'upstream__list';

function fixture() {
    const actor = { instanceId: 'i', orgId: 'o', userId: 'u' };
    const tool = { name: 'list', description: 'List', inputSchema: { type: 'object' },
        allowed: true, access: 'read', delegated: true };
    const base = { instanceId: 'i', enabled: true, allowOrganization: true };
    const connectors = [
        { ...base, id: 'a', name: 'calendar', moduleName: 'google', kind: 'native', tools: [tool] },
        { ...base, id: 'b', name: 'upstream', moduleName: 'mcp-google', kind: 'curated',
            tools: [{ ...tool, sha256: toolDigest(tool) }] },
    ];
    const grants = connectors.map((c) => ({
        ...actor, connectorId: c.id, moduleName: c.moduleName, kind: c.id === 'a' ? 'api' : 'mcp',
        entityId: 'secret-' + c.id, version: 'v1', status: 'active', owner: 'user',
    }));
    return { actor, connectors, grants, nowMs: 100, audience: 'personal' };
}
function names(s) {
    return directoryTools(s).map((row) => row.name);
}
function shared(g) {
    return { ...g, owner: 'organization', userId: null };
}
test('native and curated remote grants are independent', () => {
    const s = fixture();
    assert.deepEqual(names(s), [native, remote]);
    s.grants[1].kind = 'api';
    assert.deepEqual(names(s), [native]);
    assert.equal(directoryLookup(s, remote).code, 'connection_required');
    s.grants[1].kind = 'mcp';
    s.grants[0].status = 'revoked';
    assert.deepEqual(names(s), [remote]);
    assert.equal(directoryLookup(s, remote)._meta.frigg.untrusted, true);
});
test('only an explicitly enabled organization audience can fall back', () => {
    const s = fixture();
    s.grants.push(shared(s.grants[0]));
    s.audience = 'organization';
    assert.equal(directoryLookup(s, native).ownership, 'user');
    s.grants.shift();
    assert.equal(directoryLookup(s, native).ownership, 'organization');
    s.connectors[0].allowOrganization = false;
    assert.equal(directoryLookup(s, native).code, 'connection_required');
    s.connectors[0].allowOrganization = true;
    s.audience = 'personal';
    assert.equal(directoryLookup(s, native).code, 'connection_required');
});
test('scope, provider and time are rechecked on direct calls', () => {
    for (const change of [{ orgId: 'foreign' }, { instanceId: 'foreign' }, { userId: 'foreign' },
        { moduleName: 'other' }, { connectorId: 'other' }, { version: '' }, { expiresAtMs: 100 },
        { expiresAtMs: 'invalid' }, { expiresAtMs: NaN }]) {
        const s = fixture();
        Object.assign(s.grants[0], change);
        assert.equal(directoryLookup(s, native).code, 'connection_required');
        assert.deepEqual(names(s), [remote]);
    }
});
test('delegation denial hides the tool without advertising consent', () => {
    const s = fixture();
    s.connectors[0].tools[0].delegated = false;
    assert.deepEqual(names(s), [remote]);
    assert.equal(directoryLookup(s, native).code, 'tool_unavailable');
});
test('stored organization connector requires individual MCP consent', () => {
    const s = fixture();
    Object.assign(s.connectors[1], { kind: 'organization', orgId: 'o', status: 'PUBLISHED', version: '1' });
    s.stored = { organization: true };
    assert.deepEqual(names(s), [native]);
    s.audience = 'organization';
    assert.deepEqual(names(s), [native, remote]);
    s.grants[1] = shared(s.grants[1]);
    assert.equal(directoryLookup(s, remote).code, 'connection_required');
});
test('native replacement never falls back to superseded remote action', () => {
    const s = fixture();
    s.connectors[0].tools[0].supersedes = { connectorId: 'b', name: 'list' };
    assert.deepEqual(names(s), [native]);
    s.grants.shift();
    assert.deepEqual(names(s), []);
    assert.equal(directoryLookup(s, remote).code, 'tool_unavailable');
});
test('ambiguous bindings fail closed and results contain no entity identifiers', () => {
    const s = fixture();
    assert.doesNotMatch(JSON.stringify([directoryTools(s), directoryLookup(s, native)]), /secret-/);
    s.grants.push({ ...s.grants[0], entityId: 'second' });
    assert.equal(directoryLookup(s, native).code, 'connection_required');
});
test('expiry of a selected personal binding cannot silently change accounts', () => {
    const s = fixture();
    s.audience = 'organization';
    s.grants.push(shared(s.grants[0]));
    s.grants[0].expiresAtMs = 101;
    assert.equal(directoryLookup(s, native).ownership, 'user');
    s.nowMs = 101;
    assert.equal(directoryLookup(s, native).code, 'connection_required');
});
test('a disabled native name remains reserved and caller-supplied grant flags have no effect', () => {
    const s = fixture();
    s.connectors[0].enabled = false;
    Object.assign(s.connectors[1], { kind: 'personal', orgId: 'o', userId: 'u',
        status: 'PUBLISHED', version: '1', name: 'calendar' });
    s.stored = { personal: true };
    assert.deepEqual(names(s), []);
    s.connectors[1].name = 'upstream';
    s.connectors[1].tools[0].granted = true;
    s.grants = [];
    assert.deepEqual(names(s), []);
});
