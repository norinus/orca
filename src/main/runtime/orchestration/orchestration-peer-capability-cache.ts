import type { RuntimeCapability } from '../../../shared/protocol-version'
import type { RuntimeStatus } from '../../../shared/runtime-types'
import type { OrcaRuntimeService } from '../orca-runtime'

type CapabilityState = {
  runtimeEpoch: string
  supported: boolean
  negativeExpiresAt?: number
}

type StatusCapabilityState = {
  capabilities: Set<RuntimeCapability>
  negativeExpiresAt: number
}

type CapabilityProbe = {
  sequence: number
  status: Promise<RuntimeStatus>
}

export type PeerCapabilityDecision = CapabilityState & {
  cached: boolean
}

export class OrchestrationPeerCapabilityCache {
  private readonly states = new Map<string, Map<RuntimeCapability, CapabilityState>>()
  private readonly statusCapabilities = new Map<string, StatusCapabilityState>()
  private readonly probes = new Map<string, CapabilityProbe>()
  private readonly latestEpochs = new Map<string, string>()
  private readonly sequenceCounters = new Map<string, number>()
  private readonly observedSequences = new Map<string, number>()
  private readonly negativeTtlMs: number
  private readonly now: () => number

  constructor(options: { negativeTtlMs?: number; now?: () => number } = {}) {
    this.negativeTtlMs = options.negativeTtlMs ?? 30_000
    this.now = options.now ?? Date.now
  }

  async resolve(args: {
    peerFingerprint: string
    expectedRuntimeEpoch: string | null
    capability: RuntimeCapability
    probe: () => Promise<RuntimeStatus>
  }): Promise<PeerCapabilityDecision> {
    return this.resolveAttempt(args, 1)
  }

  private async resolveAttempt(
    args: {
      peerFingerprint: string
      expectedRuntimeEpoch: string | null
      capability: RuntimeCapability
      probe: () => Promise<RuntimeStatus>
    },
    staleRetriesRemaining: number
  ): Promise<PeerCapabilityDecision> {
    const knownEpoch = this.latestEpochs.get(args.peerFingerprint) ?? args.expectedRuntimeEpoch
    const cached = knownEpoch
      ? this.cached(args.peerFingerprint, knownEpoch, args.capability)
      : null
    if (cached) {
      return cached
    }
    const probeKey = this.key(args.peerFingerprint, knownEpoch ?? 'unknown')
    let probe = this.probes.get(probeKey)
    if (!probe) {
      const sequence = this.nextSequence(args.peerFingerprint)
      const status = args.probe().finally(() => {
        if (this.probes.get(probeKey)?.sequence === sequence) {
          this.probes.delete(probeKey)
        }
      })
      probe = { sequence, status }
      this.probes.set(probeKey, probe)
    }
    const status = await probe.status
    const supported = status.capabilities?.includes(args.capability) === true
    if (!this.observeEpochAt(args.peerFingerprint, status.runtimeId, probe.sequence)) {
      const latestEpoch = this.latestEpochs.get(args.peerFingerprint)
      const latest = latestEpoch
        ? this.cached(args.peerFingerprint, latestEpoch, args.capability)
        : null
      if (latest) {
        return latest
      }
      if (staleRetriesRemaining > 0) {
        return this.resolveAttempt(
          { ...args, expectedRuntimeEpoch: latestEpoch ?? args.expectedRuntimeEpoch },
          staleRetriesRemaining - 1
        )
      }
      throw new Error('Peer runtime changed repeatedly during capability negotiation')
    }
    this.statusCapabilities.set(this.key(args.peerFingerprint, status.runtimeId), {
      capabilities: new Set(status.capabilities ?? []),
      negativeExpiresAt: this.now() + this.negativeTtlMs
    })
    this.store(args.peerFingerprint, status.runtimeId, args.capability, supported)
    return { runtimeEpoch: status.runtimeId, supported, cached: false }
  }

  remember(
    peerFingerprint: string,
    runtimeEpoch: string,
    capability: RuntimeCapability,
    supported: boolean
  ): void {
    this.observeEpoch(peerFingerprint, runtimeEpoch)
    this.store(peerFingerprint, runtimeEpoch, capability, supported)
  }

  private store(
    peerFingerprint: string,
    runtimeEpoch: string,
    capability: RuntimeCapability,
    supported: boolean
  ): void {
    const key = this.key(peerFingerprint, runtimeEpoch)
    let states = this.states.get(key)
    if (!states) {
      states = new Map()
      this.states.set(key, states)
    }
    states.set(capability, {
      runtimeEpoch,
      supported,
      ...(supported ? {} : { negativeExpiresAt: this.now() + this.negativeTtlMs })
    })
  }

  observeEpoch(peerFingerprint: string, runtimeEpoch: string): void {
    this.observeEpochAt(peerFingerprint, runtimeEpoch, this.nextSequence(peerFingerprint))
  }

  private observeEpochAt(peerFingerprint: string, runtimeEpoch: string, sequence: number): boolean {
    const observedSequence = this.observedSequences.get(peerFingerprint) ?? 0
    if (sequence < observedSequence) {
      return false
    }
    this.observedSequences.set(peerFingerprint, sequence)
    const previous = this.latestEpochs.get(peerFingerprint)
    if (previous === runtimeEpoch) {
      return true
    }
    this.latestEpochs.set(peerFingerprint, runtimeEpoch)
    if (previous) {
      this.states.delete(this.key(peerFingerprint, previous))
      this.statusCapabilities.delete(this.key(peerFingerprint, previous))
    }
    return true
  }

  private cached(
    peerFingerprint: string,
    runtimeEpoch: string,
    capability: RuntimeCapability
  ): PeerCapabilityDecision | null {
    const state = this.states.get(this.key(peerFingerprint, runtimeEpoch))?.get(capability)
    if (state) {
      if (state.supported || (state.negativeExpiresAt ?? 0) > this.now()) {
        return { runtimeEpoch: state.runtimeEpoch, supported: state.supported, cached: true }
      }
      this.states.get(this.key(peerFingerprint, runtimeEpoch))?.delete(capability)
    }
    const status = this.statusCapabilities.get(this.key(peerFingerprint, runtimeEpoch))
    if (!status) {
      return null
    }
    if (status.capabilities.has(capability)) {
      return { runtimeEpoch, supported: true, cached: true }
    }
    return status.negativeExpiresAt > this.now()
      ? { runtimeEpoch, supported: false, cached: true }
      : null
  }

  private nextSequence(peerFingerprint: string): number {
    const sequence = (this.sequenceCounters.get(peerFingerprint) ?? 0) + 1
    this.sequenceCounters.set(peerFingerprint, sequence)
    return sequence
  }

  private key(peerFingerprint: string, runtimeEpoch: string): string {
    return `${peerFingerprint}\u0000${runtimeEpoch}`
  }
}

const cachesByRuntime = new WeakMap<OrcaRuntimeService, OrchestrationPeerCapabilityCache>()

export function getOrchestrationPeerCapabilityCache(
  runtime: OrcaRuntimeService
): OrchestrationPeerCapabilityCache {
  let cache = cachesByRuntime.get(runtime)
  if (!cache) {
    cache = new OrchestrationPeerCapabilityCache()
    cachesByRuntime.set(runtime, cache)
  }
  return cache
}
