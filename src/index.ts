#!/usr/bin/env node
/**
 * Houtini LM - MCP Server for Local LLMs via OpenAI-compatible API
 *
 * Connects to LM Studio (or any OpenAI-compatible endpoint) and exposes
 * chat, custom prompts, code tasks, and model discovery as MCP tools.
 */

// Must be first: registers the node:sqlite experimental-warning filter BEFORE
// the model-cache import (which pulls in node:sqlite and would emit the warning
// at import time, i.e. before any later-registered handler could catch it).
import './suppress-experimental-warnings.js';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  profileModelsAtStartup,
  getCachedProfile,
  toModelProfile as cachedToProfile,
  getHFEnrichmentLine,
  getPromptHints,
  getThinkingSupport,
  recordPerformance,
  getAllPerformance,
  getLifetimeTotals,
  recordPrefillSample,
  getPrefillSamples,
  fitPrefillLinear,
  type PromptHints,
} from './model-cache.js';
import { acquireInferenceLock } from './inference-lock.js';
import { SERVER_VERSION } from './version.js';
import { parseContextOverflow, parseOutputCapOverflow, correctedMaxTokens } from './context-overflow.js';
import {
  CHARS_PER_TOKEN,
  autoOutputBudget,
  capOutputBudget,
  inflateForThinking,
  resolveThinkingOverride,
  isOpenAIReasoningModel,
  applyReasoningModelPolicy,
  modelKindFromName,
  envFlag,
  structuredPart,
  isUnsupportedSchemaFormat,
  schemaInstruction,
  isConfidentPrefillEstimate,
  extractSamplingParams,
  validTemperature,
  validMaxTokens as validMaxTokensWithFloor,
  toResponseFormat,
  redactUrl,
  parseRetryAfter,
  extractStreamError,
  buildSystemPrompt,
  type SamplingParams,
  type ResponseFormat,
} from './pure.js';
import { parseModelInfo, classifyMode, isWildcardAlias, type RouterModelInfo } from './litellm.js';
import { readFile, stat, realpath } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { isAbsolute, basename, resolve, sep } from 'node:path';

// Env var naming: HOUTINI_LM_* is the preferred namespace now that we
// support more than just LM Studio. The legacy LM_STUDIO_* names remain
// accepted indefinitely so existing users don't need to change anything.
const LM_BASE_URL =
  process.env.HOUTINI_LM_ENDPOINT_URL ||
  process.env.LM_STUDIO_URL ||
  'http://localhost:1234';
const LM_MODEL =
  process.env.HOUTINI_LM_MODEL ||
  process.env.LM_STUDIO_MODEL ||
  '';
// OpenRouter only: comma-separated model ids to try, in order, when the primary
// model errors - rate limit, downtime, moderation refusal or context-length
// validation. Maps to OpenRouter's `models` routing parameter; every other
// backend ignores the field.
// https://openrouter.ai/docs/guides/routing/model-fallbacks
const LM_FALLBACK_MODELS = (process.env.HOUTINI_LM_FALLBACK_MODELS || '')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
const LM_PASSWORD =
  process.env.HOUTINI_LM_API_KEY ||
  process.env.LM_STUDIO_PASSWORD ||
  process.env.LM_PASSWORD ||
  process.env.OPENROUTER_API_KEY ||
  '';
const HOUTINI_LM_PROVIDER = (process.env.HOUTINI_LM_PROVIDER || '').toLowerCase();
const DEFAULT_MAX_TOKENS = 16384;             // fallback when model context is unknown - overridden by dynamic calculation below
const DEFAULT_TEMPERATURE = 0.3;
const CONNECT_TIMEOUT_MS = 5000;
const INFERENCE_CONNECT_TIMEOUT_MS = 30_000; // generous connect timeout for inference
const SOFT_TIMEOUT_MS = 300_000;             // 5 min - progress notifications reset MCP client timeout, so this is a safety net not the primary limit
const READ_CHUNK_TIMEOUT_MS = 30_000;        // max wait for a single SSE chunk mid-stream
const PREFILL_TIMEOUT_MS = 180_000;          // max wait for the FIRST chunk - prompt prefill on slow hardware with big inputs can legitimately take 1-2 min
const PREFILL_KEEPALIVE_MS = 10_000;         // fire a progress notification every N ms while waiting for prefill to finish
const DISCOVER_MODEL_LIMIT = 12;             // discover is meant to be cheap; list_models shows the full catalogue
const LIST_MODELS_DETAIL_LIMIT = 30;         // above this, list_models switches to one line per model
const STREAM_PROGRESS_THROTTLE_MS = 500;     // min gap between per-delta streaming progress pings - decoupled from token rate so a fast model can't flood stdio
const FALLBACK_CONTEXT_LENGTH = parseInt(
  process.env.HOUTINI_LM_CONTEXT_WINDOW || process.env.LM_CONTEXT_WINDOW || '100000',
  10,
);

// ── code_task_files read guards ──────────────────────────────────────
// Per-file size cap (default 10 MB) - files are read fully into memory before
// the token estimator runs, so an unbounded read risks memory exhaustion.
const MAX_FILE_BYTES = Math.max(1, parseInt(process.env.HOUTINI_LM_MAX_FILE_MB || '10', 10)) * 1024 * 1024;
// Optional allowlist of directory roots that code_task_files may read from.
// Unset = current behaviour (any absolute path). When set (colon- or
// comma-separated), reads are confined to these roots AFTER symlink resolution,
// so a prompt-injected call can't escape to ~/.ssh/id_rsa via a planted symlink.
// Roots are realpath'd (not just resolved) so they compare correctly against the
// realpath'd file below - otherwise a root under a symlinked ancestor (e.g. macOS
// /tmp → /private/tmp) would never match and every confined read would fail. A
// non-existent root falls back to resolve(), which simply won't match anything.
const FILE_ROOTS: string[] = (process.env.HOUTINI_LM_FILE_ROOTS || '')
  .split(/[:,]/)
  .map((r) => r.trim())
  .filter(Boolean)
  .map((r) => { try { return realpathSync(resolve(r)); } catch { return resolve(r); } });

/**
 * Read a file for code_task_files with size and (optional) root confinement.
 * Resolves symlinks first so neither the allowlist check nor the caller can be
 * tricked by a symlink pointing outside an allowed root. Throws on violation;
 * the caller turns the throw into an inline "READ FAILED" section.
 */
async function readGuardedFile(p: string): Promise<string> {
  const real = await realpath(p);
  if (FILE_ROOTS.length > 0) {
    const ok = FILE_ROOTS.some((root) => real === root || real.startsWith(root + sep));
    if (!ok) throw new Error('path is outside the allowed roots (HOUTINI_LM_FILE_ROOTS)');
  }
  const info = await stat(real);
  if (!info.isFile()) throw new Error('not a regular file');
  if (info.size > MAX_FILE_BYTES) {
    throw new Error(`file is ${(info.size / 1024 / 1024).toFixed(1)} MB, over the ${(MAX_FILE_BYTES / 1024 / 1024).toFixed(0)} MB limit (set HOUTINI_LM_MAX_FILE_MB to raise)`);
  }
  return readFile(real, 'utf8');
}

// ── Session-level token accounting ───────────────────────────────────
// Tracks cumulative tokens offloaded to the local LLM across all calls
// in this session. Shown in every response footer so Claude can reason
// about cost savings and continue delegating strategically.

const session = {
  calls: 0,
  promptTokens: 0,
  completionTokens: 0,
  /** Per-model performance tracking for routing insights */
  modelStats: new Map<string, { calls: number; ttftCalls: number; perfCalls: number; totalTtftMs: number; totalTokPerSec: number }>(),
};

// Lifetime mirror - kept in sync with the SQLite `model_performance` table
// so the footer/discover path stays synchronous. Hydrated once at startup
// from `getAllPerformance()`, then updated in-memory alongside every DB
// write in `recordUsage`. Also updated after the async DB write completes
// so counters can only ever run a tick behind, never ahead.
const lifetime = {
  totalCalls: 0,
  totalTokens: 0,
  modelsUsed: 0,
  firstSeenAt: null as number | null,
  /** Per-model lifetime stats - same shape as session.modelStats for easy formatting. */
  modelStats: new Map<string, { calls: number; ttftCalls: number; perfCalls: number; totalTtftMs: number; totalTokPerSec: number; totalPromptTokens: number; firstSeenAt: number; lastUsedAt: number }>(),
};

async function hydrateLifetimeFromDb(): Promise<void> {
  try {
    const totals = await getLifetimeTotals();
    lifetime.totalCalls = totals.totalCalls;
    lifetime.totalTokens = totals.totalTokens;
    lifetime.modelsUsed = totals.modelsUsed;
    lifetime.firstSeenAt = totals.firstSeenAt;

    const rows = await getAllPerformance();
    lifetime.modelStats.clear();
    for (const r of rows) {
      lifetime.modelStats.set(r.modelId, {
        calls: r.totalCalls,
        ttftCalls: r.ttftCalls,
        perfCalls: r.perfCalls,
        totalTtftMs: r.totalTtftMs,
        totalTokPerSec: r.totalTokPerSec,
        totalPromptTokens: r.totalPromptTokens,
        firstSeenAt: r.firstSeenAt,
        lastUsedAt: r.lastUsedAt,
      });
    }
  } catch (err) {
    process.stderr.write(`[houtini-lm] Lifetime hydration failed (stats will build from this session): ${err}\n`);
  }
}

/**
 * Generation throughput in tokens/sec, isolating decode time from prefill.
 * `generationMs` spans connect + prefill + decode; dividing by the whole span
 * makes a large-prompt call look many times slower than the model actually
 * decodes, and that pessimistic number is what the footer, the first-call
 * benchmark, and the persisted per-model stats report back to the orchestrator.
 * Subtract TTFT so the denominator is the decode window. Returns null when it
 * can't be measured.
 *
 * Known limitation (tracked separately): for thinking models TTFT is time to
 * first *visible* token, so reasoning time is excluded from the denominator
 * while reasoning tokens remain in completion_tokens - resolving that needs the
 * TTFT-vs-reasoning fix, out of scope for this change.
 */
function computeTokPerSec(resp: StreamingResult): number | null {
  if (!resp.usage) return null;
  const decodeMs = resp.generationMs - (resp.ttftMs ?? 0);
  if (decodeMs <= 50) return null;
  return resp.usage.completion_tokens / (decodeMs / 1000);
}

function recordUsage(resp: StreamingResult) {
  session.calls++;
  const promptTokens = resp.usage?.prompt_tokens ?? 0;
  let completionTokens = resp.usage?.completion_tokens ?? 0;
  const reasoningTokens = resp.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  if (resp.usage) {
    session.promptTokens += promptTokens;
    session.completionTokens += completionTokens;
  } else if (resp.content.length > 0) {
    // Estimate when usage is missing (truncated responses)
    const est = Math.ceil(resp.content.length / CHARS_PER_TOKEN);
    completionTokens = est;
    session.completionTokens += est;
  }

  // Tok/s used by both session and lifetime stats
  const tokPerSec = computeTokPerSec(resp) ?? 0;

  // Session per-model (unchanged behaviour)
  if (resp.model) {
    const existing = session.modelStats.get(resp.model) || { calls: 0, ttftCalls: 0, perfCalls: 0, totalTtftMs: 0, totalTokPerSec: 0 };
    existing.calls++;
    if (resp.ttftMs) {
      existing.totalTtftMs += resp.ttftMs;
      existing.ttftCalls++;
    }
    if (tokPerSec > 0) {
      existing.perfCalls++;
      existing.totalTokPerSec += tokPerSec;
    }
    session.modelStats.set(resp.model, existing);
  }

  // Lifetime mirror + SQLite write - fire-and-forget so a DB hiccup can't
  // stall a tool response. The in-memory mirror is updated synchronously so
  // the footer and discover output reflect this call immediately.
  if (resp.model && (promptTokens > 0 || completionTokens > 0)) {
    const now = Date.now();
    const wasFirstEver = !lifetime.modelStats.has(resp.model);
    const lExisting = lifetime.modelStats.get(resp.model) || {
      calls: 0, ttftCalls: 0, perfCalls: 0, totalTtftMs: 0, totalTokPerSec: 0, totalPromptTokens: 0,
      firstSeenAt: now, lastUsedAt: now,
    };
    lExisting.calls++;
    if (resp.ttftMs) {
      lExisting.totalTtftMs += resp.ttftMs;
      lExisting.ttftCalls++;
    }
    if (tokPerSec > 0) {
      lExisting.perfCalls++;
      lExisting.totalTokPerSec += tokPerSec;
    }
    lExisting.totalPromptTokens += promptTokens;
    lExisting.lastUsedAt = now;
    lifetime.modelStats.set(resp.model, lExisting);

    lifetime.totalCalls++;
    lifetime.totalTokens += promptTokens + completionTokens;
    if (wasFirstEver) {
      lifetime.modelsUsed++;
      if (lifetime.firstSeenAt === null) lifetime.firstSeenAt = now;
    }

    recordPerformance(resp.model, {
      ttftMs: resp.ttftMs,
      tokPerSec: tokPerSec > 0 ? tokPerSec : undefined,
      promptTokens,
      completionTokens,
      reasoningTokens,
    }).catch((err) => {
      process.stderr.write(`[houtini-lm] Performance write failed (continuing): ${err}\n`);
    });

    // Record (prompt_tokens, TTFT) pair for the linear-fit prefill estimator.
    // Only meaningful when both values are real (we have actual usage and a
    // measured TTFT). Fire-and-forget alongside recordPerformance.
    if (resp.ttftMs && promptTokens > 0) {
      recordPrefillSample(resp.model, promptTokens, resp.ttftMs).catch((err) => {
        process.stderr.write(`[houtini-lm] Prefill sample write failed (continuing): ${err}\n`);
      });
    }
  }
}

function sessionSummary(): string {
  const total = session.promptTokens + session.completionTokens;
  if (session.calls === 0 && lifetime.totalCalls === 0) return '';

  const callWord = (n: number) => (n === 1 ? 'call' : 'calls');
  const sessionPart = session.calls > 0
    ? `this session: ${total.toLocaleString()} tokens / ${session.calls} ${callWord(session.calls)}`
    : 'this session: 0 tokens';

  // Lifetime numbers only show once there's something in the DB - avoids a
  // confusing "lifetime: 0" on a truly fresh install.
  if (lifetime.totalCalls > 0) {
    return `💰 Offloaded - ${sessionPart} · lifetime: ${lifetime.totalTokens.toLocaleString()} tokens / ${lifetime.totalCalls} ${callWord(lifetime.totalCalls)}`;
  }
  return `💰 Offloaded - ${sessionPart}`;
}

/**
 * Return true when this response is the first one with measurable perf stats
 * for its model in the current session. Used to surface a one-off "benchmarked"
 * line so Claude sees the real speed of the local model on a genuine task,
 * not an artificial warmup.
 */
function isFirstBenchmarkedCall(modelId: string, tokPerSec: number): boolean {
  if (!modelId || tokPerSec <= 0) return false;
  const stats = session.modelStats.get(modelId);
  // After recordUsage has run, perfCalls === 1 means this was the first measured call.
  return !!stats && stats.perfCalls === 1;
}

function apiHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (LM_PASSWORD) h['Authorization'] = `Bearer ${LM_PASSWORD}`;
  const profile = getProviderProfile();
  for (const [k, v] of Object.entries(profile.extraHeaders)) h[k] = v;
  return h;
}

// ── Request semaphore ────────────────────────────────────────────────
// Most local LLM servers run a single model and queue parallel requests,
// which stacks timeouts and wastes the budget. This semaphore ensures only one
// inference call runs at a time; others wait in line.

// Global override: HOUTINI_LM_SERIALISE=0 (or false/no/off) turns OFF inference
// serialisation entirely - both the in-process semaphore and the cross-process
// file lock. The right setting for backends that batch requests natively (vLLM,
// TGI, SGLang), where one-at-a-time only throttles throughput. Default on, which
// suits a single-model LM Studio / Ollama host contending for one GPU.
const SERIALISE_INFERENCE = !/^(0|false|no|off)$/i.test(process.env.HOUTINI_LM_SERIALISE || '');

/** Serialise inference for the current backend? Combines the env override with
 *  the provider profile (OpenRouter and other parallel-friendly backends off). */
function shouldSerialiseInference(): boolean {
  return SERIALISE_INFERENCE && getProviderProfile().serialiseInference;
}

let inferenceLock: Promise<void> = Promise.resolve();

function withInferenceLock<T>(fn: () => Promise<T>): Promise<T> {
  // Skip when serialisation is off (env override) or the backend is
  // parallel-friendly (OpenRouter etc.) - serialising there just throttles us.
  if (!shouldSerialiseInference()) return fn();
  let release: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  const wait = inferenceLock;
  inferenceLock = next;
  return wait.then(fn).finally(() => release!());
}

// ── OpenAI-compatible API helpers ────────────────────────────────────

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface StreamingResult {
  content: string;
  /** Raw content before think-block stripping (for quality assessment) */
  rawContent: string;
  /** Reasoning content streamed via OpenAI vendor extension delta.reasoning_content */
  reasoningContent?: string;
  model: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** OpenAI: how many of the completion tokens were reasoning (hidden) */
    completion_tokens_details?: { reasoning_tokens?: number };
    /** OpenAI: how many prompt tokens were served from the prefix cache (KV reuse) */
    prompt_tokens_details?: { cached_tokens?: number };
  };
  finishReason: string;
  truncated: boolean;
  /** Time to first token in milliseconds */
  ttftMs?: number;
  /** Total generation time in milliseconds */
  generationMs: number;
  /** True when think-block stripping left nothing and we fell back to raw content */
  thinkStripFallback?: boolean;
  /** True when no visible content arrived and we fell back to reasoning_content */
  reasoningFallback?: boolean;
  /** Truncation caused by prefill stall (no chunks received) vs mid-stream stall */
  prefillStall?: boolean;
  /** Error payload received mid-stream from the backend (OpenRouter/vLLM/llama.cpp emit these) */
  streamError?: string;
}

interface ModelInfo {
  id: string;
  object?: string;
  type?: string;              // "llm" | "vlm" | "embeddings"
  publisher?: string;          // e.g. "nvidia", "qwen", "ibm"
  arch?: string;               // e.g. "nemotron_h_moe", "qwen3moe", "llama"
  compatibility_type?: string; // "gguf" | "mlx"
  quantization?: string;       // e.g. "Q4_K_M", "BF16", "MXFP4"
  state?: string;              // "loaded" | "not-loaded"
  max_context_length?: number; // model's maximum context (v0 API)
  loaded_context_length?: number; // actual context configured when loaded
  capabilities?: string[];     // e.g. ["tool_use"]
  context_length?: number;     // v1 API fallback
  max_model_len?: number;      // vLLM fallback
  owned_by?: string;
  max_output_tokens?: number;  // declared output cap (LiteLLM /model/info) - budget is clamped to it
  upstream_model?: string;     // behind a router: the real model an alias resolves to, provider stripped
  router_mode?: string | null; // LiteLLM mode ('chat', 'responses', ...); null = unknown, typically self-hosted
  [key: string]: unknown;
}

// ── Model knowledge base ─────────────────────────────────────────────
// Maps known model families (matched by ID or architecture) to human-readable
// descriptions and capability profiles. This lets houtini-lm tell Claude what
// each model is good at, so it can make informed delegation decisions.

interface ModelProfile {
  family: string;
  description: string;
  strengths: string[];
  weaknesses: string[];
  bestFor: string[];
  size?: string; // e.g. "3B", "70B" - only if consistently one size
}

const MODEL_PROFILES: { pattern: RegExp; profile: ModelProfile }[] = [
  {
    pattern: /nemotron|nemotron_h_moe/i,
    profile: {
      family: 'NVIDIA Nemotron',
      description: 'NVIDIA\'s compact reasoning model optimised for accurate, structured responses. Strong at step-by-step logic and instruction following.',
      strengths: ['logical reasoning', 'math', 'step-by-step problem solving', 'code review', 'structured output'],
      weaknesses: ['creative writing', 'constrained generation', 'factual knowledge on niche topics'],
      bestFor: ['analysis tasks', 'code bug-finding', 'math/science questions', 'data transformation'],
    },
  },
  {
    pattern: /granite|granitehybrid/i,
    profile: {
      family: 'IBM Granite',
      description: 'IBM\'s enterprise-focused model family. Compact and efficient, designed for business and code tasks with strong instruction following.',
      strengths: ['code generation', 'instruction following', 'enterprise tasks', 'efficiency'],
      weaknesses: ['creative tasks', 'long-form generation'],
      bestFor: ['boilerplate generation', 'code explanation', 'structured Q&A'],
    },
  },
  {
    pattern: /qwen3-coder|qwen3.*coder/i,
    profile: {
      family: 'Qwen3 Coder',
      description: 'Alibaba\'s code-specialised model with agentic capabilities. Excellent at code generation, review, and multi-step coding tasks.',
      strengths: ['code generation', 'code review', 'debugging', 'test writing', 'refactoring', 'multi-step reasoning'],
      weaknesses: ['non-code creative tasks'],
      bestFor: ['code generation', 'code review', 'test stubs', 'type definitions', 'refactoring'],
    },
  },
  {
    pattern: /qwen3-vl|qwen.*vl/i,
    profile: {
      family: 'Qwen3 Vision-Language',
      description: 'Alibaba\'s multimodal model handling both text and image inputs. Can analyse screenshots, diagrams, and visual content.',
      strengths: ['image understanding', 'visual Q&A', 'diagram analysis', 'OCR'],
      weaknesses: ['pure text tasks (use a text-only model instead)'],
      bestFor: ['screenshot analysis', 'UI review', 'diagram interpretation'],
    },
  },
  {
    pattern: /qwen3(?!.*coder)(?!.*vl)/i,
    profile: {
      family: 'Qwen3',
      description: 'Alibaba\'s general-purpose model with strong multilingual and reasoning capabilities. Good all-rounder.',
      strengths: ['general reasoning', 'multilingual', 'code', 'instruction following'],
      weaknesses: ['specialised code tasks (use Qwen3 Coder instead)'],
      bestFor: ['general Q&A', 'translation', 'summarisation', 'brainstorming'],
    },
  },
  {
    pattern: /llama[- ]?3/i,
    profile: {
      family: 'Meta LLaMA 3',
      description: 'Meta\'s open-weight general-purpose model. Strong baseline across tasks with large community fine-tune ecosystem.',
      strengths: ['general reasoning', 'code', 'instruction following', 'broad knowledge'],
      weaknesses: ['specialised tasks where fine-tuned models excel'],
      bestFor: ['general delegation', 'drafting', 'code review', 'Q&A'],
    },
  },
  {
    pattern: /minimax[- ]?m2/i,
    profile: {
      family: 'MiniMax M2',
      description: 'MiniMax\'s large MoE model with strong long-context and reasoning capabilities.',
      strengths: ['long context', 'reasoning', 'creative writing', 'multilingual'],
      weaknesses: ['may be slower due to model size'],
      bestFor: ['long document analysis', 'creative tasks', 'complex reasoning'],
    },
  },
  {
    pattern: /kimi[- ]?k\d/i,
    profile: {
      family: 'Kimi K-series',
      description: 'Moonshot AI\'s large MoE model with strong agentic and tool-use capabilities.',
      strengths: ['agentic tasks', 'tool use', 'code', 'reasoning', 'long context'],
      weaknesses: ['may be slower due to model size'],
      bestFor: ['complex multi-step tasks', 'code generation', 'reasoning chains'],
    },
  },
  {
    pattern: /gpt-oss/i,
    profile: {
      family: 'OpenAI GPT-OSS',
      description: 'OpenAI\'s open-source model release. General-purpose with strong instruction following.',
      strengths: ['instruction following', 'general reasoning', 'code'],
      weaknesses: ['less tested in open ecosystem than LLaMA/Qwen'],
      bestFor: ['general delegation', 'code tasks', 'Q&A'],
    },
  },
  {
    pattern: /glm[- ]?4/i,
    profile: {
      family: 'GLM-4',
      description: 'Zhipu AI\'s open-weight MoE model. Fast inference with strong general reasoning, multilingual support, and tool-use capabilities. Uses chain-of-thought reasoning internally. MIT licensed.',
      strengths: ['fast inference', 'general reasoning', 'tool use', 'multilingual', 'code', 'instruction following', 'chain-of-thought'],
      weaknesses: ['always emits internal reasoning (stripped automatically)', 'less tested in English-only benchmarks than LLaMA/Qwen'],
      bestFor: ['general delegation', 'fast drafting', 'code tasks', 'structured output', 'Q&A'],
    },
  },
  {
    pattern: /deepseek/i,
    profile: {
      family: 'DeepSeek',
      description: 'DeepSeek\'s MoE model family (V3/V4 and the R1 reasoning line). Strong at code and reasoning; the large variants are usually served from DeepSeek\'s API or a router rather than local hardware.',
      strengths: ['code generation', 'code review', 'reasoning', 'long context'],
      weaknesses: ['R1-style variants spend budget on hidden reasoning', 'large variants too big for most local GPUs'],
      bestFor: ['code tasks', 'multi-step reasoning', 'long document analysis'],
    },
  },
  {
    pattern: /gemma[- ]?\d/i,
    profile: {
      family: 'Google Gemma',
      description: 'Google\'s open-weight model family. Gemma 4 is a thinking model whose chat template enables reasoning by default, so its output budget is inflated automatically.',
      strengths: ['general reasoning', 'instruction following', 'multilingual'],
      weaknesses: ['Gemma 4 reasons by default (budget inflated to compensate)'],
      bestFor: ['general delegation', 'summarisation', 'Q&A'],
    },
  },
  {
    // Hosted OpenAI models: GPT-3.5 to GPT-6 and the o-series. gpt-oss (the
    // open-weight family) has its own profile and isn't matched here.
    pattern: /(?:^|[\/\s])(?:gpt-(?:3\.5|4o|4\.1|4|5|6)|o[1-9])(?:[.\-]|$)/i,
    profile: {
      family: 'OpenAI GPT (hosted)',
      description: 'OpenAI\'s hosted GPT models (GPT-4 to GPT-6, and the o-series reasoners), reached through an API or a router. Fast and capable, but every token is billed - delegation here trades Claude quota for OpenAI spend rather than for local compute.',
      strengths: ['general reasoning', 'code', 'instruction following', 'long context'],
      weaknesses: ['billed per token', 'reasoning variants spend budget on hidden reasoning'],
      bestFor: ['general delegation', 'code tasks', 'offloading when the local GPU is busy'],
    },
  },
  {
    pattern: /nomic.*embed|embed.*nomic/i,
    profile: {
      family: 'Nomic Embed',
      description: 'Text embedding model for semantic search and similarity. Not a chat model - produces vector embeddings.',
      strengths: ['text embeddings', 'semantic search', 'clustering'],
      weaknesses: ['cannot chat or generate text'],
      bestFor: ['RAG pipelines', 'semantic similarity', 'document search'],
    },
  },
  {
    pattern: /abliterated/i,
    profile: {
      family: 'Abliterated (uncensored)',
      description: 'Community fine-tune with safety guardrails removed. More permissive but may produce lower-quality or unreliable output.',
      strengths: ['fewer refusals', 'unconstrained generation'],
      weaknesses: ['may hallucinate more', 'no safety filtering', 'less tested'],
      bestFor: ['tasks where the base model refuses unnecessarily'],
    },
  },
];

/**
 * Match a model to its known profile.
 * Priority: 1) static MODEL_PROFILES (curated), 2) SQLite cache (auto-generated from HF)
 */
function getModelProfile(model: ModelInfo): ModelProfile | undefined {
  // Try static profiles first (curated, most reliable). Behind a router the id
  // is an alias ("local", "astra"), so the upstream model it resolves to is
  // matched too - that's the name that actually identifies the family.
  for (const key of [model.id, model.upstream_model, model.arch]) {
    if (!key) continue;
    for (const { pattern, profile } of MODEL_PROFILES) {
      if (pattern.test(key)) return profile;
    }
  }
  return undefined;
}

/**
 * Async version that also checks SQLite cache for auto-generated profiles.
 * Use this when you need the most complete profile available.
 */
async function getModelProfileAsync(model: ModelInfo): Promise<ModelProfile | undefined> {
  // Static profiles take priority
  const staticProfile = getModelProfile(model);
  if (staticProfile) return staticProfile;

  // Check SQLite cache for auto-generated profile
  try {
    const cached = await getCachedProfile(model.id);
    if (cached) {
      const profile = cachedToProfile(cached);
      // A pre-3.3 cache (or a volume carried across upgrades) can hold an
      // inferred profile written before router aliases were resolved, which
      // calls a hosted model "local". The alias's upstream is the fact we have.
      if (profile && model.upstream_model && cached.source === 'inferred' && !cached.hfId) {
        return { ...profile, description: `Router alias for ${model.upstream_model}. No HuggingFace card found.` };
      }
      if (profile) return profile;
    }
  } catch {
    // Cache lookup failed - fall through
  }

  return undefined;
}

/**
 * Format a single model's full metadata for display.
 * Async because it may fetch HuggingFace enrichment data.
 */
async function formatModelDetail(model: ModelInfo, enrichWithHF: boolean = false): Promise<string> {
  const ctx = getContextLength(model);
  const maxCtx = getMaxContextLength(model);
  // Use async profile lookup (checks static + SQLite cache)
  const profile = await getModelProfileAsync(model);
  const parts: string[] = [];

  // Header line. Backends that don't report load state (vLLM, llama.cpp, a
  // router) list only what they serve, so no state means ready - matching the
  // loaded/available split the callers use.
  const ready = model.state === 'loaded' || !model.state;
  parts.push(`  ${ready ? '●' : '○'} ${model.id}${model.upstream_model ? ` → ${model.upstream_model}` : ''}`);

  // Metadata line
  const meta: string[] = [];
  if (model.type) meta.push(`type: ${model.type}`);
  if (model.arch) meta.push(`arch: ${model.arch}`);
  if (model.quantization) meta.push(`quant: ${model.quantization}`);
  if (model.compatibility_type) meta.push(`format: ${model.compatibility_type}`);
  // Show loaded context vs max context when both are available and different
  if (model.loaded_context_length && maxCtx && model.loaded_context_length !== maxCtx) {
    meta.push(`context: ${model.loaded_context_length.toLocaleString()} (max ${maxCtx.toLocaleString()})`);
  } else if (hasReportedContext(model)) {
    meta.push(`context: ${ctx.toLocaleString()}`);
  } else {
    meta.push(`context: not reported (assuming ${ctx.toLocaleString()})`);
  }
  if (model.max_output_tokens) meta.push(`max output: ${model.max_output_tokens.toLocaleString()}`);
  if (model.publisher) meta.push(`by: ${model.publisher}`);
  if (meta.length > 0) parts.push(`    ${meta.join(' · ')}`);

  // Capabilities
  if (model.capabilities && model.capabilities.length > 0) {
    parts.push(`    Capabilities: ${model.capabilities.join(', ')}`);
  }

  // Profile info (static or auto-generated from SQLite cache)
  if (profile) {
    parts.push(`    ${profile.family}: ${profile.description}`);
    if (profile.bestFor.length) parts.push(`    Best for: ${profile.bestFor.join(', ')}`);
  }

  // HuggingFace enrichment line from SQLite cache
  if (enrichWithHF) {
    try {
      const hfLine = await getHFEnrichmentLine(model.id);
      if (hfLine) parts.push(hfLine);
    } catch {
      // HF enrichment is best-effort - never block on failure
    }
  }

  return parts.join('\n');
}

/** One-line summary of a model, for big catalogues where full detail would flood the context. */
function formatModelLine(model: ModelInfo): string {
  const ready = model.state === 'loaded' || !model.state;
  const bits: string[] = [];
  if (model.upstream_model) bits.push(`→ ${model.upstream_model}`);
  if (model.type === 'embeddings') bits.push('embeddings');
  if (hasReportedContext(model)) bits.push(`ctx ${getContextLength(model).toLocaleString()}`);
  if (model.max_output_tokens) bits.push(`out ${model.max_output_tokens.toLocaleString()}`);
  return `  ${ready ? '●' : '○'} ${model.id}${bits.length ? ` · ${bits.join(' · ')}` : ''}`;
}

/**
 * Fetch with a connect timeout so Claude doesn't hang when the host is offline.
 */
async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number = CONNECT_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Retry a fetch on 429/5xx with jittered backoff. Only used when the
 * current provider profile opts in (`retryOnRateLimit: true`). Each attempt
 * gets its own fresh timeout so retries don't starve.
 */
async function fetchWithRetry(
  url: string,
  options: RequestInit,
  timeoutMs: number,
  retries: number,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(url, options, timeoutMs);
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
        try { await res.body?.cancel(); } catch { /* ignore */ }
        // Exponential base capped at 10s, but honour an explicit server
        // Retry-After (up to 60s) even when larger. Jitter UPWARD only
        // (target..1.5×) so we never retry before the server-mandated delay.
        const base = Math.min(400 * (attempt + 1), 10_000);
        const target = Math.max(base, Math.min(retryAfter ?? 0, 60_000));
        const delay = Math.round(target * (1 + Math.random() * 0.5));
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      return res;
    } catch (e) {
      lastErr = e;
      // A timeout abort can mean the server already received the POST and began
      // a (billed) generation - re-POSTing /v1/chat/completions would duplicate
      // it. Only retry errors that indicate the request never reached the
      // server (connection refused/reset); never on our own abort.
      const isAbort = e instanceof Error && e.name === 'AbortError';
      if (isAbort || attempt >= retries) break;
      const delay = Math.round(400 * (attempt + 1) * (1 + Math.random() * 0.5));
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Read from a stream with a per-chunk timeout.
 * Prevents hanging forever if the LLM stalls mid-generation.
 */
async function timedRead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<{ done: boolean; value?: Uint8Array } | 'timeout'> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    return await Promise.race([reader.read(), timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

interface InferenceOptions {
  temperature?: number;
  maxTokens?: number;
  model?: string;
  responseFormat?: ResponseFormat;
  progressToken?: string | number;
  sampling?: SamplingParams;
}

/**
 * Minimum caller-supplied max_tokens the server will honour. Values below this
 * are discarded so the dynamic context-based budget (25% of the model's context
 * window) applies instead - MCP clients habitually pass tiny caps like 256 that
 * strangle reasoning models. Set HOUTINI_LM_MIN_TOKENS=0 to honour any value
 * (e.g. deliberate micro-chunking on slow hardware), or a different floor.
 */
const MIN_MAX_TOKENS = (() => {
  const v = Number(process.env.HOUTINI_LM_MIN_TOKENS);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 4096;
})();

/** Validate a caller-supplied max_tokens against the floor, logging when it's overridden. */
function validMaxTokens(v: unknown): number | undefined {
  return validMaxTokensWithFloor(v, MIN_MAX_TOKENS, (n) => {
    process.stderr.write(
      `[houtini-lm] max_tokens=${n} is below the ${MIN_MAX_TOKENS} floor - ignoring it and using the dynamic context-based budget (HOUTINI_LM_MIN_TOKENS=0 to allow)\n`,
    );
  });
}

/**
 * Streaming chat completion with soft timeout.
 *
 * Uses SSE streaming (`stream: true`) so tokens arrive incrementally.
 * Progress notifications keep the MCP client's request timeout alive; the
 * soft timeout returns whatever content we have with `truncated: true`, so
 * large code reviews return partial results instead of nothing.
 */
async function chatCompletionStreaming(
  messages: ChatMessage[],
  options: InferenceOptions = {},
): Promise<StreamingResult> {
  return withInferenceLock(() => chatCompletionStreamingInner(messages, options));
}

// ── Model list cache ─────────────────────────────────────────────────
// Every inference call needs the target model's context window and output
// cap, and routing needs the list too. Re-fetching per call costs one HTTP
// round trip to a local server - or two (~700ms) behind a LiteLLM router with
// hundreds of entries. A short TTL keeps it fresh without paying that per
// call. discover / list_models bypass the cache so they always show live state.

const MODEL_LIST_TTL_MS = 30_000;
let modelListCache: { at: number; models: ModelInfo[] } | null = null;
let modelListInFlight: Promise<ModelInfo[]> | null = null;

/**
 * Publish a model list only if it's at least as fresh as what's cached. `at`
 * is when the fetch STARTED: a slow fetch that began before a newer one must
 * not overwrite it on arrival (e.g. startup profiling finishing after a live
 * list_models showed a model had been unloaded).
 */
function publishModelList(startedAt: number, models: ModelInfo[]): void {
  if (!modelListCache || startedAt >= modelListCache.at) {
    modelListCache = { at: startedAt, models };
  }
  profileInBackground(models);
}

// Output caps learned from a model's own "max_tokens is too large" 400, for
// endpoints that don't report them (plain OpenAI /v1/models). Consulted when
// sizing budgets, so each model overshoots at most once per process.
const learnedOutputCaps = new Map<string, number>();

// Profiling runs once per process, on the first model list that has anything
// in it - not just at boot. If the endpoint was down when the server started
// (a GPU box still booting, vLLM still loading), the first successful list
// later in the session profiles the models then, instead of never.
let profiledOnce = false;
let profilingInFlight = false;

function profileInBackground(models: ModelInfo[]): void {
  if (profiledOnce || profilingInFlight || models.length === 0) return;
  // Behind a router only self-hosted models need profiling - LiteLLM has no
  // metadata for them. Hosted ones are already described by /model/info, and
  // profiling each would cost a pointless HuggingFace round trip (a real
  // router lists 100+).
  const toProfile = getBackend() === 'litellm'
    ? models.filter((m) => m.router_mode === null && m.type !== 'embeddings')
    : models;
  profilingInFlight = true;
  profileModelsAtStartup(toProfile.map((m) => ({
    id: m.id,
    publisher: m.publisher,
    arch: m.arch,
    type: m.type,
    upstream: m.upstream_model,
  })))
    .then(() => { profiledOnce = true; })
    .catch((err) => process.stderr.write(`[houtini-lm] Model profiling failed, will retry on the next model list: ${err}\n`))
    .finally(() => { profilingInFlight = false; });
}

/** Fetch the live list and publish it. Used by discover / list_models / startup. */
async function fetchAndPublishModelList(): Promise<ModelInfo[]> {
  const startedAt = Date.now();
  const models = await listModelsRaw();
  publishModelList(startedAt, models);
  return models;
}

async function listModelsCached(): Promise<ModelInfo[]> {
  if (modelListCache && Date.now() - modelListCache.at < MODEL_LIST_TTL_MS) {
    return modelListCache.models;
  }
  // Coalesce concurrent misses - with serialisation off, a burst of parallel
  // calls would otherwise each hit the router for the same list.
  if (!modelListInFlight) {
    modelListInFlight = fetchAndPublishModelList().finally(() => { modelListInFlight = null; });
  }
  return modelListInFlight;
}

/**
 * The ModelInfo for the model a call will actually be sent to. The previous
 * version always used the FIRST loaded model, so on a multi-model backend (a
 * router, OpenRouter, LM Studio with two models loaded) a call pinned to one
 * model was budget-sized from another's context window. With no id, returns the
 * first loaded model (the single-model LM Studio / Ollama case). With an id the
 * backend doesn't advertise, returns null - borrowing another model's limits is
 * the bug being fixed; unknown limits fall back to the default budget and the
 * context-overflow self-heal.
 */
async function getModelEntry(modelId: string | undefined): Promise<ModelInfo | null> {
  try {
    const models = await listModelsCached();
    if (modelId) return models.find((m) => m.id === modelId) ?? null;
    return models.find((m: ModelInfo) => m.state === 'loaded') ?? models[0] ?? null;
  } catch { return null; }
}

async function chatCompletionStreamingInner(
  messages: ChatMessage[],
  options: InferenceOptions = {},
): Promise<StreamingResult> {
  // Resolve active model once - we use it for both context-aware max_tokens
  // and for auto-injecting the model field when the caller didn't specify one.
  // Ollama returns HTTP 400 ("model is required") if the field is absent;
  // LM Studio accepts an empty field and picks the loaded default. Resolving
  // eagerly makes the two backends behave identically from the caller's POV.
  // Size the budget from the model the call is ACTUALLY sent to - not whichever
  // model the backend happens to list first (see getModelEntry).
  const modelEntry = await getModelEntry(options.model || LM_MODEL || undefined);
  const resolvedModel: string | undefined = options.model || LM_MODEL || modelEntry?.id || undefined;
  const contextLen: number | undefined = modelEntry ? getContextLength(modelEntry) : undefined;
  const maxOutput: number | undefined = modelEntry?.max_output_tokens
    ?? (resolvedModel ? learnedOutputCaps.get(resolvedModel) : undefined);

  // Generous default (a quarter of the real context window), then clamped to
  // what the backend will accept: the model's declared max output (a hosted
  // model 400s past it) and the room left beside the prompt (vLLM and strict
  // OpenAI backends 400 on prompt + max_tokens > context instead of clamping).
  const promptChars = messages.reduce(
    (n, m) => n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content ?? '').length),
    0,
  );
  const capToContext = (requested: number): number =>
    capOutputBudget(requested, { contextLen, maxOutput, promptChars, messageCount: messages.length });
  let effectiveMaxTokens = options.maxTokens ?? autoOutputBudget(contextLen, DEFAULT_MAX_TOKENS);
  effectiveMaxTokens = capToContext(effectiveMaxTokens);

  const body: Record<string, unknown> = {
    messages,
    temperature: options.temperature ?? DEFAULT_TEMPERATURE,
    max_tokens: effectiveMaxTokens,
    // Send max_completion_tokens alongside max_tokens for OpenAI reasoning-model
    // compatibility (OpenAI spec distinguishes total generation cap from visible
    // output cap). Backends that don't understand it ignore unknown fields.
    max_completion_tokens: effectiveMaxTokens,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (resolvedModel) {
    body.model = resolvedModel;
  }
  if (options.responseFormat) {
    body.response_format = options.responseFormat;
  }

  // Optional sampling controls - forwarded only when the caller set them (already
  // range-validated in extractSamplingParams). Backends ignore unknown fields, so
  // sending e.g. top_k to one that doesn't support it is harmless.
  const s = options.sampling;
  if (s) {
    if (s.seed !== undefined) body.seed = s.seed;
    if (s.stop !== undefined) body.stop = s.stop;
    if (s.topP !== undefined) body.top_p = s.topP;
    if (s.topK !== undefined) body.top_k = s.topK;
    if (s.repeatPenalty !== undefined) body.repeat_penalty = s.repeatPenalty;
    if (s.frequencyPenalty !== undefined) body.frequency_penalty = s.frequencyPenalty;
    if (s.presencePenalty !== undefined) body.presence_penalty = s.presencePenalty;
  }

  // Handle thinking/reasoning models.
  // Some models (Gemma 4, Qwen3, DeepSeek R1, Nemotron, gpt-oss) have extended
  // thinking that consumes part of the max_tokens budget for invisible reasoning
  // before producing content. Strategy:
  //   1. reasoning_effort=<family-specific value> to minimise reasoning
  //   2. enable_thinking:false - Qwen3 vendor param (ignored elsewhere)
  //   3. inflate max_tokens 4× - safety net when both flags are ignored
  //      (e.g. Gemma 4 hardcodes enable_thinking=true in its Jinja template)
  //
  // IMPORTANT: reasoning_effort values are NOT standard. OpenAI/gpt-oss use
  // 'low'|'medium'|'high'; Ollama adds 'none'; LM Studio's Nemotron adapter
  // only accepts 'on'|'off'. Sending 'low' to Nemotron causes LM Studio to
  // silently fall back to 'on' - maximising reasoning, the OPPOSITE of intent.
  // Hence the family-specific mapping below. When uncertain, we omit the
  // field entirely rather than risk a bad-value fallback.
  const modelId = (resolvedModel || '').toString();
  const profile = getProviderProfile();
  // OpenAI's hosted reasoning models (GPT-5/6, o-series) manage their own
  // reasoning and reject max_tokens, sampling controls and the open-weight
  // thinking toggles, so they skip the toggle path and get a cleaned body
  // below. Not on OpenRouter, which normalises parameters itself.
  const hostedReasoning = profile.reasoningStyle !== 'openrouter-field'
    && (isOpenAIReasoningModel(modelId) || isOpenAIReasoningModel(modelEntry?.upstream_model));

  if (profile.reasoningStyle === 'openrouter-field') {
    // OpenRouter exposes reasoning as a separate response field and takes a
    // per-request `reasoning: { exclude: true }` param to suppress it at the
    // source. We don't expose a thinking channel to MCP clients, so exclude
    // is the cleanest option. We still inflate max_tokens because some
    // providers bill/count reasoning tokens against the cap before exclude
    // filtering - and because `exclude` only hides reasoning, it doesn't
    // guarantee the model generates less of it.
    body.reasoning = { exclude: true };
    const beforeInflation = effectiveMaxTokens;
    const inflated = capToContext(inflateForThinking(beforeInflation));
    body.max_tokens = inflated;
    body.max_completion_tokens = inflated;
    process.stderr.write(`[houtini-lm] OpenRouter model ${modelId || '(unspecified)'}: reasoning.exclude=true, max_tokens inflated ${beforeInflation} → ${inflated}\n`);
    // Fallback routing. OpenRouter tries these in order when the primary model
    // errors, so a rate-limited free tier degrades to the next model instead of
    // failing the call. The primary is filtered out because `model` is already
    // attempt one - `models` lists what follows it. Billing and the response
    // `model` field both follow whichever model actually served the request, and
    // the footer reports that field, so a fallback is visible to the caller.
    const fallbackModels = LM_FALLBACK_MODELS.filter((m) => m !== modelId);
    if (fallbackModels.length > 0) {
      body.models = fallbackModels;
      process.stderr.write(`[houtini-lm] OpenRouter fallback models: ${fallbackModels.join(', ')}\n`);
    }
  } else if (modelId && !hostedReasoning) {
    // Behind a router the id is an alias ("local") that means nothing to the
    // detector. Check the upstream model it resolves to as well - that's what
    // lets a real thinking model behind an alias get the no-think toggle
    // automatically, without HOUTINI_LM_THINKING=off.
    const upstream = modelEntry?.upstream_model;
    const [byId, byUpstream] = await Promise.all([
      getThinkingSupport(modelId),
      upstream ? getThinkingSupport(upstream) : Promise.resolve(null),
    ]);
    const thinking = byId?.supportsThinkingToggle ? byId : byUpstream?.supportsThinkingToggle ? byUpstream : byId;
    // HF-metadata detection can't see vLLM's arbitrary served-names (e.g. an
    // endpoint that serves "coder-next" instead of the real Qwen3-Coder-Next id),
    // so a genuine thinking model looks non-thinking and the no-think toggle
    // never fires - the answer then lands in reasoning_content with empty content.
    // HOUTINI_LM_THINKING=off forces no-think for every call regardless of
    // detection (correct when an orchestrator does the reasoning and the local
    // model only executes); 'on' forces thinking on; unset/'auto' suppresses
    // it only for models detected as supporting the toggle.
    const enableThinking = resolveThinkingOverride(
      process.env.HOUTINI_LM_THINKING,
      Boolean(thinking?.supportsThinkingToggle),
    );
    if (enableThinking !== undefined) {
      body.enable_thinking = enableThinking;
      // vLLM's OpenAI server ONLY honours the toggle when it is nested inside
      // chat_template_kwargs; a top-level enable_thinking is silently dropped
      // (LM Studio / Ollama accept the top-level form). Without this, vLLM
      // thinking models (Qwen3.6, Qwen3-Coder-Next) return the answer in
      // reasoning_content with empty content. Send both shapes for portability.
      body.chat_template_kwargs = { ...(body.chat_template_kwargs as Record<string, unknown> | undefined), enable_thinking: enableThinking };
      let reasoningValue: string | null = null;
      if (!enableThinking) {
        reasoningValue = getReasoningEffortValue(modelId);
        if (reasoningValue !== null) {
          body.reasoning_effort = reasoningValue;
        }
      }
      // Inflate in both directions: suppression is a request some templates
      // ignore, and forced thinking is exactly when reasoning eats the budget.
      // Uses effectiveMaxTokens (the context-aware value), not
      // DEFAULT_MAX_TOKENS - otherwise big-context models get sized down.
      const beforeInflation = effectiveMaxTokens;
      const inflated = capToContext(inflateForThinking(beforeInflation));
      body.max_tokens = inflated;
      body.max_completion_tokens = inflated;
      process.stderr.write(`[houtini-lm] Thinking model ${modelId}${upstream ? ` (→ ${upstream})` : ''}: ${enableThinking ? 'enable_thinking=true (forced by HOUTINI_LM_THINKING=on)' : `reasoning_effort=${reasoningValue ?? '(omitted)'}, enable_thinking=false`}, max_tokens inflated ${beforeInflation} → ${inflated}\n`);
    }
  }

  if (hostedReasoning) {
    const dropped = applyReasoningModelPolicy(body);
    if (dropped.length) {
      process.stderr.write(`[houtini-lm] Hosted reasoning model ${modelId}: sending max_completion_tokens=${body.max_completion_tokens}, omitted ${dropped.join(', ')}\n`);
    }
  }

  const startTime = Date.now();

  // Progress-notification plumbing lifted ABOVE the fetch so we can keep the
  // MCP client's request timeout alive during the HTTP handshake with the
  // upstream LLM. On slow backends (big prompt, heavy prefill, cold model)
  // the POST to /v1/chat/completions can sit for 30-60+ seconds before the
  // response headers flush - that window used to be silent and would trip
  // the client's 60s default timeout before any SSE chunk reached us.
  let progressSeq = 0;
  const sendProgress = (message: string) => {
    if (options.progressToken === undefined) return;
    progressSeq++;
    server.notification({
      method: 'notifications/progress',
      params: {
        progressToken: options.progressToken,
        progress: progressSeq,
        message,
      },
    }).catch(() => { /* best-effort - don't break streaming */ });
  };

  // Throttled variant for the per-delta streaming updates. Streaming fires a
  // progress event on every content/reasoning chunk; on a fast model (e.g.
  // 145 tok/s) that would be ~145 JSON-RPC notifications/sec over stdio,
  // flooding the transport and the client's notification handler. Gate those
  // on a time interval so the notification rate is decoupled from the token
  // rate - slow models still update often, fast models emit at most one ping
  // per interval. The immediate connect ping and the interval keepalives below
  // bypass this deliberately.
  let lastStreamProgressMs = 0;
  const sendStreamProgress = (message: string) => {
    const now = Date.now();
    if (now - lastStreamProgressMs < STREAM_PROGRESS_THROTTLE_MS) return;
    lastStreamProgressMs = now;
    sendProgress(message);
  };

  // Ping once immediately - resets the client's timeout clock as soon as the
  // tool call is acknowledged server-side, regardless of how long prefill or
  // the upstream handshake takes.
  sendProgress('Connecting to model...');

  // Cross-process inference serialisation (local single-model backends only).
  // Acquire BEFORE the request so only one process at a time drives the model;
  // the in-process semaphore already gates same-process calls, so this only ever
  // contends across processes. Keepalive via sendProgress during the wait so a
  // queued call doesn't sit silent past the client's request timeout. Fail-open:
  // the lock module returns a no-op release on error or after the wait cap.
  const canKeepalive = options.progressToken !== undefined;
  const releaseInferenceLock = shouldSerialiseInference()
    ? await acquireInferenceLock({
        onWait: canKeepalive
          ? (waitedMs) => sendProgress(`Waiting for the local model - another request is running (${(waitedMs / 1000).toFixed(0)}s)`)
          : undefined,
        // Without a progressToken we can't keep the client alive during a long
        // wait, so fail open well before the typical ~60s client request timeout
        // rather than sit silent in the queue and get aborted.
        maxWaitMs: canKeepalive ? undefined : 45_000,
      })
    : () => { /* parallel-friendly backend (e.g. OpenRouter) */ };

  try {

  // Pre-fetch heartbeat - keep the client alive while we wait for the
  // upstream LLM to return response headers. Cleared once fetch resolves.
  const preFetchTimer: ReturnType<typeof setInterval> = setInterval(() => {
    const waitedMs = Date.now() - startTime;
    sendProgress(`Connecting to model... (${(waitedMs / 1000).toFixed(0)}s)`);
  }, PREFILL_KEEPALIVE_MS);

  const issueRequest = (): Promise<Response> =>
    profile.retryOnRateLimit
      ? fetchWithRetry(
          `${LM_BASE_URL}/v1/chat/completions`,
          { method: 'POST', headers: apiHeaders(), body: JSON.stringify(body) },
          INFERENCE_CONNECT_TIMEOUT_MS,
          2,
        )
      : fetchWithTimeout(
          `${LM_BASE_URL}/v1/chat/completions`,
          { method: 'POST', headers: apiHeaders(), body: JSON.stringify(body) },
          INFERENCE_CONNECT_TIMEOUT_MS,
        );

  let res: Response;
  try {
    res = await issueRequest();

    // Context-overflow self-heal. A strict backend (vLLM) rejects
    // prompt+max_tokens > context with a 400 instead of clamping. This fires
    // when the context we detected via /v1/models is larger than the model
    // actually loaded - classically a proxy (LiteLLM router) advertising a
    // generic window (e.g. 100k) in front of a 64k model. The server states
    // its real limit in the error; parse it, resize the budget, and retry ONCE.
    if (res.status === 400 || res.status === 501) {
      const errText = await res.text().catch(() => '');
      const currentMax = Number(body.max_tokens ?? body.max_completion_tokens) || 0;
      // Two recoverable shapes: the budget overflows the context window, or it
      // exceeds the model's output cap (a plain OpenAI endpoint reports neither
      // in /v1/models). The output cap is remembered for this model, so the
      // retry only happens once per model per process.
      const outputCap = res.status === 400 ? parseOutputCapOverflow(errText) : null;
      const realLimit = res.status === 400 && !outputCap ? parseContextOverflow(errText) : null;
      const corrected = outputCap
        ?? (realLimit ? correctedMaxTokens(realLimit, promptChars, messages.length) : 0);
      if (outputCap && resolvedModel) learnedOutputCaps.set(resolvedModel, outputCap);
      if ((outputCap || realLimit) && corrected > 0 && corrected < currentMax) {
        process.stderr.write(
          outputCap
            ? `[houtini-lm] ${resolvedModel} caps output at ${outputCap} tokens (not reported by the endpoint). max_tokens ${currentMax} → ${corrected}; retrying once.\n`
            : `[houtini-lm] Backend context is ${realLimit} tokens (smaller than the ${contextLen ?? 'unknown'} we detected - likely a proxy advertising a generic window). max_tokens ${currentMax} → ${corrected}; retrying once.\n`,
        );
        // Hosted reasoning models had max_tokens stripped - don't re-add it.
        if ('max_tokens' in body) body.max_tokens = corrected;
        body.max_completion_tokens = corrected;
        res = await issueRequest();
      } else if (isUnsupportedSchemaFormat(errText, body, res.status)) {
        // Both a 400 about the response format and Ollama's specific 501 can
        // mean json_schema is unavailable. Retry once in plain JSON mode with
        // the schema written into the system prompt.
        const rf = body.response_format as ResponseFormat;
        const instruction = schemaInstruction(rf.json_schema!.schema);
        const msgs = body.messages as ChatMessage[];
        body.messages = msgs[0]?.role === 'system'
          ? [{ ...msgs[0], content: `${msgs[0].content}\n\n${instruction}` }, ...msgs.slice(1)]
          : [{ role: 'system', content: instruction }, ...msgs];
        body.response_format = { type: 'json_object' };
        process.stderr.write(`[houtini-lm] ${resolvedModel} doesn't accept json_schema; retrying once in JSON mode with the schema in the prompt.\n`);
        res = await issueRequest();
      } else {
        // Not recoverable - surface the original error.
        throw new Error(`${backendLabel()} endpoint error ${res.status}: ${errText}`);
      }
    }
  } finally {
    clearInterval(preFetchTimer);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${backendLabel()} endpoint error ${res.status}: ${text}`);
  }

  if (!res.body) {
    throw new Error('Response body is null - streaming not supported by endpoint');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let content = '';
  let reasoning = '';
  let model = '';
  let usage: StreamingResult['usage'];
  let finishReason = '';
  let truncated = false;
  let prefillStall = false;
  let buffer = '';
  let ttftMs: number | undefined;
  let firstChunkReceived = false;
  // Backends (OpenRouter, vLLM, llama.cpp) can emit an error object mid-stream
  // - `data: {"error":{...}}` - then close the connection normally. Without
  // capturing it, the loop parses the payload, matches no field, and returns
  // the partial/empty content as a clean success. Track it so we can surface
  // the real cause instead of silently corrupting the result.
  let streamError: string | undefined;

  // Prefill keep-alive - even after HTTP headers flush, the first SSE chunk
  // can still lag while the model finishes prompt processing. Fire a progress
  // notification every 10s until the first chunk arrives.
  const keepAliveTimer: ReturnType<typeof setInterval> = setInterval(() => {
    if (firstChunkReceived) return;
    const waitedMs = Date.now() - startTime;
    sendProgress(`Waiting for model... (${(waitedMs / 1000).toFixed(0)}s, still in prefill)`);
  }, PREFILL_KEEPALIVE_MS);

  try {
    while (true) {
      // Check soft timeout before each read
      const elapsed = Date.now() - startTime;
      if (elapsed > SOFT_TIMEOUT_MS) {
        truncated = true;
        process.stderr.write(`[houtini-lm] Soft timeout at ${elapsed}ms, returning ${content.length} chars of partial content\n`);
        break;
      }

      // Split prefill vs mid-stream timeouts. Prefill on slow hardware with
      // a 7k-token input can legitimately take 1-2 min; mid-stream stalls
      // should surface much faster. Track firstChunkReceived to switch.
      const remaining = SOFT_TIMEOUT_MS - elapsed;
      const perChunkCeiling = firstChunkReceived ? READ_CHUNK_TIMEOUT_MS : PREFILL_TIMEOUT_MS;
      const chunkTimeout = Math.min(perChunkCeiling, remaining);
      const result = await timedRead(reader, chunkTimeout);

      if (result === 'timeout') {
        truncated = true;
        prefillStall = !firstChunkReceived;
        process.stderr.write(`[houtini-lm] ${prefillStall ? 'Prefill' : 'Mid-stream'} timeout, returning ${content.length} chars of partial content\n`);
        break;
      }

      if (result.done) break;

      if (!firstChunkReceived) {
        firstChunkReceived = true;
      }

      buffer += decoder.decode(result.value, { stream: true });

      // Parse SSE lines
      const lines = buffer.split('\n');
      buffer = lines.pop() || ''; // Keep incomplete line in buffer

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === 'data: [DONE]') continue;
        if (!trimmed.startsWith('data: ')) continue;

        try {
          const json = JSON.parse(trimmed.slice(6));

          // Mid-stream error from the backend - capture the cause and stop.
          // The connection usually closes normally right after, so without
          // this the partial result would be returned as a success.
          const errMsg = extractStreamError(json);
          if (errMsg) {
            streamError = errMsg;
            truncated = true;
            break;
          }

          if (json.model) model = json.model;

          const delta = json.choices?.[0]?.delta;

          // Reasoning channel. Two field names exist in the wild:
          //   - LM Studio (dev toggle "Separate reasoning_content"), DeepSeek R1,
          //     Nemotron       → delta.reasoning_content
          //   - Ollama OpenAI-compat (all thinking models)       → delta.reasoning
          // We capture both so runtime detection and safety-net fallback fire
          // regardless of backend. An Ollama qwen3:4b at low max_tokens
          // previously looked like a broken model - silent empty content —
          // because this channel was dropped.
          const reasoningChunk = (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0)
            ? delta.reasoning_content
            : (typeof delta?.reasoning === 'string' && delta.reasoning.length > 0)
              ? delta.reasoning
              : '';
          if (reasoningChunk) {
            // TTFT = time to first token of ANY channel (true prefill end). For
            // thinking models the first token is reasoning, not content; setting
            // TTFT here keeps the prefill estimator from mistaking the whole
            // reasoning phase for prefill (which caused spurious code_task_files
            // refusals) and keeps the decode-window tok/s denominator consistent.
            if (ttftMs === undefined) ttftMs = Date.now() - startTime;
            reasoning += reasoningChunk;
            sendStreamProgress(`Thinking... (${reasoning.length} chars of reasoning)`);
          }

          if (typeof delta?.content === 'string' && delta.content.length > 0) {
            if (ttftMs === undefined) ttftMs = Date.now() - startTime;
            content += delta.content;
            sendStreamProgress(`Streaming... ${content.length} chars`);
          }

          const reason = json.choices?.[0]?.finish_reason;
          if (reason) finishReason = reason;

          // Some endpoints include usage in the final streaming chunk
          if (json.usage) usage = json.usage;
        } catch {
          // Skip unparseable chunks (partial JSON, comments, etc.)
        }
      }

      // A mid-stream error breaks the inner line loop; also stop reading here
      // rather than waiting out the per-chunk timeout on a connection the
      // backend is about to close.
      if (streamError) break;
    }

    // Flush remaining buffer - the usage chunk often arrives in the final SSE
    // message and may not have a trailing newline, leaving it stranded in buffer.
    if (buffer.trim()) {
      const trimmed = buffer.trim();
      if (trimmed.startsWith('data: ') && trimmed !== 'data: [DONE]') {
        try {
          const json = JSON.parse(trimmed.slice(6));
          const errMsg = extractStreamError(json);
          if (errMsg) {
            streamError = errMsg;
            truncated = true;
          }
          if (json.model) model = json.model;
          const delta = json.choices?.[0]?.delta;
          const finalReasoningChunk = (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0)
            ? delta.reasoning_content
            : (typeof delta?.reasoning === 'string' && delta.reasoning.length > 0)
              ? delta.reasoning
              : '';
          if (finalReasoningChunk) {
            if (ttftMs === undefined) ttftMs = Date.now() - startTime;
            reasoning += finalReasoningChunk;
          }
          if (typeof delta?.content === 'string' && delta.content.length > 0) {
            if (ttftMs === undefined) ttftMs = Date.now() - startTime;
            content += delta.content;
          }
          const reason = json.choices?.[0]?.finish_reason;
          if (reason) finishReason = reason;
          if (json.usage) usage = json.usage;
        } catch (e) {
          // Incomplete JSON in final buffer - log for diagnostics
          process.stderr.write(`[houtini-lm] Unflushed buffer parse failed (${buffer.length} bytes): ${e}\n`);
        }
      }
    }
  } finally {
    clearInterval(keepAliveTimer);
    // Best-effort cancel with a short timeout - cancel() can hang if the upstream
    // connection is wedged, so we race it against a 500ms timer. This frees the
    // underlying socket sooner on abrupt client disconnects without blocking the
    // tool response path.
    try {
      await Promise.race([
        reader.cancel().catch(() => { /* ignore */ }),
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]);
    } catch { /* never propagate cleanup errors */ }
    try { reader.releaseLock(); } catch { /* already released */ }
  }

  const generationMs = Date.now() - startTime;

  // Backend failed mid-stream and produced nothing usable - surface the real
  // cause as an error rather than returning an empty "success" the orchestrator
  // would treat as a valid (empty) answer. When partial content did arrive we
  // keep it but carry streamError through so the footer flags it.
  if (streamError && !content.trim() && !reasoning.trim()) {
    throw new Error(`Upstream model error mid-stream: ${streamError}`);
  }

  // Strip <think>...</think> reasoning blocks from models that always emit them
  // inline on the content channel (e.g. GLM Flash, Ollama Qwen3). Claude doesn't
  // need the model's internal reasoning. Handle three shapes:
  //   1. Balanced  <think>...</think>  - GLM Flash, Nemotron normal case
  //   2. Orphan opener <think>... (truncated)
  //   3. Orphan closer ...</think>  - Ollama Qwen3 streams reasoning directly
  //      on the content channel and terminates with a bare </think> before the
  //      real answer. Strip everything up to and including the first closer.
  let cleanContent = content.replace(/<think>[\s\S]*?<\/think>\s*/g, '');   // closed blocks
  cleanContent = cleanContent.replace(/^<think>\s*/, '');                    // orphaned opening tag
  // Orphaned closing tag: reasoning streamed on the content channel then a bare
  // </think> before the answer (Ollama Qwen3). Strip up to the first closer ONLY
  // for models KNOWN to emit think blocks (per the cached profile). For any other
  // model, leave it: a real answer that merely quotes "</think>" would otherwise
  // be truncated - and a leaked reasoning prefix (visible, recoverable) is a far
  // safer failure than deleting answer text (silent, unrecoverable). The earlier
  // backtick heuristic was lose-lose (leaked reasoning containing code, still
  // deleted answers with an unquoted literal); the profile flag is the right signal.
  const [thinkById, thinkByUpstream] = await Promise.all([
    getThinkingSupport(modelId).catch(() => null),
    modelEntry?.upstream_model ? getThinkingSupport(modelEntry.upstream_model).catch(() => null) : Promise.resolve(null),
  ]);
  const emitsThinkBlocks = !!(thinkById?.emitsThinkBlocks || thinkByUpstream?.emitsThinkBlocks);
  if (emitsThinkBlocks && cleanContent.includes('</think>')) {
    cleanContent = cleanContent.replace(/^[\s\S]*?<\/think>\s*/, '');
  }
  cleanContent = cleanContent.trim();

  // Safety nets for empty visible output. Try in order:
  //   1. thinkStripFallback: stripping <think> left nothing, but raw content had text
  //   2. reasoningFallback: no visible content AT ALL, but reasoning_content was streamed
  //      (this is the Nemotron/DeepSeek-R1/LM-Studio-dev-toggle case - previously
  //      produced silent empty bodies because reasoning was discarded)
  let thinkStripFallback = false;
  let reasoningFallback = false;
  if (!cleanContent) {
    if (content.trim()) {
      thinkStripFallback = true;
      cleanContent = content.trim();
    } else if (reasoning.trim()) {
      reasoningFallback = true;
      cleanContent =
        '[No visible output - the model spent its entire output budget on reasoning_content before emitting any content. ' +
        'Raw reasoning below so you can see what it was doing:]\n\n' +
        reasoning.trim();
    }
  }

  return {
    content: cleanContent,
    rawContent: content,
    reasoningContent: reasoning || undefined,
    model,
    usage,
    finishReason,
    truncated,
    ttftMs,
    generationMs,
    thinkStripFallback,
    reasoningFallback,
    prefillStall,
    streamError,
  };

  } finally {
    releaseInferenceLock();
  }
}

// Backend detection. Probed once on first listModelsRaw() call, cached for
// the session. We keep inference on the portable /v1/chat/completions path
// regardless of backend - this flag is for enrichment (richer model metadata,
// accurate "it's LM Studio, so the dev-toggle for reasoning_content matters"
// hints in diagnostics, etc.).
type Backend = 'lmstudio' | 'ollama' | 'openai-compat' | 'openrouter' | 'litellm';
let detectedBackend: Backend | null = null;

function getBackend(): Backend {
  return detectedBackend ?? 'openai-compat';
}

/**
 * Provider profile - per-backend flags that gate behavioural differences
 * (serialisation, retry, attribution headers, reasoning handling).
 *
 * Keep this minimal. Add flags only when a concrete divergence forces it,
 * not speculatively - today's registry has 2 providers' worth of divergence.
 */
interface ProviderProfile {
  /** Send OpenRouter-style attribution headers (HTTP-Referer, X-Title). */
  extraHeaders: Record<string, string>;
  /** True for local servers that run a single model and should not be
   *  hammered with parallel requests. False for remote providers that
   *  benefit from parallelism. */
  serialiseInference: boolean;
  /** Retry with backoff on 429/5xx for remote providers. */
  retryOnRateLimit: boolean;
  /** How reasoning-model output is returned.
   *   - 'think-blocks': inline `<think>…</think>` in content (local models)
   *   - 'openrouter-field': separate `message.reasoning` field
   *   - 'none': no reasoning handling needed */
  reasoningStyle: 'think-blocks' | 'openrouter-field' | 'none';
}

function getProviderProfile(): ProviderProfile {
  const backend = getBackend();
  const isOpenRouter =
    backend === 'openrouter' ||
    HOUTINI_LM_PROVIDER === 'openrouter' ||
    /openrouter\.ai/i.test(LM_BASE_URL);

  if (isOpenRouter) {
    return {
      extraHeaders: {
        'HTTP-Referer': 'https://github.com/houtini-ai/lm',
        'X-Title': 'houtini-lm',
      },
      serialiseInference: false,
      retryOnRateLimit: true,
      reasoningStyle: 'openrouter-field',
    };
  }

  // A LiteLLM router usually fronts rate-limited cloud tiers (DeepSeek, OpenAI)
  // alongside local models. Without backoff a batch of calls to a cloud tier
  // hits HTTP 429 and silently loses its work - a 1,467-item batch once graded
  // only 390 before stalling. Serialisation stays on by default (the router may
  // front a single-GPU model); HOUTINI_LM_SERIALISE=0 still turns it off.
  if (backend === 'litellm' || HOUTINI_LM_PROVIDER === 'litellm') {
    return {
      extraHeaders: {},
      serialiseInference: true,
      retryOnRateLimit: true,
      reasoningStyle: 'think-blocks',
    };
  }

  // Local / OpenAI-compatible defaults. HOUTINI_LM_RETRY_RATELIMIT=1 opts in
  // to 429/5xx backoff for any other proxy that fronts a rate-limited API.
  return {
    extraHeaders: {},
    serialiseInference: true,
    retryOnRateLimit: RETRY_RATELIMIT_OPT_IN,
    reasoningStyle: 'think-blocks',
  };
}

const RETRY_RATELIMIT_OPT_IN = /^(1|true|yes|on)$/i.test(process.env.HOUTINI_LM_RETRY_RATELIMIT || '');

/** Human label for the detected backend, used by discover and stats. */
function backendLabel(): string {
  switch (getBackend()) {
    case 'lmstudio': return 'LM Studio';
    case 'ollama': return 'Ollama';
    case 'openrouter': return 'OpenRouter';
    case 'litellm': return 'LiteLLM router';
    default: return 'OpenAI-compatible';
  }
}

/**
 * Fetch models with backend-aware probing.
 *   1. LM Studio /api/v0/models - richest metadata, sets backend='lmstudio'
 *   2. Ollama /api/tags           - native list, sets backend='ollama', maps to ModelInfo
 *   3. OpenAI-compatible /v1/models - generic fallback (DeepSeek, vLLM, llama.cpp, OpenRouter)
 */
async function listModelsRaw(): Promise<ModelInfo[]> {
  // OpenRouter short-circuit - no point probing LM Studio/Ollama-specific
  // endpoints. /v1/models returns richer metadata than our fallback path
  // normally exposes: context_length, architecture.input_modalities, pricing.
  const isOpenRouter =
    HOUTINI_LM_PROVIDER === 'openrouter' || /openrouter\.ai/i.test(LM_BASE_URL);
  if (isOpenRouter) {
    const res = await fetchWithTimeout(
      `${LM_BASE_URL}/v1/models`,
      { headers: apiHeaders() },
    );
    if (!res.ok) throw new Error(`Failed to list OpenRouter models: ${res.status}`);
    const data = (await res.json()) as {
      data: Array<{
        id: string;
        name?: string;
        context_length?: number;
        architecture?: { input_modalities?: string[]; output_modalities?: string[] };
      }>;
    };
    detectedBackend = 'openrouter';
    return data.data.map((m) => ({
      id: m.id,
      object: 'model',
      type: 'llm',
      state: 'loaded', // OpenRouter models are always routable
      context_length: m.context_length,
      max_context_length: m.context_length,
      publisher: m.id.includes('/') ? m.id.split('/')[0] : undefined,
    }));
  }

  // Try LM Studio's v0 API first - returns type, arch, publisher, quantization, state
  try {
    const v0 = await fetchWithTimeout(
      `${LM_BASE_URL}/api/v0/models`,
      { headers: apiHeaders() },
    );
    if (v0.ok) {
      const data = (await v0.json()) as { data: ModelInfo[] };
      detectedBackend = 'lmstudio';
      return data.data;
    }
  } catch {
    // v0 not available - fall through
  }

  // Try Ollama's /api/tags next. Shape differs from OpenAI: returns
  // { models: [{ name, model, size, details: { family, parameter_size, ... } }] }
  try {
    const tags = await fetchWithTimeout(
      `${LM_BASE_URL}/api/tags`,
      { headers: apiHeaders() },
    );
    if (tags.ok) {
      const data = (await tags.json()) as {
        models?: Array<{
          name: string;
          model?: string;
          size?: number;
          details?: { family?: string; parameter_size?: string; quantization_level?: string };
        }>;
      };
      if (Array.isArray(data.models)) {
        detectedBackend = 'ollama';
        return data.models.map((m) => ({
          id: m.name,
          object: 'model',
          type: 'llm',
          arch: m.details?.family,
          quantization: m.details?.quantization_level,
          state: 'loaded', // Ollama loads on-demand; treat all listed as available
          publisher: m.name.includes('/') ? m.name.split('/')[0] : undefined,
        }));
      }
    }
  } catch {
    // Not Ollama - fall through
  }

  // Fallback: OpenAI-compatible v1 endpoint (DeepSeek, vLLM, llama.cpp, LiteLLM)
  const res = await fetchWithTimeout(
    `${LM_BASE_URL}/v1/models`,
    { headers: apiHeaders() },
  );
  if (!res.ok) throw new Error(`Failed to list models: ${res.status}`);
  const data = (await res.json()) as { data: ModelInfo[] };

  // A LiteLLM router answers /model/info with what /v1/models leaves out: the
  // real model behind each alias, its mode, and (for models LiteLLM prices)
  // the true context and output limits. Best-effort - no key, a 401, or a
  // non-LiteLLM endpoint just means plain OpenAI-compatible behaviour.
  const routerInfo = await probeRouterInfo();
  if (routerInfo) {
    detectedBackend = 'litellm';
    return enrichFromRouter(data.data, routerInfo);
  }
  detectedBackend = 'openai-compat';
  // No router metadata, so classify by name: drop image/speech/moderation
  // models (OpenAI's own list is mostly those) and type the embedding models
  // so they route to embed, not chat. Types a backend already reported stand.
  return data.data.flatMap((m) => {
    if (m.type) return [m];
    const kind = modelKindFromName(m.id);
    if (kind === 'other') return [];
    return [kind === 'embedding' ? { ...m, type: 'embeddings' } : m];
  });
}

/**
 * Once an endpoint has definitively answered "not a LiteLLM router" we stop
 * probing - plain vLLM, llama.cpp and cloud APIs would otherwise pay an extra
 * 404 round trip on every model list. Only definitive answers count: no such
 * route (404/405), a key that can't read it (401/403 - the key can't change
 * mid-process), or a body that isn't LiteLLM-shaped. A 429 or 408 is transient
 * - negative-caching one would permanently switch off router handling,
 * including the rate-limit backoff meant for exactly that 429. Network errors
 * don't count either; the router may just not be up yet.
 */
let notARouter = false;
const DEFINITIVE_NOT_A_ROUTER = new Set([401, 403, 404, 405]);

/** GET /model/info. Returns parsed router metadata, or null if this isn't a LiteLLM router. */
async function probeRouterInfo(): Promise<RouterModelInfo[] | null> {
  if (notARouter) return null;
  try {
    const res = await fetchWithTimeout(`${LM_BASE_URL}/model/info`, { headers: apiHeaders() });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      if (DEFINITIVE_NOT_A_ROUTER.has(res.status)) notARouter = true;
      return null;
    }
    const parsed = parseModelInfo(await res.json().catch(() => null));
    if (!parsed) notARouter = true;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Merge /model/info into the /v1/models list. Keeps the alias as the callable
 * id (it's what inference must be sent to) and adds the upstream model, the
 * real limits and the mode. Drops wildcard routes and anything that can't
 * answer chat or embeddings - a real router lists dozens of TTS, image, video,
 * realtime and moderation models that are pure noise in discover and a
 * guaranteed error if routing ever picked one.
 */
function enrichFromRouter(models: ModelInfo[], info: RouterModelInfo[]): ModelInfo[] {
  const byAlias = new Map(info.map((i) => [i.alias, i]));
  const out: ModelInfo[] = [];
  for (const m of models) {
    if (isWildcardAlias(m.id)) continue;
    const r = byAlias.get(m.id);
    const cls = classifyMode(r?.mode);
    if (cls === 'other') continue;
    out.push({
      ...m,
      type: cls === 'embedding' ? 'embeddings' : 'llm',
      context_length: r?.maxInputTokens ?? m.context_length,
      max_output_tokens: r?.maxOutputTokens ?? m.max_output_tokens,
      upstream_model: r?.upstreamBare ?? undefined,
      router_mode: r?.mode ?? null,
    });
  }
  return out;
}

function getContextLength(model: ModelInfo): number {
  // Prefer loaded_context_length (actual configured context) over max_context_length (theoretical max)
  // v0 API: loaded_context_length / max_context_length, v1: context_length, vLLM: max_model_len
  return model.loaded_context_length ?? model.max_context_length ?? model.context_length ?? model.max_model_len ?? FALLBACK_CONTEXT_LENGTH;
}

function getMaxContextLength(model: ModelInfo): number | undefined {
  return model.max_context_length;
}

/** True when the backend actually reported a context window (vs our fallback guess). */
function hasReportedContext(model: ModelInfo): boolean {
  return !!(model.loaded_context_length ?? model.max_context_length ?? model.context_length ?? model.max_model_len);
}

/**
 * Map model family / backend → reasoning_effort value that minimises reasoning.
 *
 * The `reasoning_effort` field exists across OpenAI, Ollama, LM Studio and
 * DeepSeek, but the accepted values differ per vendor. Verified empirically
 * from the LM Studio error response: "Supported values: none, minimal, low,
 * medium, high, xhigh" (that's the set the LM Studio adapter accepts).
 *
 *   OpenAI (gpt-5, o-series)        : 'low' | 'medium' | 'high' (spec)
 *   Ollama                          : 'low' | 'medium' | 'high' | 'none'
 *   LM Studio (all models)          : 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'
 *
 * We want the HARDEST off-switch we can portably send:
 *   - LM Studio / Ollama: 'none'  (no reasoning budget at all)
 *   - Generic OpenAI-compat: 'low' (OpenAI's minimum, safe to send)
 *
 * An unsupported value is a hard 400 error on LM Studio (not a silent
 * fallback), so this function is conservative - it returns null for
 * unknown backends and we omit the field rather than risk a 400.
 */
function getReasoningEffortValue(_modelId: string): string | null {
  const backend = getBackend();
  // LM Studio accepts 'none' as an explicit reasoning-off switch for
  // every thinking model (Nemotron, DeepSeek R1, Gemma 4, gpt-oss, ...).
  if (backend === 'lmstudio') return 'none';
  // Ollama likewise documents 'none' as valid.
  if (backend === 'ollama') return 'none';
  // Generic OpenAI-compatible - 'low' is the minimum OpenAI accepts per spec.
  // DeepSeek's own API treats 'low' as minimum too.
  return 'low';
}

/** Conservative default prefill rate when no per-model measurement exists.
 * Slower than real hardware so we err toward letting the call run - a false
 * refusal is much worse than a false-ok that eventually times out. */
const DEFAULT_PREFILL_TOK_PER_SEC = 300;

/** Hard ceiling for when we refuse to send the call. Leaves ~15s of
 * generation headroom inside the ~60s MCP-client request-timeout budget. */
const PREFILL_REFUSE_THRESHOLD_SEC = 45;

/** Soft warning threshold - we proceed but log a stderr warning. */
const PREFILL_WARN_THRESHOLD_SEC = 25;

interface PrefillEstimate {
  inputTokens: number;
  estimatedSeconds: number;
  /** Description of which method produced the estimate. */
  basis: 'linear-fit' | 'ratio' | 'default';
  /** Linear fit stats when basis === 'linear-fit'. */
  fit?: { alphaMs: number; betaMsPerToken: number; r2: number; n: number };
  /** Ratio rate when basis === 'ratio' (fallback). */
  prefillTokPerSec?: number;
  /** Largest prompt among the samples behind a ratio estimate - bounds how far it may extrapolate. */
  maxSampledPromptTokens?: number;
}

/**
 * Estimate prompt prefill time. Preferred method is a linear regression
 * `TTFT ≈ α + β·prompt_tokens` over recent per-model samples - this separates
 * fixed per-request overhead (α) from genuine per-token prefill cost (β) and
 * avoids the under-prediction that a ratio-of-averages estimator produces
 * when the current input is much larger than the historical mean.
 *
 * Falls back to the ratio estimator when we have fewer than
 * PREFILL_FIT_MIN_SAMPLES points, and to a conservative default
 * (DEFAULT_PREFILL_TOK_PER_SEC) when no measured data exists at all.
 */
async function estimatePrefill(inputChars: number, modelId: string): Promise<PrefillEstimate> {
  const inputTokens = Math.ceil(inputChars / CHARS_PER_TOKEN);

  // 1. Linear fit over recent samples (preferred); 2. ratio fallback from the
  // SAME samples when there aren't enough for a fit. Both use the per-call
  // (promptTokens, ttft) pairs, so the ratio can't mix populations the way the
  // old aggregate did (avg prompt tokens over all calls vs avg TTFT over only
  // TTFT-bearing calls), which skewed the rate and mis-fired the refusal guard.
  try {
    const samples = await getPrefillSamples(modelId);
    const fit = fitPrefillLinear(samples);
    if (fit) {
      const estimatedMs = Math.max(0, fit.alphaMs + fit.betaMsPerToken * inputTokens);
      return {
        inputTokens,
        estimatedSeconds: estimatedMs / 1000,
        basis: 'linear-fit',
        fit,
      };
    }
    if (samples.length >= 2) {
      const sumPrompt = samples.reduce((a, s) => a + s.promptTokens, 0);
      const sumTtftMs = samples.reduce((a, s) => a + s.ttftMs, 0);
      if (sumPrompt > 0 && sumTtftMs > 0) {
        const prefillTokPerSec = sumPrompt / (sumTtftMs / 1000);
        return {
          inputTokens,
          estimatedSeconds: inputTokens / prefillTokPerSec,
          basis: 'ratio',
          prefillTokPerSec,
          maxSampledPromptTokens: samples.reduce((m, s) => Math.max(m, s.promptTokens), 0),
        };
      }
    }
  } catch {
    // Sample fetch failed - fall through to the conservative default.
  }

  // 3. Conservative default for unknown model/hardware.
  return {
    inputTokens,
    estimatedSeconds: inputTokens / DEFAULT_PREFILL_TOK_PER_SEC,
    basis: 'default',
    prefillTokPerSec: DEFAULT_PREFILL_TOK_PER_SEC,
  };
}

// ── Model routing ─────────────────────────────────────────────────────
// Picks the best loaded model for a given task type.
// If only one model is loaded, uses it but may suggest a better one.
// If multiple are loaded, routes to the best match.

type TaskType = 'code' | 'chat' | 'analysis' | 'embedding';

interface RoutingDecision {
  modelId: string;
  hints: PromptHints;
  suggestion?: string;  // info about routing decision
}

async function routeToModel(taskType: TaskType, override?: string): Promise<RoutingDecision> {
  // Explicit override wins over routing. Honoured regardless of whether we
  // can even list models - useful for remote providers (OpenRouter) where
  // the user knows the model id and doesn't want routing to second-guess.
  const pinned = override || LM_MODEL;
  if (pinned) {
    // Behind a router the pinned id is an alias - take the prompt hints from
    // the model it resolves to, when we know it.
    let upstream: string | undefined;
    try { upstream = (await listModelsCached()).find((m) => m.id === pinned)?.upstream_model; } catch { /* unreachable - no hint */ }
    const hints = getPromptHints(pinned, upstream);
    return { modelId: pinned, hints };
  }

  let models: ModelInfo[];
  try {
    models = await listModelsCached();
  } catch {
    // Can't reach server - fall back to default (empty string; caller handles)
    const hints = getPromptHints(LM_MODEL);
    return { modelId: LM_MODEL || '', hints };
  }

  // An embedding model can't answer a chat/code/analysis task - never route one there.
  const eligible = models.filter((m) => taskType === 'embedding' || m.type !== 'embeddings');
  const loaded = eligible.filter((m) => m.state === 'loaded' || !m.state);
  const available = eligible.filter((m) => m.state === 'not-loaded');

  if (loaded.length === 0) {
    const hints = getPromptHints(LM_MODEL);
    return { modelId: LM_MODEL || '', hints };
  }

  // Score each loaded model for the requested task type
  let bestModel = loaded[0];
  let bestScore = -1;

  for (const model of loaded) {
    const hints = getPromptHints(model.id, model.upstream_model ?? model.arch);
    // Primary: is this task type in the model's best types?
    let score = (hints.bestTaskTypes ?? []).includes(taskType) ? 10 : 0;
    // Bonus: code-specialised models get extra points for code tasks. The async
    // lookup includes profiles auto-generated from HuggingFace, not just the
    // hardcoded list - so a coder model we've never curated still gets it.
    const profile = await getModelProfileAsync(model);
    if (taskType === 'code' && profile?.family.toLowerCase().includes('coder')) score += 5;
    // Bonus: larger context for analysis tasks
    if (taskType === 'analysis') {
      const ctx = getContextLength(model);
      if (ctx && ctx > 100000) score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      bestModel = model;
    }
  }

  const hints = getPromptHints(bestModel.id, bestModel.upstream_model ?? bestModel.arch);
  const result: RoutingDecision = { modelId: bestModel.id, hints };

  // If the best loaded model isn't ideal for this task, suggest a better available one.
  // We don't JIT-load because model loading takes minutes and the MCP SDK has a ~60s
  // hard timeout. Instead, suggest the user loads the better model in LM Studio.
  if (!(hints.bestTaskTypes ?? []).includes(taskType)) {
    const better = available.find((m) => {
      const mHints = getPromptHints(m.id, m.upstream_model ?? m.arch);
      return (mHints.bestTaskTypes ?? []).includes(taskType);
    });
    if (better) {
      const label = taskType === 'code' ? 'code tasks'
        : taskType === 'analysis' ? 'analysis'
        : taskType === 'embedding' ? 'embeddings'
        : 'this kind of task';
      result.suggestion = `💡 ${better.id} is downloaded and better suited for ${label} - ask the user to load it in LM Studio.`;
    }
  }

  return result;
}

// ── Quality metadata ─────────────────────────────────────────────────
// Provides structured quality signals in every response so Claude (or any
// orchestrator) can make informed trust decisions about the local LLM output.
// Addresses: GitHub issue #3 (automated quality checks), dev.to feedback
// on leaked think-blocks and token offload metrics as routing feedback.

interface QualitySignal {
  truncated: boolean;
  prefillStall: boolean;       // truncation occurred before any chunk arrived
  finishReason: string;
  thinkBlocksStripped: boolean;
  thinkStripFallback: boolean;  // strip emptied content; returning raw as fallback
  reasoningFallback: boolean;   // no visible content; returning raw reasoning_content
  estimatedTokens: boolean;   // true when usage was missing and we estimated
  contentLength: number;
  generationMs: number;
  tokPerSec: number | null;
}

function assessQuality(resp: StreamingResult, rawContent: string): QualitySignal {
  const hadThinkBlocks = /<think>/.test(rawContent);
  const estimated = !resp.usage && resp.content.length > 0;
  const tokPerSec = computeTokPerSec(resp);

  return {
    truncated: resp.truncated,
    prefillStall: resp.prefillStall ?? false,
    finishReason: resp.finishReason || 'unknown',
    thinkBlocksStripped: hadThinkBlocks,
    thinkStripFallback: resp.thinkStripFallback ?? false,
    reasoningFallback: resp.reasoningFallback ?? false,
    estimatedTokens: estimated,
    contentLength: resp.content.length,
    generationMs: resp.generationMs,
    tokPerSec,
  };
}

function formatQualityLine(quality: QualitySignal): string {
  const flags: string[] = [];
  if (quality.prefillStall) flags.push('PREFILL-STALL (no tokens received - input may be too large for this model/hardware)');
  else if (quality.truncated) flags.push('TRUNCATED');
  if (quality.reasoningFallback) flags.push('reasoning-only (model exhausted output budget before emitting visible content - showing raw reasoning)');
  else if (quality.thinkStripFallback) flags.push('think-strip-empty (showing raw reasoning - model ignored enable_thinking:false)');
  else if (quality.thinkBlocksStripped) flags.push('think-blocks-stripped');
  if (quality.estimatedTokens) flags.push('tokens-estimated');
  if (quality.finishReason === 'length') flags.push('hit-max-tokens');
  // content_filter is a REFUSAL, not a truncation - the orchestrator should
  // handle it differently (don't retry with a bigger budget). Surface distinctly.
  if (quality.finishReason === 'content_filter') flags.push('CONTENT-FILTERED (model refused/blocked - not a length cut)');
  if (flags.length === 0) return '';
  return `Quality: ${flags.join(', ')}`;
}

/**
 * Format a footer line for streaming results showing model, usage, and truncation status.
 *
 * Layout:
 *   ---
 *   Model: ... | prompt→completion tokens | perf | extra | quality
 *   📊 [first-call benchmark line, only on the first measured call per model]
 *   💰 Offloaded - this session: ... (the other model's prompt + completion tokens)
 */
function formatFooter(resp: StreamingResult, extra?: string): string {
  // Pure formatter. Accounting is the caller's job (recordUsage, once per
  // response, BEFORE this) - a formatter that mutated session, lifetime and
  // SQLite state would double-count the moment anything rendered a footer twice.
  const parts: string[] = [];
  if (resp.model) parts.push(`Model: ${resp.model}`);
  if (resp.usage) {
    // OpenAI-spec reasoning-tokens split - when present, show it so the user
    // sees how much of the completion budget went to hidden reasoning vs
    // visible output. Diagnoses "empty body + hit-max-tokens" immediately.
    const reasoningTokens = resp.usage.completion_tokens_details?.reasoning_tokens;
    if (typeof reasoningTokens === 'number' && reasoningTokens > 0) {
      const visible = resp.usage.completion_tokens - reasoningTokens;
      parts.push(`${resp.usage.prompt_tokens}→${resp.usage.completion_tokens} tokens (${reasoningTokens} reasoning / ${visible} visible)`);
    } else {
      parts.push(`${resp.usage.prompt_tokens}→${resp.usage.completion_tokens} tokens`);
    }
    // Prefix-cache (KV reuse) hits - a strong "this delegation was nearly free"
    // signal for the orchestrator when it re-sends shared context.
    const cached = resp.usage.prompt_tokens_details?.cached_tokens;
    if (typeof cached === 'number' && cached > 0) {
      parts.push(`${cached} prompt tokens cached`);
    }
  } else if (resp.content.length > 0) {
    // Estimate when usage is missing (truncated responses where final SSE chunk was lost)
    const estTokens = Math.ceil(resp.content.length / CHARS_PER_TOKEN);
    parts.push(`~${estTokens} tokens (estimated)`);
  }

  // Perf stats - computed from streaming, no proprietary API needed
  const perfParts: string[] = [];
  if (resp.ttftMs !== undefined) perfParts.push(`TTFT: ${resp.ttftMs}ms`);
  let tokPerSec = 0;
  const measuredTokPerSec = computeTokPerSec(resp);
  if (measuredTokPerSec !== null) {
    tokPerSec = measuredTokPerSec;
    perfParts.push(`${tokPerSec.toFixed(1)} tok/s`);
  }
  if (resp.generationMs) perfParts.push(`${(resp.generationMs / 1000).toFixed(1)}s`);
  if (perfParts.length > 0) parts.push(perfParts.join(', '));

  if (extra) parts.push(extra);

  // Quality signals - structured metadata for orchestrator trust decisions
  const quality = assessQuality(resp, resp.rawContent);
  const qualityLine = formatQualityLine(quality);
  if (qualityLine) parts.push(qualityLine);
  if (resp.streamError) parts.push(`⚠ UPSTREAM ERROR (partial result - backend reported: ${resp.streamError})`);
  else if (resp.truncated) parts.push('⚠ TRUNCATED (soft timeout - partial result)');

  const benchmarkLine = isFirstBenchmarkedCall(resp.model, tokPerSec)
    ? `📊 First measured call on ${resp.model}: ${tokPerSec.toFixed(1)} tok/s${resp.ttftMs !== undefined ? `, ${resp.ttftMs}ms to first token` : ''} - use this to gauge whether to delegate longer tasks.`
    : '';
  const sessionLine = sessionSummary();

  if (parts.length === 0 && !benchmarkLine && !sessionLine) return '';

  const lines: string[] = [`\n\n---${parts.length > 0 ? `\n${parts.join(' | ')}` : ''}`];
  // First-call speed benchmark - surfaced once per model per session, based on
  // the real task just completed (not a synthetic warmup). Gives Claude honest
  // speed data to calibrate future delegation decisions.
  if (benchmarkLine) lines.push(benchmarkLine);
  // Session savings - on its own line so it reads as value, not as accounting.
  if (sessionLine) lines.push(sessionLine);

  return lines.join('\n');
}

/**
 * Machine-readable sidecar for the inference tools, returned as `structuredContent`
 * only when HOUTINI_LM_STRUCTURED is on (see structuredPart). Lets an orchestrator
 * branch on quality, token usage and offload totals without regex-parsing the
 * footer. It carries the answer too: Claude Code shows the model only the
 * structured block when a result has one, with or without an outputSchema, which
 * is how 3.3.0-3.3.2 lost every delegated answer. Call AFTER recordUsage so the
 * totals reflect the call just recorded.
 */
const STRUCTURED_OUTPUT = envFlag(process.env.HOUTINI_LM_STRUCTURED);
const withStructured = (structured: Record<string, unknown>) => structuredPart(STRUCTURED_OUTPUT, structured);

function buildStructured(resp: StreamingResult, extra?: Record<string, unknown>): Record<string, unknown> {
  const quality = assessQuality(resp, resp.rawContent);
  const flags: string[] = [];
  if (quality.prefillStall) flags.push('prefill-stall');
  else if (quality.truncated) flags.push('truncated');
  if (quality.reasoningFallback) flags.push('reasoning-only');
  else if (quality.thinkStripFallback) flags.push('think-strip-empty');
  else if (quality.thinkBlocksStripped) flags.push('think-blocks-stripped');
  if (quality.estimatedTokens) flags.push('tokens-estimated');
  if (quality.finishReason === 'length') flags.push('hit-max-tokens');
  if (quality.finishReason === 'content_filter') flags.push('content-filtered');
  if (resp.streamError) flags.push('upstream-error');
  return {
    // The answer itself, so a client that shows only structuredContent (Claude
    // Code does, once a result carries it) still gets it.
    answer: resp.content,
    model: resp.model || null,
    tokens: {
      prompt: resp.usage?.prompt_tokens ?? null,
      completion: resp.usage?.completion_tokens ?? null,
      reasoning: resp.usage?.completion_tokens_details?.reasoning_tokens ?? null,
      cached: resp.usage?.prompt_tokens_details?.cached_tokens ?? null,
    },
    performance: { ttftMs: resp.ttftMs ?? null, tokPerSec: computeTokPerSec(resp) },
    quality: flags,
    truncated: resp.truncated,
    finishReason: resp.finishReason || null,
    streamError: resp.streamError ?? null,
    offloaded: {
      sessionTokens: session.promptTokens + session.completionTokens,
      sessionCalls: session.calls,
      lifetimeTokens: lifetime.totalTokens,
      lifetimeCalls: lifetime.totalCalls,
    },
    ...(extra ?? {}),
  };
}

// ── MCP Tool definitions ─────────────────────────────────────────────

// Optional sampling controls shared by the inference tools. Out-of-range values
// are dropped server-side (extractSamplingParams), so the backend default applies.
const SAMPLING_PROPS = {
  seed: { type: 'integer', description: 'Deterministic sampling seed - same seed + same prompt → reproducible output. Useful for testing.' },
  stop: { type: ['string', 'array'], items: { type: 'string' }, description: 'Stop sequence(s) - generation halts when one is produced (up to 4).' },
  top_p: { type: 'number', description: 'Nucleus sampling 0–1 (e.g. 0.9). Lower = more focused. Alternative to temperature.' },
  top_k: { type: 'integer', description: 'Sample only from the top-K tokens (e.g. 40). 0/omitted = disabled.' },
  repeat_penalty: { type: 'number', description: 'Penalise repetition, 0–2 (1 = off, ~1.1 typical).' },
  frequency_penalty: { type: 'number', description: 'OpenAI-style frequency penalty, -2 to 2.' },
  presence_penalty: { type: 'number', description: 'OpenAI-style presence penalty, -2 to 2.' },
} as const;

const TOOLS = [
  {
    name: 'chat',
    description:
      'Send a task to a local LLM - a sidekick running on the user\'s hardware or a configured OpenAI-compatible endpoint. ' +
      'It does not consume the user\'s Claude quota. Trades latency for tokens: local inference is typically 3-30× slower than frontier models, so delegation wins when the task is bounded and self-contained.\n\n' +
      'Good fit:\n' +
      '• Explain or summarise code/docs you already have in context\n' +
      '• Generate boilerplate, test stubs, type definitions, mock data\n' +
      '• Answer factual questions about languages, frameworks, APIs\n' +
      '• Draft commit messages, PR descriptions, comments\n' +
      '• Translate or reformat content (JSON↔YAML, snake_case↔camelCase)\n' +
      '• Brainstorm approaches before committing to one\n\n' +
      'Less good when: the task needs tool access, depends on multi-file context you have not captured, or is quick enough for you to answer directly before the round-trip completes.\n\n' +
      'Prompt tips (local models take instructions literally):\n' +
      '(1) Send COMPLETE context - the local LLM cannot read files.\n' +
      '(2) Be explicit about output format ("respond as a JSON array", "return only the function").\n' +
      '(3) Specific system persona beats generic - "Senior TypeScript dev" not "helpful assistant".\n' +
      '(4) State constraints - "no preamble", "reference line numbers", "max 5 bullets".\n' +
      '(5) Leave max_tokens UNSET - the server sizes the budget from the model\'s real context window. Tiny caps like 256 waste the model: reasoning burns the budget before any visible output.\n\n' +
      'Routing picks the best loaded model automatically. Call `discover` to see what is loaded and, after the first real call, its measured speed. The footer shows cumulative tokens offloaded.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        message: {
          type: 'string',
          description: 'The task. Be specific about expected output format. Include COMPLETE code/context - never truncate.',
        },
        system: {
          type: 'string',
          description: 'Persona for the local LLM. Be specific: "Senior TypeScript dev" not "helpful assistant".',
        },
        temperature: {
          type: 'number',
          description: '0.1 for factual/code, 0.3 for analysis (default), 0.7 for creative. Stay under 0.5 for code.',
        },
        max_tokens: {
          type: 'number',
          description: 'Response token budget. OMIT THIS - when omitted the server checks the live model\'s context window and allocates 25% of it (e.g. ~32,000 tokens on a 128k-context model), which is right for almost every call. Small caps like 256/512/1024 strangle reasoning models (hidden thinking burns the budget before visible output), so values below 4,096 are IGNORED and the dynamic budget applies. Only set this to raise the ceiling for very long outputs.',
        },
        json_schema: {
          type: 'object',
          description: 'Force structured JSON output. Provide a JSON Schema object and the response will be guaranteed valid JSON conforming to it. Example: {"name":"result","schema":{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}}',
        },
        model: {
          type: 'string',
          description: 'Optional: pin to a specific model id (e.g. "nvidia/nemotron-3-nano-30b-a3b:free" on OpenRouter, "qwen.qwen3-coder-30b-a3b-instruct" on LM Studio). When set, overrides automatic routing. Useful on providers with many models where auto-routing picks poorly.',
        },
        ...SAMPLING_PROPS,
      },
      required: ['message'],
    },
  },
  {
    name: 'custom_prompt',
    description:
      'Structured analysis via the local LLM with explicit system/context/instruction separation. ' +
      'The 3-part format prevents context bleed in smaller models - the local LLM acknowledges the context in a fake assistant turn before receiving the instruction.\n\n' +
      'Good fit when prompt structure matters:\n' +
      '• Code review - paste full source, ask for bugs/improvements\n' +
      '• Comparison - paste two implementations, ask which is better and why\n' +
      '• Refactoring suggestions - paste code, ask for a cleaner version\n' +
      '• Content analysis - paste text, ask for structure/tone/issues\n' +
      '• Any task where separating context from instruction improves clarity\n\n' +
      'Field guidance (each has a job - keep them focused):\n' +
      '• system: persona + constraints, under 30 words. "Expert Python developer focused on performance and correctness."\n' +
      '• context: COMPLETE data - full source, full logs, full text. Never truncate.\n' +
      '• instruction: exactly what to produce, under 50 words. Specify format: "Return a JSON array of {line, issue, fix}."\n\n' +
      'Review the output before acting on it - local model capability varies.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        system: {
          type: 'string',
          description: 'Persona. Be specific: "Expert Node.js developer focused on error handling and edge cases."',
        },
        context: {
          type: 'string',
          description: 'The COMPLETE data to analyse. Full source code, full logs, full text. NEVER truncate.',
        },
        instruction: {
          type: 'string',
          description: 'What to produce. Specify format: "List 3 bugs as bullet points" or "Return a JSON array of {line, issue, fix}".',
        },
        temperature: {
          type: 'number',
          description: '0.1 for bugs/review, 0.3 for analysis (default), 0.5 for suggestions.',
        },
        max_tokens: {
          type: 'number',
          description: 'Response token budget. OMIT THIS - the server sizes it from the live model\'s context window (25%, e.g. ~32,000 on a 128k-context model). Values below 4,096 are IGNORED (tiny caps strangle reasoning models) and the dynamic budget applies. Only set to raise the ceiling.',
        },
        json_schema: {
          type: 'object',
          description: 'Force structured JSON output. Provide a JSON Schema object and the response will be guaranteed valid JSON conforming to it.',
        },
        model: {
          type: 'string',
          description: 'Optional: pin to a specific model id. When set, overrides automatic routing.',
        },
        ...SAMPLING_PROPS,
      },
      required: ['instruction'],
    },
  },
  {
    name: 'code_task',
    description:
      'Send a code-specific task to the local LLM, wrapped with an optimised code-review system prompt. Temperature is locked low (0.2 or the routed model\'s hint) for deterministic output.\n\n' +
      'Good fit:\n' +
      '• Explain what a function/class does\n' +
      '• Find bugs or suggest improvements\n' +
      '• Generate unit tests or type definitions for existing code\n' +
      '• Add error handling, logging, or validation\n' +
      '• Convert between languages or patterns\n\n' +
      'For best results:\n' +
      '• Provide COMPLETE source - the local LLM cannot read files.\n' +
      '• Include imports and type definitions so the model has full context.\n' +
      '• Be specific: "Write 3 Jest tests for the error paths in fetchUser" beats "Write tests".\n' +
      '• Set the language field - it shapes the system prompt and improves accuracy.\n\n' +
      'Verify generated code compiles, handles edge cases, and follows project conventions before committing.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        code: {
          type: 'string',
          description: 'COMPLETE source code. Never truncate. Include imports and full function bodies.',
        },
        task: {
          type: 'string',
          description: 'What to do: "Find bugs", "Explain this", "Add error handling to fetchData", "Write tests".',
        },
        language: {
          type: 'string',
          description: 'Programming language: "typescript", "python", "rust", etc.',
        },
        max_tokens: {
          type: 'number',
          description: 'Response token budget. OMIT THIS - the server sizes it from the live model\'s context window (25%, e.g. ~32,000 on a 128k-context model). Values below 4,096 are IGNORED (tiny caps strangle reasoning models) and the dynamic budget applies. Only set to raise the ceiling.',
        },
        model: {
          type: 'string',
          description: 'Optional: pin to a specific model id. When set, overrides automatic routing.',
        },
        ...SAMPLING_PROPS,
      },
      required: ['code', 'task'],
    },
  },
  {
    name: 'code_task_files',
    description:
      'Like code_task, but the local LLM reads files directly from disk - source never passes through the MCP client\'s context window. Use when reviewing multiple files or a single large file.\n\n' +
      'How it works:\n' +
      '• Provide absolute paths. Relative paths are rejected.\n' +
      '• Files are read in parallel (Promise.allSettled) - one unreadable file does not sink the call.\n' +
      '• Files are concatenated with `=== filename ===` headers and sent to the same code-review pipeline as code_task.\n' +
      '• Read failures are surfaced inline with the reason so the LLM can still reason about the rest.\n' +
      '• Pre-flight prefill estimate: if measured per-model data shows the input would exceed the MCP client\'s ~60s request timeout during prompt processing, the call is refused early with a diagnostic instead of hanging. Split or trim when this fires.\n\n' +
      'Good fit:\n' +
      '• Reviewing related files together (module + its tests, client + server pair)\n' +
      '• Auditing a single large file too big to paste comfortably\n' +
      '• Any code_task where keeping source out of the Claude context window matters\n\n' +
      'Size guidance: on slow hardware (< 25 tok/s generation), keep total input under ~8,000 tokens (~32,000 chars) to stay safely under the client timeout. Faster hardware handles much more - the pre-flight estimator adapts once you\'ve done a few calls and real per-model timings are in the SQLite cache.\n\n' +
      'Same review discipline as code_task - verify the output before acting on it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute file paths to analyse. Relative paths are rejected - always pass absolute.',
        },
        task: {
          type: 'string',
          description: 'What to do: "Find bugs", "Explain this module", "Suggest a cleaner API", etc.',
        },
        language: {
          type: 'string',
          description: 'Optional language hint: "typescript", "python", etc. Shapes the system prompt.',
        },
        max_tokens: {
          type: 'number',
          description: 'Response token budget. OMIT THIS - the server sizes it from the live model\'s context window (25%). Values below 4,096 are IGNORED and the dynamic budget applies. Only set to raise the ceiling.',
        },
        model: {
          type: 'string',
          description: 'Optional: pin to a specific model id. When set, overrides automatic routing.',
        },
        ...SAMPLING_PROPS,
      },
      required: ['paths', 'task'],
    },
  },
  {
    name: 'discover',
    description:
      'Check whether the local LLM is online and what model is loaded. Returns model name, context window size, ' +
      'response latency, and cumulative session stats (tokens offloaded so far). ' +
      'Call this if you are unsure whether the local LLM is available before delegating work. ' +
      'Fast - typically responds in under 1 second, or returns an offline status within 5 seconds if the host is unreachable.',
    inputSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'list_models',
    description:
      'List all models on the local LLM server - both loaded (ready) and available (downloaded but not active). ' +
      'Shows rich metadata for each model: type (llm/vlm/embeddings), architecture, quantization, context window, ' +
      'and a capability profile describing what the model is best at. ' +
      'Use this to understand which models are available and suggest switching when a different model would suit the task better.',
    inputSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'embed',
    description:
      'Generate text embeddings via the local LLM server. Requires an embedding model to be loaded ' +
      '(e.g. Nomic Embed). Returns a vector representation of the input text for semantic search, ' +
      'similarity comparison, or RAG pipelines. Uses the OpenAI-compatible /v1/embeddings endpoint.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        input: {
          type: 'string',
          description: 'The text to embed. Can be a single string.',
        },
        model: {
          type: 'string',
          description: 'Embedding model ID. If omitted, uses whatever embedding model is loaded.',
        },
      },
      required: ['input'],
    },
  },
  {
    name: 'stats',
    description:
      'Show user stats: tokens offloaded, calls made, per-model performance - for the current session AND ' +
      'lifetime (persisted in SQLite at ~/.houtini-lm/model-cache.db). Unlike `discover` which includes the ' +
      'model catalog, `stats` returns just the numbers in a compact markdown table - cheap to call repeatedly ' +
      'to see the 💰 offloaded counter climb. Useful for quantifying how much work the local model ' +
      'is genuinely doing, and for noticing when a model\'s reasoning-token ratio is drifting.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        model: {
          type: 'string',
          description: 'Optional: filter output to a single model ID. Omit to see all models this workstation has used.',
        },
      },
    },
  },
];

// ── MCP Server ───────────────────────────────────────────────────────

// Session-level sidekick framing. MCP clients surface this to the model
// at initialisation, so it sets the baseline expectation for when to delegate
// rather than relying on per-tool descriptions being re-read on every call.
const SIDEKICK_INSTRUCTIONS =
  `Houtini-lm is a local LLM sidekick. It runs on the user's hardware (or a configured OpenAI-compatible endpoint) and handles bounded work without consuming the user's Claude quota.\n\n` +
  `When to reach for it: bounded, self-contained tasks you can describe in one message - explanations, boilerplate, test stubs, code review of pasted or file-loaded source, translations, commit messages, format conversion, brainstorming. Trades wall-clock time for tokens (typically 3-30× slower than frontier models).\n\n` +
  `When not to: tasks that need tool access, cross-file reasoning you haven't captured, or work fast enough to answer directly before the delegation round-trip completes.\n\n` +
  `Call \`discover\` in delegation-heavy sessions to see what model is loaded, its capability profile, and - after the first real call - its measured speed. The response footer reports cumulative tokens offloaded (the other model's prompt and completion tokens).`;

const server = new Server(
  { name: 'houtini-lm', version: SERVER_VERSION },
  { capabilities: { tools: {}, resources: {} }, instructions: SIDEKICK_INSTRUCTIONS },
);

// ── MCP Resources ─────────────────────────────────────────────────────
// Exposes session performance metrics as a readable resource so Claude can
// proactively check offload efficiency and make smarter delegation decisions.

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: 'houtini://metrics/session',
      name: 'Session Offload Metrics',
      description: 'Cumulative token offload stats, per-model performance, and quality signals for the current session.',
      mimeType: 'application/json',
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const { uri } = request.params;

  if (uri === 'houtini://metrics/session') {
    const modelStats: Record<string, { calls: number; avgTtftMs: number; avgTokPerSec: number | null }> = {};
    for (const [modelId, stats] of session.modelStats) {
      modelStats[modelId] = {
        calls: stats.calls,
        avgTtftMs: stats.ttftCalls > 0 ? Math.round(stats.totalTtftMs / stats.ttftCalls) : 0,
        avgTokPerSec: stats.perfCalls > 0 ? parseFloat((stats.totalTokPerSec / stats.perfCalls).toFixed(1)) : null,
      };
    }

    const metrics = {
      session: {
        totalCalls: session.calls,
        promptTokens: session.promptTokens,
        completionTokens: session.completionTokens,
        totalTokensOffloaded: session.promptTokens + session.completionTokens,
      },
      perModel: modelStats,
      endpoint: redactUrl(LM_BASE_URL),
    };

    return {
      contents: [{
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(metrics, null, 2),
      }],
    };
  }

  throw new Error(`Unknown resource: ${uri}`);
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name } = request.params;
  // `arguments` is optional in the MCP CallTool schema - a client may omit it
  // entirely for a param-less tool (e.g. `stats` with no filter). Default to an
  // empty object so handlers that destructure args never throw on `undefined`.
  const args = request.params.arguments ?? {};
  const progressToken = request.params._meta?.progressToken;

  try {
    switch (name) {
      case 'chat': {
        const { message, system, temperature, max_tokens, json_schema, model } = args as {
          message: string;
          system?: string;
          temperature?: number;
          max_tokens?: number;
          json_schema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
          model?: string;
        };

        const route = await routeToModel('chat', model);

        const responseFormat: ResponseFormat | undefined = toResponseFormat(json_schema);

        const messages: ChatMessage[] = [];
        messages.push({
          role: 'system',
          content: buildSystemPrompt({
            base: system && system.trim() ? system.trim() : 'You are a precise technical assistant.',
            formatLine: 'Be direct - no preamble, no restating the question. Use markdown formatting where it helps.',
            modelConstraint: route.hints.outputConstraint,
            structuredOutput: !!responseFormat,
          }),
        });
        messages.push({ role: 'user', content: message });

        const resp = await chatCompletionStreaming(messages, {
          temperature: validTemperature(temperature) ?? route.hints.chatTemp,
          maxTokens: validMaxTokens(max_tokens),
          model: route.modelId,
          responseFormat,
          progressToken,
          sampling: extractSamplingParams(args as Record<string, unknown>),
        });

        recordUsage(resp);
        const footer = formatFooter(resp);
        return {
          content: [{ type: 'text', text: resp.content + footer }],
          ...withStructured(buildStructured(resp)),
        };
      }

      case 'custom_prompt': {
        const { system, context, instruction, temperature, max_tokens, json_schema, model } = args as {
          system?: string;
          context?: string;
          instruction: string;
          temperature?: number;
          max_tokens?: number;
          json_schema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
          model?: string;
        };

        const route = await routeToModel('analysis', model);

        const responseFormat: ResponseFormat | undefined = toResponseFormat(json_schema);

        const messages: ChatMessage[] = [];
        messages.push({
          role: 'system',
          content: buildSystemPrompt({
            base: system && system.trim() ? system.trim() : 'You are a precise technical assistant.',
            formatLine: 'Be direct - no preamble, no restating the question. Use markdown formatting where it helps.',
            modelConstraint: route.hints.outputConstraint,
            structuredOutput: !!responseFormat,
          }),
        });

        // Multi-turn format prevents context bleed in smaller models.
        // Context goes in a separate user→assistant exchange so the model
        // "acknowledges" it before receiving the actual instruction.
        if (context) {
          messages.push({ role: 'user', content: `Here is the context for analysis:\n\n${context}` });
          messages.push({ role: 'assistant', content: 'Understood. I have read the full context. What would you like me to do with it?' });
        }
        messages.push({ role: 'user', content: instruction });

        const resp = await chatCompletionStreaming(messages, {
          temperature: validTemperature(temperature) ?? route.hints.chatTemp,
          maxTokens: validMaxTokens(max_tokens),
          model: route.modelId,
          responseFormat,
          progressToken,
          sampling: extractSamplingParams(args as Record<string, unknown>),
        });

        recordUsage(resp);
        const footer = formatFooter(resp);
        return {
          content: [{ type: 'text', text: resp.content + footer }],
          ...withStructured(buildStructured(resp)),
        };
      }

      case 'code_task': {
        const { code, task, language, max_tokens: codeMaxTokens, model } = args as {
          code: string;
          task: string;
          language?: string;
          max_tokens?: number;
          model?: string;
        };

        const lang = language || 'unknown';
        const route = await routeToModel('code', model);

        // Task goes in system message so smaller models don't lose it once
        // the code block fills the attention window. Code is sole user content.
        const codeMessages: ChatMessage[] = [
          {
            role: 'system',
            content: buildSystemPrompt({
              base: `You are a senior ${lang} developer. Your task: ${task}`,
              formatLine: 'Be specific - reference line numbers, function names, and concrete fixes. Output your analysis as a markdown list.',
              modelConstraint: route.hints.outputConstraint,
            }),
          },
          {
            role: 'user',
            content: `\`\`\`${lang}\n${code}\n\`\`\``,
          },
        ];

        const codeResp = await chatCompletionStreaming(codeMessages, {
          temperature: route.hints.codeTemp,
          // Pass the (validated) value, undefined when omitted, so the
          // 25%-of-context auto-derivation in chatCompletionStreamingInner fires
          // - matching code_task_files. Forcing DEFAULT_MAX_TOKENS here made
          // options.maxTokens always truthy, capping long generations at 16K.
          maxTokens: validMaxTokens(codeMaxTokens),
          model: route.modelId,
          progressToken,
          sampling: extractSamplingParams(args as Record<string, unknown>),
        });

        recordUsage(codeResp);
        const codeFooter = formatFooter(codeResp, lang);
        const suggestionLine = route.suggestion ? `\n${route.suggestion}` : '';
        return {
          content: [{ type: 'text', text: codeResp.content + codeFooter + suggestionLine }],
          ...withStructured(buildStructured(codeResp, { language: lang })),
        };
      }

      case 'code_task_files': {
        const { paths, task, language, max_tokens: codeMaxTokens, model } = args as {
          paths: string[];
          task: string;
          language?: string;
          max_tokens?: number;
          model?: string;
        };

        if (!Array.isArray(paths) || paths.length === 0) {
          return {
            content: [{ type: 'text', text: 'Error: paths must be a non-empty array of absolute file paths.' }],
            isError: true,
          };
        }

        // Reject relative paths early - silent resolution against cwd is surprising.
        const relative = paths.filter((p) => typeof p !== 'string' || !isAbsolute(p));
        if (relative.length > 0) {
          return {
            content: [{ type: 'text', text: `Error: all paths must be absolute. Relative paths: ${JSON.stringify(relative)}` }],
            isError: true,
          };
        }

        // Read all files in parallel. One unreadable file doesn't sink the call —
        // failures become inline error sections so the model can still reason about
        // the rest of the bundle.
        const reads = await Promise.allSettled(
          paths.map(async (p) => ({ path: p, content: await readGuardedFile(p) })),
        );

        const sections: string[] = [];
        let successCount = 0;
        reads.forEach((r, i) => {
          const p = paths[i];
          if (r.status === 'fulfilled') {
            successCount++;
            sections.push(`=== ${basename(p)} (${p}) ===\n${r.value.content}`);
          } else {
            const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
            sections.push(`=== ${basename(p)} (${p}) - READ FAILED ===\n[Could not read: ${reason}]`);
          }
        });

        if (successCount === 0) {
          return {
            content: [{ type: 'text', text: `Error: none of the ${paths.length} file(s) could be read. Check the paths and permissions.\n\n${sections.join('\n\n')}` }],
            isError: true,
          };
        }

        const lang = language || 'unknown';
        const route = await routeToModel('code', model);

        const combined = sections.join('\n\n');

        // Pre-flight prefill estimate. Huge inputs can legitimately exceed
        // the MCP client's ~60s request timeout during prompt processing, and
        // progress notifications don't reset that timeout on Claude Desktop.
        // If measured per-model data in the SQLite cache shows this input
        // would obviously overrun, refuse with a concrete diagnostic so the
        // caller knows to split or trim instead of waiting for a silent hang.
        //
        // Preferred method: linear fit `TTFT ≈ α + β·prompt_tokens` over the
        // most recent PREFILL_SAMPLES_PER_MODEL (prompt_tokens, TTFT_ms) pairs.
        // Separates fixed per-request overhead from per-token prefill cost and
        // avoids the under-prediction a ratio-of-averages produces on inputs
        // much larger than the historical mean.
        const estimate = await estimatePrefill(combined.length, route.modelId);
        // A poor fit (low R² - e.g. bimodal samples straddling a backend
        // restart with different perf settings) must not refuse the call: a
        // false refusal is worse than a false-ok that the prefill keepalive
        // and timeout machinery already handle.
        // A ratio estimate is only trusted while it's interpolating - see
        // isConfidentPrefillEstimate for the cloud-model case that motivated it.
        const isConfidentEstimate = isConfidentPrefillEstimate(estimate);
        if (isConfidentEstimate && estimate.estimatedSeconds > PREFILL_REFUSE_THRESHOLD_SEC) {
          const estSec = Math.round(estimate.estimatedSeconds);
          const basisLine = estimate.basis === 'linear-fit'
            ? `• Estimator: linear fit - TTFT ≈ ${Math.round(estimate.fit!.alphaMs)}ms + ${estimate.fit!.betaMsPerToken.toFixed(2)}ms/token (n=${estimate.fit!.n}, R²=${estimate.fit!.r2.toFixed(2)})`
            : `• Estimator: ratio fallback - ~${Math.round(estimate.prefillTokPerSec!)} tok/s (from ${lifetime.modelStats.get(route.modelId)?.ttftCalls ?? 0} prior calls; less accurate for inputs far from the historical mean)`;
          return {
            content: [{
              type: 'text',
              text:
                `Error: estimated prefill time exceeds the ~60s MCP client timeout.\n\n` +
                `• Input size: ~${estimate.inputTokens.toLocaleString()} tokens across ${successCount} file(s)\n` +
                `${basisLine}\n` +
                `• Estimated prefill: ~${estSec}s (threshold: ${PREFILL_REFUSE_THRESHOLD_SEC}s)\n\n` +
                `Options: split the files into smaller groups, trim the largest file, or use \`code_task\` with a focused excerpt. ` +
                `If you know this workstation can handle it, pass fewer files or run the task again when the measured rate improves.`,
            }],
            isError: true,
          };
        }
        if (estimate.estimatedSeconds > PREFILL_WARN_THRESHOLD_SEC) {
          const basisDetail = estimate.basis === 'linear-fit'
            ? `linear-fit n=${estimate.fit!.n} R²=${estimate.fit!.r2.toFixed(2)}`
            : estimate.basis;
          process.stderr.write(
            `[houtini-lm] Large input warning: ~${estimate.inputTokens} tokens, est prefill ~${Math.round(estimate.estimatedSeconds)}s (${basisDetail}). Proceeding.\n`,
          );
        }

        const codeMessages: ChatMessage[] = [
          {
            role: 'system',
            content: buildSystemPrompt({
              base: `You are a senior ${lang} developer. Your task: ${task}\n\nThe user has provided ${paths.length} file(s), concatenated below with \`=== filename ===\` headers. Reference files by name in your output.`,
              formatLine: 'Be specific - line numbers, function names, concrete fixes. Output your analysis as a markdown list.',
              modelConstraint: route.hints.outputConstraint,
            }),
          },
          {
            role: 'user',
            content: `\`\`\`${lang}\n${combined}\n\`\`\``,
          },
        ];

        // Pass codeMaxTokens raw (not `?? DEFAULT_MAX_TOKENS`) so the 25%-of-context
        // auto-derivation in chatCompletionStreamingInner fires when the caller omits it.
        const codeResp = await chatCompletionStreaming(codeMessages, {
          temperature: route.hints.codeTemp,
          maxTokens: validMaxTokens(codeMaxTokens),
          model: route.modelId,
          progressToken,
          sampling: extractSamplingParams(args as Record<string, unknown>),
        });

        const readSummary = successCount === paths.length
          ? `${paths.length} file(s) read`
          : `${successCount}/${paths.length} file(s) read`;
        recordUsage(codeResp);
        const codeFooter = formatFooter(codeResp, `${lang} · ${readSummary}`);
        const suggestionLine = route.suggestion ? `\n${route.suggestion}` : '';
        return {
          content: [{ type: 'text', text: codeResp.content + codeFooter + suggestionLine }],
          ...withStructured(buildStructured(codeResp, {
            language: lang,
            filesRead: successCount,
            filesTotal: paths.length,
          })),
        };
      }

      case 'discover': {
        const start = Date.now();
        let models: ModelInfo[];
        try {
          // Always live - and refresh the cache inference reads from while we're here.
          models = await fetchAndPublishModelList();
        } catch (err) {
          const ms = Date.now() - start;
          const reason = err instanceof Error && err.name === 'AbortError'
            ? `Host unreachable (timed out after ${ms}ms)`
            : `Connection failed: ${err instanceof Error ? err.message : String(err)}`;
          return {
            content: [{
              type: 'text',
              text: `Status: OFFLINE\nEndpoint: ${redactUrl(LM_BASE_URL)}\n${reason}\n\nThe local LLM is not available right now. Do not attempt to delegate tasks to it.`,
            }],
          };
        }
        const ms = Date.now() - start;

        if (models.length === 0) {
          return {
            content: [{
              type: 'text',
              text: `Status: ONLINE (no model loaded)\nEndpoint: ${redactUrl(LM_BASE_URL)}\nLatency: ${ms}ms\n\nThe server is running but no model is loaded. Ask the user to load a model in LM Studio.`,
            }],
          };
        }

        const loaded = models.filter((m) => m.state === 'loaded' || !m.state);
        const available = models.filter((m) => m.state === 'not-loaded');

        // Models are downloaded but none is loaded (LM Studio with nothing
        // active). `loaded` still includes state-less models from backends that
        // don't report load state, so this fires only when every model is
        // genuinely not-loaded. Report it distinctly instead of presenting an
        // unloaded model as active - delegating to it would trigger an on-demand
        // load on the first call and likely blow the client's request timeout.
        if (loaded.length === 0) {
          const names = (available.length > 0 ? available : models).map((m) => m.id).join(', ');
          return {
            content: [{
              type: 'text',
              text: `Status: ONLINE (no model loaded)\nEndpoint: ${redactUrl(LM_BASE_URL)}\nLatency: ${ms}ms\n\nThe server is running but no model is currently loaded. Downloaded models the user can load: ${names}\n\nDo not delegate tasks until a model is loaded.`,
            }],
          };
        }

        // The active model is the one unpinned calls will actually land on: the
        // HOUTINI_LM_MODEL pin when set (and served), otherwise the first listed.
        const pinnedEntry = LM_MODEL ? models.find((m) => m.id === LM_MODEL) : undefined;
        const primary = pinnedEntry || loaded[0] || models[0];
        const ctx = getContextLength(primary);
        const primaryProfile = await getModelProfileAsync(primary);

        // Use sessionSummary() so discover matches the footer format and
        // automatically picks up the lifetime line when the SQLite cache has
        // cross-session data.
        const summary = sessionSummary();
        const sessionStats = session.calls > 0 || lifetime.totalCalls > 0
          ? `\n${summary}`
          : `\n💰 Offloaded - this session: 0 tokens, no calls yet. Measured speed for each model will appear here after the first real call.`;

        // Measured speed line for the active model. Discover intentionally does
        // not run a synthetic warmup - speed is captured from real tasks, so the
        // numbers reflect actual workload rather than a contrived benchmark.
        // Shows session stats when this session has measured calls; otherwise
        // falls back to workstation lifetime stats so Claude sees historical
        // perf from call 1 instead of "not yet benchmarked".
        const primaryStats = session.modelStats.get(primary.id);
        const primaryLifetime = lifetime.modelStats.get(primary.id);
        let speedLine = '';
        if (primaryStats && primaryStats.perfCalls > 0) {
          const avgTtft = primaryStats.ttftCalls > 0 ? Math.round(primaryStats.totalTtftMs / primaryStats.ttftCalls) : 0;
          const avgTokSec = (primaryStats.totalTokPerSec / primaryStats.perfCalls).toFixed(1);
          speedLine = `Measured speed (session): ${avgTokSec} tok/s · TTFT ${avgTtft}ms (${primaryStats.perfCalls} call${primaryStats.perfCalls === 1 ? '' : 's'})\n`;
          if (primaryLifetime && primaryLifetime.perfCalls > primaryStats.perfCalls) {
            const lAvgTtft = primaryLifetime.ttftCalls > 0 ? Math.round(primaryLifetime.totalTtftMs / primaryLifetime.ttftCalls) : 0;
            const lAvgTokSec = (primaryLifetime.totalTokPerSec / primaryLifetime.perfCalls).toFixed(1);
            speedLine += `Measured speed (lifetime on this workstation): ${lAvgTokSec} tok/s · TTFT ${lAvgTtft}ms (${primaryLifetime.perfCalls} calls)\n`;
          }
        } else if (primaryLifetime && primaryLifetime.perfCalls > 0) {
          const lAvgTtft = primaryLifetime.ttftCalls > 0 ? Math.round(primaryLifetime.totalTtftMs / primaryLifetime.ttftCalls) : 0;
          const lAvgTokSec = (primaryLifetime.totalTokPerSec / primaryLifetime.perfCalls).toFixed(1);
          speedLine = `Measured speed (lifetime on this workstation): ${lAvgTokSec} tok/s · TTFT ${lAvgTtft}ms (${primaryLifetime.perfCalls} calls, last used ${new Date(primaryLifetime.lastUsedAt).toISOString().slice(0, 10)})\n`;
        } else {
          speedLine = `Measured speed: not yet benchmarked - will be captured on the first real call.\n`;
        }

        const ctxLine = hasReportedContext(primary)
          ? `${ctx.toLocaleString()} tokens`
          : `not reported by the backend (assuming ${ctx.toLocaleString()} - set HOUTINI_LM_CONTEXT_WINDOW to correct it)`;

        let text =
          `Status: ONLINE (houtini-lm ${SERVER_VERSION})\n` +
          `Endpoint: ${redactUrl(LM_BASE_URL)} (${backendLabel()})\n` +
          `Connection latency: ${ms}ms (does not reflect inference speed)\n` +
          `Active model: ${primary.id}${primary.upstream_model ? ` → ${primary.upstream_model}` : ''}${pinnedEntry ? ' (pinned via HOUTINI_LM_MODEL)' : ''}\n` +
          `Context window: ${ctxLine}\n` +
          (primary.max_output_tokens ? `Max output: ${primary.max_output_tokens.toLocaleString()} tokens\n` : '') +
          speedLine;

        // With several chat models and no pin, routing scores them by task and,
        // on a tie (the norm for router aliases and big catalogues), takes the
        // first listed. Say so - that's how work silently lands on a model the
        // user meant to spare (e.g. a local GPU behind a router's first alias).
        const chatModels = loaded.filter((m) => m.type !== 'embeddings');
        if (!LM_MODEL && chatModels.length > 1) {
          text += `Routing: no HOUTINI_LM_MODEL pin - unpinned calls route by task and, on a tie, land on the first listed model (${chatModels[0].id}). Pin one, or pass \`model\` per call, to control where work goes.\n`;
        } else if (LM_MODEL && !pinnedEntry) {
          text += `Routing: HOUTINI_LM_MODEL=${LM_MODEL} is set but this endpoint doesn't list it - calls will still be sent to that id.\n`;
        }

        if (primaryProfile) {
          text += `Family: ${primaryProfile.family}\n`;
          text += `Description: ${primaryProfile.description}\n`;
          if (primaryProfile.bestFor.length > 0) text += `Best for: ${primaryProfile.bestFor.join(', ')}\n`;
          if (primaryProfile.strengths.length > 0) text += `Strengths: ${primaryProfile.strengths.join(', ')}\n`;
          if (primaryProfile.weaknesses.length > 0) {
            text += `Weaknesses: ${primaryProfile.weaknesses.join(', ')}\n`;
          }
        }

        // Cap the catalogue. A router or OpenRouter can list hundreds of models,
        // and discover is meant to be cheap - list_models has the full set.
        if (loaded.length > 0) {
          const shown = loaded.slice(0, DISCOVER_MODEL_LIMIT);
          text += `\nLoaded models (● ready to use):\n`;
          text += (await Promise.all(shown.map((m) => formatModelDetail(m)))).join('\n\n');
          if (loaded.length > shown.length) {
            text += `\n\n  …and ${loaded.length - shown.length} more. Run list_models for the full catalogue.`;
          }
        }

        if (available.length > 0) {
          const shown = available.slice(0, DISCOVER_MODEL_LIMIT);
          text += `\n\nAvailable models (○ downloaded, not loaded - can be activated in LM Studio):\n`;
          text += (await Promise.all(shown.map((m) => formatModelDetail(m)))).join('\n\n');
          if (available.length > shown.length) {
            text += `\n\n  …and ${available.length - shown.length} more. Run list_models for the full catalogue.`;
          }
        }

        // Per-model performance stats from this session
        if (session.modelStats.size > 0) {
          text += `\n\nPerformance (this session):\n`;
          for (const [modelId, stats] of session.modelStats) {
            const avgTtft = stats.ttftCalls > 0 ? Math.round(stats.totalTtftMs / stats.ttftCalls) : 0;
            const avgTokSec = stats.perfCalls > 0 ? (stats.totalTokPerSec / stats.perfCalls).toFixed(1) : '?';
            text += `  ${modelId}: ${stats.calls} calls, avg TTFT ${avgTtft}ms, avg ${avgTokSec} tok/s\n`;
          }
        }

        // Workstation lifetime stats - built from SQLite, persists across restarts.
        // Only shown when there's lifetime data beyond this session, so a first-run
        // user doesn't see a duplicate of the session block above.
        const hasLifetimeBeyondSession = Array.from(lifetime.modelStats.entries())
          .some(([id, l]) => l.calls > (session.modelStats.get(id)?.calls ?? 0));
        if (hasLifetimeBeyondSession) {
          text += `\nPerformance (lifetime on this workstation):\n`;
          for (const [modelId, stats] of lifetime.modelStats) {
            const avgTtft = stats.ttftCalls > 0 ? Math.round(stats.totalTtftMs / stats.ttftCalls) : 0;
            const avgTokSec = stats.perfCalls > 0 ? (stats.totalTokPerSec / stats.perfCalls).toFixed(1) : '?';
            const lastUsed = new Date(stats.lastUsedAt).toISOString().slice(0, 10);
            text += `  ${modelId}: ${stats.calls} calls, avg TTFT ${avgTtft}ms, avg ${avgTokSec} tok/s (last used ${lastUsed})\n`;
          }
        }

        text += `${sessionStats}\n\n`;
        text += `The local LLM is available. You can delegate tasks using chat, custom_prompt, code_task, code_task_files, or embed.`;

        return { content: [{ type: 'text', text }] };
      }

      case 'list_models': {
        const models = await fetchAndPublishModelList();
        if (!models.length) {
          return { content: [{ type: 'text', text: 'No models currently loaded or available.' }] };
        }

        const loaded = models.filter((m) => m.state === 'loaded' || !m.state);
        const available = models.filter((m) => m.state === 'not-loaded');

        // Full detail for a handful of models; one line each for a big
        // catalogue (routers, OpenRouter) so the listing doesn't flood the
        // client's context - the thing this whole server exists to protect.
        const compact = models.length > LIST_MODELS_DETAIL_LIMIT;
        const render = async (ms: ModelInfo[]) => compact
          ? ms.map(formatModelLine).join('\n')
          : (await Promise.all(ms.map((m) => formatModelDetail(m, true)))).join('\n\n');

        let text = compact ? `${models.length} models (compact view - pin one with HOUTINI_LM_MODEL or pass \`model\` per call).\n\n` : '';

        // list_models enriches with HuggingFace data (cached after first call)
        if (loaded.length > 0) {
          text += `Loaded models (● ready to use):\n\n`;
          text += await render(loaded);
        }

        if (available.length > 0) {
          if (text) text += '\n\n';
          text += `Available models (○ downloaded, not loaded):\n\n`;
          text += await render(available);
        }

        return { content: [{ type: 'text', text }] };
      }

      case 'embed': {
        const { input, model: embedModel } = args as { input: string; model?: string };

        return await withInferenceLock(async () => {
          const embedBody: Record<string, unknown> = { input };
          if (embedModel) {
            embedBody.model = embedModel;
          }

          const res = await fetchWithTimeout(
            `${LM_BASE_URL}/v1/embeddings`,
            { method: 'POST', headers: apiHeaders(), body: JSON.stringify(embedBody) },
            INFERENCE_CONNECT_TIMEOUT_MS,
          );

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            throw new Error(`Embeddings API error ${res.status}: ${errText}`);
          }

          const data = (await res.json()) as {
            data: { embedding: number[]; index: number }[];
            model: string;
            usage?: { prompt_tokens: number; total_tokens: number };
          };

          const embedding = data.data[0]?.embedding;
          if (!embedding) throw new Error('No embedding returned');

          const usageInfo = data.usage
            ? `${data.usage.prompt_tokens} tokens embedded`
            : '';

          // Round to 7 significant figures for transport. Embedding components
          // are ~[-1, 1], so this is lossless for any similarity use but roughly
          // halves the serialised size - which for high-dimension models
          // (4k–8k dims) keeps the tool result from bloating the client context
          // or exceeding its result-size limit. Dimensions are preserved.
          const compact = (embedding as number[]).map((x) => Number(x.toPrecision(7)));

          const embedResult = {
            model: data.model,
            dimensions: embedding.length,
            embedding: compact,
            usage: usageInfo,
          };
          return {
            content: [{ type: 'text', text: JSON.stringify(embedResult) }],
            ...withStructured(embedResult),
          };
        });
      }

      case 'stats': {
        const { model: filterModel } = args as { model?: string };

        const lines: string[] = [];
        lines.push(`## Houtini LM stats`);
        lines.push('');
        lines.push(`**Endpoint**: ${redactUrl(LM_BASE_URL)} (${backendLabel()})`);
        if (lifetime.firstSeenAt) {
          lines.push(`**First call on this workstation**: ${new Date(lifetime.firstSeenAt).toISOString().slice(0, 10)}`);
        }
        lines.push('');

        // Totals block
        lines.push(`### Totals`);
        lines.push('');
        lines.push(`| Scope    | Calls | Prompt tokens | Completion tokens | Total tokens |`);
        lines.push(`|----------|------:|--------------:|------------------:|-------------:|`);
        lines.push(`| Session  | ${session.calls} | ${session.promptTokens.toLocaleString()} | ${session.completionTokens.toLocaleString()} | ${(session.promptTokens + session.completionTokens).toLocaleString()} |`);
        lines.push(`| Lifetime | ${lifetime.totalCalls} | - | - | ${lifetime.totalTokens.toLocaleString()} |`);
        lines.push('');

        // Per-model block (union of session + lifetime model ids)
        const modelIds = new Set<string>([
          ...session.modelStats.keys(),
          ...lifetime.modelStats.keys(),
        ]);
        const filtered = filterModel ? [...modelIds].filter((m) => m === filterModel) : [...modelIds];

        if (filtered.length > 0) {
          lines.push(`### Per-model performance`);
          lines.push('');
          lines.push(`| Model | Scope | Calls | Avg TTFT (ms) | Avg tok/s | Prompt tokens | Last used |`);
          lines.push(`|-------|-------|------:|--------------:|----------:|--------------:|-----------|`);
          for (const modelId of filtered.sort()) {
            const s = session.modelStats.get(modelId);
            const l = lifetime.modelStats.get(modelId);
            if (s) {
              const avgTtft = s.ttftCalls > 0 ? Math.round(s.totalTtftMs / s.ttftCalls) : '—';
              const avgTokSec = s.perfCalls > 0 ? (s.totalTokPerSec / s.perfCalls).toFixed(1) : '—';
              lines.push(`| ${modelId} | session | ${s.calls} | ${avgTtft} | ${avgTokSec} | - | - |`);
            }
            if (l) {
              const avgTtft = l.ttftCalls > 0 ? Math.round(l.totalTtftMs / l.ttftCalls) : '—';
              const avgTokSec = l.perfCalls > 0 ? (l.totalTokPerSec / l.perfCalls).toFixed(1) : '—';
              const lastUsed = new Date(l.lastUsedAt).toISOString().slice(0, 10);
              lines.push(`| ${modelId} | lifetime | ${l.calls} | ${avgTtft} | ${avgTokSec} | ${l.totalPromptTokens.toLocaleString()} | ${lastUsed} |`);
            }
          }
          lines.push('');
        } else if (filterModel) {
          lines.push(`No history for model: \`${filterModel}\`. Try \`list_models\` to see what's been used.`);
          lines.push('');
        } else {
          lines.push(`No calls yet - delegate a task via \`chat\`, \`custom_prompt\`, \`code_task\`, or \`code_task_files\` to start building stats.`);
          lines.push('');
        }

        // Reasoning-token diagnostic (lifetime only - needs persistence to be meaningful)
        if (!filterModel) {
          // Sum reasoning tokens across all models. We store this per-model
          // in SQLite but not in the in-memory mirror, so fetch on demand.
          try {
            const rows = await getAllPerformance();
            const totalReasoning = rows.reduce((sum, r) => sum + (r.totalReasoningTokens || 0), 0);
            const totalCompletion = rows.reduce((sum, r) => sum + r.totalCompletionTokens, 0);
            if (totalCompletion > 0) {
              const pct = ((totalReasoning / totalCompletion) * 100).toFixed(1);
              lines.push(`### Reasoning-token overhead (lifetime)`);
              lines.push('');
              lines.push(`${totalReasoning.toLocaleString()} / ${totalCompletion.toLocaleString()} completion tokens spent on hidden reasoning (${pct}% of generation budget). ` +
                (parseFloat(pct) > 30
                  ? `**High** - consider loading a non-thinking model, or check that \`reasoning_effort\` is being honoured (see stderr logs).`
                  : parseFloat(pct) > 10
                    ? `Moderate - normal for thinking-model families.`
                    : `Low - reasoning is effectively suppressed.`));
              lines.push('');
            }
          } catch { /* best-effort - don't fail the tool call */ }
        }

        lines.push(`*Stats persist across restarts in \`~/.houtini-lm/model-cache.db\`.*`);

        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
      isError: true,
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`Houtini LM server running (${redactUrl(LM_BASE_URL)})\n`);

  // Background: fetch the model list, which profiles the models via HF into
  // the SQLite cache (profileInBackground). Non-blocking - the server is
  // already accepting requests. If the endpoint is down now, the first
  // successful list later in the session does the profiling instead.
  fetchAndPublishModelList()
    .catch((err) => process.stderr.write(`[houtini-lm] Endpoint not reachable at startup; models will be profiled on first contact: ${err}\n`));

  // Hydrate the in-memory lifetime mirror from SQLite so the very first
  // tool call this session shows historical savings + per-model perf.
  // Non-blocking too; the footer degrades to session-only if this fails.
  hydrateLifetimeFromDb().catch((err) =>
    process.stderr.write(`[houtini-lm] Lifetime hydration skipped: ${err}\n`),
  );
}

main().catch((error) => {
  process.stderr.write(`Fatal error: ${error}\n`);
  process.exit(1);
});
