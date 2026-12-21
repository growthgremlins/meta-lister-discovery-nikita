export type DisplayAvailability = 'AVAILABLE' | 'UNAVAILABLE' | 'UNKNOWN';

export interface DisplayStatus {
  isDisplayAvailable: boolean;
  availability: DisplayAvailability;
  activeDisplayString: string;
  hasValidXAuthority: boolean;
  isVirtualFramebufferActive: boolean;
  errors: string[];
}

export interface BrowserCapabilityReport {
  binaryPath: string;
  isExecutableValid: boolean;
  versionString: string | null;
  profilePath: string;
  hasWritePermission: boolean;
  isLocked: boolean;
}

export interface ResourceMetrics {
  pid: number;
  cpuUsagePercentage: number;
  memoryResidentSetSizeBytes: number;
  activeThreadsCount: number;
  isProcessAlive: boolean;
  elapsedRuntimeSeconds: number;
}

export interface RuntimeReadinessReport {
  timestamp: string;
  environment: 'LINUX_KVM_VM' | 'UNSUPPORTED_HOST';
  display: DisplayStatus;
  browserCapabilities: BrowserCapabilityReport[];
  activeProcessHealth: ResourceMetrics[];
  isReadyForAutomation: boolean;
  hardwareDiagnostics: {
    allocatedCores: number;
    totalSystemMemoryBytes: number;
    hardwareModelSummary: string;
  };
}

export interface PreflightOptions {
  isHeadless?: boolean;
}

export interface IRuntimeReadinessInterceptor {
  verifyAndPreflight(
    profilePath: string,
    preferredBinaryPath: string,
    options?: PreflightOptions,
  ): Promise<RuntimeReadinessReport>;
}

export type ReconciliationResult = 'CLEAR' | 'LOCKED' | 'UNCERTAIN';
