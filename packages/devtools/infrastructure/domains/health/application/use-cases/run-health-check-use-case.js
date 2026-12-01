/**
 * RunHealthCheckUseCase - Orchestrate Complete Stack Health Check
 *
 * Application Layer - Use Case
 *
 * Business logic for the "frigg doctor" command. Orchestrates multiple
 * repositories and domain services to produce a comprehensive health report.
 *
 * Responsibilities:
 * - Coordinate stack information retrieval
 * - Detect drift at stack and resource level
 * - Find orphaned resources
 * - Analyze property mismatches
 * - Calculate health score
 * - Build comprehensive health report
 */

const StackHealthReport = require('../../domain/entities/stack-health-report');
const Resource = require('../../domain/entities/resource');
const Issue = require('../../domain/entities/issue');
const ResourceState = require('../../domain/value-objects/resource-state');
const { getPropertyMutability } = require('../../domain/services/property-mutability-config');

class RunHealthCheckUseCase {
    /**
     * Create use case with required dependencies
     *
     * @param {Object} params
     * @param {IStackRepository} params.stackRepository - Stack operations
     * @param {IResourceDetector} params.resourceDetector - Resource discovery
     * @param {MismatchAnalyzer} params.mismatchAnalyzer - Property drift analysis
     * @param {HealthScoreCalculator} params.healthScoreCalculator - Health scoring
     */
    constructor({ stackRepository, resourceDetector, mismatchAnalyzer, healthScoreCalculator }) {
        if (!stackRepository) {
            throw new Error('stackRepository is required');
        }
        if (!resourceDetector) {
            throw new Error('resourceDetector is required');
        }
        if (!mismatchAnalyzer) {
            throw new Error('mismatchAnalyzer is required');
        }
        if (!healthScoreCalculator) {
            throw new Error('healthScoreCalculator is required');
        }

        this.stackRepository = stackRepository;
        this.resourceDetector = resourceDetector;
        this.mismatchAnalyzer = mismatchAnalyzer;
        this.healthScoreCalculator = healthScoreCalculator;
    }

    /**
     * Execute complete health check for a stack
     *
     * @param {Object} params
     * @param {StackIdentifier} params.stackIdentifier - Stack to check
     * @param {Function} params.onProgress - Optional progress callback (step, message)
     * @returns {Promise<StackHealthReport>} Comprehensive health report
     */
    async execute({ stackIdentifier, onProgress }) {
        const progress = (step, message) => {
            if (onProgress) {
                onProgress(step, message);
            }
        };

        progress('📋 Step 1/5:', 'Verifying stack exists...');
        await this.stackRepository.getStack(stackIdentifier);

        progress('🔍 Step 2/5:', 'Detecting stack drift...');
        const driftDetection = await this.stackRepository.detectStackDrift(stackIdentifier);

        progress('📊 Step 3/5:', 'Analyzing stack resources...');
        const stackResources = await this.stackRepository.listResources(stackIdentifier);

        const resources = [];
        const issues = [];

        for (const stackResource of stackResources) {
            let resourceState;

            if (!stackResource.physicalId || stackResource.driftStatus === 'DELETED') {
                resourceState = ResourceState.MISSING;

                issues.push(
                    Issue.missingResource({
                        resourceType: stackResource.resourceType,
                        resourceId: stackResource.logicalId,
                        description: `CloudFormation resource ${stackResource.logicalId} (${stackResource.resourceType}) is defined in the template but does not exist in the cloud.`,
                    })
                );
            } else if (stackResource.driftStatus === 'MODIFIED') {
                resourceState = ResourceState.DRIFTED;

                const resourceDrift = await this.stackRepository.getResourceDrift(
                    stackIdentifier,
                    stackResource.logicalId
                );

                if (
                    resourceDrift.propertyDifferences &&
                    resourceDrift.propertyDifferences.length > 0
                ) {
                    const propertyMutabilityMap = {};
                    for (const propDiff of resourceDrift.propertyDifferences) {
                        const propertyPath = propDiff.PropertyPath.replace(/^\//, '');
                        propertyMutabilityMap[propertyPath] = getPropertyMutability(
                            stackResource.resourceType,
                            propertyPath
                        );
                    }

                    const propertyMismatches = this.mismatchAnalyzer.analyze({
                        expected: resourceDrift.expectedProperties,
                        actual: resourceDrift.actualProperties,
                        propertyMutability: propertyMutabilityMap,
                        ignoreProperties: [],
                    });

                    for (const mismatch of propertyMismatches) {
                        issues.push(
                            Issue.propertyMismatch({
                                resourceType: stackResource.resourceType,
                                resourceId: stackResource.physicalId,
                                mismatch,
                            })
                        );
                    }
                }
            } else {
                resourceState = ResourceState.IN_STACK;
            }

            // For missing resources, use placeholder physicalId since they don't exist in cloud
            const resource = new Resource({
                logicalId: stackResource.logicalId,
                physicalId: stackResource.physicalId || `missing-${stackResource.logicalId}`,
                resourceType: stackResource.resourceType,
                state: resourceState,
            });

            resources.push(resource);
        }

        progress('🔎 Step 4/5:', 'Checking for orphaned resources...');
        const orphanedResources = await this.resourceDetector.findOrphanedResources({
            stackIdentifier,
            stackResources,
        });

        for (const orphan of orphanedResources) {
            // IMPORTANT: Include both properties AND tags for template comparison
            // Tags are stored in properties.tags for logical ID mapping
            const orphanResource = new Resource({
                logicalId: null,
                physicalId: orphan.physicalId,
                resourceType: orphan.resourceType,
                state: ResourceState.ORPHANED,
                properties: {
                    ...(orphan.properties || {}),
                    tags: orphan.tags || {},
                },
            });

            resources.push(orphanResource);

            issues.push(
                Issue.orphanedResource({
                    resourceType: orphan.resourceType,
                    resourceId: orphan.physicalId,
                    description: `Resource ${orphan.physicalId} exists in the cloud but is not managed by CloudFormation stack ${stackIdentifier.stackName}.`,
                })
            );
        }

        progress('🧮 Step 5/5:', 'Calculating health score...');
        const healthScore = this.healthScoreCalculator.calculate({ resources, issues });

        const report = new StackHealthReport({
            stackIdentifier,
            healthScore,
            resources,
            issues,
            timestamp: new Date(),
        });

        return report;
    }
}

module.exports = RunHealthCheckUseCase;
