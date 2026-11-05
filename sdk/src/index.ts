import { PEDELEC_EXTENSION_ID } from "./extension-id.js";

import {
  getPreparedDenoModuleArtifact,
  isValidDenoModuleName,
} from "./deno-module-internal.js";

import { SDK_VERSION } from "./version.generated.js";

const SDK_EXTERNAL_PORT_NAME = "pedelec-sdk-external";
const PAGE_ACTIVITY_MESSAGE_TYPE = "page_activity";
const SDK_HELLO_MESSAGE_TYPE = "sdk_hello";
const DEFAULT_BRIDGE_TIMEOUT_MS = 30_000;
/** Longer than Core's own stop deadline, so Core normally reports the failure first. */
const STOP_CONFIRMATION_TIMEOUT_MS = 20_000;

export type PedelecOptions = {
  runtimeFullAccess?: boolean;
  bridgeTimeoutMs?: number;
};

export type ProviderCode = "codex" | "antigravity" | "opencode" | "cursor" | "claude" | "ollama";
export type EffortLevel = "default" | "low" | "high";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type AssetPath = `/${string}`;
export type ReadFileType = "text" | "json" | "file";
export type ReadAssetType = ReadFileType;

export type Asset = {
  name: string;
  path: AssetPath;
  sizeBytes: number;
  modifiedAt: number;
};

export type ProviderArtifactKind = "image" | "audio" | "video" | "file";
export type ProviderArtifactSource = "image_generation" | "tool_result" | "provider_artifact";

/** Metadata for a provider-generated file already materialized in Workspace assets. */
export type ProviderArtifact = {
  id: string;
  provider: ProviderCode;
  path: AssetPath;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: ProviderArtifactKind;
  source: ProviderArtifactSource;
  providerArtifactId?: string;
  toolCallId?: string;
};

export type RuntimeModuleDefinition<TName extends string = string> = {
  name: TName;
  description?: string;
  entry: string;
  usage?: string;
  preferStdinExecution?: boolean;
};

/** @deprecated Use RuntimeModuleDefinition. */
export type DenoModuleDefinition<TName extends string = string> = RuntimeModuleDefinition<TName>;

type AgentRuntimeModuleDefinition<TName extends string = string> =
  RuntimeModuleDefinition<TName> & {
    description: string;
    usage: string;
  };

function normalizeListAssetsResponse(response: unknown): Asset[] {
  if (!response || typeof response !== "object" || Array.isArray(response)) return invalidListAssetsResponse(response);
  const assets = (response as { assets?: unknown }).assets;
  if (!Array.isArray(assets)) return invalidListAssetsResponse(response);
  return assets.map((asset, index) => {
    if (!asset || typeof asset !== "object" || Array.isArray(asset)) return invalidListAssetsResponse({ index, asset });
    const { name, path, sizeBytes, modifiedAt } = asset as Record<string, unknown>;
    const validName = typeof name === "string" && name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\");
      const validPath = typeof path === "string" && isValidAssetPath(path) && path.slice(path.lastIndexOf("/") + 1) === name;
    const validNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
    if (!validName || !validPath || !validNumber(sizeBytes) || !validNumber(modifiedAt)) {
      return invalidListAssetsResponse({ index, asset });
    }
    return { name, path: path as AssetPath, sizeBytes: sizeBytes as number, modifiedAt: modifiedAt as number };
  });
}

function invalidListAssetsResponse(details: unknown): never {
  throw makeError("SDK_PROTOCOL_ERROR", "list_assets response had an invalid shape", { response: details });
}

function isValidAssetPath(path: unknown): path is AssetPath {
  return typeof path === "string" && /^\/(?:[^/\\\x00-\x1f]+)(?:\/[^/\\\x00-\x1f]+)*$/.test(path) &&
    path.split("/").every((part, index) => index === 0 || (part !== "." && part !== ".."));
}

function isValidWorkspaceFilePath(path: unknown): path is string {
  return typeof path === "string" &&
    /^(?:[^/\\:\x00-\x1f]+)(?:\/[^/\\:\x00-\x1f]+)*$/.test(path) &&
    path.split("/").every((part) => part !== "." && part !== "..");
}

function isReadFileType(type: unknown): type is ReadFileType {
  return type === "text" || type === "json" || type === "file";
}

type BrowserFileTransferClient = {
  request<T>(type: string, payload?: Record<string, unknown>): Promise<T>;
};

type BrowserUploadRequest = {
  type: string;
  payload: Record<string, unknown>;
  file: File;
  expectedPath?: string;
  acceptPath: (path: unknown) => boolean;
  failedCode: string;
  failedMessage: string;
};

type BrowserDownloadRequest = {
  type: string;
  payload: Record<string, unknown>;
  readType: ReadFileType;
  acceptPath: (path: unknown) => boolean;
  failedCode: string;
  failedMessage: string;
  textDecodeCode: string;
  textDecodeMessage: string;
  invalidJsonCode: string;
  invalidJsonMessage: string;
};

function rejectBrowserFile(file: File, message: string): PedelecError | null {
  if (typeof File === "undefined" || !(file instanceof File) || !file.name || file.size < 0) {
    return makeError("INVALID_INPUT", message);
  }
  return null;
}

function uploadBrowserFile(client: BrowserFileTransferClient, request: BrowserUploadRequest): Promise<string> {
  return client.request<{ uploadId?: string; uploadUrl?: string; token?: string }>(request.type, request.payload).then(async (ticket) => {
    if (!ticket?.uploadUrl || !ticket.token) {
      throw makeError("SDK_PROTOCOL_ERROR", "file upload ticket was invalid");
    }
    let response: Response;
    try {
      response = await fetch(ticket.uploadUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${ticket.token}`,
          "Content-Type": request.file.type || "application/octet-stream",
        },
        body: request.file,
        credentials: "omit",
      });
    } catch (error) {
      throw normalizeError(error, request.failedCode, request.failedMessage);
    }
    let payload: { path?: unknown; error?: unknown } | null = null;
    try {
      payload = await response.json();
    } catch {
      // normalized below
    }
    if (!response.ok) {
      throw normalizeError(payload?.error, request.failedCode, request.failedMessage);
    }
    if (!request.acceptPath(payload?.path)) {
      throw makeError("SDK_PROTOCOL_ERROR", "file upload response had an invalid path");
    }
    if (request.expectedPath !== undefined && payload?.path !== request.expectedPath) {
      throw makeError("SDK_PROTOCOL_ERROR", "file upload response path did not match target path");
    }
    return payload?.path as string;
  });
}

function downloadBrowserFile<T = JsonValue>(
  client: BrowserFileTransferClient,
  request: BrowserDownloadRequest,
): Promise<string | T | File> {
  return client.request<unknown>(request.type, request.payload).then(async (ticket) => {
    if (!ticket || typeof ticket !== "object") {
      throw makeError("SDK_PROTOCOL_ERROR", "file download ticket was invalid");
    }
    const value = ticket as Record<string, unknown>;
    if (
      typeof value.downloadUrl !== "string" ||
      typeof value.token !== "string" ||
      typeof value.name !== "string" ||
      typeof value.mimeType !== "string" ||
      typeof value.modifiedAt !== "number" ||
      !Number.isFinite(value.modifiedAt) ||
      !request.acceptPath(value.path)
    ) {
      throw makeError("SDK_PROTOCOL_ERROR", "file download ticket was invalid");
    }
    let response: Response;
    try {
      response = await fetch(value.downloadUrl, {
        headers: { Authorization: `Bearer ${value.token}` },
        credentials: "omit",
      });
    } catch (error) {
      throw normalizeError(error, request.failedCode, request.failedMessage);
    }
    if (!response.ok) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        // normalize below
      }
      throw normalizeError((payload as { error?: unknown } | undefined)?.error, request.failedCode, request.failedMessage);
    }
    const bytes = await response.arrayBuffer();
    if (request.readType === "file") {
      return new File([bytes], value.name, {
        type: value.mimeType || "application/octet-stream",
        lastModified: value.modifiedAt,
      });
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw makeError(request.textDecodeCode, request.textDecodeMessage);
    }
    if (request.readType === "text") return text;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw makeError(request.invalidJsonCode, request.invalidJsonMessage);
    }
  });
}

export type ToolArgsSchemaMeta<TDefault extends JsonValue = JsonValue> = {
  description?: string;
  default?: TDefault;
  examples?: TDefault[];
};

export type ToolArgsStringSchema = ToolArgsSchemaMeta<string> & {
  type: "string";
  enum?: string[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};

export type ToolArgsNumberSchema = ToolArgsSchemaMeta<number> & {
  type: "number";
  enum?: number[];
  minimum?: number;
  maximum?: number;
};

export type ToolArgsIntegerSchema = ToolArgsSchemaMeta<number> & {
  type: "integer";
  enum?: number[];
  minimum?: number;
  maximum?: number;
};

export type ToolArgsBooleanSchema = ToolArgsSchemaMeta<boolean> & {
  type: "boolean";
  enum?: boolean[];
};

export type ToolArgsArraySchema = ToolArgsSchemaMeta<JsonValue[]> & {
  type: "array";
  items: ToolArgsSchemaNode;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
};

export type ToolArgsObjectSchema = ToolArgsSchemaMeta<Record<string, JsonValue>> & {
  type: "object";
  properties?: Record<string, ToolArgsSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
};

export type ToolArgsOneOfSchema = ToolArgsSchemaMeta & {
  oneOf: ToolArgsSchemaNode[];
};

export type ToolArgsSchemaNode =
  | ToolArgsStringSchema
  | ToolArgsNumberSchema
  | ToolArgsIntegerSchema
  | ToolArgsBooleanSchema
  | ToolArgsArraySchema
  | ToolArgsObjectSchema
  | ToolArgsOneOfSchema;

export type ToolArgsSchema = ToolArgsObjectSchema;

export type ToolSpecificHandler<TArgs = unknown, TResult = unknown> = (
  args: TArgs,
  ctx: ToolCallContext
) => TResult | Promise<TResult>;

export type ToolDefinition<
  TArgs = unknown,
  TResult = unknown,
  TName extends string = string,
> = {
  name: TName;
  description: string;
  argsSchema: ToolArgsSchema;
  timeoutMs?: number;
  handler?: ToolSpecificHandler<TArgs, TResult>;
};

export type SkillsInput<
  TTools extends readonly ToolDefinition[] = readonly ToolDefinition[],
> = {
  guidance: string;
  tools: TTools;
  runtimeModules?: readonly AgentRuntimeModuleDefinition[];
  /** @deprecated Use runtimeModules. */
  denoModules?: readonly AgentRuntimeModuleDefinition[];
};

export type WebMcpSkillsInput<
  TTools extends readonly ToolDefinition[] = readonly ToolDefinition[],
> = {
  tools: TTools;
};

export type WebMcpInput<
  TTools extends readonly ToolDefinition[] = readonly ToolDefinition[],
> = {
  skills: WebMcpSkillsInput<TTools>;
};

export type WebMcpBinding = {
  available: boolean;
  dispose(): void;
};

export type ToolNameOf<TTools extends readonly ToolDefinition[]> = Extract<
  TTools[number]["name"],
  string
>;

export type SerializableToolManifest = {
  name: string;
  description: string;
  argsSchema: ToolArgsSchema;
  timeoutMs?: number;
};

type SerializableRuntimeModuleManifest = {
  name: string;
  description: string;
  usage: string;
  preferStdinExecution?: boolean;
};

export type SerializableSkillsManifest = {
  guidance: string;
  tools: SerializableToolManifest[];
  runtimeModules?: SerializableRuntimeModuleManifest[];
  /** @deprecated Use runtimeModules. Legacy wire field. */
  denoModules?: SerializableRuntimeModuleManifest[];
};

export type WorkspaceRunOptions = {
  timeoutMs?: number;
  runtimeFullAccess?: boolean;
  runtimeModules?: readonly RuntimeModuleDefinition[];
  /** @deprecated Use runtimeModules. */
  denoModules?: readonly DenoModuleDefinition[];
};

export type WorkspaceRunResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
};

type CreateSessionSharedInput<
  TTools extends readonly ToolDefinition[] = readonly ToolDefinition[],
> = {
  runtimeFullAccess?: boolean;
  skills?: SkillsInput<TTools>;
  autoEndOnDisconnect?: boolean;
};

type ProfileSessionConfiguration = {
  model?: never;
  effort?: never;
  effortLevel?: EffortLevel;
};

type ExplicitModelSessionConfiguration = {
  model: string;
  effort?: Effort;
  effortLevel?: never;
};

export type CreateSessionInput<
  TTools extends readonly ToolDefinition[] = readonly ToolDefinition[],
> =
  | (CreateSessionSharedInput<TTools> & { provider?: ProviderCode } & ProfileSessionConfiguration)
  | (CreateSessionSharedInput<TTools> & { provider?: ProviderCode } & ExplicitModelSessionConfiguration);

export type ProviderInfo = {
  name: string;
  code: ProviderCode;
  available: boolean;
  isDefault: boolean;
  error: string | null;
};

export type PedelecSettings = {
  defaultProvider: ProviderCode | null;
};

export type ApprovalStatus = {
  /** Explicit Full Runtime Access user grant reported by the Extension. */
  runtimeFullAccessApproved?: boolean;
  installed: boolean;
  approved: boolean;
  origin: string | null;
  appConnected: boolean;
};

export type PedelecAvailability = {
  available: boolean;
  extension: {
    available: boolean;
  };
  approval: {
    approved: boolean;
    origin: string | null;
  };
  desktop: {
    available: boolean;
    launchAttempted: boolean;
  };
  error?: PedelecError;
};

export type PedelecError = {
  code: string;
  message: string;
  details?: unknown;
};

export type PedelecSessionStatus =
  | "idle"
  | "running"
  | "waiting_tool_result"
  | "ended"
  | "error";

export type PedelecSessionUsage = {
  totalTokens?: number;
};

export type PedelecEventContext = {
  sessionId: string;
  provider: string;
  effortLevel?: EffortLevel;
  sessionCreatedAt: number;
  eventReceivedAt?: number;
  eventEmittedAt: number;
  turnId?: string;
  turnStartedAt?: number;
  turnKind?: "user" | "prepare";
  source: "core" | "sdk";
};

const MAX_ASSET_UPLOAD_BYTES = 100 * 1024 * 1024;

export type ChatEventContext = PedelecEventContext & {
  type: "chat_message";
  turnId: string;
  turnStartedAt: number;
  eventReceivedAt: number;
};

export type ChatDeltaEventContext = PedelecEventContext & {
  type: "chat_delta";
  turnId: string;
  turnStartedAt: number;
  eventReceivedAt: number;
};

export type ProviderArtifactEventContext = PedelecEventContext & {
  type: "provider_artifact";
  turnId: string;
  turnStartedAt: number;
  turnKind: "user";
  eventReceivedAt: number;
  source: "core";
};

export type ToolCallContext = PedelecEventContext & {
  type: "tool_call";
  toolRequestId: string;
  tool: string;
  turnId: string;
  turnStartedAt: number;
  eventReceivedAt: number;
};

export type StatusEventContext = PedelecEventContext & {
  type: "status_changed" | "sdk_status_changed";
  status: PedelecSessionStatus;
  previousStatus: PedelecSessionStatus;
};

export type ErrorEventContext = PedelecEventContext & {
  type: "error" | "sdk_error";
};

export type EndedEventContext = PedelecEventContext & {
  type: "ended" | "sdk_ended";
};

type ResponseMessage = {
  channelId: string;
  type: "response";
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: PedelecError;
};

type SessionEvent =
  | {
      type: "chat_delta";
      channelId: string;
      sessionId: string;
      seq?: number;
      operationId?: string;
      text: string;
    }
  | {
      type: "chat_message";
      channelId: string;
      sessionId: string;
      seq?: number;
      operationId?: string;
      text: string;
    }
  | {
      type: "provider_artifact";
      channelId: string;
      sessionId: string;
      seq?: number;
      operationId: string;
      artifact: unknown;
    }
  | {
      type: "status_changed";
      channelId: string;
      sessionId: string;
      seq?: number;
      operationId?: string;
      status: PedelecSessionStatus;
    }
  | {
      type: "tool_call";
      channelId: string;
      sessionId: string;
      seq?: number;
      operationId: string;
      toolRequestId: string;
      tool: string;
      args: unknown;
    }
  | {
      type: "operation_completed";
      channelId: string;
      sessionId: string;
      seq?: number;
      operationId: string;
      operationKind: "user" | "prepare";
      success: boolean;
      error?: PedelecError;
    }
  | {
      type: "usage_updated";
      channelId: string;
      sessionId: string;
      seq?: number;
      totalTokens: number;
    }
  | {
      type: "error";
      channelId?: string;
      sessionId?: string;
      seq?: number;
      operationId?: string;
      error?: PedelecError;
    }
  | {
      type: "ended";
      channelId: string;
      sessionId: string;
      seq?: number;
    };

type PortMessage = ResponseMessage | SessionEvent | SessionSnapshotMessage;

type RuntimePort = {
  postMessage: (message: unknown) => void;
  disconnect?: () => void;
  onMessage: {
    addListener: (listener: (message: unknown) => void) => void;
  };
  onDisconnect: {
    addListener: (listener: () => void) => void;
  };
};

type ChromeRuntime = {
  runtime?: {
    lastError?: { message?: string } | null;
    connect?: (extensionId: string, connectInfo: { name: string }) => RuntimePort;
  };
};

type PendingRequest = {
  port: RuntimePort;
  resolve: (value: unknown) => void;
  reject: (error: PedelecError) => void;
  timeoutId: ReturnType<typeof setTimeout> | null;
};

type PendingSend = {
  resolve: () => void;
  reject: (error: PedelecError) => void;
};

type SessionSnapshot = {
  threadId: string;
  status: string;
  latestSeq: number;
  usage?: {
    totalTokens: number;
  };
  activeOperation?: {
    operationId: string;
    operationKind: "user" | "prepare";
    startedAt: string;
  };
  lastCompletedOperation?: {
    operationId: string;
    operationKind: "user" | "prepare";
    success: boolean;
    error?: PedelecError;
    completedAt: string;
  };
  pendingToolRequest?: {
    requestId: string;
    threadId: string;
    operationId: string;
    toolName: string;
    args: unknown;
    createdAt: string;
    timeoutMs: number;
  };
};

type SessionSnapshotMessage = {
  type: "session_snapshot";
  channelId: string;
  sessionId: string;
  seq?: number;
  snapshot: SessionSnapshot;
};

type PendingOperation = {
  turn: ActiveTurn;
  resolve: () => void;
  reject: (error: PedelecError) => void;
  priorStatus: PedelecSessionStatus;
  requestSettled: boolean;
  /** Settles once the bridge has answered the request that started this operation. */
  requestDone?: Promise<void>;
  completed?: { success: boolean; error?: PedelecError };
};

type OperationOutcome = { success: boolean; error?: PedelecError };

type StopWaiter = {
  operationId: string;
  resolve: () => void;
  reject: (error: PedelecError) => void;
  timeoutId: ReturnType<typeof setTimeout>;
};

type StopSessionResult = { noOp?: boolean; targetOperationId?: string };

type ActiveTurn = {
  turnId: string;
  turnStartedAt: number;
  kind: "user" | "prepare";
  external?: boolean;
};

type EventDispatchMeta = {
  source: "core" | "sdk";
  eventReceivedAt?: number;
};

type ChatHandler = (text: string, ctx: ChatEventContext) => void;
type ChatDeltaHandler = (text: string, ctx: ChatDeltaEventContext) => void;
export type ProviderArtifactHandler = (artifact: ProviderArtifact, ctx: ProviderArtifactEventContext) => void;
type GenericToolHandler<TToolName extends string = string> = (
  tool: TToolName,
  args: unknown,
  ctx: ToolCallContext
) => unknown | Promise<unknown>;
type ErrorHandler = (error: PedelecError, ctx: ErrorEventContext) => void;
type StatusHandler = (status: PedelecSessionStatus, ctx: StatusEventContext) => void;
type EndedHandler = (ctx: EndedEventContext) => void;

const TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]*$/;
const WEBMCP_TOOL_NAME_MAX_LENGTH = 128;

export function defineTool<
  TArgs = unknown,
  TResult = unknown,
  const TName extends string = string,
>(
  tool: ToolDefinition<TArgs, TResult, TName>
): ToolDefinition<TArgs, TResult, TName> {
  return tool;
}

export function defineRuntimeModule<const TModule extends RuntimeModuleDefinition>(
  module: TModule,
): TModule {
  return module;
}

/** @deprecated Use defineRuntimeModule. */
export const defineDenoModule = defineRuntimeModule;

function resolveRuntimeModules(options: { runtimeModules?: unknown; denoModules?: unknown }): unknown {
  if ("runtimeModules" in options && "denoModules" in options) {
    throw makeError("INVALID_INPUT", "runtimeModules and denoModules cannot be combined");
  }
  return "runtimeModules" in options ? options.runtimeModules : options.denoModules;
}

function normalizeRuntimeFullAccess(value: unknown): boolean {
  if (value !== undefined && typeof value !== "boolean") {
    throw makeError("INVALID_INPUT", "runtimeFullAccess must be a boolean");
  }
  return value === true;
}

type NormalizedSkillsInput = {
  manifest?: SerializableSkillsManifest;
  handlers: Map<string, ToolSpecificHandler>;
  runtimeModules: PreparedRuntimeModuleForSession[];
};

type PreparedRuntimeModuleForSession = {
  name: string;
  runtimeSource: string;
  typesSource: string;
};

type PreparedWorkspaceRuntimeModule = {
  name: string;
  runtimeSource: string;
  typesSource: string;
};

function normalizeWorkspaceDenoModules(value: unknown): PreparedWorkspaceRuntimeModule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw makeError("INVALID_INPUT", "options.denoModules must be an array");
  }

  const seen = new Set<string>();
  return value.map((module, index) => {
    if (!module || typeof module !== "object" || Array.isArray(module)) {
      throw makeError("INVALID_INPUT", "options.denoModules entries must be objects", { index });
    }
    const rawModule = module as Partial<DenoModuleDefinition>;
    if (!isValidDenoModuleName(rawModule.name)) {
      throw makeError("INVALID_INPUT", "Deno Module name is invalid", {
        index,
        moduleName: rawModule.name,
      });
    }
    if (seen.has(rawModule.name)) {
      throw makeError("INVALID_INPUT", "duplicate Deno Module name", {
        moduleName: rawModule.name,
      });
    }
    seen.add(rawModule.name);
    if (rawModule.preferStdinExecution !== undefined && typeof rawModule.preferStdinExecution !== "boolean") {
      throw makeError("INVALID_INPUT", "Deno Module preferStdinExecution must be a boolean", {
        moduleName: rawModule.name,
      });
    }

    const artifact = getPreparedDenoModuleArtifact(module);
    if (!artifact) {
      throw makeError(
        "INVALID_INPUT",
        `Deno module "${rawModule.name}" was not prepared. Configure pedelecVitePlugin() in the Vite project.`,
        { moduleName: rawModule.name },
      );
    }

    return {
      name: rawModule.name,
      runtimeSource: artifact.runtimeSource,
      typesSource: artifact.typesSource,
    };
  });
}

type NormalizeToolDefinitionsOptions = {
  requireHandler?: boolean;
  enforceWebMcpNameLimit?: boolean;
};

type NormalizedToolDefinitions = {
  tools: SerializableToolManifest[];
  handlers: Map<string, ToolSpecificHandler>;
};

function normalizeToolDefinitions(
  value: unknown,
  options: NormalizeToolDefinitionsOptions = {},
): NormalizedToolDefinitions {
  if (!Array.isArray(value)) {
    throw makeError("INVALID_INPUT", "skills.tools must be an array");
  }

  const handlers = new Map<string, ToolSpecificHandler>();
  const seen = new Set<string>();
  const tools = value.map((tool, index) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
      throw makeError("INVALID_INPUT", "skills.tools entries must be objects", { index });
    }
    const rawTool = tool as Partial<ToolDefinition> & { input?: unknown };
    if (typeof rawTool.name !== "string" || !TOOL_NAME_PATTERN.test(rawTool.name)) {
      throw makeError("INVALID_INPUT", "tool name is invalid", { index, toolName: rawTool.name });
    }
    if (options.enforceWebMcpNameLimit && rawTool.name.length > WEBMCP_TOOL_NAME_MAX_LENGTH) {
      throw makeError("INVALID_INPUT", "WebMCP tool name must be at most 128 characters", {
        index,
        toolName: rawTool.name,
      });
    }
    if (seen.has(rawTool.name)) {
      throw makeError("INVALID_INPUT", "duplicate tool name", { toolName: rawTool.name });
    }
    seen.add(rawTool.name);
    if (typeof rawTool.description !== "string" || rawTool.description.trim().length === 0) {
      throw makeError("INVALID_INPUT", "tool description must be a non-empty string", {
        toolName: rawTool.name,
      });
    }
    if (
      rawTool.timeoutMs !== undefined &&
      (!Number.isInteger(rawTool.timeoutMs) || rawTool.timeoutMs <= 0)
    ) {
      throw makeError("INVALID_INPUT", "tool timeoutMs must be a positive integer", {
        toolName: rawTool.name,
      });
    }
    if (rawTool.handler !== undefined && typeof rawTool.handler !== "function") {
      throw makeError("INVALID_INPUT", "tool handler must be a function", { toolName: rawTool.name });
    }
    if (options.requireHandler && typeof rawTool.handler !== "function") {
      throw makeError("INVALID_INPUT", "WebMCP tool handler must be a function", {
        toolName: rawTool.name,
      });
    }
    if (rawTool.input !== undefined) {
      throw makeError("INVALID_INPUT", "tool input is no longer supported; use argsSchema", {
        toolName: rawTool.name,
      });
    }

    const argsSchema = normalizeToolArgsSchema(rawTool.argsSchema, rawTool.name);
    if (rawTool.handler) handlers.set(rawTool.name, rawTool.handler);
    return {
      name: rawTool.name,
      description: rawTool.description,
      argsSchema,
      ...(rawTool.timeoutMs === undefined ? {} : { timeoutMs: rawTool.timeoutMs }),
    };
  });

  return { tools, handlers };
}

function normalizeSkillsInput(value: unknown): NormalizedSkillsInput {
  if (value === undefined) return { handlers: new Map(), runtimeModules: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw makeError("INVALID_INPUT", "skills must be an object");
  }

  const skills = value as Partial<SkillsInput>;
  if (typeof skills.guidance !== "string") {
    throw makeError("INVALID_INPUT", "skills.guidance must be a string");
  }
  if (!Array.isArray(skills.tools)) {
    throw makeError("INVALID_INPUT", "skills.tools must be an array");
  }

  const modules = resolveRuntimeModules(skills);
  if (modules !== undefined && !Array.isArray(modules)) {
    throw makeError("INVALID_INPUT", "skills.denoModules must be an array");
  }

  const { tools, handlers } = normalizeToolDefinitions(skills.tools);
  const seenRuntimeModuleNames = new Set<string>();

  const runtimeModules = ((modules ?? []) as readonly AgentRuntimeModuleDefinition[]).map((module, index) => {
    if (!module || typeof module !== "object" || Array.isArray(module)) {
      throw makeError("INVALID_INPUT", "skills.denoModules entries must be objects", { index });
    }

    const rawModule = module as Partial<DenoModuleDefinition>;
    if (!isValidDenoModuleName(rawModule.name)) {
      throw makeError("INVALID_INPUT", "Deno Module name is invalid", {
        index,
        moduleName: rawModule.name,
      });
    }
    if (seenRuntimeModuleNames.has(rawModule.name)) {
      throw makeError("INVALID_INPUT", "duplicate Deno Module name", {
        moduleName: rawModule.name,
      });
    }
    seenRuntimeModuleNames.add(rawModule.name);

    if (typeof rawModule.description !== "string" || rawModule.description.trim().length === 0) {
      throw makeError("INVALID_INPUT", "Deno Module description must be a non-empty string", {
        moduleName: rawModule.name,
      });
    }
    if (typeof rawModule.usage !== "string" || rawModule.usage.trim().length === 0) {
      throw makeError("INVALID_INPUT", "Deno Module usage must be a non-empty string", {
        moduleName: rawModule.name,
      });
    }
    if (rawModule.entry !== undefined &&
        (typeof rawModule.entry !== "string" || rawModule.entry.trim().length === 0)) {
      throw makeError("INVALID_INPUT", "Deno Module entry must be a non-empty string", {
        moduleName: rawModule.name,
      });
    }
    if (rawModule.preferStdinExecution !== undefined && typeof rawModule.preferStdinExecution !== "boolean") {
      throw makeError("INVALID_INPUT", "Deno Module preferStdinExecution must be a boolean", {
        moduleName: rawModule.name,
      });
    }

    const artifact = getPreparedDenoModuleArtifact(module);
    if (!artifact) {
      throw makeError(
        "INVALID_INPUT",
        `Deno module "${rawModule.name}" was not prepared. Configure pedelecVitePlugin() in the Vite project.`,
        { moduleName: rawModule.name },
      );
    }

    return {
      name: rawModule.name,
      description: rawModule.description,
      usage: rawModule.usage,
      ...(rawModule.preferStdinExecution === true ? { preferStdinExecution: true } : {}),
      artifact,
    };
  });

  return {
    manifest: {
      guidance: skills.guidance,
      tools,
      ...(runtimeModules.length > 0
        ? {
            // Legacy Extension wire field; normalized data uses Runtime names.
            denoModules: runtimeModules.map(({ name, description, usage, preferStdinExecution }) => ({
              name,
              description,
              usage,
              ...(preferStdinExecution === true ? { preferStdinExecution: true } : {}),
            })),
          }
        : {}),
    },
    handlers,
    runtimeModules: runtimeModules.map(({ name, artifact }) => ({
      name,
      runtimeSource: artifact.runtimeSource,
      typesSource: artifact.typesSource,
    })),
  };
}

function normalizeToolArgsSchema(argsSchema: unknown, toolName: string): ToolArgsSchema {
  if (!argsSchema || typeof argsSchema !== "object" || Array.isArray(argsSchema)) {
    throw makeError("INVALID_INPUT", "tool argsSchema must be an object", { toolName });
  }

  const schema = argsSchema as Record<string, unknown>;
  if (schema.type !== "object") {
    throw makeError("INVALID_INPUT", "tool argsSchema must describe an object", { toolName });
  }

  try {
    return JSON.parse(JSON.stringify(schema)) as ToolArgsSchema;
  } catch (err) {
    throw makeError("INVALID_INPUT", "tool argsSchema must be serializable", {
      toolName,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

type WebMcpModelContextLike = {
  registerTool(
    tool: {
      name: string;
      description: string;
      inputSchema: object;
      execute: (input: unknown, options: { signal: AbortSignal }) => unknown | Promise<unknown>;
    },
    options?: {
      signal?: AbortSignal;
    },
  ): Promise<void>;
};

type WebMcpDocumentLike = {
  modelContext?: WebMcpModelContextLike;
};

type WebMcpUnaryHandler = (args: unknown) => unknown | Promise<unknown>;

function normalizeWebMcpInput(value: unknown): NormalizedToolDefinitions {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw makeError("INVALID_INPUT", "input must be an object");
  }
  const input = value as { skills?: unknown };
  if (!input.skills || typeof input.skills !== "object" || Array.isArray(input.skills)) {
    throw makeError("INVALID_INPUT", "skills must be an object");
  }
  return normalizeToolDefinitions((input.skills as { tools?: unknown }).tools, {
    requireHandler: true,
    enforceWebMcpNameLimit: true,
  });
}

function webMcpModelContext(pageWindow: Window | null): WebMcpModelContextLike | null {
  const document = pageWindow?.document as (Document & WebMcpDocumentLike) | undefined;
  const modelContext = document?.modelContext;
  if (!modelContext || typeof modelContext.registerTool !== "function") return null;
  return modelContext;
}

function unavailableWebMcpBinding(): WebMcpBinding {
  return {
    available: false,
    dispose() {},
  };
}

function invokeWebMcpHandler(handler: ToolSpecificHandler, args: unknown): unknown | Promise<unknown> {
  // WebMCP has no Pedelec session. Call the shared handler with args only.
  return (handler as WebMcpUnaryHandler)(args);
}

function webMcpRegistrationError(error: unknown, toolName: string | undefined): PedelecError {
  const normalized = normalizeError(
    error,
    "WEBMCP_REGISTRATION_FAILED",
    "WebMCP tool registration failed",
  );
  if (normalized.code === "WEBMCP_REGISTRATION_FAILED" && normalized.details === undefined && toolName) {
    return makeError(normalized.code, normalized.message, { toolName });
  }
  return normalized;
}

export class PedelecWorkspace {
  private currentPath: string | null;

  constructor(
    private readonly client: Pedelec,
    private workspaceId: string,
    path: string | null,
  ) {
    this.currentPath = path;
  }

  get path(): string | null {
    return this.currentPath;
  }

  async createSession(): Promise<PedelecSession<string>>;
  async createSession<const TTools extends readonly ToolDefinition[]>(
    input: CreateSessionInput<TTools>,
  ): Promise<PedelecSession<ToolNameOf<TTools>>>;
  async createSession(input: CreateSessionInput = {}): Promise<PedelecSession<string>> {
    return this.client.createSessionInternal(input, this);
  }

  listFiles(path?: string): Promise<string[]> {
    return this.list("workspace_list_files", path);
  }

  listFolders(path?: string): Promise<string[]> {
    return this.list("workspace_list_folders", path);
  }

  uploadFile(file: File): Promise<string>;
  uploadFile(file: File, targetPath: string): Promise<string>;
  uploadFile(file: File, targetPath?: string): Promise<string> {
    const invalidFile = rejectBrowserFile(file, "uploadFile requires a browser File with a filename");
    if (invalidFile) return Promise.reject(invalidFile);
    if (file.size > MAX_ASSET_UPLOAD_BYTES) {
      return Promise.reject(makeError("WORKSPACE_FILE_TOO_LARGE", "workspace file exceeds the 100 MiB limit"));
    }
    if (targetPath !== undefined && !isValidWorkspaceFilePath(targetPath)) {
      return Promise.reject(makeError("WORKSPACE_PATH_INVALID", "workspace target path is invalid"));
    }
    if (targetPath === undefined && !isValidWorkspaceFilePath(file.name)) {
      return Promise.reject(makeError("WORKSPACE_PATH_INVALID", "workspace filename is invalid"));
    }
    return uploadBrowserFile(this.client, {
      type: "create_workspace_file_upload",
      payload: {
        workspaceId: this.workspaceId,
        filename: file.name,
        sizeBytes: file.size,
        mimeType: file.type,
        ...(targetPath === undefined ? {} : { targetPath }),
      },
      file,
      expectedPath: targetPath ?? file.name,
      acceptPath: isValidWorkspaceFilePath,
      failedCode: "WORKSPACE_FILE_UPLOAD_FAILED",
      failedMessage: "workspace file upload failed",
    });
  }

  readFile(path: string, type: "text"): Promise<string>;
  readFile<T = JsonValue>(path: string, type: "json"): Promise<T>;
  readFile(path: string, type: "file"): Promise<File>;
  readFile<T = JsonValue>(path: string, type: ReadFileType): Promise<string | T | File> {
    if (!isValidWorkspaceFilePath(path) || !isReadFileType(type)) {
      return Promise.reject(makeError("WORKSPACE_PATH_INVALID", "workspace path or read type is invalid"));
    }
    return downloadBrowserFile<T>(this.client, {
      type: "create_workspace_file_download",
      payload: { workspaceId: this.workspaceId, path },
      readType: type,
      acceptPath: isValidWorkspaceFilePath,
      failedCode: "WORKSPACE_FILE_READ_FAILED",
      failedMessage: "workspace file read failed",
      textDecodeCode: "WORKSPACE_FILE_TEXT_DECODE_FAILED",
      textDecodeMessage: "workspace file is not valid UTF-8",
      invalidJsonCode: "WORKSPACE_FILE_INVALID_JSON",
      invalidJsonMessage: "workspace file does not contain valid JSON",
    });
  }

  run(script: string, options: WorkspaceRunOptions = {}): Promise<WorkspaceRunResult> {
    if (typeof script !== "string") {
      return Promise.reject(makeError("INVALID_INPUT", "script must be a string"));
    }
    if (!isPlainObject(options)) {
      return Promise.reject(makeError("INVALID_INPUT", "options must be an object"));
    }
    const timeoutMs = options.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
      return Promise.reject(makeError("INVALID_INPUT", "timeoutMs must be a positive integer"));
    }

    let modules: PreparedWorkspaceRuntimeModule[];
    let runtimeFullAccess: boolean;
    try {
      runtimeFullAccess = normalizeRuntimeFullAccess(options.runtimeFullAccess);
      if (runtimeFullAccess && !this.client.runtimeFullAccessInternal) {
        throw makeError("INVALID_INPUT", "Workspace runtimeFullAccess requires an Instance with runtimeFullAccess enabled");
      }
      modules = normalizeWorkspaceDenoModules(resolveRuntimeModules(options));
    } catch (error) {
      return Promise.reject(error);
    }

    const run = async (): Promise<WorkspaceRunResult> => {
      if (modules.length > 0) {
        const prepared = await this.client.request<unknown>("prepare_workspace_deno_modules", {
          workspaceId: this.workspaceId,
          moduleNames: modules.map(({ name }) => name),
        });
        const missingModuleNames = normalizeWorkspaceDenoModulePrepareResponse(
          prepared,
          modules.map(({ name }) => name),
        );
        const modulesByName = new Map(modules.map((module) => [module.name, module]));
        for (const name of missingModuleNames) {
          const module = modulesByName.get(name);
          if (!module) {
            throw makeError("SDK_PROTOCOL_ERROR", "prepare_workspace_deno_modules response was inconsistent");
          }
          await this.client.uploadWorkspaceDenoModuleArtifact(this.workspaceId, module);
        }
      }

      return this.client.requestWithOptions<unknown>(
        "workspace_run",
        {
          workspaceId: this.workspaceId,
          script,
          ...(options.runtimeFullAccess === undefined ? {} : { runtimeFullAccess }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(modules.length === 0 ? {} : { denoModules: modules.map(({ name }) => name) }),
        },
        { timeoutMs: null },
      ).then((value) => normalizeWorkspaceRunResponse(value, runtimeFullAccess));
    };

    return run();
  }

  /** @internal */
  get workspaceIdInternal(): string {
    return this.workspaceId;
  }

  /** @internal */
  hydrate(workspaceId: string, path: string | null): void {
    this.workspaceId = workspaceId;
    this.currentPath = path;
  }

  private list(type: "workspace_list_files" | "workspace_list_folders", path?: string): Promise<string[]> {
    if (path !== undefined && typeof path !== "string") {
      return Promise.reject(makeError("INVALID_INPUT", "path must be a string when provided"));
    }
    if (path !== undefined && path.trim().length === 0) {
      return Promise.reject(makeError("INVALID_INPUT", "path must not be empty when provided"));
    }
    return this.client.request<unknown>(type, {
      workspaceId: this.workspaceId,
      ...(path === undefined ? {} : { path }),
    }).then(normalizeWorkspaceListResponse);
  }
}

export class Pedelec {
  private readonly pageWindow: Window | null;
  private readonly channelId: string;
  private readonly bridgeTimeoutMs: number;
  private readonly runtimeFullAccess: boolean;

  /** @internal */
  get runtimeFullAccessInternal(): boolean { return this.runtimeFullAccess; }
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly sessions = new Map<string, PedelecSession<string>>();
  private readonly lastSeqBySession = new Map<string, number>();
  private nextRequestNumber = 1;
  private port: RuntimePort | null = null;
  private pageActivityListenersAttached = false;
  private lastReportedPageActive: boolean | null = null;

  constructor(options: PedelecOptions = {}) {
    this.runtimeFullAccess = normalizeRuntimeFullAccess(options.runtimeFullAccess);
    this.pageWindow = typeof window === "undefined" ? null : window;
    this.channelId = createChannelId();
    this.bridgeTimeoutMs = Math.max(1, options.bridgeTimeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS);

    if (!this.pageWindow) {
      return;
    }

    this.attachPageActivityListeners();
    this.connectExtension();
  }

  async createSession(): Promise<PedelecSession<string>>;
  async createSession<const TTools extends readonly ToolDefinition[]>(
    input: CreateSessionInput<TTools>
  ): Promise<PedelecSession<ToolNameOf<TTools>>>;
  async createSession(input: CreateSessionInput = {}): Promise<PedelecSession<string>> {
    return this.createSessionInternal(input) as Promise<PedelecSession<string>>;
  }

  async webmcp<const TTools extends readonly ToolDefinition[]>(
    input: WebMcpInput<TTools>,
  ): Promise<WebMcpBinding> {
    const normalized = normalizeWebMcpInput(input);
    const modelContext = webMcpModelContext(this.pageWindow);
    if (!modelContext) return unavailableWebMcpBinding();

    const controller = new AbortController();
    let registeringToolName: string | undefined;
    try {
      for (const tool of normalized.tools) {
        registeringToolName = tool.name;
        const handler = normalized.handlers.get(tool.name);
        if (!handler) {
          throw makeError("INVALID_INPUT", "WebMCP tool handler must be a function", {
            toolName: tool.name,
          });
        }
        await modelContext.registerTool(
          {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.argsSchema,
            execute: async (args) => invokeWebMcpHandler(handler, args),
          },
          { signal: controller.signal },
        );
      }
    } catch (error) {
      controller.abort();
      throw webMcpRegistrationError(error, registeringToolName);
    }

    return {
      available: true,
      dispose() {
        controller.abort();
      },
    };
  }

  /** @internal */
  async createSessionInternal<const TTools extends readonly ToolDefinition[]>(
    input: CreateSessionInput<TTools> = {} as CreateSessionInput<TTools>,
    workspace?: PedelecWorkspace,
  ): Promise<PedelecSession<ToolNameOf<TTools>>> {
    const runtimeFullAccess = normalizeRuntimeFullAccess(input?.runtimeFullAccess);
    if (runtimeFullAccess && !this.runtimeFullAccess) {
      throw makeError("INVALID_INPUT", "Session runtimeFullAccess requires an Instance with runtimeFullAccess enabled");
    }
    // Admission belongs to the Extension: create_session must reach its pending
    // approval queue so the first Full Instance request can open the Popup.
    const resolvedOrPromise = this.resolveCreateSessionInput(input);
    const resolvedInput =
      resolvedOrPromise instanceof Promise ? await resolvedOrPromise : resolvedOrPromise;

    const result = await this.request<unknown>("create_session", {
      input: {
        runtimeFullAccess,
        provider: resolvedInput.provider,
        model: resolvedInput.model,
        effort: resolvedInput.effort,
        effortLevel: resolvedInput.effortLevel,
        skills: resolvedInput.skills,
        ...(workspace ? { workspaceId: workspace.workspaceIdInternal } : {}),
        autoEndOnDisconnect: resolvedInput.autoEndOnDisconnect,
      },
    });
    // Check the raw acknowledgment before other response validation so a known
    // thread can still be cleaned up when a peer returns an invalid mode flag.
    if (runtimeFullAccess && (!isPlainObject(result) || result.runtimeFullAccessApplied !== true)) {
      if (isPlainObject(result) && typeof result.sessionId === "string" && result.sessionId.trim()) {
        await this.abortSessionSetup(result.sessionId);
      }
      throw makeError("SDK_PROTOCOL_ERROR", "The connected Pedelec Extension/Desktop did not confirm Full Runtime Access", { feature: "runtimeFullAccess" });
    }
    const normalizedResult = normalizeCreateSessionResponse(result);

    if (workspace && normalizedResult.workspace.workspaceId !== workspace.workspaceIdInternal) {
      throw makeError(
        "SDK_PROTOCOL_ERROR",
        "create_session response returned a different Workspace",
        {
          expectedWorkspaceId: workspace.workspaceIdInternal,
          actualWorkspaceId: normalizedResult.workspace.workspaceId,
        },
      );
    }

    if (resolvedInput.model !== undefined && normalizedResult.explicitModelConfigApplied !== true) {
      const error = makeError(
        "SDK_PROTOCOL_ERROR",
        "The connected Pedelec Extension/Desktop does not support explicit model configuration. Update Pedelec components and try again.",
        { feature: "explicitModelConfig" },
      );
      await this.abortSessionSetup(normalizedResult.sessionId);
      throw error;
    }

    try {
      for (const module of resolvedInput.runtimeModules) {
        await this.uploadDenoModuleArtifact(normalizedResult.sessionId, module);
      }
      if (resolvedInput.runtimeModules.length > 0) {
        await this.completeSessionSetup(normalizedResult.sessionId);
      }
    } catch (error) {
      // The thread exists at this point but is not exposed through the SDK
      // session registry yet.  Keep the setup failure as the caller-visible
      // error even if the best-effort cleanup transport also fails.
      await this.abortSessionSetup(normalizedResult.sessionId);
      throw normalizeError(error, "DENO_MODULE_UPLOAD_FAILED", "Deno Module setup failed");
    }

    const sessionWorkspace = workspace ?? new PedelecWorkspace(
      this,
      normalizedResult.workspace.workspaceId,
      normalizedResult.workspace.path,
    );
    return this.registerSession(
      normalizedResult.sessionId,
      resolvedInput.provider,
      resolvedInput.effortLevel,
      resolvedInput.inlineToolHandlers,
      resolvedInput.autoEndOnDisconnect,
      sessionWorkspace,
    ) as unknown as PedelecSession<ToolNameOf<TTools>>;
  }

  private async uploadDenoModuleArtifact(
    sessionId: string,
    module: PreparedRuntimeModuleForSession,
  ): Promise<void> {
    await this.uploadDenoModuleArtifactWithTicket(
      module,
      "create_deno_module_upload",
      { sessionId, moduleName: module.name },
    );
  }

  /** @internal */
  async uploadWorkspaceDenoModuleArtifact(
    workspaceId: string,
    module: PreparedWorkspaceRuntimeModule,
  ): Promise<void> {
    await this.uploadDenoModuleArtifactWithTicket(
      module,
      "create_workspace_deno_module_upload",
      { workspaceId, moduleName: module.name },
    );
  }

  private async uploadDenoModuleArtifactWithTicket(
    module: PreparedRuntimeModuleForSession | PreparedWorkspaceRuntimeModule,
    ticketType: "create_deno_module_upload" | "create_workspace_deno_module_upload",
    ticketPayload: Record<string, unknown>,
  ): Promise<void> {
    const envelope = JSON.stringify({
      version: 1,
      format: "esm",
      runtimeSource: module.runtimeSource,
      typesSource: module.typesSource,
    });
    const body = new Blob([envelope], { type: "application/json" });
    const expectedSizeBytes = body.size;
    if (expectedSizeBytes <= 0 || expectedSizeBytes > MAX_ASSET_UPLOAD_BYTES) {
      throw makeError(
        "DENO_MODULE_ARTIFACT_TOO_LARGE",
        `Deno Module "${module.name}" artifact exceeds the 100 MiB limit`,
        { moduleName: module.name, expectedSizeBytes, maxSizeBytes: MAX_ASSET_UPLOAD_BYTES },
      );
    }

    const ticket = await this.request<unknown>(ticketType, {
      ...ticketPayload,
      expectedSizeBytes,
    });
    if (!isPlainObject(ticket) || typeof ticket.uploadUrl !== "string" || ticket.uploadUrl.length === 0 ||
        typeof ticket.token !== "string" || ticket.token.length === 0) {
      throw makeError("SDK_PROTOCOL_ERROR", "Deno Module upload ticket was invalid", {
        moduleName: module.name,
      });
    }

    let response: Response;
    try {
      response = await fetch(ticket.uploadUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${ticket.token}`,
          "Content-Type": "application/json",
        },
        body,
        credentials: "omit",
      });
    } catch (error) {
      throw normalizeError(error, "DENO_MODULE_UPLOAD_FAILED", `Deno Module "${module.name}" upload failed`);
    }

    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      // The status below remains authoritative for a successful response;
      // failed responses without JSON receive the private fallback error.
    }
    if (!response.ok) {
      const errorValue = isPlainObject(payload) ? payload.error : undefined;
      throw normalizeError(
        errorValue,
        "DENO_MODULE_UPLOAD_FAILED",
        `Deno Module "${module.name}" upload failed`,
      );
    }
    if (!isPlainObject(payload) || payload.ready !== true) {
      throw makeError(
        "DENO_MODULE_SETUP_FAILED",
        `Deno Module "${module.name}" was not materialized`,
        { moduleName: module.name },
      );
    }
  }

  private async abortSessionSetup(sessionId: string): Promise<void> {
    try {
      await this.request("abort_session_setup", { sessionId });
    } catch {
      // Rollback is deliberately best effort.  The original setup/upload
      // error is the only error exposed by createSession().
    }
  }

  private async completeSessionSetup(sessionId: string): Promise<void> {
    await this.request("complete_session_setup", { sessionId });
  }

  async openWorkspace(): Promise<PedelecWorkspace | null>;
  async openWorkspace(path: string): Promise<PedelecWorkspace>;
  async openWorkspace(path?: string): Promise<PedelecWorkspace | null> {
    if (path !== undefined && (typeof path !== "string" || path.trim().length === 0)) {
      throw makeError("INVALID_INPUT", "path must be a non-empty string when provided");
    }
    const result = await this.requestWithOptions<unknown>(
      "open_workspace",
      path === undefined ? {} : { path },
      path === undefined ? { timeoutMs: null } : {},
    );
    const workspace = normalizeOpenWorkspaceResponse(result);
    return workspace === null ? null : new PedelecWorkspace(this, workspace.workspaceId, workspace.path);
  }

  async listProviders(): Promise<ProviderInfo[]> {
    const providers = normalizeProviderInfoList(await this.request<unknown>("list_providers"));
    if (hasProviderDefaultFlags(providers)) return providers;

    const settings = await this.getSettings();
    return providers.map((provider) => ({
      ...provider,
      isDefault: provider.code === settings.defaultProvider,
    }));
  }

  async getSettings(): Promise<PedelecSettings> {
    return normalizePedelecSettings(await this.request<unknown>("get_settings"));
  }

  async getApprovalStatus(): Promise<ApprovalStatus> {
    try {
      const result = await this.request<ApprovalStatus>("get_approval_status");
      return { ...result, approved: result.approved === true && (!this.runtimeFullAccess || result.runtimeFullAccessApproved === true) };
    } catch (err) {
      const error = normalizeError(err, "EXTENSION_UNAVAILABLE", "Pedelec extension is unavailable.");
      if (error.code === "EXTENSION_UNAVAILABLE" || error.code === "EXTENSION_DISCONNECTED") {
        return {
          installed: false,
          approved: false,
          origin: getCurrentOrigin(this.pageWindow),
          appConnected: false,
        };
      }
      throw error;
    }
  }

  async resumeSession(sessionId: string): Promise<PedelecSession<string>> {
    if (!sessionId?.trim()) {
      throw makeError("INVALID_INPUT", "sessionId is required");
    }

    const existing = this.sessions.get(sessionId);
    const session = existing && !existing.isTransportDetached()
      ? existing
      : this.registerSession(
          sessionId,
          "",
          undefined,
          new Map(),
          false,
          new PedelecWorkspace(this, "", null),
        );
    try {
      const result = await this.request<unknown>("resume_session", {
        sessionId,
      });
      const normalizedResult = normalizeResumeSessionResponse(result);

      if (normalizedResult.sessionId !== sessionId) {
        throw makeError("SDK_PROTOCOL_ERROR", "resume_session response did not match sessionId");
      }

      if (existing && existing.workspace.workspaceIdInternal !== normalizedResult.workspace.workspaceId) {
        throw makeError("SDK_PROTOCOL_ERROR", "resume_session response returned a different Workspace");
      }
      if (session !== existing) {
        session.workspace.hydrate(
          normalizedResult.workspace.workspaceId,
          normalizedResult.workspace.path,
        );
      }
      if (typeof normalizedResult.autoEndOnDisconnect === "boolean") {
        session.setAutoEndOnDisconnect(normalizedResult.autoEndOnDisconnect);
      }

      return session;
    } catch (error) {
      if (session !== existing) this.unregisterSession(sessionId);
      throw error;
    }
  }

  request<T>(type: string, payload: Record<string, unknown> = {}): Promise<T> {
    return this.requestWithOptions<T>(type, payload);
  }

  /** @internal */
  requestWithOptions<T>(
    type: string,
    payload: Record<string, unknown> = {},
    options: { timeoutMs?: number | null } = {},
  ): Promise<T> {
    let port: RuntimePort;
    try {
      port = this.ensureExtensionPort();
    } catch (err) {
      return Promise.reject(normalizeError(err, "EXTENSION_UNAVAILABLE", "Pedelec extension is unavailable."));
    }

    const requestId = `sdk_${Date.now()}_${this.nextRequestNumber++}`;
    const message = {
      channelId: this.channelId,
      type,
      requestId,
      ...payload,
      ...(type === "create_session" || type === "open_workspace"
        ? { callerSdkVersion: SDK_VERSION }
        : {}),
    };

    return new Promise<T>((resolve, reject) => {
      const timeoutMs = options.timeoutMs === undefined ? this.bridgeTimeoutMs : options.timeoutMs;
      const timeoutId = timeoutMs === null
        ? null
        : setTimeout(() => {
            this.pendingRequests.delete(requestId);
            reject(
              makeError("SDK_BRIDGE_TIMEOUT", "Pedelec extension did not respond.", {
                requestId,
                type,
              })
            );
          }, timeoutMs);

      this.pendingRequests.set(requestId, {
        port,
        resolve: (value) => resolve(value as T),
        reject,
        timeoutId,
      });

      try {
        port.postMessage(message);
      } catch (err) {
        this.pendingRequests.delete(requestId);
        if (timeoutId !== null) clearTimeout(timeoutId);
        const error = normalizeError(err, "EXTENSION_DISCONNECTED", "Pedelec extension disconnected.");
        if (this.port === port) {
          this.handleDisconnect(port, error);
        }
        reject(error);
      }
    });
  }

  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.lastSeqBySession.delete(sessionId);
  }

  /** @internal */
  registerExistingSession(session: PedelecSession<any>): void {
    this.sessions.set(session.sessionId, session);
  }

  /** @internal */
  isSessionRegistered(sessionId: string, session: PedelecSession<any>): boolean {
    return this.sessions.get(sessionId) === session;
  }

  private attachPageActivityListeners(): void {
    if (this.pageActivityListenersAttached || !this.pageWindow) return;
    this.pageActivityListenersAttached = true;

    this.pageWindow.addEventListener("focus", () => {
      if (!this.isDocumentHidden()) this.reportPageActivity(true, { force: true });
    });
    this.pageWindow.document?.addEventListener("visibilitychange", () => {
      if (this.isDocumentHidden()) {
        this.reportPageActivity(false);
        return;
      }
      if (this.isDocumentFocused()) this.reportPageActivity(true);
    });
  }

  private isDocumentHidden(): boolean {
    const doc = this.pageWindow?.document;
    if (!doc) return true;
    if (typeof doc.hidden === "boolean") return doc.hidden;
    return doc.visibilityState === "hidden";
  }

  private isDocumentFocused(): boolean {
    const doc = this.pageWindow?.document;
    if (!doc || typeof doc.hasFocus !== "function") return false;
    try {
      return doc.hasFocus();
    } catch (_err) {
      return false;
    }
  }

  private isPageForegroundActive(): boolean {
    return !this.isDocumentHidden() && this.isDocumentFocused();
  }

  private postSdkHello(port: RuntimePort): void {
    try {
      port.postMessage({ type: SDK_HELLO_MESSAGE_TYPE, sdkVersion: SDK_VERSION, runtimeFullAccess: this.runtimeFullAccess });
    } catch (err) {
      const error = normalizeError(err, "EXTENSION_DISCONNECTED", "Pedelec extension disconnected.");
      this.handleDisconnect(port, error);
    }
  }

  private reportPageActivity(active: boolean, options: { force?: boolean } = {}): void {
    if (!this.port) return;
    if (!options.force && this.lastReportedPageActive === active) return;

    try {
      this.port.postMessage({ type: PAGE_ACTIVITY_MESSAGE_TYPE, active });
      this.lastReportedPageActive = active;
    } catch (err) {
      const error = normalizeError(err, "EXTENSION_DISCONNECTED", "Pedelec extension disconnected.");
      this.handleDisconnect(this.port, error);
    }
  }

  private resolveCreateSessionInput(input: CreateSessionInput):
    | {
        provider: ProviderCode;
        model?: string;
        effortLevel?: EffortLevel;
        effort?: Effort;
        skills?: SerializableSkillsManifest;
        inlineToolHandlers: Map<string, ToolSpecificHandler>;
        runtimeModules: PreparedRuntimeModuleForSession[];
        autoEndOnDisconnect: boolean;
      }
    | Promise<{
    provider: ProviderCode;
    model?: string;
    effortLevel?: EffortLevel;
    effort?: Effort;
    skills?: SerializableSkillsManifest;
    inlineToolHandlers: Map<string, ToolSpecificHandler>;
    runtimeModules: PreparedRuntimeModuleForSession[];
    autoEndOnDisconnect: boolean;
  }> {
    const raw = (input ?? {}) as {
      provider?: unknown;
      model?: unknown;
      effort?: unknown;
      effortLevel?: unknown;
      skills?: unknown;
      autoEndOnDisconnect?: unknown;
    };
    const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
    const hasProvider = provider.length > 0;
    const model = normalizeCreateSessionModelInput(raw.model);
    if (model !== undefined) {
      if (raw.effortLevel !== undefined) {
        throw makeError("INVALID_INPUT", "effortLevel cannot be combined with model");
      }
      const effort = normalizeCreateSessionEffortInput(raw.effort);
      const autoEndOnDisconnect = raw.autoEndOnDisconnect !== false;
      const normalizedSkills = normalizeSkillsInput(raw.skills);
      if (!hasProvider) {
        return this.resolveDefaultCreateSessionInput(
          model,
          effort,
          undefined,
          normalizedSkills,
          autoEndOnDisconnect,
        );
      }
      return {
        provider: provider as ProviderCode,
        model,
        effort,
        skills: normalizedSkills.manifest,
        inlineToolHandlers: normalizedSkills.handlers,
        runtimeModules: normalizedSkills.runtimeModules,
        autoEndOnDisconnect,
      };
    }
    if (raw.effort !== undefined) {
      throw makeError("INVALID_INPUT", "effort requires model");
    }
    const effortLevel = raw.effortLevel === undefined ? "default" : raw.effortLevel;
    if (!isEffortLevel(effortLevel)) {
      throw makeError("INVALID_INPUT", "effortLevel must be one of default, low, or high");
    }
    const autoEndOnDisconnect = raw.autoEndOnDisconnect !== false;
    const normalizedSkills = normalizeSkillsInput(raw.skills);
    if (!hasProvider) {
      return this.resolveDefaultCreateSessionInput(
        undefined,
        undefined,
        effortLevel,
        normalizedSkills,
        autoEndOnDisconnect,
      );
    }

    return {
      provider: provider as ProviderCode,
      effortLevel,
      skills: normalizedSkills.manifest,
      inlineToolHandlers: normalizedSkills.handlers,
      runtimeModules: normalizedSkills.runtimeModules,
      autoEndOnDisconnect,
    };
  }

  async checkAvailability(): Promise<PedelecAvailability> {
    const origin = getCurrentOrigin(this.pageWindow);
    let approval: ApprovalStatus;

    try {
      approval = await this.getApprovalStatus();
    } catch (err) {
      const error = normalizeError(err, "SDK_TRANSPORT_ERROR", "Could not read Pedelec approval status.");
      return {
        available: false,
        extension: { available: !isExtensionUnavailableError(error) },
        approval: { approved: false, origin },
        desktop: { available: false, launchAttempted: false },
        error,
      };
    }

    if (!approval.installed) {
      return {
        available: false,
        extension: { available: false },
        approval: { approved: false, origin: approval.origin ?? origin },
        desktop: { available: false, launchAttempted: false },
      };
    }

    if (!approval.approved) {
      return {
        available: false,
        extension: { available: true },
        approval: { approved: false, origin: approval.origin },
        desktop: { available: approval.appConnected, launchAttempted: true },
      };
    }

    try {
      await this.getSettings();
      return {
        available: true,
        extension: { available: true },
        approval: { approved: true, origin: approval.origin },
        desktop: { available: true, launchAttempted: true },
      };
    } catch (err) {
      const error = normalizeError(err, "SDK_TRANSPORT_ERROR", "Could not reach Pedelec Desktop.");
      return {
        available: false,
        extension: { available: true },
        approval: { approved: true, origin: approval.origin },
        desktop: { available: false, launchAttempted: true },
        error,
      };
    }
  }

  private async resolveDefaultCreateSessionInput(
    model: string | undefined,
    effort: Effort | undefined,
    effortLevel: EffortLevel | undefined,
    normalizedSkills: NormalizedSkillsInput,
    autoEndOnDisconnect: boolean
  ): Promise<{
    provider: ProviderCode;
    model?: string;
    effort?: Effort;
    effortLevel?: EffortLevel;
    skills?: SerializableSkillsManifest;
    inlineToolHandlers: Map<string, ToolSpecificHandler>;
    runtimeModules: PreparedRuntimeModuleForSession[];
    autoEndOnDisconnect: boolean;
  }> {
    const settings = await this.getSettings();
    if (!settings.defaultProvider) {
      throw makeError(
        "DEFAULT_PROVIDER_NOT_SET",
        "Default provider is not set. Open the Pedelec desktop app Settings page and choose a default provider."
      );
    }
    await this.assertDefaultProviderAvailable(settings.defaultProvider);
    return {
      provider: settings.defaultProvider,
      model,
      effort,
      effortLevel,
      skills: normalizedSkills.manifest,
      inlineToolHandlers: normalizedSkills.handlers,
      runtimeModules: normalizedSkills.runtimeModules,
      autoEndOnDisconnect,
    };
  }

  private async assertDefaultProviderAvailable(provider: ProviderCode): Promise<void> {
    const providers = await this.listProviders();
    const info = providers.find((candidate) => candidate.code === provider);
    if (!info?.available) {
      throw makeError(
        "DEFAULT_PROVIDER_UNAVAILABLE",
        "Default provider is not currently available. Open the Pedelec desktop app Settings page and choose an available provider.",
        { provider }
      );
    }
  }

  private registerSession(
    sessionId: string,
    provider: string,
    effortLevel: EffortLevel | undefined,
    inlineToolHandlers: Map<string, ToolSpecificHandler> = new Map(),
    autoEndOnDisconnect = false,
    workspace: PedelecWorkspace,
  ): PedelecSession<string> {
    const existing = this.sessions.get(sessionId);
    if (existing && !existing.isTransportDetached()) {
      existing.replaceInlineToolHandlers(inlineToolHandlers);
      return existing;
    }

    const session = new PedelecSession<string>(
      this,
      sessionId,
      provider,
      workspace,
      effortLevel,
      inlineToolHandlers,
      autoEndOnDisconnect,
    );
    this.sessions.set(sessionId, session);
    return session;
  }

  private ensureExtensionPort(): RuntimePort {
    if (this.port) return this.port;
    if (!this.pageWindow) {
      throw makeError("EXTENSION_UNAVAILABLE", "Pedelec SDK must run in a browser page context.");
    }

    const runtime = (globalThis as { chrome?: ChromeRuntime }).chrome?.runtime;
    if (!runtime?.connect) {
      throw makeError("EXTENSION_UNAVAILABLE", "Pedelec extension is unavailable.");
    }

    try {
      const port = runtime.connect(PEDELEC_EXTENSION_ID, { name: SDK_EXTERNAL_PORT_NAME });
      port.onMessage.addListener((message) => this.handlePortMessage(port, message));
      port.onDisconnect.addListener(() => this.handleDisconnect(port));
      this.port = port;
      this.postSdkHello(port);
      this.reportPageActivity(this.isPageForegroundActive(), { force: true });
      return port;
    } catch (err) {
      this.port = null;
      this.lastReportedPageActive = null;
      throw normalizeError(err, "EXTENSION_UNAVAILABLE", "Pedelec extension is unavailable.");
    }
  }

  private connectExtension(): void {
    try {
      this.ensureExtensionPort();
    } catch (_err) {
      // The first connection is eager for normal browser startup, but a failed
      // attempt remains retryable through the next request.
    }
  }

  private handlePortMessage(port: RuntimePort, raw: unknown): void {
    if (port !== this.port) return;
    const message = raw as PortMessage;
    if (!message || typeof message !== "object") return;
    if (message.channelId && message.channelId !== this.channelId) return;

    if (message.type === "response") {
      this.handleResponse(message);
      return;
    }

    if (message.type === "session_snapshot") {
      if (message.sessionId) {
        const latestSeq = message.snapshot?.latestSeq;
        if (typeof latestSeq === "number") {
          const current = this.lastSeqBySession.get(message.sessionId);
          if (current === undefined || latestSeq > current) {
            this.lastSeqBySession.set(message.sessionId, latestSeq);
          }
        }
        this.sessions.get(message.sessionId)?.handleSnapshot(message.snapshot, {
          source: "core",
          eventReceivedAt: Date.now(),
        });
      }
      return;
    }

    if (isSessionEvent(message) && this.isNewEvent(message)) {
      const eventReceivedAt = Date.now();
      if (message.sessionId) {
        this.sessions.get(message.sessionId)?.handleEvent(message, {
          source: "core",
          eventReceivedAt,
        });
      } else if (message.type === "error") {
        this.broadcastError(normalizeError(message.error, "SDK_TRANSPORT_ERROR", "Pedelec transport error"));
      }
    }
  }

  private handleResponse(message: ResponseMessage): void {
    const pending = this.pendingRequests.get(message.requestId);
    if (!pending) return;

    this.pendingRequests.delete(message.requestId);
    if (pending.timeoutId !== null) clearTimeout(pending.timeoutId);
    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(normalizeError(message.error, "SDK_TRANSPORT_ERROR", "SDK transport request failed"));
    }
  }

  private isNewEvent(event: SessionEvent): boolean {
    if (!event.sessionId || typeof event.seq !== "number") return true;

    const lastSeq = this.lastSeqBySession.get(event.sessionId);
    if (typeof lastSeq === "number" && event.seq <= lastSeq) {
      return false;
    }

    this.lastSeqBySession.set(event.sessionId, event.seq);
    return true;
  }

  private handleDisconnect(port: RuntimePort, disconnectError?: PedelecError): void {
    if (port !== this.port) return;

    const runtime = (globalThis as { chrome?: ChromeRuntime }).chrome?.runtime;
    const error = normalizeError(
      disconnectError ?? runtime?.lastError,
      "EXTENSION_DISCONNECTED",
      "Pedelec extension disconnected."
    );
    this.port = null;
    this.lastReportedPageActive = null;

    this.invalidateSessions(error);
    for (const [requestId, pending] of this.pendingRequests) {
      if (pending.port !== port) continue;
      this.pendingRequests.delete(requestId);
      if (pending.timeoutId !== null) clearTimeout(pending.timeoutId);
      pending.reject(error);
    }
  }

  private broadcastError(error: PedelecError): void {
    for (const session of this.sessions.values()) {
      session.handleEvent({ type: "error", sessionId: session.sessionId, error }, { source: "sdk" });
    }
  }

  private invalidateSessions(error: PedelecError): void {
    for (const session of this.sessions.values()) {
      session.handleTransportDisconnect(error);
    }
  }
}

function normalizeCreateSessionModelInput(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw makeError("INVALID_INPUT", "model must be a non-empty string when provided");
  }
  return value.trim();
}

function normalizeCreateSessionEffortInput(value: unknown): Effort | undefined {
  if (value === undefined) return undefined;
  if (!isEffort(value)) {
    throw makeError("INVALID_INPUT", "effort must be one of low, medium, high, xhigh, or max");
  }
  return value;
}

export class PedelecSession<TToolName extends string = string> {
  readonly sessionId: string;
  readonly provider: string;
  readonly effortLevel?: EffortLevel;
  readonly workspace: PedelecWorkspace;
  readonly sessionCreatedAt = Date.now();
  readonly usage: PedelecSessionUsage = { totalTokens: undefined };

  private status: PedelecSessionStatus = "idle";
  private pendingOperation: PendingOperation | null = null;
  private preparePromise: Promise<void> | null = null;
  private uploadPromise: Promise<AssetPath> | null = null;
  private reactivationPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopWaiter: StopWaiter | null = null;
  private readonly userTurnPromises = new Set<Promise<void>>();
  private lastTerminal: (OperationOutcome & { operationId: string }) | null = null;
  private ending = false;
  private prepared = false;
  private autoEndOnDisconnect: boolean;
  private activeTurn: ActiveTurn | null = null;
  private transportDetached = false;
  private genericToolHandler: GenericToolHandler<TToolName> | null = null;
  private inlineToolHandlers = new Map<string, ToolSpecificHandler>();
  private readonly namedToolHandlers = new Map<string, ToolSpecificHandler>();
  private readonly chatHandlers = new Set<ChatHandler>();
  private readonly chatDeltaHandlers = new Set<ChatDeltaHandler>();
  private readonly artifactHandlers = new Set<ProviderArtifactHandler>();
  private readonly errorHandlers = new Set<ErrorHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private readonly endedHandlers = new Set<EndedHandler>();
  private readonly recoveredToolCalls = new Map<string, Extract<SessionEvent, { type: "tool_call" }>>();
  private readonly handledToolRequestIds = new Set<string>();
  private authoritativePendingToolRequest: { operationId: string; requestId: string } | null | undefined = undefined;

  constructor(
    private readonly client: Pedelec,
    sessionId: string,
    provider: string,
    workspace: PedelecWorkspace,
    effortLevel?: EffortLevel,
    inlineToolHandlers: Map<string, ToolSpecificHandler> = new Map(),
    autoEndOnDisconnect = false,
  ) {
    this.sessionId = sessionId;
    this.provider = provider;
    this.effortLevel = effortLevel;
    this.workspace = workspace;
    this.inlineToolHandlers = new Map(inlineToolHandlers);
    this.autoEndOnDisconnect = autoEndOnDisconnect;
  }

  prepare(): Promise<void> {
    if (this.transportDetached || this.status === "ended") {
      return Promise.reject(makeError("SESSION_ENDED", "session has ended", { sessionId: this.sessionId }));
    }

    if (this.pendingOperation?.turn.kind === "user" ||
        (this.activeTurn && this.activeTurn.kind !== "prepare") ||
        this.activeTurn?.external) {
      return Promise.reject(makeError("SESSION_BUSY", "session is already running", { sessionId: this.sessionId }));
    }

    if (this.prepared) {
      return Promise.resolve();
    }

    if (this.preparePromise) {
      return this.preparePromise;
    }

    const turn = createTurn("prepare");
    const priorStatus = this.status;
    this.activeTurn = turn;
    this.setStatus("running", { source: "sdk" });

    const operationPromise = new Promise<void>((resolve, reject) => {
      this.pendingOperation = {
        turn,
        resolve,
        reject,
        priorStatus,
        requestSettled: false,
      };
    });

    void this.client
      .request("prepare_session", {
        sessionId: this.sessionId,
        operationId: turn.turnId,
      })
      .then(() => {
        this.markOperationRequestSettled(turn);
      }, (err) => {
        const error = normalizeError(err, "PREPARE_FAILED", "prepare failed");
        if (!this.transportDetached) this.emitError(error, { source: "sdk" });
        this.failOperationFromRequest(turn, error);
      });

    this.preparePromise = operationPromise
      .then(() => {
        this.prepared = true;
      })
      .finally(() => {
        this.preparePromise = null;
      });

    return this.preparePromise;
  }

  sendText(text: string): Promise<void> {
    const turnPromise = this.startUserTurn(text);
    this.userTurnPromises.add(turnPromise);
    const forget = () => this.userTurnPromises.delete(turnPromise);
    turnPromise.then(forget, forget);
    return turnPromise;
  }

  /**
   * Stops the running user turn without ending the session. The turn's
   * `sendText()` rejects with `TURN_INTERRUPTED`, and this resolves once the
   * provider has confirmed the stop and the session can take another turn.
   * Resolves immediately when nothing is running, and also when the turn
   * finishes on its own first. Rejects, leaving the session unusable, when the
   * stop cannot be confirmed.
   */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.transportDetached || this.ending || this.status === "ended") {
      return Promise.reject(makeError("SESSION_ENDED", "session has ended", { sessionId: this.sessionId }));
    }
    if (this.preparePromise || this.activeTurn?.kind === "prepare") {
      return Promise.reject(makeError("SESSION_BUSY", "prepare cannot be stopped", { sessionId: this.sessionId }));
    }

    // The caller asked for this rejection. It may settle before they attach a
    // handler to `sendText()`, which must not surface as an unhandled rejection.
    for (const turnPromise of this.userTurnPromises) turnPromise.catch(() => {});

    const clear = () => {
      this.stopPromise = null;
    };
    const stopping = this.runStop(this.activeTurn?.turnId);
    this.stopPromise = stopping;
    stopping.then(clear, clear);
    return stopping;
  }

  private async runStop(expectedOperationId: string | undefined): Promise<void> {
    // Registered before the request: the terminal may overtake its ACK.
    let terminal = expectedOperationId ? this.waitForStopTerminal(expectedOperationId) : null;
    const sendTextDelivered = this.pendingOperation?.requestDone;
    try {
      let ack = await this.requestStop(expectedOperationId);
      if (ack.noOp && !ack.targetOperationId && terminal && sendTextDelivered) {
        // This stop reached Core ahead of its own `sendText()`, so nothing was
        // running yet. Asking again keeps the turn from slipping past it.
        await sendTextDelivered;
        if (this.stopWaiter?.operationId === expectedOperationId) {
          ack = await this.requestStop(expectedOperationId);
        }
      }
      if (ack.noOp && !ack.targetOperationId) {
        // Core is idle and has never seen this operation, so no terminal exists.
        this.cancelStopWaiter(expectedOperationId);
        return;
      }
      if (!terminal && ack.targetOperationId && !ack.noOp) {
        terminal = this.adoptStopTarget(ack.targetOperationId);
      }
    } catch (err) {
      this.cancelStopWaiter(expectedOperationId);
      throw stopError(normalizeError(err, "STOP_SESSION_FAILED", "stop failed"));
    }
    await terminal;
  }

  private async requestStop(expectedOperationId: string | undefined): Promise<StopSessionResult> {
    const result = await this.client.request<StopSessionResult | undefined>("stop_session", {
      sessionId: this.sessionId,
      ...(expectedOperationId ? { expectedOperationId } : {}),
    });
    return result ?? {};
  }

  /** Core is authoritative about active work, even when this SDK has no local turn for it. */
  private adoptStopTarget(operationId: string): Promise<void> {
    const finished = this.lastTerminal;
    if (finished?.operationId === operationId) {
      return isStopSuccess(finished)
        ? Promise.resolve()
        : Promise.reject(stopError(finished.error ?? makeError("SESSION_ERROR", "session operation failed")));
    }
    if (this.activeTurn?.turnId !== operationId) {
      this.activeTurn = {
        turnId: operationId,
        turnStartedAt: Date.now(),
        kind: "user",
        external: true,
      };
    }
    return this.waitForStopTerminal(operationId);
  }

  private waitForStopTerminal(operationId: string): Promise<void> {
    const terminal = new Promise<void>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.stopWaiter = null;
        reject(makeError("TURN_STOP_FAILED", "stop was not confirmed in time", {
          sessionId: this.sessionId,
          operationId,
        }));
      }, STOP_CONFIRMATION_TIMEOUT_MS);
      this.stopWaiter = { operationId, resolve, reject, timeoutId };
    });
    // `runStop` awaits this only after its request, which may fail first.
    terminal.catch(() => {});
    return terminal;
  }

  private cancelStopWaiter(operationId: string | undefined): void {
    const waiter = this.stopWaiter;
    if (!waiter || waiter.operationId !== operationId) return;
    clearTimeout(waiter.timeoutId);
    this.stopWaiter = null;
    waiter.resolve();
  }

  private settleStop(operationId: string, outcome: OperationOutcome): void {
    const waiter = this.stopWaiter;
    if (!waiter || waiter.operationId !== operationId) return;
    clearTimeout(waiter.timeoutId);
    this.stopWaiter = null;
    if (isStopSuccess(outcome)) {
      waiter.resolve();
    } else {
      waiter.reject(stopError(outcome.error ?? makeError("SESSION_ERROR", "session operation failed")));
    }
  }

  private failStop(error: PedelecError): void {
    if (this.stopWaiter) this.settleStop(this.stopWaiter.operationId, { success: false, error });
  }

  private async startUserTurn(text: string): Promise<void> {
    if (this.preparePromise) {
      try {
        await this.preparePromise;
      } catch {
        // prepare is an optimization; sendText falls back to the original first-run path.
      }
    }

    if (this.transportDetached || this.status === "ended") {
      return Promise.reject(makeError("SESSION_ENDED", "session has ended", { sessionId: this.sessionId }));
    }

    if (this.pendingOperation || this.activeTurn) {
      return Promise.reject(makeError("SESSION_BUSY", "session is already running", { sessionId: this.sessionId }));
    }

    const turn = createTurn("user");
    const priorStatus = this.status;
    this.activeTurn = turn;
    this.setStatus("running", { source: "sdk" });

    const operationPromise = new Promise<void>((resolve, reject) => {
      this.pendingOperation = {
        turn,
        resolve,
        reject,
        priorStatus,
        requestSettled: false,
      };
    });

    const requestDone = this.client
      .request("send_text", {
        sessionId: this.sessionId,
        text,
        operationId: turn.turnId,
      })
      .then(() => {
        this.markOperationRequestSettled(turn);
      }, (err) => {
        const error = normalizeError(err, "SEND_TEXT_FAILED", "sendText failed");
        if (!this.transportDetached) this.emitError(error, { source: "sdk" });
        this.failOperationFromRequest(turn, error);
      });
    // TypeScript cannot see the assignment made inside the Promise executor.
    const pending = this.pendingOperation as PendingOperation | null;
    if (pending?.turn.turnId === turn.turnId) pending.requestDone = requestDone;

    return operationPromise;
  }

  onChat(handler: ChatHandler): () => void {
    this.chatHandlers.add(handler);
    return () => this.chatHandlers.delete(handler);
  }

  onChatDelta(handler: ChatDeltaHandler): () => void {
    this.chatDeltaHandlers.add(handler);
    return () => this.chatDeltaHandlers.delete(handler);
  }

  onArtifact(handler: ProviderArtifactHandler): () => void {
    this.artifactHandlers.add(handler);
    return () => this.artifactHandlers.delete(handler);
  }

  onTool(handler: GenericToolHandler<TToolName>): () => void;
  onTool<TArgs = unknown, TResult = unknown>(
    toolName: TToolName,
    handler: ToolSpecificHandler<TArgs, TResult>
  ): () => void;
  onTool<TArgs = unknown, TResult = unknown>(
    toolNameOrHandler: TToolName | GenericToolHandler<TToolName>,
    maybeHandler?: ToolSpecificHandler<TArgs, TResult>
  ): () => void {
    if (typeof toolNameOrHandler === "string") {
      const toolName = toolNameOrHandler;
      if (!TOOL_NAME_PATTERN.test(toolName)) {
        throw makeError("INVALID_INPUT", "tool name is invalid", { toolName });
      }
      if (typeof maybeHandler !== "function") {
        throw makeError("INVALID_INPUT", "tool handler must be a function", { toolName });
      }
      this.namedToolHandlers.set(toolName, maybeHandler as ToolSpecificHandler);
      void this.drainRecoveredToolCalls();
      return () => {
        if (this.namedToolHandlers.get(toolName) === maybeHandler) {
          this.namedToolHandlers.delete(toolName);
        }
      };
    }

    const handler = toolNameOrHandler;
    this.genericToolHandler = handler;
    void this.drainRecoveredToolCalls();
    return () => {
      if (this.genericToolHandler === handler) {
        this.genericToolHandler = null;
      }
    };
  }

  uploadAsset(file: File): Promise<AssetPath>;
  uploadAsset(file: File, targetPath: AssetPath): Promise<AssetPath>;
  uploadAsset(file: File, targetPath?: AssetPath): Promise<AssetPath> {
    if (this.transportDetached || this.ending || this.status === "ended") return Promise.reject(makeError("SESSION_ENDED", "session has ended", { sessionId: this.sessionId }));
    if (this.uploadPromise) {
      return Promise.reject(makeError("SESSION_BUSY", "session is busy", { sessionId: this.sessionId }));
    }
    const invalidFile = rejectBrowserFile(file, "uploadAsset requires a browser File with a filename");
    if (invalidFile) return Promise.reject(invalidFile);
    if (file.size > MAX_ASSET_UPLOAD_BYTES) return Promise.reject(makeError("ASSET_TOO_LARGE", "asset exceeds the 100 MiB limit"));
    if (targetPath !== undefined && !isValidAssetPath(targetPath)) return Promise.reject(makeError("ASSET_PATH_INVALID", "asset target path is invalid"));
    this.uploadPromise = uploadBrowserFile(this.client, {
      type: "create_asset_upload",
      payload: {
        sessionId: this.sessionId,
        filename: file.name,
        sizeBytes: file.size,
        mimeType: file.type,
        ...(targetPath === undefined ? {} : { targetPath }),
      },
      file,
      expectedPath: targetPath,
      acceptPath: isValidAssetPath,
      failedCode: "ASSET_UPLOAD_FAILED",
      failedMessage: "asset upload failed",
    }).then((path) => path as AssetPath).finally(() => { this.uploadPromise = null; });
    return this.uploadPromise;
  }

  listAssets(): Promise<Asset[]> {
    if (this.transportDetached || this.ending || this.status === "ended") {
      return Promise.reject(makeError("SESSION_ENDED", "session has ended", { sessionId: this.sessionId }));
    }
    return this.client.request("list_assets", { sessionId: this.sessionId }).then(normalizeListAssetsResponse);
  }

  readAsset(path: AssetPath, type: "text"): Promise<string>;
  readAsset<T = JsonValue>(path: AssetPath, type: "json"): Promise<T>;
  readAsset(path: AssetPath, type: "file"): Promise<File>;
  readAsset<T = JsonValue>(path: AssetPath, type: ReadAssetType): Promise<string | T | File> {
    if (this.transportDetached || this.ending || this.status === "ended") return Promise.reject(makeError("SESSION_ENDED", "session has ended", { sessionId: this.sessionId }));
    if (!isValidAssetPath(path) || !isReadFileType(type)) {
      return Promise.reject(makeError("ASSET_PATH_INVALID", "asset path or read type is invalid"));
    }
    return downloadBrowserFile<T>(this.client, {
      type: "create_asset_download",
      payload: { sessionId: this.sessionId, path },
      readType: type,
      acceptPath: isValidAssetPath,
      failedCode: "ASSET_READ_FAILED",
      failedMessage: "asset read failed",
      textDecodeCode: "ASSET_TEXT_DECODE_FAILED",
      textDecodeMessage: "asset is not valid UTF-8",
      invalidJsonCode: "ASSET_INVALID_JSON",
      invalidJsonMessage: "asset does not contain valid JSON",
    });
  }

  onError(handler: ErrorHandler): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  onEnded(handler: EndedHandler): () => void {
    this.endedHandlers.add(handler);
    return () => this.endedHandlers.delete(handler);
  }

  getStatus(): PedelecSessionStatus {
    return this.status;
  }

  async end(): Promise<void> {
    if (this.transportDetached || this.status === "ended" || this.ending) {
      if (this.transportDetached) {
        throw makeError("SESSION_ENDED", "session has ended", { sessionId: this.sessionId });
      }
      return;
    }
    this.ending = true;

    try {
      await this.client.request("end_session", {
        sessionId: this.sessionId,
      });
    } catch (err) {
      this.ending = false;
      const error = normalizeError(err, "END_SESSION_FAILED", "end failed");
      this.emitError(error, { source: "sdk" });
      throw error;
    }

    this.markEnded({ source: "sdk" });
    this.client.unregisterSession(this.sessionId);
  }

  resume(): Promise<void> {
    if (this.transportDetached) {
      return Promise.reject(makeError("SESSION_ENDED", "session has ended", { sessionId: this.sessionId }));
    }
    if (this.reactivationPromise) return this.reactivationPromise;
    if (this.status !== "ended") return Promise.resolve();

    const wasRegistered = this.client.isSessionRegistered(this.sessionId, this);
    const promise = (async () => {
      if (!wasRegistered) {
        // end() intentionally removed the handle from the registry. Put the
        // exact same object back before the ended snapshot can arrive.
        this.client.registerExistingSession(this);
      }

      try {
        const result = await this.client.request<{ sessionId?: string }>("reactivate_session", {
          sessionId: this.sessionId,
          autoEndOnDisconnect: this.autoEndOnDisconnect,
        });
        if (result?.sessionId !== this.sessionId) {
          throw makeError("SDK_PROTOCOL_ERROR", "reactivate_session response did not include sessionId");
        }
        if (this.status !== "idle") {
          throw makeError(
            "SDK_PROTOCOL_ERROR",
            "reactivate_session resolved before the authoritative idle snapshot",
            { sessionId: this.sessionId },
          );
        }
        this.ending = false;
      } catch (err) {
        const error = normalizeError(err, "SESSION_RESUME_FAILED", "session resume failed");
        if (!this.transportDetached) this.emitError(error, { source: "sdk" });
        if (!wasRegistered && isDeterministicResumeError(error) && this.status !== "idle") {
          this.client.unregisterSession(this.sessionId);
        }
        throw error;
      }
    })();

    const guardedPromise = promise.finally(() => {
      if (this.reactivationPromise === guardedPromise) this.reactivationPromise = null;
    });
    this.reactivationPromise = guardedPromise;
    return guardedPromise;
  }

  /** @internal */
  setAutoEndOnDisconnect(autoEndOnDisconnect: boolean): void {
    this.autoEndOnDisconnect = autoEndOnDisconnect;
  }

  handleEvent(event: SessionEvent, meta: EventDispatchMeta = { source: "sdk" }): void {
    if (event.type === "usage_updated") {
      this.updateUsage(event.totalTokens);
      return;
    }

    if (event.type === "chat_delta") {
      const turn = this.requireOperationTurn(event.operationId, "chat_delta", meta);
      if (!turn) return;
      if (turn.kind === "prepare") return;
      for (const handler of this.chatDeltaHandlers) {
        handler(event.text, this.createChatDeltaContext(meta, turn));
      }
      return;
    }

    if (event.type === "chat_message") {
      const turn = this.requireOperationTurn(event.operationId, "chat_message", meta);
      if (!turn) return;
      if (turn.kind === "prepare") return;
      for (const handler of this.chatHandlers) {
        handler(event.text, this.createChatContext(meta, turn));
      }
      return;
    }

    if (event.type === "provider_artifact") {
      let artifact: ProviderArtifact;
      try {
        artifact = normalizeProviderArtifact(event.artifact);
      } catch (error) {
        this.emitError(normalizeError(error, "SDK_PROTOCOL_ERROR", "provider_artifact event had an invalid payload"), {
          source: "sdk",
          eventReceivedAt: meta.eventReceivedAt,
        });
        return;
      }
      const turn = this.requireOperationTurn(event.operationId, "provider_artifact", meta);
      if (!turn || turn.kind === "prepare") return;
      for (const handler of this.artifactHandlers) {
        handler(artifact, this.createProviderArtifactContext(meta, turn));
      }
      return;
    }

    if (event.type === "status_changed") {
      if (event.operationId && !this.matchesActiveOperation(event.operationId)) return;
      if (!event.operationId && this.activeTurn) return;
      this.setStatus(event.status, meta);
      if (event.status === "idle") this.ending = false;
      if (event.status === "ended") {
        this.markEnded(meta);
      } else if (event.status === "error") {
        const error = makeError("SESSION_ERROR", "session entered error status", { sessionId: this.sessionId });
        this.emitError(error, meta);
      }
      return;
    }

    if (event.type === "tool_call") {
      const turn = this.requireOperationTurn(event.operationId, "tool_call", meta);
      if (!turn) return;
      this.authoritativePendingToolRequest = {
        operationId: event.operationId,
        requestId: event.toolRequestId,
      };
      this.setStatus("waiting_tool_result", meta);
      if (this.recoveredToolCalls.has(event.toolRequestId)) {
        this.recoveredToolCalls.delete(event.toolRequestId);
      }
      if (turn.external && !this.hasToolHandler(event.tool)) {
        this.recoveredToolCalls.set(event.toolRequestId, event);
        return;
      }
      void this.handleToolCallOnce(event, meta, turn);
      return;
    }

    if (event.type === "operation_completed") {
      this.lastTerminal = { operationId: event.operationId, success: event.success, error: event.error };
      if (!this.matchesActiveOperation(event.operationId)) return;
      if (this.activeTurn?.kind !== event.operationKind) return;
      this.authoritativePendingToolRequest = null;
      this.setStatus(terminalStatus(event.operationKind, event.success, event.error), meta);
      this.completeOperation(this.activeTurn, event.success, event.error);
      return;
    }

    if (event.type === "error") {
      if (event.operationId && !this.matchesActiveOperation(event.operationId)) return;
      const error = normalizeError(event.error, "SESSION_ERROR", "session error");
      this.emitError(error, meta);
      if (!event.operationId) this.setStatus("error", meta);
      return;
    }

    if (event.type === "ended") {
      this.markEnded(meta);
    }
  }

  /** @internal */
  handleSnapshot(snapshot: SessionSnapshot, meta: EventDispatchMeta = { source: "core" }): void {
    if (!snapshot || snapshot.threadId !== this.sessionId) return;
    if (snapshot.usage) this.updateUsage(snapshot.usage.totalTokens);
    if (snapshot.status === "idle") this.ending = false;
    const active = snapshot.activeOperation;
    const pending = this.pendingOperation;
    const lastCompleted = snapshot.lastCompletedOperation;
    if (lastCompleted) {
      this.lastTerminal = {
        operationId: lastCompleted.operationId,
        success: lastCompleted.success,
        error: lastCompleted.error,
      };
    }
    this.reconcileRecoveredToolCalls(snapshot);
    if (!pending) {
      this.setStatus(coreStatusToSdkStatus(snapshot.status), meta);
      if (active) {
        this.activeTurn = {
          turnId: active.operationId,
          turnStartedAt: parseSnapshotTime(active.startedAt),
          kind: active.operationKind,
          external: true,
        };
        this.queueSnapshotTool(snapshot, this.activeTurn);
      } else if (this.activeTurn?.external) {
        this.activeTurn = null;
      }
      if (!active && this.stopWaiter && lastCompleted?.operationId === this.stopWaiter.operationId) {
        this.settleStop(lastCompleted.operationId, lastCompleted);
      }
      if (snapshot.status === "ended") this.markEnded(meta);
      return;
    }

    if (active?.operationId === pending.turn.turnId && active.operationKind === pending.turn.kind) {
      this.setStatus(coreStatusToSdkStatus(snapshot.status), meta);
      this.queueSnapshotTool(snapshot, pending.turn);
      return;
    }

    const completed = snapshot.lastCompletedOperation;
    if (completed?.operationId === pending.turn.turnId && completed.operationKind === pending.turn.kind) {
      this.setStatus(terminalStatus(completed.operationKind, completed.success, completed.error), meta);
      this.completeOperation(pending.turn, completed.success, completed.error);
      return;
    }

    const error = makeError(
      "SDK_LIFECYCLE_SYNC_ERROR",
      "authoritative session snapshot did not match the active SDK operation",
      { sessionId: this.sessionId, operationId: pending.turn.turnId },
    );
    this.emitError(error, { source: "sdk" });
    this.rejectOperation(pending.turn, error);
    this.setStatus(coreStatusToSdkStatus(snapshot.status), meta);
  }

  replaceInlineToolHandlers(handlers: Map<string, ToolSpecificHandler>): void {
    this.inlineToolHandlers = new Map(handlers);
  }

  /** @internal */
  isTransportDetached(): boolean {
    return this.transportDetached;
  }

  /** @internal */
  handleTransportDisconnect(error: PedelecError): void {
    if (this.transportDetached) return;
    this.transportDetached = true;
    this.setStatus("error", { source: "sdk" });
    this.emitError(error, { source: "sdk" });
    this.rejectActivePending(error);
    this.failStop(error);
  }

  private async handleToolCallOnce(
    event: Extract<SessionEvent, { type: "tool_call" }>,
    meta: EventDispatchMeta,
    turn: ActiveTurn
  ): Promise<void> {
    if (this.handledToolRequestIds.has(event.toolRequestId)) return;
    this.handledToolRequestIds.add(event.toolRequestId);
    let result: unknown;
    const namedHandler = this.namedToolHandlers.get(event.tool);
    const inlineHandler = this.inlineToolHandlers.get(event.tool);
    if (namedHandler) {
      try {
        result = await namedHandler(event.args, this.createToolCallContext(event, meta, turn));
      } catch (err) {
        result = {
          error: normalizeError(err, "TOOL_HANDLER_ERROR", "Tool handler failed"),
        };
      }
    } else if (inlineHandler) {
      try {
        result = await inlineHandler(event.args, this.createToolCallContext(event, meta, turn));
      } catch (err) {
        result = {
          error: normalizeError(err, "TOOL_HANDLER_ERROR", "Tool handler failed"),
        };
      }
    } else if (this.genericToolHandler) {
      try {
        result = await this.genericToolHandler(
          event.tool as TToolName,
          event.args,
          this.createToolCallContext(event, meta, turn)
        );
      } catch (err) {
        result = {
          error: normalizeError(err, "TOOL_HANDLER_ERROR", "Tool handler failed"),
        };
      }
    } else {
      result = {
        error: makeError("TOOL_HANDLER_NOT_FOUND", `No tool handler registered for ${event.tool}`, {
          tool: event.tool,
        }),
      };
    }

    if (this.transportDetached || !this.isAuthoritativeToolRequestCurrent(event)) return;
    // Core dropped this request when it admitted the stop.
    if (this.stopWaiter?.operationId === event.operationId) return;

    try {
      await this.client.request("submit_tool_result", {
        sessionId: this.sessionId,
        toolRequestId: event.toolRequestId,
        result,
      });
    } catch (err) {
      this.emitError(normalizeError(err, "SUBMIT_TOOL_RESULT_FAILED", "submit_tool_result failed"), {
        source: "sdk",
      });
    }
  }

  private rejectActivePending(error: PedelecError): void {
    const turn = this.activeTurn;
    if (turn) this.rejectOperation(turn, error);
  }

  private markEnded(meta: EventDispatchMeta = { source: "sdk" }): void {
    const wasEnded = this.status === "ended";
    this.setStatus("ended", meta);
    if (!wasEnded) {
      for (const handler of this.endedHandlers) {
        handler(this.createEndedContext(meta));
      }
    }
    const error = makeError("SESSION_ENDED", "session has ended", { sessionId: this.sessionId });
    if (this.activeTurn) this.rejectOperation(this.activeTurn, error);
    this.failStop(error);
  }

  private emitError(error: PedelecError, meta: EventDispatchMeta = { source: "sdk" }): void {
    for (const handler of this.errorHandlers) {
      handler(error, this.createErrorContext(meta));
    }
  }

  private setStatus(status: PedelecSessionStatus, meta: EventDispatchMeta = { source: "sdk" }): void {
    if (this.status === status) return;
    const previousStatus = this.status;
    this.status = status;
    for (const handler of this.statusHandlers) {
      handler(status, this.createStatusContext(status, previousStatus, meta));
    }
  }

  private requireOperationTurn(
    operationId: string | undefined,
    type: "chat_delta" | "chat_message" | "provider_artifact" | "tool_call",
    meta: EventDispatchMeta,
  ): ActiveTurn | null {
    if (operationId && this.activeTurn?.turnId === operationId) {
      return this.activeTurn;
    }

    this.emitError(
      makeError("SDK_PROTOCOL_ERROR", `${type} event did not match the active operation`, {
        sessionId: this.sessionId,
        operationId,
      }),
      { source: "sdk", eventReceivedAt: meta.eventReceivedAt }
    );
    return null;
  }

  private updateUsage(totalTokens: unknown): void {
    if (!isValidSessionUsageTotalTokens(totalTokens)) return;
    if (this.usage.totalTokens === undefined || totalTokens >= this.usage.totalTokens) {
      this.usage.totalTokens = totalTokens;
    }
  }

  private matchesActiveOperation(operationId: string): boolean {
    return this.activeTurn?.turnId === operationId;
  }

  private markOperationRequestSettled(turn: ActiveTurn): void {
    const pending = this.pendingOperation;
    if (!pending || pending.turn.turnId !== turn.turnId) return;
    pending.requestSettled = true;
    this.maybeSettleOperation(pending);
  }

  private failOperationFromRequest(turn: ActiveTurn, error: PedelecError): void {
    const pending = this.pendingOperation;
    if (!pending || pending.turn.turnId !== turn.turnId) return;

    // A semantic terminal may have arrived before the bridge response. Keep the
    // operation reserved until that response boundary is observed, but never let
    // a delayed request failure overwrite its matching terminal result.
    if (pending.completed) {
      pending.requestSettled = true;
      this.maybeSettleOperation(pending);
      return;
    }

    this.setStatus(
      turn.kind === "prepare" || isAdmissionRejection(error) ? pending.priorStatus : "error",
      { source: "sdk" },
    );
    this.rejectOperation(turn, error);
  }

  private completeOperation(
    turn: ActiveTurn,
    success: boolean,
    error?: PedelecError,
  ): void {
    const pending = this.pendingOperation;
    if (!pending || pending.turn.turnId !== turn.turnId) {
      if (this.activeTurn?.turnId === turn.turnId && turn.external) this.finishActiveTurn(turn);
      this.settleStop(turn.turnId, { success, error });
      return;
    }
    pending.completed = { success, error };
    this.maybeSettleOperation(pending);
  }

  private maybeSettleOperation(pending: PendingOperation): void {
    if (!pending.requestSettled || !pending.completed) return;
    const turn = pending.turn;
    this.pendingOperation = null;
    this.finishActiveTurn(turn);
    // Settled only now, so a resolved `stop()` means `sendText()` is free again.
    this.settleStop(turn.turnId, pending.completed);
    if (pending.completed.success) pending.resolve();
    else pending.reject(pending.completed.error ?? makeError("SESSION_ERROR", "session operation failed"));
  }

  private rejectOperation(turn: ActiveTurn, error: PedelecError): void {
    const pending = this.pendingOperation;
    this.settleStop(turn.turnId, { success: false, error });
    if (pending && pending.turn.turnId === turn.turnId) {
      this.pendingOperation = null;
      this.finishActiveTurn(turn);
      pending.reject(error);
      return;
    }
    this.finishActiveTurn(turn);
  }

  private queueSnapshotTool(snapshot: SessionSnapshot, turn: ActiveTurn): void {
    const request = snapshot.pendingToolRequest;
    if (!request || request.operationId !== turn.turnId) return;
    if (this.handledToolRequestIds.has(request.requestId)) return;
    this.recoveredToolCalls.set(request.requestId, {
      type: "tool_call",
      channelId: "",
      sessionId: this.sessionId,
      seq: snapshot.latestSeq,
      operationId: request.operationId,
      toolRequestId: request.requestId,
      tool: request.toolName,
      args: request.args,
    });
    void this.drainRecoveredToolCalls();
  }

  private reconcileRecoveredToolCalls(snapshot: SessionSnapshot): void {
    const active = snapshot.activeOperation;
    const pending = active && snapshot.pendingToolRequest?.operationId === active.operationId
      ? snapshot.pendingToolRequest
      : undefined;
    this.authoritativePendingToolRequest = pending
      ? { operationId: pending.operationId, requestId: pending.requestId }
      : null;

    for (const [requestId, event] of this.recoveredToolCalls) {
      if (
        !active ||
        !pending ||
        event.operationId !== active.operationId ||
        event.toolRequestId !== pending.requestId
      ) {
        this.recoveredToolCalls.delete(requestId);
      }
    }
  }

  private isAuthoritativeToolRequestCurrent(
    event: Extract<SessionEvent, { type: "tool_call" }>,
  ): boolean {
    const pending = this.authoritativePendingToolRequest;
    if (pending === undefined) return true;
    if (pending === null) return false;
    return (
      pending.operationId === event.operationId &&
      pending.requestId === event.toolRequestId
    );
  }

  private hasToolHandler(toolName: string): boolean {
    return this.namedToolHandlers.has(toolName) ||
      this.inlineToolHandlers.has(toolName) ||
      this.genericToolHandler !== null;
  }

  private async drainRecoveredToolCalls(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) return;
    for (const [requestId, event] of Array.from(this.recoveredToolCalls.entries())) {
      if (event.operationId !== turn.turnId || !this.hasToolHandler(event.tool)) continue;
      this.recoveredToolCalls.delete(requestId);
      this.setStatus("waiting_tool_result", { source: "core" });
      await this.handleToolCallOnce(event, { source: "core", eventReceivedAt: Date.now() }, turn);
    }
  }

  private finishActiveTurn(turn: ActiveTurn | null = this.activeTurn): void {
    if (!turn || !this.activeTurn) return;
    if (this.activeTurn.turnId === turn.turnId) {
      this.activeTurn = null;
    }
  }

  private createBaseContext(meta: EventDispatchMeta, turn: ActiveTurn | null = this.activeTurn): PedelecEventContext {
    return {
      sessionId: this.sessionId,
      provider: this.provider,
      ...(this.effortLevel ? { effortLevel: this.effortLevel } : {}),
      sessionCreatedAt: this.sessionCreatedAt,
      ...(meta.eventReceivedAt === undefined ? {} : { eventReceivedAt: meta.eventReceivedAt }),
      eventEmittedAt: Date.now(),
      ...(turn ? { turnId: turn.turnId, turnStartedAt: turn.turnStartedAt, turnKind: turn.kind } : {}),
      source: meta.source,
    };
  }

  private createChatContext(meta: EventDispatchMeta, turn: ActiveTurn): ChatEventContext {
    return {
      ...this.createBaseContext(meta, turn),
      type: "chat_message",
      turnId: turn.turnId,
      turnStartedAt: turn.turnStartedAt,
      eventReceivedAt: meta.eventReceivedAt ?? Date.now(),
      source: "core",
    };
  }

  private createChatDeltaContext(meta: EventDispatchMeta, turn: ActiveTurn): ChatDeltaEventContext {
    return {
      ...this.createBaseContext(meta, turn),
      type: "chat_delta",
      turnId: turn.turnId,
      turnStartedAt: turn.turnStartedAt,
      eventReceivedAt: meta.eventReceivedAt ?? Date.now(),
      source: "core",
    };
  }

  private createProviderArtifactContext(meta: EventDispatchMeta, turn: ActiveTurn): ProviderArtifactEventContext {
    return {
      ...this.createBaseContext(meta, turn),
      type: "provider_artifact",
      turnId: turn.turnId,
      turnStartedAt: turn.turnStartedAt,
      turnKind: "user",
      eventReceivedAt: meta.eventReceivedAt ?? Date.now(),
      source: "core",
    };
  }

  private createToolCallContext(
    event: Extract<SessionEvent, { type: "tool_call" }>,
    meta: EventDispatchMeta,
    turn: ActiveTurn
  ): ToolCallContext {
    return {
      ...this.createBaseContext(meta, turn),
      type: "tool_call",
      toolRequestId: event.toolRequestId,
      tool: event.tool,
      turnId: turn.turnId,
      turnStartedAt: turn.turnStartedAt,
      eventReceivedAt: meta.eventReceivedAt ?? Date.now(),
      source: "core",
    };
  }

  private createStatusContext(
    status: PedelecSessionStatus,
    previousStatus: PedelecSessionStatus,
    meta: EventDispatchMeta
  ): StatusEventContext {
    return {
      ...this.createBaseContext(meta),
      type: meta.source === "core" ? "status_changed" : "sdk_status_changed",
      status,
      previousStatus,
    };
  }

  private createErrorContext(meta: EventDispatchMeta): ErrorEventContext {
    return {
      ...this.createBaseContext(meta),
      type: meta.source === "core" ? "error" : "sdk_error",
    };
  }

  private createEndedContext(meta: EventDispatchMeta): EndedEventContext {
    return {
      ...this.createBaseContext(meta),
      type: meta.source === "core" ? "ended" : "sdk_ended",
    };
  }
}

function isSessionEvent(message: PortMessage): message is SessionEvent {
  return (
    message.type === "chat_delta" ||
    message.type === "chat_message" ||
    message.type === "provider_artifact" ||
    message.type === "status_changed" ||
    message.type === "tool_call" ||
    message.type === "operation_completed" ||
    message.type === "usage_updated" ||
    message.type === "error" ||
    message.type === "ended"
  );
}

function isProviderCode(value: unknown): value is ProviderCode {
  return value === "codex" || value === "antigravity" || value === "opencode" ||
    value === "cursor" || value === "claude" || value === "ollama";
}

function isEffortLevel(value: unknown): value is EffortLevel {
  return value === "default" || value === "low" || value === "high";
}

function isEffort(value: unknown): value is Effort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeProviderArtifact(value: unknown): ProviderArtifact {
  if (!isPlainObject(value)) {
    throw makeError("SDK_PROTOCOL_ERROR", "provider_artifact event had an invalid artifact object");
  }

  const { id, provider, path, name, mimeType, sizeBytes, kind, source } = value;
  const optionalIdIsValid = (key: "providerArtifactId" | "toolCallId") =>
    !(key in value) || (typeof value[key] === "string" && value[key].trim().length > 0);
  const validName = typeof name === "string" && name.trim().length > 0 &&
    !name.includes("/") && !name.includes("\\") && name !== "." && name !== "..";
  // Core persists a collision-safe basename (`<artifact-id>-<name>`). Logical `name`
  // and public `path` are validated independently.
  const validPath = isValidAssetPath(path);
  const validSize = typeof sizeBytes === "number" && Number.isFinite(sizeBytes) &&
    Number.isInteger(sizeBytes) && sizeBytes >= 0;
  const validKind = kind === "image" || kind === "audio" || kind === "video" || kind === "file";
  const validSource = source === "image_generation" || source === "tool_result" || source === "provider_artifact";

  if (typeof id !== "string" || id.trim().length === 0 || !isProviderCode(provider) || !validPath ||
      !validName || typeof mimeType !== "string" || mimeType.trim().length === 0 || !validSize ||
      !validKind || !validSource || !optionalIdIsValid("providerArtifactId") || !optionalIdIsValid("toolCallId")) {
    throw makeError("SDK_PROTOCOL_ERROR", "provider_artifact event had an invalid artifact payload");
  }

  return {
    id,
    provider,
    path,
    name,
    mimeType,
    sizeBytes,
    kind,
    source,
    ...(value.providerArtifactId === undefined ? {} : { providerArtifactId: value.providerArtifactId as string }),
    ...(value.toolCallId === undefined ? {} : { toolCallId: value.toolCallId as string }),
  };
}

function normalizePedelecSettings(value: unknown): PedelecSettings {
  if (!isPlainObject(value) || (value.defaultProvider !== null && !isProviderCode(value.defaultProvider))) {
    throw makeError("SDK_PROTOCOL_ERROR", "get_settings response had invalid shape");
  }
  return { defaultProvider: value.defaultProvider };
}

type WorkspaceCapability = {
  workspaceId: string;
  path: string | null;
};

function normalizeWorkspaceCapability(value: unknown, context: string): WorkspaceCapability {
  if (!isPlainObject(value) || typeof value.workspaceId !== "string" || value.workspaceId.trim().length === 0 ||
      (value.path !== null && (typeof value.path !== "string" || value.path.length === 0))) {
    throw makeError("SDK_PROTOCOL_ERROR", `${context} response had an invalid Workspace shape`);
  }
  return {
    workspaceId: value.workspaceId,
    path: value.path as string | null,
  };
}

function normalizeOpenWorkspaceResponse(value: unknown): WorkspaceCapability | null {
  if (value === null) return null;
  if (!isPlainObject(value) || !("workspace" in value)) {
    throw makeError("SDK_PROTOCOL_ERROR", "open_workspace response had an invalid shape");
  }
  if (value.workspace === null) return null;
  return normalizeWorkspaceCapability(value.workspace, "open_workspace");
}

function normalizeCreateSessionResponse(value: unknown): {
  sessionId: string;
  workspace: WorkspaceCapability;
  explicitModelConfigApplied?: boolean;
} {
  if (!isPlainObject(value) || typeof value.sessionId !== "string" || value.sessionId.trim().length === 0 ||
      !("workspace" in value)) {
    throw makeError("SDK_PROTOCOL_ERROR", "create_session response had an invalid shape");
  }
  if ("explicitModelConfigApplied" in value && typeof value.explicitModelConfigApplied !== "boolean") {
    throw makeError("SDK_PROTOCOL_ERROR", "create_session response had an invalid model configuration flag");
  }
  return {
    sessionId: value.sessionId,
    workspace: normalizeWorkspaceCapability(value.workspace, "create_session"),
    ...(typeof value.explicitModelConfigApplied === "boolean"
      ? { explicitModelConfigApplied: value.explicitModelConfigApplied }
      : {}),
  };
}

function normalizeResumeSessionResponse(value: unknown): {
  sessionId: string;
  workspace: WorkspaceCapability;
  autoEndOnDisconnect: boolean;
} {
  if (!isPlainObject(value) || typeof value.sessionId !== "string" || value.sessionId.trim().length === 0 ||
      typeof value.autoEndOnDisconnect !== "boolean" || !("workspace" in value)) {
    throw makeError("SDK_PROTOCOL_ERROR", "resume_session response had an invalid shape");
  }
  return {
    sessionId: value.sessionId,
    autoEndOnDisconnect: value.autoEndOnDisconnect,
    workspace: normalizeWorkspaceCapability(value.workspace, "resume_session"),
  };
}

function normalizeWorkspaceListResponse(value: unknown): string[] {
  const paths = Array.isArray(value) ? value : isPlainObject(value) ? value.paths : undefined;
  if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string")) {
    throw makeError("SDK_PROTOCOL_ERROR", "workspace list response had an invalid shape");
  }
  return paths as string[];
}

function normalizeWorkspaceDenoModulePrepareResponse(
  value: unknown,
  requestedNames: string[],
): string[] {
  if (!isPlainObject(value) || !Array.isArray(value.missingModuleNames)) {
    throw makeError("SDK_PROTOCOL_ERROR", "prepare_workspace_deno_modules response had an invalid shape");
  }
  const requested = new Set(requestedNames);
  const seen = new Set<string>();
  for (const name of value.missingModuleNames) {
    if (typeof name !== "string" || !requested.has(name) || seen.has(name)) {
      throw makeError("SDK_PROTOCOL_ERROR", "prepare_workspace_deno_modules response had unknown or duplicate modules");
    }
    seen.add(name);
  }
  return value.missingModuleNames;
}

function normalizeWorkspaceRunResponse(value: unknown, runtimeFullAccess: boolean): WorkspaceRunResult {
  if (!isPlainObject(value) || !Number.isInteger(value.exitCode) || typeof value.stdout !== "string" ||
      typeof value.stderr !== "string" || typeof value.stdoutTruncated !== "boolean" ||
      typeof value.stderrTruncated !== "boolean") {
    throw makeError("SDK_PROTOCOL_ERROR", "workspace_run response had an invalid shape");
  }
  if ((runtimeFullAccess && value.runtimeFullAccessApplied !== true) ||
      (!runtimeFullAccess && value.runtimeFullAccessApplied === true) ||
      (value.runtimeFullAccessApplied !== undefined && typeof value.runtimeFullAccessApplied !== "boolean")) {
    throw makeError("SDK_PROTOCOL_ERROR", "The connected Pedelec Extension/Desktop did not confirm the requested Runtime mode");
  }
  return {
    exitCode: value.exitCode as number,
    stdout: value.stdout,
    stderr: value.stderr,
    stdoutTruncated: value.stdoutTruncated,
    stderrTruncated: value.stderrTruncated,
  };
}

type NormalizedProviderInfo = Omit<ProviderInfo, "isDefault"> & { isDefault?: boolean };

function normalizeProviderInfoList(value: unknown): NormalizedProviderInfo[] {
  if (!Array.isArray(value)) throw makeError("SDK_PROTOCOL_ERROR", "list_providers response was not an array");
  return value.map((item) => {
    if (!isPlainObject(item) || typeof item.name !== "string" || item.name.length === 0 ||
        !isProviderCode(item.code) || typeof item.available !== "boolean" ||
        (item.error !== null && typeof item.error !== "string") ||
        ("isDefault" in item && typeof item.isDefault !== "boolean")) {
      throw makeError("SDK_PROTOCOL_ERROR", "list_providers response had invalid provider data");
    }
    return {
      name: item.name,
      code: item.code,
      available: item.available,
      ...(typeof item.isDefault === "boolean" ? { isDefault: item.isDefault } : {}),
      error: item.error,
    };
  });
}

function hasProviderDefaultFlags(value: NormalizedProviderInfo[]): value is ProviderInfo[] {
  return value.every((provider) => typeof provider.isDefault === "boolean");
}

function makeError(code: string, message: string, details?: unknown): PedelecError {
  return details === undefined ? { code, message } : { code, message, details };
}

function createChannelId(): string {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `pedelec_${Date.now()}_${random}`;
}

function createTurn(kind: ActiveTurn["kind"] = "user"): ActiveTurn {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return {
    turnId: `turn_${Date.now()}_${random}`,
    turnStartedAt: Date.now(),
    kind,
  };
}

function isValidSessionUsageTotalTokens(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function coreStatusToSdkStatus(status: string): PedelecSessionStatus {
  if (status === "waitingToolResult") return "waiting_tool_result";
  if (status === "starting" || status === "stopping") return "running";
  if (status === "idle" || status === "running" || status === "ended" || status === "error") {
    return status;
  }
  return "error";
}

function parseSnapshotTime(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function getCurrentOrigin(pageWindow: Window | null): string | null {
  const origin = pageWindow?.location?.origin;
  return typeof origin === "string" && origin ? origin : null;
}

function isExtensionUnavailableError(error: PedelecError): boolean {
  return error.code === "EXTENSION_UNAVAILABLE" || error.code === "EXTENSION_DISCONNECTED";
}

function isStopSuccess(outcome: OperationOutcome): boolean {
  return outcome.success || outcome.error?.code === "TURN_INTERRUPTED";
}

function terminalStatus(
  operationKind: "user" | "prepare",
  success: boolean,
  error?: PedelecError,
): PedelecSessionStatus {
  return success || operationKind === "prepare" || error?.code === "TURN_INTERRUPTED" ? "idle" : "error";
}

/** `stop()` reports the SDK's session codes rather than Core's thread codes. */
function stopError(error: PedelecError): PedelecError {
  if (error.code === "THREAD_ENDED") return { ...error, code: "SESSION_ENDED" };
  if (error.code === "THREAD_BUSY") return { ...error, code: "SESSION_BUSY" };
  return error;
}

function isAdmissionRejection(error: PedelecError): boolean {
  return error.code === "THREAD_BUSY" ||
    error.code === "THREAD_ENDED" ||
    error.code === "THREAD_ACCESS_DENIED" ||
    error.code === "THREAD_NOT_FOUND" ||
    error.code === "INVALID_INPUT";
}

function isDeterministicResumeError(error: PedelecError): boolean {
  return error.code === "THREAD_BUSY" ||
    error.code === "THREAD_ENDED" ||
    error.code === "THREAD_ACCESS_DENIED" ||
    error.code === "THREAD_NOT_FOUND" ||
    error.code === "WORKSPACE_OPEN_FAILED" ||
    error.code === "PROVIDER_COMMAND_FAILED" ||
    error.code === "DENO_MODULE_SETUP_INCOMPLETE" ||
    error.code === "DENO_MODULE_SETUP_FAILED" ||
    error.code === "DENO_MODULE_MATERIALIZATION_FAILED" ||
    error.code === "DENO_IMPORT_MAP_INVALID" ||
    error.code === "INVALID_INPUT";
}

function normalizeError(err: unknown, fallbackCode: string, fallbackMessage: string): PedelecError {
  if (!err) return makeError(fallbackCode, fallbackMessage);
  if (typeof err === "string") return makeError(fallbackCode, err);
  if (err instanceof Error) return makeError(fallbackCode, err.message || fallbackMessage);

  const value = err as Partial<PedelecError>;
  if (typeof value.code === "string" && typeof value.message === "string") {
    return {
      code: value.code,
      message: value.message,
      details: value.details,
    };
  }

  return makeError(fallbackCode, fallbackMessage, err);
}
