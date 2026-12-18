/**
 * Infrastructure Builder Orchestrator
 * 
 * Application Layer - Hexagonal Architecture
 * 
 * Orchestrates the execution of all infrastructure builders with:
 * - Dependency resolution
 * - Parallel execution where possible
 * - Error handling and validation
 * - Progress reporting
 */

const { gatherDiscoveredResources } = require('./resource-discovery');
const { getAppEnvironmentVars, buildEnvironment } = require('./environment-builder');

/**
 * Copies functions into target, and throws when a key is already there:
 * a function must never silently replace another one.
 *
 * @param {Object} target - function definitions, changed in place
 * @param {Object} functions - function definitions to add
 * @param {(key: string) => string} message - error text for a duplicate key
 */
function assignNewFunctions(target, functions, message) {
    for (const key of Object.keys(functions)) {
        if (Object.hasOwn(target, key)) {
            throw new Error(message(key));
        }
    }
    Object.assign(target, functions);
}

/**
 * Merges one builder's result into the merged result, in place.
 * Object.assign ignores an undefined source, so absent parts add nothing.
 */
function mergeBuildResult(merged, result) {
    Object.assign(merged.resources, result.resources);
    merged.iamStatements.push(...(result.iamStatements ?? []));
    Object.assign(merged.environment, result.environment);
    assignNewFunctions(
        merged.functions,
        result.functions ?? {},
        (key) =>
            `Function "${key}" is defined by two builders; one would replace the other`
    );
    // Function-scoped environment maps, applied by the composer once base
    // and builder functions all exist. Later builders win per key.
    for (const [fnName, env] of Object.entries(
        result.functionEnvironments ?? {}
    )) {
        merged.functionEnvironments[fnName] = {
            ...merged.functionEnvironments[fnName],
            ...env,
        };
    }
    Object.assign(merged.layers, result.layers);
    merged.plugins.push(...(result.plugins ?? []));
    Object.assign(merged.custom, result.pluginConfig, result.custom);
    // VPC config comes from VpcBuilder.
    if (result.vpcConfig) {
        merged.vpcConfig = result.vpcConfig;
    }
}

class BuilderOrchestrator {
    constructor(builders = []) {
        this.builders = new Map();
        builders.forEach(builder => this.registerBuilder(builder));
    }

    /**
     * Register a builder
     */
    registerBuilder(builder) {
        this.builders.set(builder.getName(), builder);
    }

    /**
     * Validate all applicable builders
     */
    async validateAll(appDefinition) {
        console.log('\n🔍 Validating infrastructure configuration...');

        const validationResults = [];
        let hasErrors = false;

        for (const [name, builder] of this.builders) {
            if (builder.shouldExecute(appDefinition)) {
                const result = builder.validate(appDefinition);
                validationResults.push({ builder: name, result });

                if (result.hasErrors()) {
                    hasErrors = true;
                    console.log(`❌ ${name} validation failed:`);
                    result.errors.forEach(error => console.log(`   - ${error}`));
                }

                if (result.hasWarnings()) {
                    console.log(`⚠️  ${name} warnings:`);
                    result.warnings.forEach(warning => console.log(`   - ${warning}`));
                }
            }
        }

        if (hasErrors) {
            throw new Error('Infrastructure validation failed. See errors above.');
        }

        console.log('✅ All infrastructure validation passed\n');
        return validationResults;
    }

    /**
     * Resolve builder execution order based on dependencies
     */
    resolveBuildOrder(appDefinition) {
        const executionOrder = [];
        const visited = new Set();
        const visiting = new Set();

        const visit = (builderName) => {
            if (visited.has(builderName)) return;
            if (visiting.has(builderName)) {
                throw new Error(`Circular dependency detected: ${builderName}`);
            }

            const builder = this.builders.get(builderName);
            if (!builder || !builder.shouldExecute(appDefinition)) {
                return;
            }

            visiting.add(builderName);

            // Visit dependencies first
            const dependencies = builder.getDependencies() || [];
            dependencies.forEach(dep => visit(dep));

            visiting.delete(builderName);
            visited.add(builderName);
            executionOrder.push(builderName);
        };

        // Visit all builders
        for (const [builderName] of this.builders) {
            visit(builderName);
        }

        return executionOrder;
    }

    /**
     * Build all infrastructure
     */
    async buildAll(appDefinition) {
        console.log('\n🏗️  Building infrastructure...');

        // Step 1: Validate configuration
        await this.validateAll(appDefinition);

        // Step 2: Discover AWS resources
        const discoveredResources = await gatherDiscoveredResources(appDefinition);

        // Step 3: Resolve build order
        const buildOrder = this.resolveBuildOrder(appDefinition);
        console.log(`📋 Build order: ${buildOrder.join(' → ')}\n`);

        // Step 4: Execute builders in order
        const buildResults = {};

        for (const builderName of buildOrder) {
            const builder = this.builders.get(builderName);
            try {
                const result = await builder.build(appDefinition, discoveredResources);
                buildResults[builderName] = result;
            } catch (error) {
                console.error(`❌ ${builderName} build failed:`, error.message);
                throw error;
            }
        }

        // Step 5: Merge results
        return this.mergeResults(buildResults, appDefinition, discoveredResources);
    }

    /**
     * Merge builder results into cohesive definition
     */
    mergeResults(buildResults, appDefinition, discoveredResources) {
        console.log('\n🔗 Merging infrastructure results...');

        const merged = {
            resources: {},
            iamStatements: [],
            environment: {},
            functions: {},
            functionEnvironments: {},
            layers: {},
            plugins: [],
            custom: {},
            vpcConfig: null,
        };

        // Merge results from each builder
        for (const [builderName, result] of Object.entries(buildResults)) {
            mergeBuildResult(merged, result);
            console.log(`  ✓ Merged ${builderName} results`);
        }

        console.log('✅ Infrastructure build completed successfully\n');

        return {
            merged,
            discoveredResources,
            appEnvironmentVars: getAppEnvironmentVars(appDefinition),
        };
    }
}

module.exports = { BuilderOrchestrator, assignNewFunctions };

