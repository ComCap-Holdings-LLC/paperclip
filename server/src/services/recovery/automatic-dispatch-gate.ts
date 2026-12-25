import type { agents } from "@paperclipai/db";
import { asBoolean, parseObject } from "../../adapters/utils.js";
import { resolveAgentHeartbeatDispatchPolicy } from "../pull-agent-dispatch.js";

type AgentRow = Pick<typeof agents.$inferSelect, "id" | "status" | "runtimeConfig">;

export type AutomaticDispatchBlockReason =
  | "agent_missing"
  | "agent_not_invokable"
  | "pull_dispatch_disabled"
  | "wake_on_demand_disabled"
  | "agent_error_backoff";

export type AutomaticDispatchDecision =
  | { dispatch: true }
  | { dispatch: false; reason: AutomaticDispatchBlockReason; retryAt?: Date };

export const AUTOMATIC_DISPATCH_ERROR_BACKOFF_BASE_MS = 5 * 60 * 1000;
export const AUTOMATIC_DISPATCH_ERROR_BACKOFF_MAX_MS = 60 * 60 * 1000;

/**
 * Same resolution as heartbeat's parseHeartbeatPolicy().wakeOnDemand: a
 * non-timer wake for an agent with this off is always skipped.
 */
export function resolveHeartbeatWakeOnDemand(runtimeConfig: unknown): boolean {
  const heartbeat = parseObject(parseObject(runtimeConfig).heartbeat);
  return asBoolean(
    heartbeat.wakeOnDemand ?? heartbeat.wakeOnAssignment ?? heartbeat.wakeOnOnDemand ?? heartbeat.wakeOnAutomation,
    true,
  );
}

/**
 * Decides, before a system dispatcher builds a wakeup, whether the wake can
 * do anything. Agents that are missing, not invokable (paused, terminated,
 * pending approval, broken reporting chain) or configured so every wake is
 * skipped get no wakeup at all. Agents in `error` get one dispatch per
 * backoff window, and the window doubles (base 5 min, cap 1 h) for as long as
 * the agent stays in error, so a recovered agent is still picked up but a
 * broken one is not re-woken on every reconcile cycle. Leaving `error` resets
 * the backoff. State is per process and keyed by agent id.
 */
export function createAutomaticDispatchGate(opts: {
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
} = {}) {
  const baseBackoffMs = opts.baseBackoffMs ?? AUTOMATIC_DISPATCH_ERROR_BACKOFF_BASE_MS;
  const maxBackoffMs = opts.maxBackoffMs ?? AUTOMATIC_DISPATCH_ERROR_BACKOFF_MAX_MS;
  const now = opts.now ?? Date.now;
  const errorBackoff = new Map<string, { nextAllowedAt: number; delayMs: number }>();

  function evaluate(agent: AgentRow | null | undefined, invokable: boolean): AutomaticDispatchDecision {
    if (!agent) return { dispatch: false, reason: "agent_missing" };
    if (agent.status !== "error") errorBackoff.delete(agent.id);
    if (!invokable) return { dispatch: false, reason: "agent_not_invokable" };
    if (!resolveAgentHeartbeatDispatchPolicy(agent.runtimeConfig).dispatchEnabled) {
      return { dispatch: false, reason: "pull_dispatch_disabled" };
    }
    if (!resolveHeartbeatWakeOnDemand(agent.runtimeConfig)) {
      return { dispatch: false, reason: "wake_on_demand_disabled" };
    }
    if (agent.status !== "error") return { dispatch: true };

    const state = errorBackoff.get(agent.id);
    if (state && now() < state.nextAllowedAt) {
      return { dispatch: false, reason: "agent_error_backoff", retryAt: new Date(state.nextAllowedAt) };
    }
    return { dispatch: true };
  }

  /**
   * Starts (or doubles) the error backoff window. Call it only after a wake
   * was actually queued for the agent: a candidate whose wake is skipped (for
   * example dependency-blocked) must not consume the window, or the agent's
   * runnable issues would be starved behind it.
   */
  function recordDispatched(agent: Pick<AgentRow, "id" | "status"> | null | undefined): void {
    if (!agent || agent.status !== "error") return;
    const state = errorBackoff.get(agent.id);
    const delayMs = state ? Math.min(state.delayMs * 2, maxBackoffMs) : baseBackoffMs;
    errorBackoff.set(agent.id, { nextAllowedAt: now() + delayMs, delayMs });
  }

  return { evaluate, recordDispatched };
}

export type AutomaticDispatchGate = ReturnType<typeof createAutomaticDispatchGate>;

/** Process-wide gate: several recoveryService instances share one backoff. */
export const sharedAutomaticDispatchGate = createAutomaticDispatchGate();
