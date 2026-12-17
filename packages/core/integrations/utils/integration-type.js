/**
 * Integration type matching.
 *
 * An integration row stores its type in `config.type`. Core resolves the row
 * back to its class by that value. Two names can be in `config.type`:
 *
 * - `Definition.name`: the canonical name. Routes, queues, functions and env
 *   vars all derive from it.
 * - The advertised option type: `GET /api/integrations` lists each class with
 *   `type` = the name of its first module (see `IntegrationBase.getOptionDetails`
 *   and `Options#get`). A client that echoes that value back in
 *   `POST /api/integrations` stores it in `config.type`.
 *
 * When the two differ (e.g. `Definition.name: 'metaleadads'` with a first
 * module named `meta-leads`), core used to advertise one value and accept only
 * the other. These helpers accept both, and always prefer an exact
 * `Definition.name` match, so a class whose name equals another class's module
 * name cannot be shadowed.
 */

/**
 * The type `GET /api/integrations` advertises for a class. It reads
 * `getOptionDetails().type`, so a class that overrides `getOptionDetails` is
 * matched on what it really advertises. When that gives no type (or throws),
 * it falls back to the first module's name, the value `Options#get` uses.
 *
 * @param {Function} IntegrationClass
 * @returns {string|null}
 */
function getAdvertisedIntegrationType(IntegrationClass) {
    if (typeof IntegrationClass?.getOptionDetails === 'function') {
        try {
            const type = IntegrationClass.getOptionDetails()?.type;
            if (typeof type === 'string' && type.length > 0) return type;
        } catch {
            // e.g. Options throws when display is missing: use the fallback
        }
    }
    return getFirstModuleName(IntegrationClass);
}

function getFirstModuleName(IntegrationClass) {
    const modules = IntegrationClass?.Definition?.modules;
    if (!modules || typeof modules !== 'object') return null;
    const firstModule = Object.values(modules)[0];
    const getName = firstModule?.definition?.getName;
    if (typeof getName !== 'function') return null;
    try {
        const name = getName.call(firstModule.definition);
        return typeof name === 'string' && name.length > 0 ? name : null;
    } catch {
        return null;
    }
}

/**
 * Every `config.type` value that resolves to this class: `Definition.name`
 * first, then the advertised type when it differs.
 *
 * Pass the app's integration classes to leave out an advertised type that is
 * another class's `Definition.name` (that value resolves to the other class).
 * Without them, the advertised type is listed as is.
 *
 * @param {Function} IntegrationClass
 * @param {Function[]} [integrationClasses]
 * @returns {string[]}
 */
function getAcceptedIntegrationTypes(IntegrationClass, integrationClasses) {
    const types = [];
    const name = IntegrationClass?.Definition?.name;
    if (typeof name === 'string' && name.length > 0) types.push(name);
    const advertised = getAdvertisedIntegrationType(IntegrationClass);
    if (advertised && !types.includes(advertised)) {
        const ownedByAnotherClass =
            Array.isArray(integrationClasses) &&
            findIntegrationClassForType(integrationClasses, advertised) !==
                IntegrationClass;
        if (!ownedByAnotherClass) types.push(advertised);
    }
    return types;
}

/**
 * @param {Function} IntegrationClass
 * @param {string} type - a `config.type` value
 * @returns {boolean}
 */
function integrationClassMatchesType(IntegrationClass, type) {
    if (typeof type !== 'string' || type.length === 0) return false;
    return getAcceptedIntegrationTypes(IntegrationClass).includes(type);
}

/**
 * Resolve a `config.type` value to its integration class. An exact
 * `Definition.name` match wins. Else the type resolves to the one class that
 * advertises it. A type that two or more classes advertise (e.g. both list
 * the same first module) is ambiguous and resolves to no class, so the caller
 * fails loudly instead of picking a class by registration order.
 *
 * In a list of one class (a queue worker, a class-bound command) the exact-name
 * rule cannot see the app's other classes, so an advertised match there trusts
 * that binding.
 *
 * @param {Function[]} integrationClasses
 * @param {string} type
 * @returns {Function|undefined}
 */
function findIntegrationClassForType(integrationClasses, type) {
    if (!Array.isArray(integrationClasses)) return undefined;
    if (typeof type !== 'string' || type.length === 0) return undefined;
    const byName = integrationClasses.find(
        (IntegrationClass) => IntegrationClass?.Definition?.name === type
    );
    if (byName) return byName;
    const byAdvertised = integrationClasses.filter(
        (IntegrationClass) =>
            getAdvertisedIntegrationType(IntegrationClass) === type
    );
    return byAdvertised.length === 1 ? byAdvertised[0] : undefined;
}

module.exports = {
    getAdvertisedIntegrationType,
    getAcceptedIntegrationTypes,
    integrationClassMatchesType,
    findIntegrationClassForType,
};
