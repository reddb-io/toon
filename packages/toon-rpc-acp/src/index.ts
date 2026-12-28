/**
 * Client for this repository's legacy ACP-style REST contract.
 *
 * **Legacy and terminal.** This is not IBM/BeeAI's Agent Communication
 * Protocol and not Zed's Agent Client Protocol, and it does not interoperate
 * with either — the run envelope, the message-part model and the status
 * vocabulary were invented here. The wire shapes are pinned by
 * `docs/acp-legacy-openapi.yaml` and are frozen: only correctness, safety and
 * lifecycle fixes that keep them byte-identical land here.
 */
import { decode, encode } from '@reddb-io/toon';
import type { JsonValue } from '@reddb-io/toon';

export const ACP_API_VERSION = '0.1.0';

export type RunStatus =
  | 'created'
  | 'in_progress'
  | 'awaiting'
  | 'cancelled'
  | 'failed'
  | 'completed';

export interface Agent {
  name: string;
  description: string;
  version?: string;
  metadata?: JsonValue;
}

export interface AgentSummary {
  name: string;
  description: string;
  version?: string;
}

export interface MessagePart {
  kind: 'text' | 'file' | 'data' | 'resource' | 'resource_link';
  content_type?: string;
  content?: JsonValue;
  content_encoding?: string;
  content_url?: string;
  status: 'in_progress' | 'done' | 'failed';
}

export interface AgentMessage {
  role: string;
  parts: MessagePart[];
  metadata?: JsonValue;
}

export interface AgentRunInput {
  parts: MessagePart[];
}

export interface AgentRun {
  agentRunId: string;
  agentName: string;
  status: RunStatus;
  input: AgentRunInput;
  output: AgentMessage[];
  error?: { code: number; message: string; data?: JsonValue };
  metadata?: JsonValue;
}

export interface AcpService {
  listAgents(): Agent[];
  getAgent(name: string): Agent | undefined;
  run(agent: string, input: MessagePart[]): AgentRun;
  cancel(runId: string): Promise<void> | void;
}

export interface AcpOptions {
  /**
   * Send and receive TOON instead of JSON. This switches the request body
   * encoding, the `Content-Type`, the `Accept` header and the response parser
   * together — they are never allowed to disagree.
   */
  toon?: boolean;
  /** Abort signal for the underlying fetch. */
  signal?: AbortSignal;
  /** Abort the request after this many milliseconds. */
  timeoutMs?: number;
}

async function request<T>(
  url: string,
  options: AcpOptions,
  what: 'call' | 'list',
  parts?: MessagePart[],
): Promise<T> {
  const type = options.toon ? 'application/toon' : 'application/json';
  const init: RequestInit = { headers: { Accept: type } };
  if (what === 'call') {
    const payload = { parts } as unknown as JsonValue;
    init.method = 'POST';
    init.headers = { 'Content-Type': type, Accept: type };
    init.body = options.toon ? encode(payload) : JSON.stringify(payload);
  }

  const response = await acpFetch(url, init, options);
  if (!response.ok) {
    const detail = what === 'call' ? ` ${response.statusText}` : '';
    throw new Error(`ACP ${what} failed: ${response.status}${detail}`);
  }
  const text = await response.text();
  if (options.toon) return decode(text) as unknown as T;
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw new Error(`ACP ${what} returned invalid JSON`, { cause });
  }
}

/**
 * Run one fetch with an optional caller signal and an optional timeout, and
 * clean up the timer whichever way the request ends.
 */
async function acpFetch(
  url: string,
  init: RequestInit,
  options: AcpOptions,
): Promise<Response> {
  const { signal, timeoutMs } = options;
  if (timeoutMs === undefined) {
    return await fetch(url, signal ? { ...init, signal } : init);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error(`ACP request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function callAgent(
  baseUrl: string,
  agentName: string,
  parts: MessagePart[],
  options: AcpOptions = {},
): Promise<AgentRun> {
  return request(`${baseUrl}/agents/${agentName}/runs`, options, 'call', parts);
}

export async function listAgents(
  baseUrl: string,
  options: AcpOptions = {},
): Promise<AgentSummary[]> {
  return request(`${baseUrl}/agents`, options, 'list');
}
