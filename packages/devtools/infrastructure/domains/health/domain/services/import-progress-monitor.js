/**
 * ImportProgressMonitor - Monitor CloudFormation Import Operation Progress
 *
 * Domain Layer - Service
 *
 * Monitors CloudFormation import operations by polling stack events and tracking
 * resource import progress. Provides real-time progress callbacks and detects
 * failures, rollbacks, and timeouts.
 *
 * Responsibilities:
 * - Poll CloudFormation stack events during import
 * - Track progress per resource (IN_PROGRESS, COMPLETE, FAILED)
 * - Detect stack rollback states
 * - Timeout after 5 minutes
 * - Provide progress callbacks for UI updates
 */

class ImportProgressMonitor {
  /**
   * Create progress monitor with CloudFormation repository dependency
   *
   * @param {Object} params
   * @param {Object} params.cloudFormationRepository - CloudFormation operations
   */
  constructor({ cloudFormationRepository }) {
    if (!cloudFormationRepository) {
      throw new Error('cloudFormationRepository is required');
    }
    this.cfRepo = cloudFormationRepository;
  }

  /**
   * Monitor import operation progress
   *
   * Polls CloudFormation stack events every 2 seconds to track resource import progress.
   * Calls onProgress callback with status updates for each resource.
   * Detects failures, rollbacks, and timeouts.
   *
   * @param {Object} params
   * @param {Object} params.stackIdentifier - Stack identifier { stackName, region }
   * @param {Array<string>} params.resourceLogicalIds - Logical IDs to track
   * @param {Function} params.onProgress - Progress callback function
   * @returns {Promise<Object>} Import result
   */
  async monitorImport({ stackIdentifier, resourceLogicalIds, onProgress }) {
    const importedResources = new Set();
    const failedResources = [];
    const processedEvents = new Set();
    let elapsedTime = 0; // Track elapsed time manually for fake timers compatibility
    const TIMEOUT_MS = 300000; // 5 minutes
    const POLL_INTERVAL_MS = 2000; // 2 seconds

    while (
      importedResources.size + failedResources.length <
      resourceLogicalIds.length
    ) {
      await this._delay(POLL_INTERVAL_MS);
      elapsedTime += POLL_INTERVAL_MS;

      if (elapsedTime > TIMEOUT_MS) {
        throw new Error('Import operation timed out');
      }

      const events = await this.cfRepo.getStackEvents({
        stackIdentifier,
      });

      const sortedEvents = [...events].sort(
        (a, b) => new Date(a.Timestamp) - new Date(b.Timestamp)
      );

      let processedNewEvents = false;

      for (const event of sortedEvents) {
        const logicalId = event.LogicalResourceId;

        if (!resourceLogicalIds.includes(logicalId)) {
          continue;
        }

        const eventKey = `${event.Timestamp.toISOString()}_${logicalId}_${event.ResourceStatus}`;

        if (processedEvents.has(eventKey)) {
          continue;
        }

        processedEvents.add(eventKey);
        processedNewEvents = true;

        if (event.ResourceStatus === 'IMPORT_IN_PROGRESS') {
          if (onProgress) {
            onProgress({
              logicalId,
              status: 'IN_PROGRESS',
            });
          }
        } else if (event.ResourceStatus === 'IMPORT_COMPLETE' || event.ResourceStatus === 'UPDATE_COMPLETE') {
          importedResources.add(logicalId);

          if (onProgress) {
            onProgress({
              logicalId,
              status: 'COMPLETE',
              progress: importedResources.size,
              total: resourceLogicalIds.length,
            });
          }
        } else if (event.ResourceStatus === 'IMPORT_FAILED') {
          const reason = event.ResourceStatusReason || 'Unknown error';
          failedResources.push({
            logicalId,
            reason,
          });

          if (onProgress) {
            onProgress({
              logicalId,
              status: 'FAILED',
              reason,
            });
          }
        }
      }

      const allResourcesProcessed =
        importedResources.size + failedResources.length >=
        resourceLogicalIds.length;

      if (allResourcesProcessed) {
        break;
      }

      // Check stack status AFTER processing events - if rollback in progress, throw
      const stackStatus = await this.cfRepo.getStackStatus(stackIdentifier);
      if (stackStatus.includes('ROLLBACK') && stackStatus !== 'IMPORT_ROLLBACK_COMPLETE') {
        throw new Error('Import operation failed and rolled back');
      }
    }

    const finalStackStatus = await this.cfRepo.getStackStatus(stackIdentifier);

    if (finalStackStatus.includes('ROLLBACK')) {
      // If we have any imported resources, return result (partial success)
      // Otherwise, throw error (complete failure)
      if (importedResources.size === 0 && failedResources.length > 0) {
        throw new Error('Import operation failed and rolled back');
      }
    }

    const success = failedResources.length === 0;
    return {
      success,
      importedCount: importedResources.size,
      failedCount: failedResources.length,
      failedResources,
    };
  }

  /**
   * Delay helper for polling intervals
   *
   * @param {number} ms - Milliseconds to delay
   * @returns {Promise<void>}
   * @private
   */
  async _delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

module.exports = { ImportProgressMonitor };
