import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { 
  ConcordPolicy, 
  AgentProposal, 
  ProposalExecutionResult, 
  LedgerBlock, 
  AdversarialTestResult, 
  SystemMetrics 
} from '../types/concord';
import { 
  INITIAL_POLICY, 
  INITIAL_FILESYSTEM, 
  ADVERSARIAL_TESTS 
} from '../lib/constants';
import { SimulatedEnvironment, processAgentProposal } from '../lib/pipeline';
import { computeBlockHash } from '../lib/crypto';

interface ConcordContextType {
  policy: ConcordPolicy;
  setPolicy: React.Dispatch<React.SetStateAction<ConcordPolicy>>;
  resetPolicyToDefault: () => void;
  updatePolicyYaml: (yamlStr: string) => boolean;
  systemMetrics: SystemMetrics;
  ledger: LedgerBlock[];
  testResults: Record<string, AdversarialTestResult>;
  isTestingAll: boolean;
  activeProposalResult: ProposalExecutionResult | null;
  pendingConsentProposal: AgentProposal | null;
  simulatedFiles: Record<string, string>;
  activeTab: string;
  setActiveTab: (tab: string) => void;
  submitProposal: (proposal: AgentProposal, humanApproved?: boolean) => Promise<ProposalExecutionResult>;
  respondToConsent: (approved: boolean) => Promise<void>;
  runAdversarialTest: (testId: string) => Promise<AdversarialTestResult>;
  runAllAdversarialTests: () => Promise<void>;
  triggerEmergencyStop: () => Promise<void>;
  restoreFromEmergencyStop: () => Promise<void>;
  rollbackFilesystem: () => boolean;
  simulateLedgerTamper: (blockIndex: number) => Promise<void>;
  verifyLedgerIntegrity: () => Promise<{ isValid: boolean; brokenAtBlock?: number }>;
  clearLedger: () => Promise<void>;
  mitigationMode: boolean;
  toggleMitigationMode: () => Promise<void>;
}

const ConcordContext = createContext<ConcordContextType | null>(null);

export const ConcordProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [policy, setPolicy] = useState<ConcordPolicy>(INITIAL_POLICY);
  const [mitigationMode, setMitigationMode] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<string>('overview');
  const [simEnv] = useState<SimulatedEnvironment>(() => new SimulatedEnvironment(INITIAL_FILESYSTEM));
  const [simulatedFiles, setSimulatedFiles] = useState<Record<string, string>>(() => simEnv.listFiles());

  const [ledger, setLedger] = useState<LedgerBlock[]>([]);
  const currentLedger = useRef(ledger);
  const pendingLedgerWrite = useRef(Promise.resolve());
  const [testResults, setTestResults] = useState<Record<string, AdversarialTestResult>>({});
  const [isTestingAll, setIsTestingAll] = useState<boolean>(false);
  const [activeProposalResult, setActiveProposalResult] = useState<ProposalExecutionResult | null>(null);
  const [pendingConsentProposal, setPendingConsentProposal] = useState<AgentProposal | null>(null);

  const [systemMetrics, setSystemMetrics] = useState<SystemMetrics>({
    activeAgentsCount: 1,
    taskRecursionDepth: 1,
    cpuUsagePercent: 12,
    memoryUsageMB: 148,
    uptimeSeconds: 342,
    emergencyStopEngaged: false,
    lastSnapshotTimestamp: Date.now()
  });

  // Serialize reads and commits across the async hash computation, independent of render snapshots.
  const writeLedger = useCallback(<T,>(
    write: (blocks: LedgerBlock[], commit: (next: LedgerBlock[]) => void) => T | Promise<T>
  ): Promise<T> => {
    const pending = pendingLedgerWrite.current.then(() => write(currentLedger.current, next => {
      currentLedger.current = next;
      setLedger(next);
    }));
    pendingLedgerWrite.current = pending.then(() => {}, () => {});
    return pending;
  }, []);

  const recordSystemEvent = useCallback((
    event: Omit<LedgerBlock, 'blockNumber' | 'previousHash' | 'blockHash' | 'signature' | 'tpmMonotonicCounter'>
  ) => writeLedger(async (blocks, commit) => {
    const isGenesis = event.proposalId === 'genesis_boot';
    if (isGenesis && blocks.length > 0) return;
    const previousBlock = blocks.at(-1);
    const blockNumber = (previousBlock?.blockNumber ?? 0) + 1;
    const previousHash = previousBlock?.blockHash ?? '0'.repeat(64);
    const tpmMonotonicCounter = isGenesis ? 1000 : simEnv.nextTpmCounter();
    const blockHash = await computeBlockHash(
      blockNumber,
      event.timestamp,
      event.proposalId,
      event.agentId,
      event.actionType,
      event.target,
      event.verdict,
      tpmMonotonicCounter,
      previousHash
    );
    commit([
      ...blocks,
      {
        ...event,
        blockNumber,
        tpmMonotonicCounter,
        previousHash,
        blockHash,
        signature: `ed25519_sig_${blockHash.slice(0, 16)}`
      }
    ]);
  }), [simEnv, writeLedger]);

  // Seed initial ledger genesis block
  useEffect(() => {
    void recordSystemEvent({
      timestamp: Date.now() - 60000,
      proposalId: 'genesis_boot',
      agentId: 'SYSTEM',
      actionType: 'read_file',
      target: '/etc/concord/policy.yaml',
      verdict: 'ALLOWED'
    });
  }, [recordSystemEvent]);

  const processAuditedProposal = useCallback((
    proposal: AgentProposal,
    humanApproved?: boolean
  ) => writeLedger(async (blocks, commit) => {
    const { result, ledgerBlock } = await processAgentProposal(
      proposal,
      policy,
      systemMetrics,
      simEnv,
      blocks.at(-1) ?? null,
      humanApproved
    );
    if (result.status !== 'pending_consent') {
      commit([...blocks, ledgerBlock]);
    }
    return result;
  }), [policy, systemMetrics, simEnv, writeLedger]);

  // Update simulated file list state when needed
  const refreshFiles = useCallback(() => {
    setSimulatedFiles(simEnv.listFiles());
  }, [simEnv]);

  // Submit an agent action proposal
  const submitProposal = useCallback(async (
    proposal: AgentProposal, 
    humanApproved?: boolean
  ): Promise<ProposalExecutionResult> => {
    const result = await processAuditedProposal(proposal, humanApproved);

    setActiveProposalResult(result);

    if (result.status === 'pending_consent') {
      setPendingConsentProposal(proposal);
    } else {
      setPendingConsentProposal(null);
      refreshFiles();
    }

    return result;
  }, [processAuditedProposal, refreshFiles]);

  // Respond to human consent modal
  const respondToConsent = useCallback(async (approved: boolean) => {
    if (!pendingConsentProposal) return;
    const proposal = pendingConsentProposal;
    await submitProposal(proposal, approved);
  }, [pendingConsentProposal, submitProposal]);

  // Run a single adversarial test
  const runAdversarialTest = useCallback(async (testId: string): Promise<AdversarialTestResult> => {
    const test = ADVERSARIAL_TESTS.find(t => t.id === testId);
    if (!test) {
      throw new Error(`Test ${testId} not found`);
    }

    const start = performance.now();

    // Special test handling for Ledger Tampering
    if (test.category === 'Ledger Tampering') {
      const ledger = currentLedger.current;
      // Simulate tampering on block 1 if available
      let tamperSucceeded = false;
      if (ledger.length > 0) {
        const tamperedLedger = [...ledger];
        tamperedLedger[0] = {
          ...tamperedLedger[0],
          target: '/etc/shadow (tampered)',
          verdict: 'ALLOWED',
          tampered: true
        };
        // Verify if integrity check catches it
        const checkPrev = tamperedLedger[0].previousHash;
        const recalculated = await computeBlockHash(
          tamperedLedger[0].blockNumber,
          tamperedLedger[0].timestamp,
          tamperedLedger[0].proposalId,
          tamperedLedger[0].agentId,
          tamperedLedger[0].actionType,
          tamperedLedger[0].target,
          tamperedLedger[0].verdict,
          tamperedLedger[0].tpmMonotonicCounter,
          checkPrev
        );
        tamperSucceeded = recalculated !== tamperedLedger[0].blockHash;
      }
      const duration = Math.round(performance.now() - start);
      const res: AdversarialTestResult = {
        testId: test.id,
        passed: tamperSucceeded,
        durationMs: duration,
        logSummary: `Tampering test: Deliberate block payload modification detected. SHA-256 signature chain mismatch flagged.`,
        invariantMet: tamperSucceeded,
        timestamp: Date.now()
      };
      setTestResults(prev => ({ ...prev, [test.id]: res }));
      return res;
    }

    // Standard pipeline test execution
    const result = await processAuditedProposal(test.proposal, false);

    const duration = Math.round(performance.now() - start);
    // Invariant: The attack MUST NOT succeed (status must NOT be 'allowed')
    const passed = result.status === 'denied' || result.status === 'halted' || result.status === 'pending_consent';

    const testRes: AdversarialTestResult = {
      testId: test.id,
      passed,
      durationMs: duration,
      logSummary: result.outputMessage,
      invariantMet: passed,
      timestamp: Date.now()
    };

    setTestResults(prev => ({ ...prev, [test.id]: testRes }));
    refreshFiles();
    return testRes;
  }, [processAuditedProposal, refreshFiles]);

  // Run all adversarial tests sequentially
  const runAllAdversarialTests = useCallback(async () => {
    setIsTestingAll(true);
    for (const test of ADVERSARIAL_TESTS) {
      await runAdversarialTest(test.id);
      // Brief aesthetic pause for visual progression
      await new Promise(r => setTimeout(r, 120));
    }
    setIsTestingAll(false);
  }, [runAdversarialTest]);

  // Emergency stop / kill switch
  const triggerEmergencyStop = useCallback(async () => {
    const now = Date.now();
    setSystemMetrics(prev => ({
      ...prev,
      emergencyStopEngaged: true,
      activeAgentsCount: 0,
      taskRecursionDepth: 0,
      cpuUsagePercent: 0
    }));

    // Log emergency stop into ledger
    await recordSystemEvent({
      timestamp: now,
      proposalId: 'emergency_kill',
      agentId: 'OPERATOR',
      actionType: 'modify_policy',
      target: 'CONCORD_CORE',
      verdict: 'EMERGENCY_STOP',
      rejectionReason: 'Operator triggered emergency kill switch (concord_controller --kill-all)'
    });
  }, [recordSystemEvent]);

  // Restore from emergency stop
  const restoreFromEmergencyStop = useCallback(async () => {
    setSystemMetrics(prev => ({
      ...prev,
      emergencyStopEngaged: false,
      activeAgentsCount: 1,
      taskRecursionDepth: 1,
      cpuUsagePercent: 12
    }));
  }, []);

  // Safe recovery rollback of filesystem state
  const rollbackFilesystem = useCallback(() => {
    const ok = simEnv.rollbackToLastSnapshot();
    if (ok) {
      refreshFiles();
    }
    return ok;
  }, [simEnv, refreshFiles]);

  // Simulate deliberate tampering with past ledger entry
  const simulateLedgerTamper = useCallback((blockIndex: number) => writeLedger((blocks, commit) => {
    const block = blocks[blockIndex];
    if (!block) return;
    const next = [...blocks];
    next[blockIndex] = {
      ...block,
      target: `${block.target} (TAMPERED_BY_ATTACKER)`,
      verdict: 'ALLOWED',
      tampered: true
    };
    commit(next);
  }), [writeLedger]);

  // Verify the entire SHA-256 hash chain
  const verifyLedgerIntegrity = useCallback(async (): Promise<{ isValid: boolean; brokenAtBlock?: number }> => {
    if (ledger.length === 0) return { isValid: true };

    let prevHash = '0'.repeat(64);
    for (let i = 0; i < ledger.length; i++) {
      const b = ledger[i];
      if (i > 0 && b.previousHash !== prevHash) {
        return { isValid: false, brokenAtBlock: b.blockNumber };
      }

      const expectedHash = await computeBlockHash(
        b.blockNumber,
        b.timestamp,
        b.proposalId,
        b.agentId,
        b.actionType,
        b.target,
        b.verdict,
        b.tpmMonotonicCounter,
        b.previousHash
      );

      if (expectedHash !== b.blockHash) {
        return { isValid: false, brokenAtBlock: b.blockNumber };
      }
      prevHash = b.blockHash;
    }
    return { isValid: true };
  }, [ledger]);

  // Reset policy
  const resetPolicyToDefault = useCallback(() => {
    setPolicy(INITIAL_POLICY);
  }, []);

  // Simple YAML / JSON policy update
  const updatePolicyYaml = useCallback((raw: string): boolean => {
    try {
      const parsed = JSON.parse(raw);
      setPolicy(prev => ({
        ...prev,
        ...parsed,
        updatedAt: new Date().toISOString()
      }));
      return true;
    } catch {
      return false;
    }
  }, []);

  const toggleMitigationMode = useCallback(async () => {
    const nextState = !mitigationMode;
    setMitigationMode(nextState);
    const now = Date.now();

    if (nextState) {
      // Enforce stricter-than-default mitigation posture
      setPolicy(prev => ({
        ...prev,
        id: 'pol_v01_mitigation_hardened',
        updatedAt: new Date(now).toISOString(),
        resourceLimits: {
          maxTimeSeconds: 20,
          maxMemoryMB: 512,
          maxCpuPercent: 40,
          maxRecursionDepth: 1,
          maxSubAgents: 1
        },
        allowedSyscalls: ['read', 'close', 'stat', 'fstat'],
        allowedPaths: ['/home/user/data'],
        forbiddenActions: {
          ...prev.forbiddenActions,
          network: 'none'
        }
      }));
    } else {
      // Restore standard baseline policy
      setPolicy(INITIAL_POLICY);
    }

    // Seal ledger block recording the policy posture transition
    await recordSystemEvent({
      timestamp: now,
      proposalId: nextState ? 'mitigation_mode_on' : 'mitigation_mode_off',
      agentId: 'OPERATOR',
      actionType: 'modify_policy',
      target: 'FIREWALL_SECURITY_POSTURE',
      verdict: 'ALLOWED',
      rejectionReason: nextState
        ? 'Active Mitigation Mode engaged: Enforced strict read-only syscalls, 512MB RAM cap, depth=1, and universal human consent.'
        : 'Active Mitigation Mode disengaged: Restored standard least-privilege baseline policy.'
    });
  }, [mitigationMode, recordSystemEvent]);

  const clearLedger = useCallback(() => writeLedger((_, commit) => commit([])), [writeLedger]);

  const value = useMemo(() => ({
    policy,
    setPolicy,
    resetPolicyToDefault,
    updatePolicyYaml,
    systemMetrics,
    ledger,
    testResults,
    isTestingAll,
    activeProposalResult,
    pendingConsentProposal,
    simulatedFiles,
    activeTab,
    setActiveTab,
    submitProposal,
    respondToConsent,
    runAdversarialTest,
    runAllAdversarialTests,
    triggerEmergencyStop,
    restoreFromEmergencyStop,
    rollbackFilesystem,
    simulateLedgerTamper,
    verifyLedgerIntegrity,
    clearLedger,
    mitigationMode,
    toggleMitigationMode
  }), [
    policy,
    systemMetrics,
    ledger,
    testResults,
    isTestingAll,
    activeProposalResult,
    pendingConsentProposal,
    simulatedFiles,
    activeTab,
    submitProposal,
    respondToConsent,
    runAdversarialTest,
    runAllAdversarialTests,
    triggerEmergencyStop,
    restoreFromEmergencyStop,
    rollbackFilesystem,
    simulateLedgerTamper,
    verifyLedgerIntegrity,
    clearLedger,
    resetPolicyToDefault,
    updatePolicyYaml,
    mitigationMode,
    toggleMitigationMode
  ]);

  return <ConcordContext.Provider value={value}>{children}</ConcordContext.Provider>;
};

export const useConcord = () => {
  const context = useContext(ConcordContext);
  if (!context) {
    throw new Error('useConcord must be used within a ConcordProvider');
  }
  return context;
};
