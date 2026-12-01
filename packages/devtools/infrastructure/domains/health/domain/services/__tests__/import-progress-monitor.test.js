/**
 * ImportProgressMonitor Tests
 *
 * TDD tests for monitoring CloudFormation import operation progress
 * Domain Layer - Service Tests
 *
 * Tests the import progress monitoring functionality that:
 * - Polls CloudFormation stack events during import
 * - Tracks progress per resource
 * - Detects failures and errors
 * - Handles timeout scenarios
 */

const { ImportProgressMonitor } = require('../import-progress-monitor');

describe('ImportProgressMonitor', () => {
  let monitor;
  let mockCloudFormationRepository;

  beforeEach(() => {
    jest.useFakeTimers();

    mockCloudFormationRepository = {
      getStackEvents: jest.fn(),
      getStackStatus: jest.fn(),
    };

    monitor = new ImportProgressMonitor({
      cloudFormationRepository: mockCloudFormationRepository,
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('monitorImport', () => {
    it('should monitor successful import and track progress for all resources', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC', 'FriggPrivateSubnet1', 'FriggLambdaSecurityGroup'];

      const progressUpdates = [];
      const onProgress = jest.fn((progress) => {
        progressUpdates.push(progress);
      });

      let eventCallCount = 0;
      mockCloudFormationRepository.getStackEvents.mockImplementation(() => {
        eventCallCount++;

        if (eventCallCount === 1) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_IN_PROGRESS',
              Timestamp: new Date('2025-10-27T10:00:01Z'),
            },
          ]);
        }

        if (eventCallCount === 2) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:05Z'),
            },
            {
              LogicalResourceId: 'FriggPrivateSubnet1',
              ResourceStatus: 'IMPORT_IN_PROGRESS',
              Timestamp: new Date('2025-10-27T10:00:06Z'),
            },
          ]);
        }

        if (eventCallCount === 3) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggPrivateSubnet1',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:10Z'),
            },
            {
              LogicalResourceId: 'FriggLambdaSecurityGroup',
              ResourceStatus: 'IMPORT_IN_PROGRESS',
              Timestamp: new Date('2025-10-27T10:00:11Z'),
            },
          ]);
        }

        if (eventCallCount === 4) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggLambdaSecurityGroup',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:15Z'),
            },
          ]);
        }

        return Promise.resolve([]);
      });

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      for (let i = 0; i < 4; i++) {
        await jest.advanceTimersByTimeAsync(2000);
      }

      const result = await resultPromise;

      expect(result.success).toBe(true);
      expect(result.importedCount).toBe(3);
      expect(result.failedCount).toBe(0);
      expect(result.failedResources).toEqual([]);

      expect(onProgress).toHaveBeenCalled();
      expect(progressUpdates.length).toBeGreaterThan(0);

      const completedResources = progressUpdates.filter((p) => p.status === 'COMPLETE');
      expect(completedResources).toHaveLength(3);
      expect(completedResources.map((p) => p.logicalId)).toEqual(
        expect.arrayContaining(['FriggVPC', 'FriggPrivateSubnet1', 'FriggLambdaSecurityGroup'])
      );
    });

    it('should track progress with correct progress counts', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['Resource1', 'Resource2'];

      const progressUpdates = [];
      const onProgress = jest.fn((progress) => {
        progressUpdates.push(progress);
      });

      let eventCallCount = 0;
      mockCloudFormationRepository.getStackEvents.mockImplementation(() => {
        eventCallCount++;

        if (eventCallCount === 1) {
          return Promise.resolve([
            {
              LogicalResourceId: 'Resource1',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:01Z'),
            },
          ]);
        }

        if (eventCallCount === 2) {
          return Promise.resolve([
            {
              LogicalResourceId: 'Resource2',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:03Z'),
            },
          ]);
        }

        return Promise.resolve([]);
      });

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      for (let i = 0; i < 2; i++) {
        await jest.advanceTimersByTimeAsync(2000);
      }

      await resultPromise;

      const resource1Progress = progressUpdates.find(
        (p) => p.logicalId === 'Resource1' && p.status === 'COMPLETE'
      );
      expect(resource1Progress).toEqual({
        logicalId: 'Resource1',
        status: 'COMPLETE',
        progress: 1,
        total: 2,
      });

      const resource2Progress = progressUpdates.find(
        (p) => p.logicalId === 'Resource2' && p.status === 'COMPLETE'
      );
      expect(resource2Progress).toEqual({
        logicalId: 'Resource2',
        status: 'COMPLETE',
        progress: 2,
        total: 2,
      });
    });

    it('should detect IMPORT_FAILED events and collect reasons', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC', 'FriggPrivateSubnet1'];

      const progressUpdates = [];
      const onProgress = jest.fn((progress) => {
        progressUpdates.push(progress);
      });

      let eventCallCount = 0;
      mockCloudFormationRepository.getStackEvents.mockImplementation(() => {
        eventCallCount++;

        if (eventCallCount === 1) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:01Z'),
            },
          ]);
        }

        if (eventCallCount === 2) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggPrivateSubnet1',
              ResourceStatus: 'IMPORT_FAILED',
              ResourceStatusReason: 'Resource does not match template properties',
              Timestamp: new Date('2025-10-27T10:00:03Z'),
            },
          ]);
        }

        return Promise.resolve([]);
      });

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_ROLLBACK_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      for (let i = 0; i < 2; i++) {
        await jest.advanceTimersByTimeAsync(2000);
      }

      const result = await resultPromise;

      expect(result.success).toBe(false);
      expect(result.importedCount).toBe(1);
      expect(result.failedCount).toBe(1);
      expect(result.failedResources).toEqual([
        {
          logicalId: 'FriggPrivateSubnet1',
          reason: 'Resource does not match template properties',
        },
      ]);

      const failureUpdate = progressUpdates.find(
        (p) => p.logicalId === 'FriggPrivateSubnet1' && p.status === 'FAILED'
      );
      expect(failureUpdate).toEqual({
        logicalId: 'FriggPrivateSubnet1',
        status: 'FAILED',
        reason: 'Resource does not match template properties',
      });
    });

    it('should detect stack rollback (IMPORT_ROLLBACK_IN_PROGRESS)', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC'];

      const onProgress = jest.fn();

      mockCloudFormationRepository.getStackEvents.mockResolvedValue([
        {
          LogicalResourceId: 'FriggVPC',
          ResourceStatus: 'IMPORT_IN_PROGRESS',
          Timestamp: new Date('2025-10-27T10:00:01Z'),
        },
      ]);

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_ROLLBACK_IN_PROGRESS');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      jest.advanceTimersByTime(2000);

      await Promise.resolve();
      await Promise.resolve();

      await expect(resultPromise).rejects.toThrow('Import operation failed and rolled back');
    });

    it('should detect stack rollback (IMPORT_ROLLBACK_COMPLETE)', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC'];

      const onProgress = jest.fn();

      mockCloudFormationRepository.getStackEvents.mockResolvedValue([
        {
          LogicalResourceId: 'FriggVPC',
          ResourceStatus: 'IMPORT_FAILED',
          ResourceStatusReason: 'Template mismatch',
          Timestamp: new Date('2025-10-27T10:00:01Z'),
        },
      ]);

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_ROLLBACK_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      jest.advanceTimersByTime(2000);

      await Promise.resolve();
      await Promise.resolve();

      await expect(resultPromise).rejects.toThrow('Import operation failed and rolled back');
    });

    it('should timeout after 5 minutes', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC'];

      const onProgress = jest.fn();

      mockCloudFormationRepository.getStackEvents.mockResolvedValue([
        {
          LogicalResourceId: 'FriggVPC',
          ResourceStatus: 'IMPORT_IN_PROGRESS',
          Timestamp: new Date('2025-10-27T10:00:01Z'),
        },
      ]);

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_IN_PROGRESS');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });
      const assertion = expect(resultPromise).rejects.toThrow('Import operation timed out');

      for (let i = 0; i < 151; i++) {
        await jest.advanceTimersByTimeAsync(2000);
      }

      await assertion;
    });

    it('should filter events by resourceLogicalIds', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC', 'FriggPrivateSubnet1'];

      const progressUpdates = [];
      const onProgress = jest.fn((progress) => {
        progressUpdates.push(progress);
      });

      let eventCallCount = 0;
      mockCloudFormationRepository.getStackEvents.mockImplementation(() => {
        eventCallCount++;

        if (eventCallCount === 1) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:01Z'),
            },
            {
              LogicalResourceId: 'OtherResource',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:02Z'),
            },
            {
              LogicalResourceId: 'FriggPrivateSubnet1',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:03Z'),
            },
          ]);
        }

        return Promise.resolve([]);
      });

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      await jest.advanceTimersByTimeAsync(2000);

      const result = await resultPromise;

      expect(result.importedCount).toBe(2);
      expect(progressUpdates.every((p) => resourceLogicalIds.includes(p.logicalId))).toBe(true);
      expect(progressUpdates.some((p) => p.logicalId === 'OtherResource')).toBe(false);
    });

    it('should sort events by timestamp (oldest first)', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['Resource1', 'Resource2', 'Resource3'];

      const progressUpdates = [];
      const onProgress = jest.fn((progress) => {
        progressUpdates.push(progress);
      });

      mockCloudFormationRepository.getStackEvents.mockResolvedValue([
        {
          LogicalResourceId: 'Resource3',
          ResourceStatus: 'IMPORT_COMPLETE',
          Timestamp: new Date('2025-10-27T10:00:03Z'),
        },
        {
          LogicalResourceId: 'Resource1',
          ResourceStatus: 'IMPORT_COMPLETE',
          Timestamp: new Date('2025-10-27T10:00:01Z'),
        },
        {
          LogicalResourceId: 'Resource2',
          ResourceStatus: 'IMPORT_COMPLETE',
          Timestamp: new Date('2025-10-27T10:00:02Z'),
        },
      ]);

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      await jest.advanceTimersByTimeAsync(2000);

      const result = await resultPromise;

      expect(result.importedCount).toBe(3);

      const completeUpdates = progressUpdates.filter((p) => p.status === 'COMPLETE');
      expect(completeUpdates.map((p) => p.logicalId)).toEqual([
        'Resource1',
        'Resource2',
        'Resource3',
      ]);
    });

    it('should handle IMPORT_IN_PROGRESS status with progress callbacks', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC'];

      const progressUpdates = [];
      const onProgress = jest.fn((progress) => {
        progressUpdates.push(progress);
      });

      let eventCallCount = 0;
      mockCloudFormationRepository.getStackEvents.mockImplementation(() => {
        eventCallCount++;

        if (eventCallCount === 1) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_IN_PROGRESS',
              Timestamp: new Date('2025-10-27T10:00:01Z'),
            },
          ]);
        }

        if (eventCallCount === 2) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:05Z'),
            },
          ]);
        }

        return Promise.resolve([]);
      });

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      for (let i = 0; i < 2; i++) {
        await jest.advanceTimersByTimeAsync(2000);
      }

      await resultPromise;

      expect(progressUpdates.some((p) => p.status === 'IN_PROGRESS')).toBe(true);

      const inProgressUpdate = progressUpdates.find(
        (p) => p.logicalId === 'FriggVPC' && p.status === 'IN_PROGRESS'
      );
      expect(inProgressUpdate).toEqual({
        logicalId: 'FriggVPC',
        status: 'IN_PROGRESS',
      });
    });

    it('should poll stack events every 2 seconds', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC'];

      const onProgress = jest.fn();

      let eventCallCount = 0;
      mockCloudFormationRepository.getStackEvents.mockImplementation(() => {
        eventCallCount++;

        if (eventCallCount === 3) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:06Z'),
            },
          ]);
        }

        return Promise.resolve([
          {
            LogicalResourceId: 'FriggVPC',
            ResourceStatus: 'IMPORT_IN_PROGRESS',
            Timestamp: new Date('2025-10-27T10:00:01Z'),
          },
        ]);
      });

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_IN_PROGRESS');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      for (let i = 0; i < 3; i++) {
        await jest.advanceTimersByTimeAsync(2000);
      }

      await resultPromise;

      expect(mockCloudFormationRepository.getStackEvents).toHaveBeenCalledTimes(3);
    });

    it('should handle empty progress callback gracefully', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC'];

      mockCloudFormationRepository.getStackEvents.mockResolvedValue([
        {
          LogicalResourceId: 'FriggVPC',
          ResourceStatus: 'IMPORT_COMPLETE',
          Timestamp: new Date('2025-10-27T10:00:01Z'),
        },
      ]);

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress: null,
      });

      await jest.advanceTimersByTimeAsync(2000);

      const result = await resultPromise;

      expect(result.success).toBe(true);
      expect(result.importedCount).toBe(1);
    });

    it('should handle multiple failures for different resources', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['Resource1', 'Resource2', 'Resource3'];

      const onProgress = jest.fn();

      mockCloudFormationRepository.getStackEvents.mockResolvedValue([
        {
          LogicalResourceId: 'Resource1',
          ResourceStatus: 'IMPORT_FAILED',
          ResourceStatusReason: 'Template mismatch for Resource1',
          Timestamp: new Date('2025-10-27T10:00:01Z'),
        },
        {
          LogicalResourceId: 'Resource2',
          ResourceStatus: 'IMPORT_COMPLETE',
          Timestamp: new Date('2025-10-27T10:00:02Z'),
        },
        {
          LogicalResourceId: 'Resource3',
          ResourceStatus: 'IMPORT_FAILED',
          ResourceStatusReason: 'Resource3 not found',
          Timestamp: new Date('2025-10-27T10:00:03Z'),
        },
      ]);

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_ROLLBACK_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      await jest.advanceTimersByTimeAsync(2000);

      const result = await resultPromise;

      expect(result.success).toBe(false);
      expect(result.importedCount).toBe(1);
      expect(result.failedCount).toBe(2);
      expect(result.failedResources).toEqual([
        {
          logicalId: 'Resource1',
          reason: 'Template mismatch for Resource1',
        },
        {
          logicalId: 'Resource3',
          reason: 'Resource3 not found',
        },
      ]);
    });

    it('should recognize UPDATE_COMPLETE as successful import (tagging phase)', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC', 'FriggPrivateSubnet1'];

      const progressUpdates = [];
      const onProgress = jest.fn((progress) => {
        progressUpdates.push(progress);
      });

      let eventCallCount = 0;
      mockCloudFormationRepository.getStackEvents.mockImplementation(() => {
        eventCallCount++;

        if (eventCallCount === 1) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:01Z'),
            },
            {
              LogicalResourceId: 'FriggPrivateSubnet1',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:02Z'),
            },
          ]);
        }

        if (eventCallCount === 2) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'UPDATE_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:03Z'),
            },
            {
              LogicalResourceId: 'FriggPrivateSubnet1',
              ResourceStatus: 'UPDATE_COMPLETE',
              Timestamp: new Date('2025-10-27T10:00:04Z'),
            },
          ]);
        }

        return Promise.resolve([]);
      });

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      for (let i = 0; i < 2; i++) {
        await jest.advanceTimersByTimeAsync(2000);
      }

      const result = await resultPromise;

      expect(result.success).toBe(true);
      expect(result.importedCount).toBe(2);
      expect(result.failedCount).toBe(0);

      const completeUpdates = progressUpdates.filter((p) => p.status === 'COMPLETE');
      expect(completeUpdates).toHaveLength(2);
      expect(completeUpdates.map((p) => p.logicalId)).toEqual(
        expect.arrayContaining(['FriggVPC', 'FriggPrivateSubnet1'])
      );
    });

    it('should handle real CloudFormation event sequence (IMPORT_COMPLETE then UPDATE_COMPLETE)', async () => {
      const stackIdentifier = {
        stackName: 'test-stack',
        region: 'us-east-1',
      };

      const resourceLogicalIds = ['FriggVPC'];

      const progressUpdates = [];
      const onProgress = jest.fn((progress) => {
        progressUpdates.push(progress);
      });

      let eventCallCount = 0;
      mockCloudFormationRepository.getStackEvents.mockImplementation(() => {
        eventCallCount++;

        if (eventCallCount === 1) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_IN_PROGRESS',
              Timestamp: new Date('2025-10-27T16:10:30Z'),
            },
          ]);
        }

        if (eventCallCount === 2) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'IMPORT_COMPLETE',
              Timestamp: new Date('2025-10-27T16:10:34Z'),
            },
          ]);
        }

        if (eventCallCount === 3) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'UPDATE_IN_PROGRESS',
              Timestamp: new Date('2025-10-27T16:10:35Z'),
            },
          ]);
        }

        if (eventCallCount === 4) {
          return Promise.resolve([
            {
              LogicalResourceId: 'FriggVPC',
              ResourceStatus: 'UPDATE_COMPLETE',
              Timestamp: new Date('2025-10-27T16:10:36Z'),
            },
          ]);
        }

        return Promise.resolve([]);
      });

      mockCloudFormationRepository.getStackStatus.mockResolvedValue('IMPORT_COMPLETE');

      const resultPromise = monitor.monitorImport({
        stackIdentifier,
        resourceLogicalIds,
        onProgress,
      });

      for (let i = 0; i < 4; i++) {
        await jest.advanceTimersByTimeAsync(2000);
      }

      const result = await resultPromise;

      expect(result.success).toBe(true);
      expect(result.importedCount).toBe(1);
      expect(result.failedCount).toBe(0);

      expect(progressUpdates.length).toBeGreaterThanOrEqual(2);

      const inProgressUpdate = progressUpdates.find(
        (p) => p.logicalId === 'FriggVPC' && p.status === 'IN_PROGRESS'
      );
      expect(inProgressUpdate).toBeDefined();

      const completeUpdate = progressUpdates.find(
        (p) => p.logicalId === 'FriggVPC' && p.status === 'COMPLETE'
      );
      expect(completeUpdate).toBeDefined();
      expect(completeUpdate.progress).toBe(1);
      expect(completeUpdate.total).toBe(1);
    });
  });
});
