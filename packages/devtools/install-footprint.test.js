const manifest = require('./package.json');

describe('devtools consumer dependencies', () => {
    it('keeps lint tooling and mock-only helpers out of build installs', () => {
        const runtime = Object.keys(manifest.dependencies);
        expect(runtime.filter(name => name.includes('eslint'))).toEqual([]);
        for (const name of ['@friggframework/test', 'nock']) {
            expect(runtime).not.toContain(name);
            expect(manifest.peerDependencies[name]).toBeDefined();
            expect(manifest.peerDependenciesMeta[name].optional).toBe(true);
        }
    });

    it('loads public exports without either mock peer', () => {
        for (const name of ['@friggframework/test', 'nock']) {
            jest.doMock(name, () => {
                throw new Error('Unexpected dependency on ' + name);
            }, { virtual: true });
        }
        const tools = require('./index');
        for (const name of [
            'createFriggInfrastructure',
            'createMockIntegration',
            'createMockApiObject',
            'testDefinitionRequiredAuthMethods',
        ]) {
            expect(typeof tools[name]).toBe('function');
        }
    });
});
