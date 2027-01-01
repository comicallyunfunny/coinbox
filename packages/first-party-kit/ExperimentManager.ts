import { DIAGNOSTICS_STORAGE_PREFIX } from './diagnosticsConfig';

export interface ExperimentVariantDef {
  id: string;
  weight: number;
}

export interface ExperimentDef {
  id: string;
  description: string;
  active: boolean;
  defaultVariant: string;
  variants: ExperimentVariantDef[];
  exposeOnBoot?: boolean;
}

export interface ExperimentState {
  abSeed?: number;
  abAssignments?: Record<string, string>;
}

const STORAGE_KEY = `${DIAGNOSTICS_STORAGE_PREFIX}_ab_state`;

/** Deterministic 32-bit FNV-1a hash. */
export function hash32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function pickWeightedVariant(seed: number, exp: ExperimentDef): string {
  const valid = exp.variants.filter((v) => v && typeof v.id === 'string' && v.weight > 0);
  if (valid.length === 0) return exp.defaultVariant;
  const totalWeight = valid.reduce((sum, v) => sum + v.weight, 0);
  const bucket = hash32(`${seed}:${exp.id}`) % totalWeight;
  let acc = 0;
  for (const v of valid) {
    acc += v.weight;
    if (bucket < acc) return v.id;
  }
  return valid[valid.length - 1].id;
}

function loadFallbackState(): ExperimentState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) as ExperimentState;
  } catch {
    // ignore
  }
  return {};
}

function saveFallbackState(state: ExperimentState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore
  }
}

class ExperimentManagerImpl {
  private registry: Record<string, ExperimentDef> = {};
  private assignments: Record<string, string> = {};
  private overrides: Record<string, string> = {};
  private exposed = new Set<string>();
  private onExposure: ((expId: string, variant: string) => void) | null = null;

  public init(
    registry: Record<string, ExperimentDef>,
    opts?: {
      state?: ExperimentState;
      querySearch?: string;
      onExposure?: (expId: string, variant: string) => void;
    }
  ): ExperimentState {
    this.registry = registry;
    this.onExposure = opts?.onExposure || null;
    const usingFallback = !opts?.state;
    const state = opts?.state ?? loadFallbackState();

    if (typeof state.abSeed !== 'number' || !Number.isFinite(state.abSeed) || state.abSeed < 0) {
      state.abSeed = Math.floor(Math.random() * 0xffffffff) >>> 0;
    } else {
      state.abSeed = Math.floor(state.abSeed) >>> 0;
    }
    if (!state.abAssignments || typeof state.abAssignments !== 'object') {
      state.abAssignments = {};
    }

    const search =
      opts?.querySearch ?? (typeof window !== 'undefined' ? window.location?.search || '' : '');
    if (search) {
      try {
        const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
        for (const [k, v] of params.entries()) {
          if (!k.startsWith('ab_')) continue;
          const expId = k.slice(3);
          const exp = this.registry[expId];
          if (exp && exp.variants.some((opt) => opt.id === v)) {
            this.overrides[expId] = v;
          }
        }
      } catch {
        // ignore
      }
    }

    for (const existingId of Object.keys(state.abAssignments)) {
      if (!this.registry[existingId]) {
        delete state.abAssignments[existingId];
      }
    }

    this.assignments = {};
    for (const exp of Object.values(this.registry)) {
      if (!exp.active) continue;
      const validIds = new Set(exp.variants.map((v) => v.id));
      let assigned = state.abAssignments[exp.id];
      if (!assigned || !validIds.has(assigned)) {
        assigned = pickWeightedVariant(state.abSeed, exp);
        state.abAssignments[exp.id] = assigned;
      }
      this.assignments[exp.id] = assigned;
      if (exp.exposeOnBoot !== false) {
        this.emitExposure(exp.id, this.getEffectiveVariant(exp.id));
      }
    }

    if (usingFallback) saveFallbackState(state);
    return state;
  }

  private getEffectiveVariant(expId: string, fallback = 'control'): string {
    if (this.overrides[expId]) return this.overrides[expId];
    const exp = this.registry[expId];
    if (!exp) return fallback;
    if (!exp.active) return exp.defaultVariant;
    return this.assignments[expId] || exp.defaultVariant;
  }

  private emitExposure(expId: string, variant: string): void {
    const key = `${expId}:${variant}`;
    if (this.exposed.has(key)) return;
    this.exposed.add(key);
    this.onExposure?.(expId, variant);
  }

  public getVariant(expId: string, fallback = 'control'): string {
    const exp = this.registry[expId];
    const variant = this.getEffectiveVariant(expId, fallback);
    if (exp?.active) this.emitExposure(expId, variant);
    return variant;
  }

  public isVariant(expId: string, variantId: string): boolean {
    return this.getVariant(expId) === variantId;
  }

  public getActiveAbGroupTag(): string {
    const activeIds = Object.values(this.registry)
      .filter((e) => e.active)
      .map((e) => e.id)
      .sort();
    if (activeIds.length === 0) return 'none';
    return activeIds.map((id) => `${id}:${this.getEffectiveVariant(id)}`).join('|');
  }

  public getActiveAssignments(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const exp of Object.values(this.registry)) {
      if (!exp.active) continue;
      out[exp.id] = this.getEffectiveVariant(exp.id);
    }
    return out;
  }
}

export const ExperimentManager = new ExperimentManagerImpl();
