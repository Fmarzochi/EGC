#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { llmRoute, keywordRoute, llmRoutingEnabled, hasProviderKey } from './llm-router.js';
import { CATALOG } from './catalog-index.js';
import { installedComponentSources, splitByInstallation, INSTALL_HINT } from './installed-components.js';

function hideEgcRootOnWindows(): void {
  if (process.platform !== 'win32') return;
  const egcRoot = path.join(os.homedir(), '.egc');
  const attribPath = path.join(process.env.SystemRoot || String.raw`C:\Windows`, 'System32', 'attrib.exe');
  spawnSync(attribPath, ['+h', egcRoot], { stdio: 'ignore', shell: false });
}
import { z } from 'zod';
import { validateCommand, validateWrite, isProtectedPath, secretPathChecker, resolveWriteTarget } from './validator.js';
import { redactPayload, redactText, writeAuditEntry } from './audit-log.js';
import { scanForInjection } from './prompt-injection-scanner.js';
import { runCompressionPipeline, splitAlreadyCrushed } from './compression-pipeline.js';
import { createRateLimiter, rateLimitSettings } from './rate-limit.js';
import { autoLearn } from './learn-writer.js';
import { compressViaHeadroom } from './headroom-client.js';
import { buildRelevantContext, resolveRoot } from './graph-context.js';
import {
  DEFAULT_IMPACT_HOPS, DEFAULT_TOOL_TOKENS, MAX_IMPACT_HOPS, MAX_TOOL_TOKENS, MIN_TOOL_TOKENS, explainTarget, impactOfTarget, type GraphToolDeps
} from './graph-tools.js';
import { rankProjectFiles } from './file-rank.js';
import { prepareHandoff, MIN_CONTEXT_BUDGET_TOKENS, MAX_CONTEXT_BUDGET_TOKENS, MIN_OUTPUT_BUDGET_TOKENS, MAX_OUTPUT_BUDGET_TOKENS } from './handoff.js';

interface RoutingResult {
  agents: string[];
  skills: string[];
  scores: Record<string, number>;
  rejected: string[];
  provider: string;
  installation: 'known' | 'unknown';
  not_installed: string[];
  install_hint?: string;
}

// The routed names, split by what the active tool has installed: a caller
// must never be pointed at a component it cannot invoke. When no install
// state can be found the split is unknown and every name stays listed.
// A name can belong to more than one catalog entry (a skill and a rule of
// the same name): the name is available when any of its entries is.
function withInstallation(routing: { agents: string[]; skills: string[]; scores: Record<string, number>; rejected: string[]; provider: string }): RoutingResult {
  // The tool is known from its environment variables or, failing that, from
  // the client name it sent in the MCP initialize handshake.
  const installed = installedComponentSources({ clientName: server.getClientVersion()?.name });
  const entriesByName = new Map<string, Array<(typeof CATALOG)[number]>>();
  for (const entry of CATALOG) {
    const group = entriesByName.get(entry.name) ?? [];
    group.push(entry);
    entriesByName.set(entry.name, group);
  }
  const split = (names: string[]) => {
    const available: string[] = [];
    const missing: string[] = [];
    for (const name of new Set(names)) {
      const group = entriesByName.get(name) ?? [];
      if (splitByInstallation(group, installed).available.length > 0) available.push(name);
      else missing.push(name);
    }
    return { available, missing };
  };
  const skills = split(routing.skills);
  const agents = split(routing.agents);
  const notInstalled = [...skills.missing, ...agents.missing];
  return {
    ...routing,
    skills: skills.available,
    agents: agents.available,
    installation: installed.known ? 'known' : 'unknown',
    not_installed: notInstalled,
    ...(notInstalled.length > 0 ? { install_hint: INSTALL_HINT } : {}),
  };
}

async function routeTask(prompt: string): Promise<RoutingResult> {
  // The prompt leaves the machine only when the user opted in; a key alone
  // keeps routing local.
  const llm = llmRoutingEnabled() ? await llmRoute(prompt) : null;
  if (llm) {
    return withInstallation({ ...llm, scores: {}, rejected: [] });
  }
  return withInstallation({ ...keywordRoute(prompt), provider: 'keyword' });
}

function keywordRoutingHint(): string {
  const enabled = llmRoutingEnabled();
  const keyed = hasProviderKey();
  const keys = 'ANTHROPIC_API_KEY, GEMINI_API_KEY (or GOOGLE_API_KEY), OPENAI_API_KEY, or OPENROUTER_API_KEY';
  if (!enabled && !keyed) {
    return 'Routing is local: the candidates were scored against the catalog on this machine and the caller decides by intent, in the prompt\'s own language; no API key is needed. Names under not_installed exist in the catalog but are not installed for this tool.';
  }
  if (!enabled) {
    return 'Semantic routing is off: a provider key is set, but the task prompt is only sent to that provider when EGC_LLM_ROUTING=1 is set as well.';
  }
  if (!keyed) {
    return `Semantic routing is on but no provider key is set (${keys}); routing stayed local.`;
  }
  return 'Semantic routing fell back to local keyword scoring for this prompt.';
}

class PersistentLogger {
  private readonly logPath: string;
  private readonly maxSizeBytes = 5 * 1024 * 1024; // 5MB

  constructor(serviceName: string) {
    const logDir = path.join(os.homedir(), '.egc', 'logs');
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    hideEgcRootOnWindows();
    this.logPath = path.join(logDir, `${serviceName}.log`);
  }

  async log(level: 'INFO'|'WARN'|'ERROR'|'AUDIT'|'DEBUG', action: string, status?: string, meta: Record<string, unknown> = {}) {
    // The raw command reaches this logger verbatim, credentials included;
    // redact before anything is written to stderr or to disk.
    const payload = JSON.stringify({ timestamp: new Date().toISOString(), level, type: 'AUDIT', action, status, ...redactPayload(meta) });
    console.error(payload); // MCP strict requirement
    try {
      try {
        const stats = await fs.promises.stat(this.logPath);
        if (stats.size > this.maxSizeBytes) {
           await fs.promises.rename(this.logPath, `${this.logPath}.${Date.now()}.bak`);
        }
      } catch (_e) { // NOSONAR: rotating a missing log file is a no-op
        // file might not exist
      }
      await fs.promises.appendFile(this.logPath, payload + '\n', { encoding: 'utf-8', mode: 0o600 });
    } catch(err) {
      console.error('[EGC Guardian] PersistentLogger failed to write:', err);
    }
  }
}

const sysLogger = new PersistentLogger('egc-guardian-router');

// Security audit log writes are handled by audit-log.ts (writeAuditEntry).

function auditLog(action: string, status: 'ALLOWED'|'DENIED'|'FLAGGED'|'MUTATED'|'ONLINE'|'SHUTDOWN'|'FATAL', details: Record<string, unknown> = {}) {
  let level: 'ERROR' | 'INFO' | 'AUDIT';
  if (status === 'FATAL' || status === 'DENIED') level = 'ERROR';
  else if (status === 'ONLINE' || status === 'SHUTDOWN') level = 'INFO';
  else level = 'AUDIT';
  sysLogger.log(level, action, status, details).catch((err: unknown) => {
    console.error('[EGC Guardian] PersistentLogger failed to write:', err);
  });
  if (status === 'DENIED' || status === 'FLAGGED') writeAuditEntry(action, status, details);
}

const server = new Server({ name: "egc-guardian-router", version: "3.0.0" }, { capabilities: { tools: {} } });

// Validation logic lives in validator.ts: imported above

const ValidateCommandSchema = z.object({
  command: z.string().min(1)
});

const ValidateWriteSchema = z.object({
  filepath: z.string().min(1),
  cwd: z.string().nullish()
});

const ValidateContentSchema = z.object({
  content: z.string().min(1).max(2_000_000),
  source: z.string().max(512).optional()
});

const ReduceContextSchema = z.object({
  filepaths: z.array(z.string()),
  mode: z.enum(['FAST_RESPONSE', 'DEEP_COGNITION']).optional().default('DEEP_COGNITION')
});

const RankFilesSchema = z.object({
  query: z.string(),
  project_path: z.string().optional(),
  history: z.string().optional(),
  top_n: z.number().int().min(1).max(50).optional(),
  use_git: z.boolean().optional(),
  graph_hops: z.number().int().min(0).max(4).optional(),
  explain: z.boolean().optional()
});

// hops and budget_tokens carry no ceiling here: a value above the limit is held to it, not refused.
const GraphExplainSchema = z.object({
  target: z.string().min(1),
  file: z.string().optional(),
  line: z.number().int().min(1).optional(),
  project_path: z.string().optional(),
  budget_tokens: z.number().optional()
});

const GraphImpactSchema = GraphExplainSchema.extend({ hops: z.number().optional() });

const GRAPH_TARGET_PROPERTIES = {
  target: { type: "string", description: "A symbol name (parseConfig, Class.method or just method) or a file path of the project." },
  file: { type: "string", description: "File of the symbol, when the name alone matches several." },
  line: { type: "number", description: "First line of the symbol, when the name matches several in one file." },
  project_path: { type: "string", description: "Absolute project root. Defaults to the server's working directory." },
  budget_tokens: { type: "number", description: `Size of the answer in estimated tokens (${MIN_TOOL_TOKENS}-${MAX_TOOL_TOKENS}, default ${DEFAULT_TOOL_TOKENS}; held to the range).` }
};

const HandoffChunkSchema = z.object({
  text: z.string(),
  source: z.string().max(1024).optional(),
  critical: z.boolean().optional()
});

const PrepareHandoffSchema = z.object({
  objective: z.string().min(1),
  chunks: z.array(HandoffChunkSchema).optional(),
  scope_paths: z.array(z.string()).optional(),
  constraints: z.array(z.string()).optional(),
  completion_criteria: z.array(z.string()).optional(),
  parent_summary: z.string().optional(),
  context_budget_tokens: z.number().int().min(MIN_CONTEXT_BUDGET_TOKENS).max(MAX_CONTEXT_BUDGET_TOKENS).optional(),
  output_budget_tokens: z.number().int().min(MIN_OUTPUT_BUDGET_TOKENS).max(MAX_OUTPUT_BUDGET_TOKENS).optional()
});

const OrchestrateTaskSchema = z.object({
  prompt: z.string(),
  filepaths: z.array(z.string()).optional().default([]),
  heuristic_sandbox_id: z.string().optional(),
  project_path: z.string().optional(),
  context_budget_tokens: z.number().int().min(200).max(8000).optional()
});

server.setRequestHandler(ListToolsRequestSchema, () => {
  return {
    tools: [
      { name: "validate_command", description: "Validate command execution safety.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
      {
        name: "validate_write",
        description: "Validate write path safety. A relative filepath is judged in cwd, the directory the agent works in: pass it whenever filepath is relative.",
        inputSchema: {
          type: "object",
          properties: {
            filepath: { type: "string" },
            cwd: { type: "string", description: "Absolute path of the directory the agent works in. A relative filepath is resolved against it; without it, against the server's own working directory." },
          },
          required: ["filepath"],
        },
      },
      {
        name: "validate_content",
        description: "Heuristically scan untrusted content (fetched web pages, third-party files, API responses, fork PR diffs) for prompt-injection patterns before trusting it. Advisory only: returns [FLAGGED] or [CLEAN], never blocks -- the caller decides how to treat flagged content.",
        inputSchema: {
          type: "object",
          properties: {
            content: { type: "string", maxLength: 2_000_000, description: "The untrusted text to scan." },
            source: { type: "string", maxLength: 512, description: "Optional label for what this content is, e.g. 'file:path' or 'web:url', used for audit logging." }
          },
          required: ["content"]
        }
      },
      {
        name: "reduce_context", 
        description: "Adaptive Context Routing: Loads files and mutates payloads to save IDE token budget.", 
        inputSchema: { 
          type: "object", 
          properties: { 
            filepaths: { type: "array", items: { type: "string" } },
            mode: { type: "string", enum: ['FAST_RESPONSE', 'DEEP_COGNITION'] }
          }, 
          required: ["filepaths"] 
        } 
      },
      {
        name: "orchestrate_task",
        description: "Routes a prompt against the EGC catalog of skills, agents, and rules with local scoring on this machine, no API key needed; the result lists what the active tool has installed and, under not_installed, what only exists in the catalog. Only when EGC_LLM_ROUTING is set to 1, on, true or yes and a provider API key is available (ANTHROPIC_API_KEY, GEMINI_API_KEY (or GOOGLE_API_KEY), OPENAI_API_KEY, or OPENROUTER_API_KEY) is the task prompt sent to that provider for semantic routing instead. Also returns context-reduction metrics for any file payloads, and a relevant_context block of ranked snippets from the project's own JS/TS code, found through a local graph of its files, symbols, imports and references.",
        inputSchema: {
          type: "object",
          properties: {
             prompt: { type: "string" },
             filepaths: { type: "array", items: { type: "string" } },
             project_path: { type: "string", description: "Absolute path to the project root for relevant_context. Defaults to the server's working directory." },
             context_budget_tokens: { type: "number", description: "Token budget for relevant_context snippets (200-8000, default 2000)." }
          },
          required: ["prompt"]
        }
      },
      {
        name: "rank_files",
        description: "Ranks the project's files for a task using four signals: BM25 over path, symbols and first non-empty line (weight 1.0), path hits (1.5), local git state (uncommitted, branch, recency, co-change; 1.0), and import-graph propagation two hops from the top files (1.2). Returns the ranking, a three-block briefing, and on request an explain table of each signal's contribution. Pass history from get_state so the briefing includes session decisions.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "The task, in the user's words." },
            project_path: { type: "string", description: "Absolute project root. Defaults to the server's working directory." },
            history: { type: "string", description: "Session history to include under PROJECT HISTORY (e.g. the decisions from get_state)." },
            top_n: { type: "number", description: "How many files to return (1-50, default 10)." },
            use_git: { type: "boolean", description: "Include local git signals when the project is a repository (default true)." },
            graph_hops: { type: "number", description: "Import-graph hops from the top files (0-4, default 2; 0 disables)." },
            explain: { type: "boolean", description: "Include the explain table lines in the result." }
          },
          required: ["query"]
        }
      },
      {
        name: "graph_explain",
        description: "Explains a symbol or a file of the project's JS/TS code from the local code graph, without reading files: its definition, the files that import it, the symbols that reference it and the symbols it references, each with file and lines. A reference is a mention, not a proven call. A name that matches several symbols returns the candidates. Use it before searching for who uses something.",
        inputSchema: { type: "object", properties: GRAPH_TARGET_PROPERTIES, required: ["target"] },
        annotations: { readOnlyHint: true }
      },
      {
        name: "graph_impact",
        description: "Lists what may break when a symbol or a file of the project's JS/TS code changes: its dependents in the local code graph, by distance. An approximation that follows mentions and imports. truncated and truncated_by tell when the hop or the token limit left something out. Use it before a rename, a signature change or a removal.",
        inputSchema: {
          type: "object",
          properties: {
            ...GRAPH_TARGET_PROPERTIES,
            hops: { type: "number", description: `How far to follow the dependents (1-${MAX_IMPACT_HOPS}, default ${DEFAULT_IMPACT_HOPS}; held to the range).` }
          },
          required: ["target"]
        },
        annotations: { readOnlyHint: true }
      },
      {
        name: "prepare_handoff",
        description: "Builds a bounded context packet for handing a task off to a subagent: ranks excerpts by relevance to the objective, drops exact and near-duplicate chunks, keeps chunks marked critical in full, and fits the rest inside context_budget_tokens, truncating rather than silently dropping when the budget runs out. Returns the packet text, metrics (estimated, not tokenizer-exact), and the sources left out so they can be read on demand. Opt-in: orchestrate_task and reduce_context are unaffected.",
        inputSchema: {
          type: "object",
          properties: {
            objective: { type: "string", description: "What the subagent must accomplish, in one or two sentences." },
            chunks: {
              type: "array",
              description: "Candidate context excerpts to consider for inclusion.",
              items: {
                type: "object",
                properties: {
                  text: { type: "string" },
                  source: { type: "string", description: "File path or label this excerpt came from." },
                  critical: { type: "boolean", description: "Always include this chunk in full, even over budget." }
                },
                required: ["text"]
              }
            },
            scope_paths: { type: "array", items: { type: "string" }, description: "Paths the subagent's work is scoped to." },
            constraints: { type: "array", items: { type: "string" }, description: "Decisions or constraints the subagent must preserve." },
            completion_criteria: { type: "array", items: { type: "string" }, description: "What 'done' looks like for this handoff." },
            parent_summary: { type: "string", description: "Short summary of what the parent has already done; truncated first if the budget is tight." },
            context_budget_tokens: { type: "number", description: `Target size for the packet's context section in estimated tokens (${MIN_CONTEXT_BUDGET_TOKENS}-${MAX_CONTEXT_BUDGET_TOKENS}, default 2000).` },
            output_budget_tokens: { type: "number", description: `Target reply length to ask the subagent for, in estimated tokens (${MIN_OUTPUT_BUDGET_TOKENS}-${MAX_OUTPUT_BUDGET_TOKENS}). A prompt-level target, not an enforced limit.` }
          },
          required: ["objective"]
        }
      },
      {
        name: "auto_learn",
        description: "Mines recent tool failures from session history and writes actionable recommendations to all AI tool config files found in the project (CLAUDE.md, GEMINI.md, AGENTS.md, Cursor, Copilot, Devin Desktop, and others). Safe to call at any time; skips gracefully if no failures are found.",
        inputSchema: {
          type: "object",
          properties: {
            project_path: { type: "string", description: "Absolute path to the project root." },
            target_file: { type: "string", description: "Primary file to write recommendations to. Defaults to CLAUDE.md in the project root. Lessons are also propagated to all other AI tool config files found in the project." },
            limit: { type: "number", description: "Max number of failure patterns to surface (default 10)." }
          },
          required: ["project_path"]
        }
      }
    ]
  };
});

// 60 calls per tool and project per minute by default; EGC_MCP_RATE_MAX_CALLS
// and EGC_MCP_RATE_WINDOW_MS change it, here and in the memory server (#2142).
const { windowMs: RATE_WINDOW_MS, maxCalls: RATE_MAX_CALLS } = rateLimitSettings(process.env, { windowMs: 60_000, maxCalls: 60 });
const rateLimiter = createRateLimiter({ windowMs: RATE_WINDOW_MS, maxCalls: RATE_MAX_CALLS });

function checkRateLimit(tool: string, projectPath?: string | null): boolean {
  return rateLimiter.check(tool, projectPath);
}

function handleValidateCommand(toolArgs: unknown) {
  const { command } = ValidateCommandSchema.parse(toolArgs);
  const result = validateCommand(command);
  if (!result.allowed) {
    auditLog('COMMAND_EXECUTION', 'DENIED', { command, reason: result.reason, trust_level: result.trust_level });
    return { content: [{ type: "text", text: `[DENIED] ${result.reason}` }] };
  }
  auditLog('COMMAND_EXECUTION', 'ALLOWED', { command, trust_level: result.trust_level });
  return { content: [{ type: "text", text: "[ALLOWED]" }] };
}

function handleValidateWrite(toolArgs: unknown) {
  const { filepath, cwd } = ValidateWriteSchema.parse(toolArgs);
  const resolved = resolveWriteTarget(filepath, cwd);
  const result = validateWrite(filepath, cwd);
  if (!result.allowed) {
    auditLog('FILE_WRITE', 'DENIED', { filepath, resolved, reason: result.reason });
    return { content: [{ type: "text", text: `[DENIED] ${result.reason}` }] };
  }
  auditLog('FILE_WRITE', 'ALLOWED', { filepath: resolved });
  return { content: [{ type: "text", text: "[ALLOWED]" }] };
}

function handleValidateContent(toolArgs: unknown) {
  const { content, source } = ValidateContentSchema.parse(toolArgs);
  const findings = scanForInjection(content);
  if (findings.length > 0) {
    const categories = [...new Set(findings.map(f => f.category))];
    // Categories/reasons only, never the raw findings array: it carries
    // matched snippets straight out of untrusted content, which can include
    // secrets or private data sitting next to the pattern that tripped the
    // scan (cubic review, PR #1123). The audit log's redaction only covers
    // known key names and secret-shaped values, not arbitrary substrings.
    auditLog('CONTENT_SCAN', 'FLAGGED', { source, categories, reasons: findings.map(f => f.reason) });
    return { content: [{ type: "text", text: `[FLAGGED] ${findings.length} pattern(s): ${categories.join(', ')}` }] };
  }
  auditLog('CONTENT_SCAN', 'ALLOWED', { source });
  return { content: [{ type: "text", text: "[CLEAN]" }] };
}

async function loadContextFileChunks(filepath: string, totalBytesLoaded: number): Promise<{ chunks: string[]; bytes: number } | null> {
  try {
    const resolved = path.resolve(filepath);
    let realResolved: string;
    try {
      realResolved = fs.realpathSync(resolved);
    } catch {
      auditLog('CONTEXT_LOAD', 'DENIED', { filepath, reason: 'path resolution failed' });
      return null;
    }
    if (isProtectedPath(realResolved)) {
      auditLog('CONTEXT_LOAD', 'DENIED', { filepath, reason: 'protected path' });
      return null;
    }

    // SEC-05/SEC-06: enforce byte-load limits against the same file handle
    // used to read (stat-then-read on a path is a TOCTOU race if the file
    // is swapped between the two calls).
    const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
    const MAX_TOTAL_SIZE = 50 * 1024 * 1024; // 50MB

    const fileHandle = await fs.promises.open(realResolved, 'r');
    try {
      const stats = await fileHandle.stat();
      if (!stats.isFile()) {
        auditLog('CONTEXT_LOAD', 'DENIED', { filepath, reason: 'not a regular file' });
        return null;
      }
      if (stats.size > MAX_FILE_SIZE) {
        auditLog('CONTEXT_LOAD', 'DENIED', { filepath, reason: `file exceeds 10MB limit (${stats.size} bytes)` });
        return null;
      }
      if (totalBytesLoaded + stats.size > MAX_TOTAL_SIZE) {
        auditLog('CONTEXT_LOAD', 'DENIED', { filepath, reason: `aggregate size exceeds 50MB limit` });
        return null;
      }

      const content = await fileHandle.readFile('utf-8');
      const actualBytes = Buffer.byteLength(content, 'utf-8');
      if (actualBytes > MAX_FILE_SIZE) {
        auditLog('CONTEXT_LOAD', 'DENIED', { filepath, reason: `file exceeds 10MB limit (${actualBytes} bytes)` });
        return null;
      }
      if (totalBytesLoaded + actualBytes > MAX_TOTAL_SIZE) {
        auditLog('CONTEXT_LOAD', 'DENIED', { filepath, reason: `aggregate size exceeds 50MB limit` });
        return null;
      }

      // Split context into chunks/paragraphs to allow granular pruning
      const chunks = content.split('\n\n').filter(c => c.trim().length > 0);
      return { chunks, bytes: actualBytes };
    } finally {
      await fileHandle.close();
    }
  } catch (e: unknown) {
    const reason = e instanceof Error ? e.message : JSON.stringify(e);
    auditLog('CONTEXT_LOAD', 'DENIED', { filepath, reason });
    return null;
  }
}

async function handleReduceContext(toolArgs: unknown) {
  const { filepaths, mode } = ReduceContextSchema.parse(toolArgs);
  const rawPayloads: string[] = [];

  let totalBytesLoaded = 0;
  for (const filepath of filepaths) {
    const loaded = await loadContextFileChunks(filepath, totalBytesLoaded); // NOSONAR: sequential by design, each call needs the running totalBytesLoaded to enforce the 50MB aggregate limit across files
    if (!loaded) continue;
    rawPayloads.push(...loaded.chunks);
    totalBytesLoaded += loaded.bytes;
  }


  const pipeline = runCompressionPipeline(rawPayloads);

  // Phase 2: optional Headroom deep compression (falls back silently if proxy not running).
  // Chunks the Token Crusher already compressed stay out of this phase and
  // follow its output unchanged.
  let finalContent = pipeline.chunks.join('\n\n');
  let headroomSavingsPct = 0;
  let headroomTransforms: string[] = [];
  const { fresh, crushed } = splitAlreadyCrushed(pipeline.chunks);
  if (fresh.length > 0) {
    const hr = await compressViaHeadroom(fresh);
    if (hr !== null) {
      finalContent = [hr.text, ...crushed].join('\n\n');
      headroomSavingsPct = Math.round((1 - hr.bytes_after / hr.bytes_before) * 100);
      headroomTransforms = hr.transforms_applied;
    }
  }

  const finalBytes = Buffer.byteLength(finalContent, 'utf8');
  const totalSavingsPct = pipeline.bytes_before === 0
    ? 0
    : Math.round((1 - finalBytes / pipeline.bytes_before) * 100);

  auditLog('PAYLOAD_MUTATION', 'MUTATED', {
    mode,
    files_requested: filepaths.length,
    raw_chunks: rawPayloads.length,
    reduced_chunks: pipeline.chunks.length,
    bytes_before: pipeline.bytes_before,
    bytes_after: finalBytes,
    savings_pct: totalSavingsPct,
    volatile_findings: pipeline.volatile_findings,
    chunks_crushed: pipeline.chunks_crushed,
    headroom_savings_pct: headroomSavingsPct,
    headroom_transforms: headroomTransforms.length,
  });

  const headerParts = [
    `[reduce_context] ${totalSavingsPct}% saved`,
    `(${pipeline.bytes_before} -> ${finalBytes} bytes,`,
    `${pipeline.chunks_crushed} JSON chunks crushed,`,
    `${pipeline.volatile_findings} volatile tokens detected`,
  ];
  if (headroomSavingsPct > 0) {
    headerParts.push(`, headroom: ${headroomSavingsPct}% extra via ${headroomTransforms.length} transforms`);
  }
  const header = headerParts.join(' ') + ')';

  return { content: [{ type: "text", text: `${header}\n\n${finalContent}` }] };
}

async function handleRankFiles(toolArgs: unknown) {
  const parsed = RankFilesSchema.parse(toolArgs);
  const resolved = resolveRoot(parsed.project_path);
  if ('reason' in resolved) throw new McpError(ErrorCode.InvalidParams, resolved.reason);
  if (isProtectedPath(resolved.root)) {
    auditLog('RANK_FILES_PROTECTED_ROOT', 'DENIED', { project_path: resolved.root });
    throw new McpError(ErrorCode.InvalidParams, 'project_path must not be a protected path');
  }
  const result = await rankProjectFiles({
    projectPath: resolved.root,
    query: parsed.query,
    history: parsed.history ? redactText(parsed.history) : '',
    topN: parsed.top_n,
    useGit: parsed.use_git ?? true,
    graphHops: parsed.graph_hops
  });
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        ranked: result.ranked,
        briefing: result.briefing,
        ...(parsed.explain ? { explain: result.explain } : {})
      }, null, 2)
    }]
  };
}

// The checks every answer of the code graph goes through, whichever tool asks.
function graphGuards(): Omit<GraphToolDeps, 'transformText'> & { transform: (text: string) => string | null } {
  return {
    isProtectedPath: p => isProtectedPath(p),
    isIndexExcluded: secretPathChecker(),
    transform: text => (scanForInjection(text).length > 0 ? null : redactText(text)),
    audit: (action, details) => auditLog(action, 'ALLOWED', details)
  };
}

async function handleGraphExplain(toolArgs: unknown) {
  const { project_path: projectPath, budget_tokens: budgetTokens, ...asked } = GraphExplainSchema.parse(toolArgs);
  const { transform, ...guards } = graphGuards();
  const answer = await explainTarget({ ...asked, projectPath, budgetTokens }, { ...guards, transformText: transform });
  return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
}

async function handleGraphImpact(toolArgs: unknown) {
  const { project_path: projectPath, budget_tokens: budgetTokens, ...asked } = GraphImpactSchema.parse(toolArgs);
  const { transform, ...guards } = graphGuards();
  const answer = await impactOfTarget({ ...asked, projectPath, budgetTokens }, { ...guards, transformText: transform });
  return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
}

async function handleOrchestrateTask(toolArgs: unknown) {
  const parsed = OrchestrateTaskSchema.parse(toolArgs);
  const prompt = parsed.prompt;
  const files: string[] = parsed.filepaths ?? [];

  // Read any provided file payloads using the same hardened loader as
  // reduce_context (TOCTOU-safe file-handle reads, per-file 10MB and
  // aggregate 50MB size limits, isFile() check). See SEC-05/SEC-06.
  const rawPayloads: string[] = [];
  let totalBytesLoaded = 0;
  let filesLoaded = 0;
  for (const filePath of files) {
    const loaded = await loadContextFileChunks(filePath, totalBytesLoaded); // NOSONAR: sequential by design, each call needs the running totalBytesLoaded to enforce the 50MB aggregate limit across files
    if (!loaded) continue;
    rawPayloads.push(...loaded.chunks);
    totalBytesLoaded += loaded.bytes;
    filesLoaded++;
  }

  const pipeline = runCompressionPipeline(rawPayloads);
  const routing = await routeTask(prompt);

  const hint = routing.provider === 'keyword' ? keywordRoutingHint() : undefined;

  const { transform, ...guards } = graphGuards();
  const relevantContext = await buildRelevantContext(prompt, parsed.project_path, parsed.context_budget_tokens, { ...guards, transformSnippet: transform });

  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        prompt,
        routing,
        ...(hint ? { routing_hint: hint } : {}),
        context_reduction: {
    bytes_before: pipeline.bytes_before,
    bytes_after: pipeline.bytes_after,
    savings_pct: pipeline.savings_pct,
        },
        files_loaded: filesLoaded,
        relevant_context: relevantContext,
      }, null, 2),
    }],
  };
}

function handlePrepareHandoff(toolArgs: unknown) {
  const parsed = PrepareHandoffSchema.parse(toolArgs);
  const chunks = (parsed.chunks ?? []).map(chunk => ({ ...chunk, text: redactText(chunk.text) }));
  const result = prepareHandoff({ ...parsed, chunks });
  auditLog('PREPARE_HANDOFF', 'ALLOWED', {
    chunks_received: result.metrics.chunks_received,
    chunks_included: result.metrics.chunks_included,
    chunks_excluded: result.metrics.chunks_excluded,
    context_budget_tokens: result.metrics.context_budget_tokens,
  });
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ packet: result.packet, metrics: result.metrics, omitted_sources: result.omitted_sources, warnings: result.warnings }, null, 2)
    }]
  };
}

async function handleAutoLearn(toolArgs: Record<string, unknown> | undefined) {
  const projectPath = toolArgs?.project_path as string;
  const targetFile  = toolArgs?.target_file as string | undefined;
  const limit       = toolArgs?.limit as number | undefined;

  if (!projectPath) {
    throw new McpError(ErrorCode.InvalidParams, 'project_path is required');
  }

  let realProjectPath: string;
  try {
    realProjectPath = fs.realpathSync(path.resolve(projectPath));
  } catch {
    throw new McpError(ErrorCode.InvalidParams, 'project_path resolution failed');
  }
  if (isProtectedPath(realProjectPath)) {
    throw new McpError(ErrorCode.InvalidParams, 'project_path must not be a protected path');
  }

  // target_file is written to directly by autoLearn, so an unchecked value
  // could plant content in ~/.ssh, ~/.bashrc, etc. Resolve it (following
  // symlinks on the parent dir) and require it to be a non-protected path
  // inside the project root. The absolute resolved path is passed downstream
  // so a relative target_file cannot resolve against the process CWD instead.
  let resolvedTarget = targetFile;
  if (targetFile !== undefined) {
    const absTarget = path.resolve(realProjectPath, targetFile);
    let realTargetDir: string;
    try {
      realTargetDir = fs.realpathSync(path.dirname(absTarget));
    } catch {
      throw new McpError(ErrorCode.InvalidParams, 'target_file directory does not exist');
    }
    resolvedTarget = path.join(realTargetDir, path.basename(absTarget));
    if (isProtectedPath(resolvedTarget)) {
      throw new McpError(ErrorCode.InvalidParams, 'target_file must not be a protected path');
    }
    if (realTargetDir !== realProjectPath && !realTargetDir.startsWith(realProjectPath + path.sep)) {
      throw new McpError(ErrorCode.InvalidParams, 'target_file must be inside project_path');
    }
  }

  const result = await autoLearn({ project_path: projectPath, target_file: resolvedTarget, limit });

  auditLog('AUTO_LEARN', 'MUTATED', {
    project_path: projectPath,
    patterns_found: result.patterns_found,
    recommendations_written: result.recommendations_written,
    skipped: result.skipped,
  });

  const extraFiles = result.propagated_to?.length ?? 0;
  const extraSuffix = extraFiles > 0 ? ` and ${extraFiles} other AI tool config file(s)` : '';
  const summary = result.skipped
    ? `[auto_learn] skipped: ${result.reason}`
    : `[auto_learn] wrote ${result.recommendations_written} recommendations to ${result.target_file}${extraSuffix} (${result.patterns_found} failure patterns found)`;

  return { content: [{ type: 'text', text: summary }] };
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    const tool = request.params.name;
    
    // Safely extract project_path from arguments if provided by the client
    const args = request.params.arguments as Record<string, unknown> | undefined;
    const projectPath = typeof args?.project_path === 'string' ? args.project_path : undefined;

    if (!checkRateLimit(tool, projectPath)) {
      auditLog('RATE_LIMIT_EXCEEDED', 'DENIED', { tool, project_path: projectPath, limit: RATE_MAX_CALLS, window_ms: RATE_WINDOW_MS });
      return { content: [{ type: "text", text: `[DENIED] Rate limit exceeded for tool '${tool}': max ${RATE_MAX_CALLS} calls per ${RATE_WINDOW_MS} ms for one tool and project; EGC_MCP_RATE_MAX_CALLS raises the limit` }] };
    }
    
    switch (request.params.name) {
      case "validate_command": return handleValidateCommand(request.params.arguments);
      case "validate_write": return handleValidateWrite(request.params.arguments);
      case "validate_content": return handleValidateContent(request.params.arguments);
      case "reduce_context": return await handleReduceContext(request.params.arguments);
      case "orchestrate_task": return await handleOrchestrateTask(request.params.arguments);
      case "rank_files": return await handleRankFiles(request.params.arguments);
      case "graph_explain": return await handleGraphExplain(request.params.arguments);
      case "graph_impact": return await handleGraphImpact(request.params.arguments);
      case "prepare_handoff": return handlePrepareHandoff(request.params.arguments);
      case "auto_learn": return await handleAutoLearn(request.params.arguments);

      default:
        throw new McpError(ErrorCode.MethodNotFound, `Tool not found: ${request.params.name}`);
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid arguments: ${error.message}`);
    }
    throw error;
  }
});

let transport: StdioServerTransport | null = null;

async function run() {
  transport = new StdioServerTransport();
  await server.connect(transport);
  auditLog('SYSTEM_BOOT', 'ONLINE', { service: 'egc-guardian-router', mode: 'COGNITIVE_INJECTION' });
}

async function shutdown() {
  auditLog('SYSTEM_HALT', 'SHUTDOWN', { service: 'egc-guardian-router' });
  if (transport) {
     await server.close();
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

try {
  await run();
} catch (err) {
  auditLog('CRASH', 'FATAL', { error: String(err) });
  process.exit(1);
}