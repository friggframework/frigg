const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

// Import doctor command for post-deployment health check
const { doctorCommand } = require('../doctor-command');
const { preflightValidation } = require('../validate-command');

// Configuration constants
const PATHS = {
    APP_DEFINITION: 'index.js',
    INFRASTRUCTURE: 'infrastructure.js'
};

const COMMANDS = {
    SERVERLESS: 'osls'  // OSS-Serverless (drop-in replacement for serverless v3)
};

/**
 * Constructs filtered environment variables for serverless deployment
 * @param {string[]} appDefinedVariables - Array of environment variable names from app definition
 * @returns {Object} Filtered environment variables object
 */
function buildFilteredEnvironment(appDefinedVariables) {
    return {
        // Essential system variables needed to run serverless
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        USER: process.env.USER,

        // AWS credentials and configuration (all AWS_ prefixed variables)
        ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) =>
                key.startsWith('AWS_')
            )
        ),

        // App-defined environment variables
        ...Object.fromEntries(
            appDefinedVariables
                .map((key) => [key, process.env[key]])
                .filter(([_, value]) => value !== undefined)
        ),
    };
}

/**
 * Loads and parses the app definition from index.js
 * @returns {Object|null} App definition object or null if not found
 */
function loadAppDefinition() {
    const appDefPath = path.join(process.cwd(), PATHS.APP_DEFINITION);

    if (!fs.existsSync(appDefPath)) {
        return null;
    }

    try {
        const { Definition } = require(appDefPath);
        return Definition;
    } catch (error) {
        console.warn('Could not load appDefinition environment config:', error.message);
        return null;
    }
}

/**
 * Extracts environment variable names from app definition
 * @param {Object} appDefinition - App definition object
 * @returns {string[]} Array of environment variable names
 */
function extractEnvironmentVariables(appDefinition) {
    if (!appDefinition?.environment) {
        return [];
    }

    console.log('🔧 Loading environment configuration from appDefinition...');

    const appDefinedVariables = Object.keys(appDefinition.environment).filter(
        (key) => appDefinition.environment[key] === true
    );

    console.log(`   Found ${appDefinedVariables.length} environment variables: ${appDefinedVariables.join(', ')}`);
    return appDefinedVariables;
}

/**
 * Handles environment validation warnings
 * @param {Object} validation - Validation result object
 * @param {Object} options - Deploy command options
 */
function handleValidationWarnings(validation, options) {
    if (validation.missing.length === 0 || options.skipEnvValidation) {
        return;
    }

    console.warn(`⚠️  Warning: Missing ${validation.missing.length} environment variables: ${validation.missing.join(', ')}`);
    console.warn('   These variables are optional and deployment will continue');
    console.warn('   Run with --skip-env-validation to bypass this check');
}

/**
 * Validates environment variables and builds filtered environment
 * @param {Object} appDefinition - App definition object
 * @param {Object} options - Deploy command options
 * @returns {Object} Filtered environment variables
 */
function validateAndBuildEnvironment(appDefinition, options) {
    if (!appDefinition) {
        return buildFilteredEnvironment([]);
    }

    const appDefinedVariables = extractEnvironmentVariables(appDefinition);

    // Try to use the env-validator if available
    try {
        const { validateEnvironmentVariables } = require('../../infrastructure/env-validator');
        const validation = validateEnvironmentVariables(appDefinition);

        handleValidationWarnings(validation, options);
        return buildFilteredEnvironment(appDefinedVariables);

    } catch (validatorError) {
        // Validator not available, do basic validation
        const missingVariables = appDefinedVariables.filter((variable) => !process.env[variable]);

        if (missingVariables.length > 0) {
            console.warn(`⚠️  Warning: Missing ${missingVariables.length} environment variables: ${missingVariables.join(', ')}`);
            console.warn('   These variables are optional and deployment will continue');
            console.warn('   Set them in your CI/CD environment or .env file if needed');
        }

        return buildFilteredEnvironment(appDefinedVariables);
    }
}

/**
 * Executes the serverless deployment command
 * @param {Object} environment - Environment variables to pass to serverless
 * @param {Object} options - Deploy command options
 * @returns {Promise<number>} Exit code
 */
function executeServerlessDeployment(environment, options) {
    return new Promise((resolve, reject) => {
        console.log('🚀 Deploying serverless application...');

        const serverlessArgs = [
            'deploy',
            '--config',
            PATHS.INFRASTRUCTURE,
            '--stage',
            options.stage,
        ];

        // Add --force flag if force option is true
        if (options.force === true) {
            serverlessArgs.push('--force');
        }

        const childProcess = spawn(COMMANDS.SERVERLESS, serverlessArgs, {
            cwd: path.resolve(process.cwd()),
            stdio: 'inherit',
            env: {
                ...environment,
                SLS_STAGE: options.stage, // Set stage for resource discovery
            },
        });

        childProcess.on('error', (error) => {
            console.error(`Error executing command: ${error.message}`);
            reject(error);
        });

        childProcess.on('close', (code) => {
            if (code !== 0) {
                console.log(`Child process exited with code ${code}`);
                resolve(code);
            } else {
                resolve(0);
            }
        });
    });
}

/**
 * Get stack name from app definition
 * @param {Object} appDefinition - App definition
 * @param {Object} options - Deploy options
 * @returns {string|null} Stack name
 */
function getStackName(appDefinition, options) {
    // Try to get from app definition
    if (appDefinition?.name) {
        const stage = options.stage || 'dev';
        return `${appDefinition.name}-${stage}`;
    }

    // Try to get from infrastructure.js
    const infraPath = path.join(process.cwd(), PATHS.INFRASTRUCTURE);
    if (fs.existsSync(infraPath)) {
        try {
            const infraModule = require(infraPath);
            if (infraModule.service) {
                const stage = options.stage || 'dev';
                return `${infraModule.service}-${stage}`;
            }
        } catch (error) {
            // Ignore errors reading infrastructure file
        }
    }

    return null;
}

/**
 * Run post-deployment health check
 * @param {string} stackName - CloudFormation stack name
 * @param {Object} options - Deploy options
 */
async function runPostDeploymentHealthCheck(stackName, options) {
    console.log('\n' + '═'.repeat(80));
    console.log('Running post-deployment health check...');
    console.log('═'.repeat(80));

    try {
        // Run doctor command (will exit process on its own)
        // Note: We need to catch the exit to prevent deploy from exiting
        const originalExit = process.exit;
        let doctorExitCode = 0;

        // Temporarily override process.exit to capture exit code
        process.exit = (code) => {
            doctorExitCode = code || 0;
        };

        try {
            await doctorCommand(stackName, {
                region: options.region,
                format: 'console',
                verbose: options.verbose,
            });
        } catch (error) {
            console.log(`\n⚠️  Health check encountered an error: ${error.message}`);
            if (options.verbose) {
                console.error(error.stack);
            }
        } finally {
            // Restore original process.exit
            process.exit = originalExit;
        }

        // Inform user about health check results
        if (doctorExitCode === 0) {
            console.log('\n✓ Post-deployment health check: PASSED');
        } else if (doctorExitCode === 2) {
            console.log('\n⚠️  Post-deployment health check: DEGRADED');
            console.log('   Run "frigg repair" to fix detected issues');
        } else {
            console.log('\n✗ Post-deployment health check: FAILED');
            console.log('   Run "frigg doctor" for detailed report');
            console.log('   Run "frigg repair" to fix detected issues');
        }
    } catch (error) {
        console.log(`\n⚠️  Post-deployment health check failed: ${error.message}`);
        if (options.verbose) {
            console.error(error.stack);
        }
    }
}

/**
 * Push SSM-offloaded parameters before deploying so they exist before new
 * code cold-starts (ADR-027). A push failure aborts the deploy: shipping
 * code whose parameters are missing would fail every cold start anyway.
 */
async function pushOffloadedParametersOrAbort(appDefinition, options) {
    const {
        getOffloadedKeys,
    } = require('../../infrastructure/domains/parameters/offload-utils');
    if (!appDefinition || getOffloadedKeys(appDefinition).length === 0) {
        return;
    }

    require('dotenv').config();
    const { pushOffloadedParameters } = require('../ssm-command');

    console.log('🔒 Pushing SSM-offloaded parameters before deploy...');
    try {
        const { pushed } = await pushOffloadedParameters(
            appDefinition,
            options.stage,
            options
        );
        console.log(`   ✓ ${pushed.length} parameter(s) up to date`);
    } catch (error) {
        console.error(`\n✗ SSM parameter push failed: ${error.message}`);
        const pushedBeforeFailure = error.pushed || [];
        if (pushedBeforeFailure.length === 0) {
            console.error('   Deployment aborted — no parameters were changed.');
        } else {
            const names = pushedBeforeFailure.map((p) => p.name).join(', ');
            console.error(
                `   Deployment aborted, but ${pushedBeforeFailure.length} parameter(s) were already pushed and are now live in Parameter Store: ${names}`
            );
            console.error(
                '   Those values will take effect on old Lambda code at its next SSM cache TTL refresh. Redeploy soon so the running code matches.'
            );
        }
        process.exit(1);
    }
}

async function deployCommand(options) {
    // Validate the app definition first (ADR-051); errors stop the deploy.
    if (!preflightValidation({ command: 'deploy', options, failOnErrors: true })) {
        return;
    }

    const appDefinition = loadAppDefinition();

    // A non-AWS provider (appDefinition.provider) deploys through its plugin
    // (friggframework/frigg#545).
    const providerName = appDefinition?.provider;
    if (providerName && providerName !== 'aws') {
        return deployWithProvider(appDefinition, providerName, options);
    }

    console.log('Deploying the serverless application...');
    const environment = validateAndBuildEnvironment(appDefinition, options);

    await pushOffloadedParametersOrAbort(appDefinition, options);

    // Execute deployment
    const exitCode = await executeServerlessDeployment(environment, options);

    // Check if deployment was successful
    if (exitCode !== 0) {
        console.error(`\n✗ Deployment failed with exit code ${exitCode}`);
        process.exit(exitCode);
    }

    console.log('\n✓ Deployment completed successfully!');

    const skipHealthCheck = options.skipDoctor || appDefinition?.deployment?.skipPostDeploymentHealthCheck;

    // Run post-deployment health check (unless disabled)
    if (!skipHealthCheck) {
        const stackName = getStackName(appDefinition, options);

        if (stackName) {
            await runPostDeploymentHealthCheck(stackName, options);
        } else {
            console.log('\n⚠️  Could not determine stack name - skipping health check');
            console.log('   Run "frigg doctor <stack-name>" manually to check stack health');
        }
    } else {
        const reason = options.skipDoctor ? '--skip-doctor flag' : 'deployment.skipPostDeploymentHealthCheck: true';
        console.log(`\n⏭️  Skipping post-deployment health check (${reason})`);
    }
}

/**
 * Deploy with a provider plugin: validate(), then deploy() (which runs its
 * own preflightCheck()).
 */
async function deployWithProvider(appDefinition, providerName, options = {}) {
    let provider;
    try {
        const { resolveProvider } = require('@friggframework/core/providers/resolve-provider');
        provider = resolveProvider(appDefinition);
    } catch (error) {
        console.error(`Failed to load provider '${providerName}': ${error.message}`);
        process.exit(1);
    }

    console.log(`Deploying with ${providerName} provider...`);

    if (typeof provider.validate === 'function') {
        const validation = provider.validate(appDefinition);
        if (validation.errors?.length > 0) {
            console.error(`\nValidation errors for ${providerName}:`);
            for (const error of validation.errors) console.error(`  - ${error}`);
            process.exit(1);
        }
        for (const warning of validation.warnings || []) console.warn(`  Warning: ${warning}`);
    }

    try {
        const result = await provider.deploy(appDefinition, {
            stage: options.stage,
            prod: options.stage === 'production' || options.stage === 'prod',
            dryRun: options.dryRun || false,
        });
        console.log('\nDeployment completed successfully.');
        if (result?.url) console.log(`  URL: ${result.url}`);
    } catch (error) {
        console.error(`\nDeployment failed: ${error.message}`);
        for (const item of error.missing || []) console.error(`    - ${item}`);
        process.exit(1);
    }
}

module.exports = { deployCommand };
