import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PEDELEC_EXTENSION_ID } from "./extension-id";
import {
  Pedelec,
  defineDenoModule,
  defineRuntimeModule,
  defineTool,
  type PedelecAvailability,
  type ToolCallContext,
} from "./index";
import { SDK_VERSION } from "./version.generated";

class MockDocument {
  visibilityState: DocumentVisibilityState = "visible";
  hidden = false;
  focused = true;
  listeners: Record<string, Array<() => void>> = {};

  hasFocus(): boolean {
    return this.focused;
  }

  addEventListener(type: string, listener: () => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners[type] ?? []) listener();
  }
}

class MockWindow {
  location = { origin: "https://app.example.test" };
  port = new MockRuntimePort();
  queuedPorts: MockRuntimePort[] = [];
  queuedConnectErrors: unknown[] = [];
  connectCalls: Array<{ extensionId: string; connectInfo: { name: string } }> = [];
  listeners: Record<string, Array<() => void>> = {};
  document = new MockDocument();

  postMessage(_message: any, _targetOrigin: string): void {
    throw new Error("window.postMessage should not be used by the SDK transport");
  }

  addEventListener(type: string, listener: () => void): void {
    if (type === "message") {
      throw new Error("window.addEventListener should not be used by the SDK transport");
    }
    (this.listeners[type] ??= []).push(listener);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners[type] ?? []) listener();
  }

  emitFromExtension(message: any): void {
    this.port.emit(message);
  }

  emitFromOtherSource(_message: any): void {
    // External runtime messaging does not expose arbitrary page message sources.
  }

  lastSent(): any {
    return this.port.sent.at(-1);
  }

  queuePort(port: MockRuntimePort): void {
    this.queuedPorts.push(port);
  }

  queueConnectFailure(error: unknown): void {
    this.queuedConnectErrors.push(error);
  }
}

function requestMessages(port: MockRuntimePort): any[] {
  return port.sent.filter((message) => message?.type !== "page_activity" && message?.type !== "sdk_hello");
}

function sdkHelloMessage() {
  return { type: "sdk_hello", sdkVersion: SDK_VERSION, runtimeFullAccess: false };
}

function setPageHidden(pageWindow: MockWindow): void {
  pageWindow.document.hidden = true;
  pageWindow.document.visibilityState = "hidden";
  pageWindow.document.focused = false;
  pageWindow.document.dispatch("visibilitychange");
}

function setPageVisible(pageWindow: MockWindow, focused = true): void {
  pageWindow.document.hidden = false;
  pageWindow.document.visibilityState = "visible";
  pageWindow.document.focused = focused;
  pageWindow.document.dispatch("visibilitychange");
}

function focusPage(pageWindow: MockWindow): void {
  pageWindow.document.hidden = false;
  pageWindow.document.visibilityState = "visible";
  pageWindow.document.focused = true;
  pageWindow.dispatch("focus");
}

function blurPage(pageWindow: MockWindow): void {
  pageWindow.document.focused = false;
  pageWindow.dispatch("blur");
}

class MockRuntimePort {
  sent: any[] = [];
  messageListeners: Array<(message: any) => void> = [];
  disconnectListeners: Array<() => void> = [];
  onMessage = {
    addListener: (listener: (message: any) => void) => this.messageListeners.push(listener),
  };
  onDisconnect = {
    addListener: (listener: () => void) => this.disconnectListeners.push(listener),
  };

  postMessage(message: any): void {
    this.sent.push(message);
  }

  emit(message: any): void {
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }

  disconnect(): void {
    for (const listener of this.disconnectListeners) {
      listener();
    }
  }
}

function installWindowMock() {
  const pageWindow = new MockWindow();
  (globalThis as any).window = pageWindow;
  (globalThis as any).chrome = {
    runtime: {
      lastError: null,
      connect: (extensionId: string, connectInfo: { name: string }) => {
        pageWindow.connectCalls.push({ extensionId, connectInfo });
        const connectError = pageWindow.queuedConnectErrors.shift();
        if (connectError) throw connectError;
        pageWindow.port = pageWindow.queuedPorts.shift() ?? pageWindow.port;
        return pageWindow.port;
      },
    },
  };
  return pageWindow;
}

function respondOk(pageWindow: MockWindow, request: any, result: unknown = {}): void {
  const normalizedResult = result && typeof result === "object" && !Array.isArray(result) &&
      typeof (result as any).sessionId === "string"
    ? {
        ...(result as any),
        ...(request.type === "resume_session" && !("autoEndOnDisconnect" in (result as any))
          ? { autoEndOnDisconnect: true }
          : {}),
        ...(!( "workspace" in (result as any))
          ? {
              workspace: {
                workspaceId: (result as any).workspaceId ?? `workspace-${(result as any).sessionId}`,
                path: (result as any).workspacePath ?? null,
              },
            }
          : {}),
      }
    : result;
  pageWindow.emitFromExtension({
    source: "pedelec-sdk-extension",
    channelId: request.channelId,
    type: "response",
    requestId: request.requestId,
    ok: true,
    result: normalizedResult,
  });
}

function respondError(pageWindow: MockWindow, request: any, code = "TEST_ERROR"): void {
  pageWindow.emitFromExtension({
    source: "pedelec-sdk-extension",
    channelId: request.channelId,
    type: "response",
    requestId: request.requestId,
    ok: false,
    error: { code, message: code },
  });
}

function respondSettings(
  pageWindow: MockWindow,
  request: any,
  settings = { defaultProvider: null }
): void {
  respondOk(pageWindow, request, settings);
}

function emitEvent(pageWindow: MockWindow, request: any, event: any): void {
  const normalizedEvent = event.type === "operation_completed"
    ? {
        ...event,
        operationId: event.operationId ?? request.operationId,
        operationKind: request.type === "prepare_session" ? "prepare" : "user",
        success: event.success ?? true,
      }
    : (event.operationId === undefined && request.operationId
      ? { ...event, operationId: request.operationId }
      : event);
  pageWindow.emitFromExtension({
    source: "pedelec-sdk-extension",
    channelId: request.channelId,
    ...normalizedEvent,
  });
}

function emitSnapshot(pageWindow: MockWindow, request: any, snapshot: any): void {
  pageWindow.emitFromExtension({
    source: "pedelec-sdk-extension",
    channelId: request.channelId,
    type: "session_snapshot",
    sessionId: snapshot.threadId,
    seq: snapshot.latestSeq,
    snapshot,
  });
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function createProviderSession(
  pedelec: Pedelec,
  pageWindow: MockWindow,
  provider = "codex",
  sessionId = "thread_1"
) {
  const create = pedelec.createSession({ provider: provider as any });
  const createRequest = pageWindow.lastSent();
  expect(createRequest).toMatchObject({
    type: "create_session",
    input: { provider, effortLevel: "default", skills: undefined },
  });
  respondOk(pageWindow, createRequest, { sessionId });
  return { session: await create, createRequest };
}

function preparedDenoModule(name = "sprite-tools", preferStdinExecution?: boolean): any {
  const module = defineDenoModule({
    name,
    description: "Sprite authoring utilities.",
    entry: "./agent/sprite-tools.ts",
    usage: `import { preview } from "${name}";`,
    ...(preferStdinExecution === undefined ? {} : { preferStdinExecution }),
  }) as any;
  Object.defineProperty(module, "__pedelecArtifact", {
    value: Object.freeze({
      format: "esm",
      runtimeSource: "export const preview = () => 'ok';",
      typesSource: "export declare const preview: () => string;",
      contentHash: "ignored-by-session-transport",
    }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  // This is the shape emitted by pedelecVitePlugin() in the browser bundle.
  module.entry = undefined;
  return module;
}

function preparedWorkspaceDenoModule(name = "scene-tools"): any {
  const module = defineDenoModule({
    name,
    entry: "./deno/scene-tools.ts",
  }) as any;
  Object.defineProperty(module, "__pedelecArtifact", {
    value: Object.freeze({
      format: "esm",
      runtimeSource: "export const buildScene = async () => 'ok';",
      typesSource: "export declare const buildScene: () => Promise<string>;",
      contentHash: "ignored-by-workspace-transport",
    }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  module.entry = undefined;
  return module;
}

type CapturedWebMcpTool = {
  name: string;
  description: string;
  inputSchema: unknown;
  execute: (input: unknown, options: { signal: AbortSignal }) => unknown | Promise<unknown>;
  timeoutMs?: unknown;
  handler?: unknown;
};

type CapturedWebMcpRegistration = {
  tool: CapturedWebMcpTool;
  options?: { signal?: AbortSignal };
};

function installWebMcp(
  pageWindow: MockWindow,
  registerTool?: (tool: CapturedWebMcpTool, options?: { signal?: AbortSignal }) => unknown,
) {
  const registrations: CapturedWebMcpRegistration[] = [];
  const modelContext = {
    async registerTool(tool: CapturedWebMcpTool, options?: { signal?: AbortSignal }) {
      registrations.push({ tool, options });
      if (registerTool) await registerTool(tool, options);
    },
  };
  (pageWindow.document as unknown as { modelContext: typeof modelContext }).modelContext = modelContext;
  return { registrations, modelContext };
}

function webMcpPageTool(name = "get_current_page", handler?: (args: any) => unknown) {
  return defineTool({
    name,
    description: `Read ${name}.`,
    argsSchema: {
      type: "object",
      properties: {},
      required: [],
    },
    ...(handler ? { handler } : {}),
  });
}

async function startTurn(session: { sendText: (text: string) => Promise<void> }, pageWindow: MockWindow) {
  const send = session.sendText("hello");
  const request = pageWindow.lastSent();
  expect(request).toMatchObject({ type: "send_text" });
  respondOk(pageWindow, request);
  await nextTick();
  return { send, request };
}

describe("Pedelec SDK", () => {
  let pageWindow: MockWindow;

  beforeEach(() => {
    pageWindow = installWindowMock();
  });

  afterEach(() => {
    delete (globalThis as any).window;
    delete (globalThis as any).chrome;
  });

  it("uses the production extension id by default", () => {
    expect(PEDELEC_EXTENSION_ID).toBe("ogccgaminlphbkeghldidiiimajfdpag");
  });

  it("reports the SDK version on connection before page activity", () => {
    new Pedelec();
    expect(pageWindow.port.sent).toEqual([
      sdkHelloMessage(),
      { type: "page_activity", active: true },
    ]);
  });

  it("reports the initial page activity state on connection", () => {
    new Pedelec();
    expect(pageWindow.port.sent).toEqual([
      sdkHelloMessage(),
      { type: "page_activity", active: true },
    ]);
  });

  it("reports inactivity for an initial hidden page", () => {
    pageWindow.document.hidden = true;
    pageWindow.document.visibilityState = "hidden";
    pageWindow.document.focused = false;
    new Pedelec();
    expect(pageWindow.port.sent).toEqual([
      sdkHelloMessage(),
      { type: "page_activity", active: false },
    ]);
  });

  it("reports inactivity when the page becomes hidden", () => {
    new Pedelec();
    setPageHidden(pageWindow);
    expect(pageWindow.port.sent.at(-1)).toEqual({ type: "page_activity", active: false });
  });

  it("reports activity when the page returns to the visible foreground", () => {
    new Pedelec();
    setPageHidden(pageWindow);
    setPageVisible(pageWindow, true);
    expect(pageWindow.port.sent.filter((message) => message.type === "page_activity").map((message) => message.active)).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("can reactivate the Pedelec tab context from window focus while visible", () => {
    new Pedelec();
    setPageHidden(pageWindow);
    setPageVisible(pageWindow, false);
    expect(pageWindow.port.sent.at(-1)).toEqual({ type: "page_activity", active: false });
    focusPage(pageWindow);
    expect(pageWindow.port.sent.at(-1)).toEqual({ type: "page_activity", active: true });
  });

  it("does not report inactivity from window.blur alone", () => {
    new Pedelec();
    const before = pageWindow.port.sent.slice();
    blurPage(pageWindow);
    expect(pageWindow.port.sent).toEqual(before);
    expect(pageWindow.port.sent.at(-1)).toEqual({ type: "page_activity", active: true });
  });

  it("re-asserts page activity on window.focus even if already reported active", () => {
    new Pedelec();
    expect(pageWindow.port.sent).toEqual([
      sdkHelloMessage(),
      { type: "page_activity", active: true },
    ]);
    blurPage(pageWindow);
    expect(pageWindow.port.sent.filter((message) => message.type === "page_activity").map((message) => message.active)).toEqual([
      true,
    ]);
    focusPage(pageWindow);
    expect(pageWindow.port.sent.filter((message) => message.type === "page_activity")).toEqual([
      { type: "page_activity", active: true },
      { type: "page_activity", active: true },
    ]);
  });

  it("does not create pending SDK requests or session events for activity messages", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    expect(createRequest.requestId).toMatch(/^sdk_\d+_1$/);
    expect(createRequest).toHaveProperty("channelId");

    const hello = pageWindow.port.sent.find((message) => message.type === "sdk_hello");
    expect(hello).toEqual(sdkHelloMessage());
    expect(hello).not.toHaveProperty("requestId");
    expect(hello).not.toHaveProperty("channelId");
    expect(hello).not.toHaveProperty("sessionId");

    const activity = pageWindow.port.sent.find((message) => message.type === "page_activity");
    expect(activity).toEqual({ type: "page_activity", active: true });
    expect(activity).not.toHaveProperty("requestId");
    expect(activity).not.toHaveProperty("channelId");
    expect(activity).not.toHaveProperty("sessionId");

    const errors: unknown[] = [];
    const chats: string[] = [];
    session.onError((error) => errors.push(error));
    session.onChat((text) => chats.push(text));
    setPageHidden(pageWindow);
    pageWindow.emitFromExtension({
      type: "page_activity",
      active: true,
      sessionId: session.sessionId,
      seq: 99,
      channelId: createRequest.channelId,
    });
    await nextTick();
    expect(errors).toEqual([]);
    expect(chats).toEqual([]);
  });

  it("does not report page activity outside a browser page", async () => {
    delete (globalThis as any).window;
    delete (globalThis as any).chrome;
    const pedelec = new Pedelec();
    await expect(pedelec.getApprovalStatus()).resolves.toEqual({
      installed: false,
      approved: false,
      origin: null,
      appConnected: false,
    });
  });

  it("posts runtime messages and creates a session", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({
      provider: "codex",
      effortLevel: "high",
      skills: {
        guidance: "Use get_app_state for app state.",
        tools: [
          defineTool({
            name: "get_app_state",
            description: "Get app state.",
            argsSchema: {
              type: "object",
              properties: {},
              required: [],
            },
            handler: () => ({ ok: true }),
          }),
        ],
      },
    });
    const request = pageWindow.lastSent();

    expect(request).toMatchObject({
      type: "create_session",
      input: {
        provider: "codex",
        effortLevel: "high",
        skills: {
          guidance: "Use get_app_state for app state.",
          tools: [
            {
              name: "get_app_state",
              description: "Get app state.",
              argsSchema: {
                type: "object",
                properties: {},
                required: [],
              },
            },
          ],
        },
        autoEndOnDisconnect: true,
      },
    });
    expect(JSON.stringify(request.input.skills)).not.toContain("handler");
    expect(request.channelId).toMatch(/^pedelec_/);
    expect(request.requestId).toMatch(/^sdk_/);
    expect(pageWindow.connectCalls).toEqual([
      {
        extensionId: "ogccgaminlphbkeghldidiiimajfdpag",
        connectInfo: { name: "pedelec-sdk-external" },
      },
    ]);

    respondOk(pageWindow, request, { sessionId: "thread_1" });
    const session = await promise;

    expect(session.sessionId).toBe("thread_1");
    expect(session.provider).toBe("codex");
    expect(session.effortLevel).toBe("high");
  });

  it("keeps the deprecated function as the same runtime implementation", () => {
    expect(defineDenoModule).toBe(defineRuntimeModule);
    const module = { name: "helpers", entry: "./helpers.ts" };
    expect(defineRuntimeModule(module)).toBe(module);
  });

  it.each([null, "true", 1, {}, []])("rejects non-boolean Full Access flags: %j", async (value) => {
    expect(() => new Pedelec({ runtimeFullAccess: value as any })).toThrow();
    const client = new Pedelec();
    await expect(client.createSession({ provider: "codex", runtimeFullAccess: value as any }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(requestMessages(pageWindow.port)).toEqual([]);
  });

  it("rejects Session Full Access before creating a Thread when the Instance did not opt in", async () => {
    const client = new Pedelec({ runtimeFullAccess: false });
    await expect(client.createSession({ provider: "codex", runtimeFullAccess: true }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(requestMessages(pageWindow.port)).toEqual([]);
  });

  it("retains the constructor requirement on reconnect even if the options object changes", async () => {
    const options = { runtimeFullAccess: true };
    const client = new Pedelec(options);
    options.runtimeFullAccess = false;
    expect(pageWindow.port.sent[0]).toMatchObject({ type: "sdk_hello", sdkVersion: SDK_VERSION, runtimeFullAccess: true });
    pageWindow.port.disconnect();
    const nextPort = new MockRuntimePort();
    pageWindow.queuePort(nextPort);
    const status = client.getApprovalStatus();
    expect(nextPort.sent[0]).toMatchObject({ type: "sdk_hello", sdkVersion: SDK_VERSION, runtimeFullAccess: true });
    respondOk(pageWindow, pageWindow.lastSent(), { installed: true, approved: true, runtimeFullAccessApproved: true, appConnected: true, origin: pageWindow.location.origin });
    await expect(status).resolves.toMatchObject({ approved: true });
  });

  it("lets Full Instances enter Extension approval without a status preflight", async () => {
    const client = new Pedelec({ runtimeFullAccess: true });
    const create = client.createSession({ provider: "codex", runtimeFullAccess: false });
    expect(pageWindow.lastSent()).toMatchObject({ type: "create_session" });
    const rejected = expect(create).rejects.toMatchObject({ code: "CREATE_SESSION_NOT_APPROVED" });
    respondError(pageWindow, pageWindow.lastSent(), "CREATE_SESSION_NOT_APPROVED");
    await rejected;
  });

  it.each([undefined, false, "true"])("keeps availability read-only and rejects incomplete grants: %j", async (grant) => {
    const client = new Pedelec({ runtimeFullAccess: true });
    const availability = client.checkAvailability();
    respondOk(pageWindow, pageWindow.lastSent(), { installed: true, approved: true,
      runtimeFullAccessApproved: grant, appConnected: true, origin: pageWindow.location.origin });
    await expect(availability).resolves.toMatchObject({ available: false, approval: { approved: false } });
    expect(requestMessages(pageWindow.port).some((request) => request.type === "create_session")).toBe(false);
  });

  it.each([
    { provider: "codex", runtimeFullAccess: false },
    { provider: "codex", runtimeFullAccess: true },
    { provider: "codex", model: "test-model", effort: "high", runtimeFullAccess: true },
    { runtimeFullAccess: true },
    { model: "test-model", runtimeFullAccess: true },
  ] as const)("preserves Full Access across model/profile/default-provider paths: %j", async (input) => {
    const client = new Pedelec({ runtimeFullAccess: true });
    const create = client.createSession(input);
    await nextTick();
    if (!("provider" in input)) {
      expect(pageWindow.lastSent().type).toBe("get_settings");
      respondOk(pageWindow, pageWindow.lastSent(), { defaultProvider: "codex" });
      await nextTick();
      expect(pageWindow.lastSent().type).toBe("list_providers");
      respondOk(pageWindow, pageWindow.lastSent(), [{ code: "codex", name: "Codex", available: true, isDefault: true, error: null }]);
      await nextTick();
    }
    const request = pageWindow.lastSent();
    expect(request).toMatchObject({ type: "create_session", input: { runtimeFullAccess: input.runtimeFullAccess } });
    respondOk(pageWindow, request, { sessionId: "full-access", runtimeFullAccessApplied: input.runtimeFullAccess, explicitModelConfigApplied: true });
    await expect(create).resolves.toMatchObject({ sessionId: "full-access" });
  });

  it.each([undefined, false, "true"])("aborts a Full Access Session without a true mode acknowledgment: %j", async (ack) => {
    const client = new Pedelec({ runtimeFullAccess: true });
    const create = client.createSession({ provider: "codex", runtimeFullAccess: true });
    const rejected = expect(create).rejects.toMatchObject({ code: "SDK_PROTOCOL_ERROR", details: { feature: "runtimeFullAccess" } });
    await nextTick();
    respondOk(pageWindow, pageWindow.lastSent(), { sessionId: "unconfirmed-full-access", runtimeFullAccessApplied: ack });
    await nextTick();
    expect(pageWindow.lastSent()).toMatchObject({ type: "abort_session_setup", sessionId: "unconfirmed-full-access" });
    respondError(pageWindow, pageWindow.lastSent(), "CLEANUP_FAILED");
    await rejected;
  });

  it("forwards Workspace Session mode and rejects ambiguous module options before transport", async () => {
    const client = new Pedelec({ runtimeFullAccess: true });
    const open = client.openWorkspace();
    respondOk(pageWindow, pageWindow.lastSent(), { workspace: { workspaceId: "workspace-full", path: null } });
    const workspace = await open;
    const create = workspace.createSession({ provider: "codex", runtimeFullAccess: true });
    await nextTick();
    expect(pageWindow.lastSent()).toMatchObject({ type: "create_session", input: { workspaceId: "workspace-full", runtimeFullAccess: true } });
    respondOk(pageWindow, pageWindow.lastSent(), { sessionId: "workspace-thread", workspace: { workspaceId: "workspace-full", path: null }, runtimeFullAccessApplied: true });
    await create;
    const count = requestMessages(pageWindow.port).length;
    await expect(workspace.run("", { runtimeModules: [], denoModules: [] })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(requestMessages(pageWindow.port)).toHaveLength(count);
    // Module authoring does not grant Full Access to workspace.run().
    const run = workspace.run("", { runtimeModules: [] });
    expect(pageWindow.lastSent().runtimeFullAccess).toBeUndefined();
    respondOk(pageWindow, pageWindow.lastSent(), { exitCode: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false });
    await run;
  });

  it.each([
    { runtimeModules: [], denoModules: [] },
    { runtimeModules: undefined, denoModules: [] },
    { runtimeModules: null },
  ])("rejects invalid or ambiguous Session module options: %j", async (modules) => {
    const client = new Pedelec();
    await expect(client.createSession({ provider: "codex", skills: { guidance: "", tools: [], ...modules } as any }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(requestMessages(pageWindow.port)).toEqual([]);
  });

  it.each(["runtimeModules", "denoModules"] as const)("uploads private Session artifacts via %s", async (moduleKey) => {
    const previousFetch = globalThis.fetch;
    const fetchCalls: Array<{ url: string; body: string; size: number }> = [];
    globalThis.fetch = async (input, init) => {
      const body = init?.body;
      if (!(body instanceof Blob)) throw new Error("module upload body was not a Blob");
      fetchCalls.push({
        url: String(input),
        body: await body.text(),
        size: body.size,
      });
      return new Response(JSON.stringify({ moduleName: "sprite-tools", ready: true }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    };

    try {
      const pedelec = new Pedelec();
      const module = preparedDenoModule("sprite-tools", false);
      const promise = pedelec.createSession({
        provider: "codex",
        skills: {
          guidance: "Use sprite-tools.",
          tools: [],
          [moduleKey]: [module],
        },
      });
      const createRequest = pageWindow.lastSent();
      expect(createRequest.input.skills).toEqual({
        guidance: "Use sprite-tools.",
        tools: [],
        denoModules: [{
          name: "sprite-tools",
          description: "Sprite authoring utilities.",
          usage: 'import { preview } from "sprite-tools";',
        }],
      });
      expect(JSON.stringify(createRequest.input.skills)).not.toContain("sprite-tools.ts");
      expect(JSON.stringify(createRequest.input.skills)).not.toContain("runtimeSource");
      expect(JSON.stringify(createRequest.input.skills)).not.toContain("typesSource");

      respondOk(pageWindow, createRequest, { sessionId: "thread_deno_sdk" });
      await nextTick();
      const uploadRequest = pageWindow.lastSent();
      expect(uploadRequest).toMatchObject({
        type: "create_deno_module_upload",
        sessionId: "thread_deno_sdk",
        moduleName: "sprite-tools",
      });
      respondOk(pageWindow, uploadRequest, {
        uploadId: "dmp_test",
        uploadUrl: "http://127.0.0.1:43123/deno-modules/dmp_test",
        token: "test-token",
        expiresAt: Date.now() + 60_000,
      });
      await nextTick();
      const completeRequest = pageWindow.lastSent();
      expect(completeRequest).toMatchObject({
        type: "complete_session_setup",
        sessionId: "thread_deno_sdk",
      });
      respondOk(pageWindow, completeRequest, {});

      const session = await promise;
      expect(session.sessionId).toBe("thread_deno_sdk");
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0].url).toBe("http://127.0.0.1:43123/deno-modules/dmp_test");
      expect(fetchCalls[0].size).toBe(new Blob([fetchCalls[0].body]).size);
      expect(JSON.parse(fetchCalls[0].body)).toEqual({
        version: 1,
        format: "esm",
        runtimeSource: "export const preview = () => 'ok';",
        typesSource: "export declare const preview: () => string;",
      });
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it("transports the opted-in Deno stdin preference without changing artifact upload", async () => {
    const previousFetch = globalThis.fetch;
    const uploadedBodies: string[] = [];
    globalThis.fetch = async (_input, init) => {
      if (!(init?.body instanceof Blob)) throw new Error("module upload body was not a Blob");
      uploadedBodies.push(await init.body.text());
      return new Response(JSON.stringify({ moduleName: "memory-manager", ready: true }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    };

    try {
      const pedelec = new Pedelec();
      const promise = pedelec.createSession({
        provider: "codex",
        skills: {
          guidance: "Use memory-manager.",
          tools: [],
          denoModules: [preparedDenoModule("memory-manager", true)],
        },
      });
      const createRequest = pageWindow.lastSent();
      expect(createRequest.input.skills.denoModules).toEqual([{
        name: "memory-manager",
        description: "Sprite authoring utilities.",
        usage: 'import { preview } from "memory-manager";',
        preferStdinExecution: true,
      }]);
      respondOk(pageWindow, createRequest, { sessionId: "thread_deno_stdin" });
      await nextTick();
      const uploadRequest = pageWindow.lastSent();
      respondOk(pageWindow, uploadRequest, {
        uploadId: "dmp_stdin",
        uploadUrl: "http://127.0.0.1:43123/deno-modules/dmp_stdin",
        token: "test-token",
        expiresAt: Date.now() + 60_000,
      });
      await nextTick();
      const completeRequest = pageWindow.lastSent();
      respondOk(pageWindow, completeRequest, {});
      await promise;

      expect(JSON.parse(uploadedBodies[0]!)).toEqual({
        version: 1,
        format: "esm",
        runtimeSource: "export const preview = () => 'ok';",
        typesSource: "export declare const preview: () => string;",
      });
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it("aborts setup on module upload failure without registering a session", async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: { code: "DENO_MODULE_ARTIFACT_INVALID", message: "bad artifact" },
    }), {
      status: 422,
      headers: { "Content-Type": "application/json" },
    });

    try {
      const pedelec = new Pedelec();
      const promise = pedelec.createSession({
        provider: "codex",
        skills: { guidance: "Use module.", tools: [], denoModules: [preparedDenoModule()] },
      });
      const createRequest = pageWindow.lastSent();
      respondOk(pageWindow, createRequest, { sessionId: "thread_deno_failed" });
      await nextTick();
      const uploadRequest = pageWindow.lastSent();
      respondOk(pageWindow, uploadRequest, {
        uploadId: "dmp_failed",
        uploadUrl: "http://127.0.0.1:43123/deno-modules/dmp_failed",
        token: "test-token",
        expiresAt: Date.now() + 60_000,
      });
      await nextTick();
      const abortRequest = pageWindow.lastSent();
      expect(abortRequest).toMatchObject({
        type: "abort_session_setup",
        sessionId: "thread_deno_failed",
      });
      respondOk(pageWindow, abortRequest, {});

      await expect(promise).rejects.toMatchObject({
        code: "DENO_MODULE_ARTIFACT_INVALID",
        message: "bad artifact",
      });
      expect((pedelec as any).sessions.size).toBe(0);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it("rejects an unprepared Deno Module locally before create_session", async () => {
    const pedelec = new Pedelec();
    const module = defineDenoModule({
      name: "unprepared-module",
      description: "Missing build artifact.",
      entry: "./agent/unprepared.ts",
      usage: 'import "unprepared-module";',
    });

    await expect(pedelec.createSession({
      provider: "codex",
      skills: { guidance: "Use module.", tools: [], denoModules: [module] },
    })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: 'Deno module "unprepared-module" was not prepared. Configure pedelecVitePlugin() in the Vite project.',
    });
    expect(requestMessages(pageWindow.port)).toEqual([]);
  });

  it("does not forward the removed createSession workspace path input", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({
      provider: "codex",
      effortLevel: "high",
    });
    const request = pageWindow.lastSent();

    expect(request).toMatchObject({
      type: "create_session",
      callerSdkVersion: SDK_VERSION,
      input: {
        provider: "codex",
        effortLevel: "high",
      },
    });
    respondOk(pageWindow, request, { sessionId: "thread_custom_explicit" });
    await promise;
  });

  it("does not invent workspace transport state during provider resolution", async () => {
    const pedelec = new Pedelec();
    const providerOnly = pedelec.createSession({
      provider: "codex",
    });
    const providerCreate = pageWindow.lastSent();
    expect(providerCreate.input.workspace).toBeUndefined();
    respondOk(pageWindow, providerCreate, { sessionId: "thread_custom_provider" });
    await providerOnly;

    const defaultProvider = pedelec.createSession({
    });
    const defaultSettings = pageWindow.lastSent();
    respondSettings(pageWindow, defaultSettings, {
      defaultProvider: "codex",
    });
    await nextTick();
    const providersRequest = pageWindow.lastSent();
    respondOk(pageWindow, providersRequest, [
      { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
    ]);
    await nextTick();
    const defaultCreate = pageWindow.lastSent();
    expect(defaultCreate.input.workspace).toBeUndefined();
    respondOk(pageWindow, defaultCreate, { sessionId: "thread_custom_default" });
    await defaultProvider;
  });

  it("rejects malformed openWorkspace paths before sending a request", async () => {
    const pedelec = new Pedelec();

    await expect(pedelec.openWorkspace(null as any)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "path must be a non-empty string when provided",
    });
    await expect(pedelec.openWorkspace({} as any)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "path must be a non-empty string when provided",
    });
    await expect(pedelec.openWorkspace("   ")).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "path must be a non-empty string when provided",
    });
    expect(requestMessages(pageWindow.port)).toHaveLength(0);
  });

  it("does not forward the removed sandbox input or expose its picker alias", async () => {
    const pedelec = new Pedelec();
    const create = pedelec.createSession({
      provider: "codex",
      sandbox: { path: "C:\\workspace\\legacy" },
    } as any);
    const request = pageWindow.lastSent();

    expect(request.input).not.toHaveProperty("sandbox");
    expect(request.input.workspace).toBeUndefined();
    expect((pedelec as any).sandboxFolderPicker).toBeUndefined();

    respondOk(pageWindow, request, { sessionId: "thread_default_workspace" });
    await create;
  });

  it("gets approval status from the extension without creating a session", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.getApprovalStatus();
    const request = pageWindow.lastSent();

    expect(request).toMatchObject({
      type: "get_approval_status",
    });

    respondOk(pageWindow, request, {
      installed: true,
      approved: true,
      origin: "https://app.example.test",
      appConnected: true,
    });
    await expect(promise).resolves.toEqual({
      installed: true,
      approved: true,
      origin: "https://app.example.test",
      appConnected: true,
    });
  });

  it("returns unavailable approval status when the extension cannot connect", async () => {
    delete (globalThis as any).chrome;
    const pedelec = new Pedelec();

    await expect(pedelec.getApprovalStatus()).resolves.toEqual({
      installed: false,
      approved: false,
      origin: "https://app.example.test",
      appConnected: false,
    });
  });

  it("reconnects the parent client after a real runtime Port disconnect", async () => {
    const pedelec = new Pedelec();
    const portA = pageWindow.port;
    const initial = pedelec.getSettings();
    respondSettings(pageWindow, pageWindow.lastSent());
    await initial;

    const portB = new MockRuntimePort();
    pageWindow.queuePort(portB);
    portA.disconnect();

    const recovered = pedelec.getSettings();
    expect(pageWindow.connectCalls).toHaveLength(2);
    expect(pageWindow.port).toBe(portB);
    expect(portB.sent[0]).toEqual(sdkHelloMessage());
    expect(portB.sent[1]).toEqual({ type: "page_activity", active: true });
    expect(portB.sent.at(-1)).toMatchObject({ type: "get_settings" });
    respondSettings(pageWindow, pageWindow.lastSent());
    await expect(recovered).resolves.toEqual({ defaultProvider: null });
  });

  it("rejects old-port requests without replaying them, then succeeds on a replacement Port", async () => {
    const pedelec = new Pedelec();
    const portA = pageWindow.port;
    const pendingOldRequest = pedelec.request("get_settings");
    const oldMessage = portA.sent.at(-1);

    const portB = new MockRuntimePort();
    pageWindow.queuePort(portB);
    portA.disconnect();

    await expect(pendingOldRequest).rejects.toMatchObject({ code: "EXTENSION_DISCONNECTED" });
    expect(portB.sent).toHaveLength(0);

    const newRequest = pedelec.request("get_settings");
    const newMessage = portB.sent.at(-1);
    expect(newMessage.requestId).not.toBe(oldMessage.requestId);
    respondSettings(pageWindow, newMessage);
    await expect(newRequest).resolves.toEqual({ defaultProvider: null });
  });

  it("keeps a failed reconnect retryable", async () => {
    const pedelec = new Pedelec();
    const portA = pageWindow.port;
    const portB = new MockRuntimePort();
    pageWindow.queueConnectFailure(new Error("extension unavailable"));
    portA.disconnect();

    await expect(pedelec.getSettings()).rejects.toMatchObject({ code: "EXTENSION_UNAVAILABLE" });

    pageWindow.queuePort(portB);
    const recovered = pedelec.getSettings();
    expect(pageWindow.connectCalls).toHaveLength(3);
    expect(pageWindow.port).toBe(portB);
    respondSettings(pageWindow, pageWindow.lastSent());
    await expect(recovered).resolves.toEqual({ defaultProvider: null });
  });

  it("shares one replacement Port across concurrent operations", async () => {
    const pedelec = new Pedelec();
    const portA = pageWindow.port;
    const portB = new MockRuntimePort();
    pageWindow.queuePort(portB);
    portA.disconnect();

    const settings = pedelec.getSettings();
    const approval = pedelec.getApprovalStatus();
    expect(pageWindow.connectCalls).toHaveLength(2);
    expect(requestMessages(portB).map((message) => message.type)).toEqual(["get_settings", "get_approval_status"]);

    const settingsRequest = requestMessages(portB)[0];
    const approvalRequest = requestMessages(portB)[1];
    respondSettings(pageWindow, settingsRequest);
    respondOk(pageWindow, approvalRequest, {
      installed: true,
      approved: false,
      origin: "https://app.example.test",
      appConnected: true,
    });
    await expect(settings).resolves.toEqual({ defaultProvider: null });
    await expect(approval).resolves.toMatchObject({ installed: true, appConnected: true });
  });

  it("ignores a stale Port A disconnect after Port B has pending requests", async () => {
    const pedelec = new Pedelec();
    const portA = pageWindow.port;
    const portB = new MockRuntimePort();
    pageWindow.queuePort(portB);
    portA.disconnect();

    const request = pedelec.getSettings();
    portA.disconnect();

    expect(pageWindow.port).toBe(portB);
    expect(requestMessages(portB)).toHaveLength(1);
    respondSettings(pageWindow, requestMessages(portB)[0]);
    await expect(request).resolves.toEqual({ defaultProvider: null });
  });

  it("recovers checkAvailability after a prior runtime Port disconnect", async () => {
    const pedelec = new Pedelec();
    const portA = pageWindow.port;
    const first = pedelec.checkAvailability();
    respondOk(pageWindow, pageWindow.lastSent(), {
      installed: true,
      approved: false,
      origin: "https://app.example.test",
      appConnected: true,
    });
    await first;

    const portB = new MockRuntimePort();
    pageWindow.queuePort(portB);
    portA.disconnect();

    const second = pedelec.checkAvailability();
    const approvalRequest = requestMessages(portB)[0];
    expect(approvalRequest).toMatchObject({ type: "get_approval_status" });
    respondOk(pageWindow, approvalRequest, {
      installed: true,
      approved: true,
      origin: "https://app.example.test",
      appConnected: true,
    });
    await nextTick();
    const settingsRequest = requestMessages(portB)[1];
    expect(settingsRequest).toMatchObject({ type: "get_settings" });
    respondSettings(pageWindow, settingsRequest);

    await expect(second).resolves.toMatchObject({
      available: true,
      extension: { available: true },
      approval: { approved: true },
      desktop: { available: true, launchAttempted: true },
    });
  });

  it("does not let an old session handle silently migrate after reconnect", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const portA = pageWindow.port;
    const portB = new MockRuntimePort();
    pageWindow.queuePort(portB);
    portA.disconnect();

    const parentRequest = pedelec.getSettings();
    respondSettings(pageWindow, requestMessages(portB)[0]);
    await parentRequest;

    await expect(session.sendText("must fail")).rejects.toMatchObject({ code: "SESSION_ENDED" });
    expect(requestMessages(portB).map((message) => message.type)).toEqual(["get_settings"]);
  });

  it("rejects same-handle resume after transport detachment", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const sentBeforeDisconnect = pageWindow.port.sent.length;
    pageWindow.port.disconnect();

    await expect(session.resume()).rejects.toMatchObject({ code: "SESSION_ENDED" });
    expect(pageWindow.port.sent.length).toBe(sentBeforeDisconnect);
  });

  it("requires explicit resume to bind a disconnected session to the replacement Port", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const portA = pageWindow.port;
    const portB = new MockRuntimePort();
    pageWindow.queuePort(portB);
    portA.disconnect();

    const resumedPromise = pedelec.resumeSession(session.sessionId);
    const resumeRequest = requestMessages(portB)[0];
    expect(resumeRequest).toMatchObject({ type: "resume_session", sessionId: session.sessionId });
    respondOk(pageWindow, resumeRequest, {
      sessionId: session.sessionId,
      workspace: {
        workspaceId: "workspace-thread_1",
        path: "C:\\workspace\\resumed-project",
      },
    });
    const resumed = await resumedPromise;
    expect(resumed).not.toBe(session);
    expect(resumed.workspace.path).toBe("C:\\workspace\\resumed-project");
    expect(session.workspace.path).toBeNull();

    const send = resumed.sendText("after resume");
    const sendRequest = requestMessages(portB)[1];
    respondOk(pageWindow, sendRequest);
    emitEvent(pageWindow, sendRequest, { type: "operation_completed", sessionId: session.sessionId, seq: 1 });
    await send;
  });

  it("creates an opencode session and lists providers", async () => {
    const pedelec = new Pedelec();
    const createPromise = pedelec.createSession({
      provider: "opencode",
      effortLevel: "high",
    });
    const createRequest = pageWindow.lastSent();

    expect(createRequest).toMatchObject({
      type: "create_session",
      input: {
        provider: "opencode",
        effortLevel: "high",
        skills: undefined,
      },
    });

    respondOk(pageWindow, createRequest, { sessionId: "thread_opencode" });
    const session = await createPromise;
    expect(session.provider).toBe("opencode");
    expect(session.effortLevel).toBe("high");

    const listPromise = pedelec.listProviders();
    const listRequest = pageWindow.lastSent();
    expect(listRequest).toMatchObject({
      type: "list_providers",
    });

    respondOk(pageWindow, listRequest, [
      { name: "OpenCode", code: "opencode", available: false, isDefault: false, error: "program was not found in PATH" },
    ]);
    await expect(listPromise).resolves.toEqual([
      { name: "OpenCode", code: "opencode", available: false, isDefault: false, error: "program was not found in PATH" },
    ]);
  });

  it("creates a cursor session and lists cursor provider", async () => {
    const pedelec = new Pedelec();
    const createPromise = pedelec.createSession({
      provider: "cursor",
      effortLevel: "high",
    });
    const createRequest = pageWindow.lastSent();

    expect(createRequest).toMatchObject({
      type: "create_session",
      input: {
        provider: "cursor",
        effortLevel: "high",
        skills: undefined,
      },
    });

    respondOk(pageWindow, createRequest, { sessionId: "thread_cursor" });
    const session = await createPromise;
    expect(session.provider).toBe("cursor");
    expect(session.effortLevel).toBe("high");

    const listPromise = pedelec.listProviders();
    const listRequest = pageWindow.lastSent();
    respondOk(pageWindow, listRequest, [
      { name: "Cursor", code: "cursor", available: false, isDefault: false, error: "program was not found in PATH" },
    ]);

    await expect(listPromise).resolves.toEqual([
      { name: "Cursor", code: "cursor", available: false, isDefault: false, error: "program was not found in PATH" },
    ]);
  });

  it("creates a claude session and lists claude provider", async () => {
    const pedelec = new Pedelec();
    const createPromise = pedelec.createSession({
      provider: "claude",
      effortLevel: "high",
    });
    const createRequest = pageWindow.lastSent();

    expect(createRequest).toMatchObject({
      type: "create_session",
      input: {
        provider: "claude",
        effortLevel: "high",
        skills: undefined,
      },
    });

    respondOk(pageWindow, createRequest, { sessionId: "thread_claude" });
    const session = await createPromise;
    expect(session.provider).toBe("claude");
    expect(session.effortLevel).toBe("high");

    const listPromise = pedelec.listProviders();
    const listRequest = pageWindow.lastSent();
    respondOk(pageWindow, listRequest, [
      { name: "Claude Code", code: "claude", available: false, isDefault: false, error: "program was not found in PATH" },
    ]);

    await expect(listPromise).resolves.toEqual([
      { name: "Claude Code", code: "claude", available: false, isDefault: false, error: "program was not found in PATH" },
    ]);
  });

  it("uses provider isDefault directly without requesting settings", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.listProviders();
    const request = pageWindow.lastSent();

    respondOk(pageWindow, request, [
      {
        name: "Codex",
        code: "codex",
        available: true,
        isDefault: true,
        error: null,
        futureField: "ignored",
      },
    ]);

    await expect(promise).resolves.toEqual([
      { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
    ]);
    expect(requestMessages(pageWindow.port).map((message) => message.type)).toEqual(["list_providers"]);
  });

  it("fills missing provider isDefault values from settings for an old extension", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.listProviders();
    const providersRequest = pageWindow.lastSent();

    respondOk(pageWindow, providersRequest, [
      { name: "Codex", code: "codex", available: true, error: null },
      { name: "Claude Code", code: "claude", available: true, error: null },
    ]);
    await nextTick();

    const settingsRequest = pageWindow.lastSent();
    expect(settingsRequest).toMatchObject({ type: "get_settings" });
    respondOk(pageWindow, settingsRequest, { defaultProvider: "claude" });

    await expect(promise).resolves.toEqual([
      { name: "Codex", code: "codex", available: true, isDefault: false, error: null },
      { name: "Claude Code", code: "claude", available: true, isDefault: true, error: null },
    ]);
  });

  it("recomputes all provider defaults for a mixed provider response", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.listProviders();
    const providersRequest = pageWindow.lastSent();

    respondOk(pageWindow, providersRequest, [
      { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
      { name: "Claude Code", code: "claude", available: true, error: null },
    ]);
    await nextTick();

    const settingsRequest = pageWindow.lastSent();
    expect(settingsRequest).toMatchObject({ type: "get_settings" });
    respondOk(pageWindow, settingsRequest, { defaultProvider: "claude" });

    await expect(promise).resolves.toEqual([
      { name: "Codex", code: "codex", available: true, isDefault: false, error: null },
      { name: "Claude Code", code: "claude", available: true, isDefault: true, error: null },
    ]);
  });

  it("rejects a provider isDefault field with the wrong type", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.listProviders();
    respondOk(pageWindow, pageWindow.lastSent(), [
      { name: "Codex", code: "codex", available: true, isDefault: "yes", error: null },
    ]);

    await expect(promise).rejects.toMatchObject({
      code: "SDK_PROTOCOL_ERROR",
      message: "list_providers response had invalid provider data",
    });
    expect(requestMessages(pageWindow.port).map((message) => message.type)).toEqual(["list_providers"]);
  });

  it("gets settings from the extension", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.getSettings();
    const request = pageWindow.lastSent();

    expect(request).toMatchObject({
      type: "get_settings",
    });

    respondOk(pageWindow, request, {
      defaultProvider: "codex",
      defaultModels: { codex: "future-model" },
      providerSettings: { codex: { effortsArgs: { default: ["-m", "future-model"] } } },
      futureField: true,
    });
    await expect(promise).resolves.toEqual({
      defaultProvider: "codex",
    });
  });

  it("rejects invalid settings shapes from the extension", async () => {
    const pedelec = new Pedelec();

    const ollamaSettings = pedelec.getSettings();
    respondOk(pageWindow, pageWindow.lastSent(), {
      defaultProvider: "ollama",
    });
    await expect(ollamaSettings).resolves.toEqual({
      defaultProvider: "ollama",
    });

    const emptyModels = pedelec.getSettings();
    respondOk(pageWindow, pageWindow.lastSent(), {
      defaultProvider: null,
    });
    await expect(emptyModels).resolves.toEqual({ defaultProvider: null });
  });

  it("creates a session from the default provider and effort level", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession();

    const settingsRequest = pageWindow.lastSent();
    expect(settingsRequest).toMatchObject({ type: "get_settings" });
    respondOk(pageWindow, settingsRequest, {
      defaultProvider: "codex",
    });
    await nextTick();

    const providersRequest = pageWindow.lastSent();
    expect(providersRequest).toMatchObject({ type: "list_providers" });
    respondOk(pageWindow, providersRequest, [
      { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
    ]);
    await nextTick();

    const createRequest = pageWindow.lastSent();
    expect(createRequest).toMatchObject({
      type: "create_session",
      input: { provider: "codex", effortLevel: "default", skills: undefined },
    });
    respondOk(pageWindow, createRequest, { sessionId: "thread_default" });

    const session = await promise;
    expect(session.provider).toBe("codex");
    expect(session.effortLevel).toBe("default");
  });

  it("creates an ollama session with explicit effort level", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({
      provider: "ollama",
      effortLevel: "high",
    });
    const request = pageWindow.lastSent();

    expect(request).toMatchObject({
      type: "create_session",
      input: {
        provider: "ollama",
        effortLevel: "high",
        skills: undefined,
      },
    });
    respondOk(pageWindow, request, { sessionId: "thread_ollama" });

    const session = await promise;
    expect(session.provider).toBe("ollama");
    expect(session.effortLevel).toBe("high");
  });

  it("uses ollama as default provider with the default effort level", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession();

    respondOk(pageWindow, pageWindow.lastSent(), {
      defaultProvider: "ollama",
    });
    await nextTick();
    respondOk(pageWindow, pageWindow.lastSent(), [
      { name: "Ollama", code: "ollama", available: true, isDefault: true, error: null },
    ]);
    await nextTick();

    const createRequest = pageWindow.lastSent();
    expect(createRequest).toMatchObject({
      type: "create_session",
      input: { provider: "ollama", effortLevel: "default", skills: undefined },
    });
    respondOk(pageWindow, createRequest, { sessionId: "thread_ollama_default" });

    const session = await promise;
    expect(session.provider).toBe("ollama");
    expect(session.effortLevel).toBe("default");
  });

  it("forwards the selected effort level without reading provider settings", async () => {
    const pedelec = new Pedelec();
    const codexPromise = pedelec.createSession({ provider: "codex" });
    const codexCreate = pageWindow.lastSent();
    expect(codexCreate).toMatchObject({
      type: "create_session",
      input: { provider: "codex", effortLevel: "default", skills: undefined },
    });
    respondOk(pageWindow, codexCreate, { sessionId: "thread_codex_default_model" });
    expect((await codexPromise).effortLevel).toBe("default");

    const antigravityPromise = pedelec.createSession({ provider: "antigravity", effortLevel: "low" });
    const antigravityCreate = pageWindow.lastSent();
    expect(antigravityCreate).toMatchObject({
      type: "create_session",
      input: { provider: "antigravity", effortLevel: "low", skills: undefined },
    });
    respondOk(pageWindow, antigravityCreate, { sessionId: "thread_antigravity_no_default_model" });
    expect((await antigravityPromise).effortLevel).toBe("low");

    const ollamaPromise = pedelec.createSession({ provider: "ollama", effortLevel: "high" });
    const ollamaCreate = pageWindow.lastSent();
    expect(ollamaCreate).toMatchObject({
      type: "create_session",
      input: { provider: "ollama", effortLevel: "high", skills: undefined },
    });
    respondOk(pageWindow, ollamaCreate, { sessionId: "thread_ollama_default_model" });
    expect((await ollamaPromise).effortLevel).toBe("high");
  });

  it("normalizes an omitted explicit-provider effort level to default", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({ provider: "antigravity" });
    const createRequest = pageWindow.lastSent();
    expect(createRequest).toMatchObject({
      type: "create_session",
      input: { provider: "antigravity", effortLevel: "default", skills: undefined },
    });
    respondOk(pageWindow, createRequest, { sessionId: "thread_antigravity_no_model" });
    expect((await promise).effortLevel).toBe("default");
  });

  it("forwards high effort for an explicit provider", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({ provider: "codex", effortLevel: "high" });
    const request = pageWindow.lastSent();

    expect(request).toMatchObject({
      type: "create_session",
      input: { provider: "codex", effortLevel: "high", skills: undefined },
    });
    respondOk(pageWindow, request, { sessionId: "thread_user_model" });

    expect((await promise).effortLevel).toBe("high");
  });

  it("sends explicit autoEndOnDisconnect lifecycle options", async () => {
    const pedelec = new Pedelec();
    const keepAlivePromise = pedelec.createSession({
      provider: "codex",
      effortLevel: "high",
      autoEndOnDisconnect: false,
    });
    const keepAliveRequest = pageWindow.lastSent();

    expect(keepAliveRequest).toMatchObject({
      type: "create_session",
      input: {
        provider: "codex",
        effortLevel: "high",
        skills: undefined,
        autoEndOnDisconnect: false,
      },
    });
    respondOk(pageWindow, keepAliveRequest, { sessionId: "thread_keep_alive" });
    await keepAlivePromise;

    const pageScopedPromise = pedelec.createSession({
      provider: "codex",
      effortLevel: "high",
      autoEndOnDisconnect: true,
    });
    const pageScopedRequest = pageWindow.lastSent();

    expect(pageScopedRequest).toMatchObject({
      type: "create_session",
      input: {
        provider: "codex",
        effortLevel: "high",
        skills: undefined,
        autoEndOnDisconnect: true,
      },
    });
    respondOk(pageWindow, pageScopedRequest, { sessionId: "thread_page_scoped" });
    await pageScopedPromise;
  });

  it("returns clear errors when default provider is missing or unavailable", async () => {
    const pedelec = new Pedelec();
    const missing = pedelec.createSession();
    respondOk(pageWindow, pageWindow.lastSent(), { defaultProvider: null });
    await expect(missing).rejects.toMatchObject({ code: "DEFAULT_PROVIDER_NOT_SET" });

    const unavailable = pedelec.createSession();
    respondOk(pageWindow, pageWindow.lastSent(), { defaultProvider: "codex" });
    await nextTick();
    respondOk(pageWindow, pageWindow.lastSent(), [
      { name: "Codex", code: "codex", available: false, isDefault: true, error: "missing" },
    ]);
    await expect(unavailable).rejects.toMatchObject({ code: "DEFAULT_PROVIDER_UNAVAILABLE" });
  });

  it("accepts an explicit model with the default provider", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({ model: "  gpt-5  " } as any);

    const settingsRequest = pageWindow.lastSent();
    expect(settingsRequest).toMatchObject({ type: "get_settings" });
    respondOk(pageWindow, settingsRequest, { defaultProvider: "codex" });
    await nextTick();

    const providersRequest = pageWindow.lastSent();
    respondOk(pageWindow, providersRequest, [
      { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
    ]);
    await nextTick();

    const createRequest = pageWindow.lastSent();
    expect(createRequest).toMatchObject({
      type: "create_session",
      input: { provider: "codex", effortLevel: undefined, effort: undefined, model: "gpt-5" },
    });
    respondOk(pageWindow, createRequest, {
      sessionId: "thread_model_default",
      explicitModelConfigApplied: true,
    });

    await expect(promise).resolves.toMatchObject({
      sessionId: "thread_model_default",
      provider: "codex",
      effortLevel: undefined,
    });
  });

  it("resolves the default provider for explicit model and effort", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({ model: "gpt-5", effort: "max" });
    respondOk(pageWindow, pageWindow.lastSent(), { defaultProvider: "codex" });
    await nextTick();
    respondOk(pageWindow, pageWindow.lastSent(), [
      { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
    ]);
    await nextTick();

    const createRequest = pageWindow.lastSent();
    expect(createRequest).toMatchObject({
      type: "create_session",
      input: { provider: "codex", model: "gpt-5", effort: "max", effortLevel: undefined },
    });
    respondOk(pageWindow, createRequest, {
      sessionId: "thread_model_effort_default",
      explicitModelConfigApplied: true,
    });
    await expect(promise).resolves.toMatchObject({
      sessionId: "thread_model_effort_default",
      effortLevel: undefined,
    });
  });

  it("forwards provider, explicit model, and native effort together", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({
      provider: "codex",
      effort: "max",
      model: "  gpt-5  ",
    });
    const request = pageWindow.lastSent();

    expect(request).toMatchObject({
      type: "create_session",
      input: { provider: "codex", effortLevel: undefined, effort: "max", model: "gpt-5" },
    });
    respondOk(pageWindow, request, { sessionId: "thread_model", explicitModelConfigApplied: true });
    await expect(promise).resolves.toMatchObject({
      sessionId: "thread_model",
      provider: "codex",
      effortLevel: undefined,
    });
  });

  it("rejects explicit effort without a model and model/profile combinations", async () => {
    const pedelec = new Pedelec();
    await expect(pedelec.createSession({ effort: "high" } as any)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(pedelec.createSession({ model: "gpt-5", effortLevel: "high" } as any)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(pedelec.createSession({ model: "gpt-5", effort: "max", effortLevel: "low" } as any)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(requestMessages(pageWindow.port)).toEqual([]);
  });

  it.each([
    ["", "empty"],
    ["   ", "whitespace-only"],
    [null, "null"],
    [42, "non-string"],
  ])("rejects %s model input (%s)", async (model) => {
    const pedelec = new Pedelec();

    await expect(pedelec.createSession({ model } as any)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(requestMessages(pageWindow.port)).toEqual([]);
  });

  it("rejects an invalid public effort value before thread creation", async () => {
    const pedelec = new Pedelec();
    await expect(pedelec.createSession({ model: "gpt-5", effort: "default" } as any)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(requestMessages(pageWindow.port)).toEqual([]);
  });

  it.each([
    [undefined, "missing acknowledgment"],
    [false, "false acknowledgment"],
  ])("rejects explicit model when the Core acknowledgment is %s", async (acknowledgment) => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({ provider: "codex", model: "gpt-5" });
    const createRequest = pageWindow.lastSent();
    respondOk(pageWindow, createRequest, {
      sessionId: "thread_model_compatibility",
      ...(acknowledgment === undefined ? {} : { explicitModelConfigApplied: acknowledgment }),
    });
    await nextTick();

    const abortRequest = pageWindow.lastSent();
    expect(abortRequest).toMatchObject({
      type: "abort_session_setup",
      sessionId: "thread_model_compatibility",
    });
    respondOk(pageWindow, abortRequest, {});

    await expect(promise).rejects.toMatchObject({
      code: "SDK_PROTOCOL_ERROR",
      details: { feature: "explicitModelConfig" },
    });
  });

  it("does not accept the legacy model acknowledgement for explicit configuration", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.createSession({ provider: "codex", model: "gpt-5" });
    const createRequest = pageWindow.lastSent();
    respondOk(pageWindow, createRequest, {
      sessionId: "thread_model_legacy_ack",
      legacyModelAcknowledgment: true,
    });
    await nextTick();

    const abortRequest = pageWindow.lastSent();
    expect(abortRequest).toMatchObject({
      type: "abort_session_setup",
      sessionId: "thread_model_legacy_ack",
    });
    respondOk(pageWindow, abortRequest, {});
    await expect(promise).rejects.toMatchObject({
      code: "SDK_PROTOCOL_ERROR",
      details: { feature: "explicitModelConfig" },
    });
  });

  it("resumes an existing session", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.resumeSession("thread_resume");
    const request = pageWindow.lastSent();

    expect(request).toMatchObject({
      type: "resume_session",
      sessionId: "thread_resume",
    });
    respondOk(pageWindow, request, { sessionId: "thread_resume" });

    expect((await promise).sessionId).toBe("thread_resume");
  });

  it("keeps resumeSession reattachment-only for an ended session", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId: createRequest.channelId,
      type: "ended",
      sessionId: session.sessionId,
      seq: 1,
    });

    const resume = pedelec.resumeSession(session.sessionId);
    const request = pageWindow.lastSent();
    expect(request.type).toBe("resume_session");
    emitSnapshot(pageWindow, request, {
      threadId: session.sessionId,
      status: "ended",
      latestSeq: 2,
    });
    respondOk(pageWindow, request, { sessionId: session.sessionId });

    await expect(resume).resolves.toBe(session);
    expect(session.getStatus()).toBe("ended");
    expect(requestMessages(pageWindow.port).some((message) => message.type === "reactivate_session")).toBe(false);
  });

  it("exposes monotonic session usage without invoking lifecycle callbacks", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    const statuses: string[] = [];
    const chats: string[] = [];
    const errors: unknown[] = [];
    session.onStatus((status) => statuses.push(status));
    session.onChat((text) => chats.push(text));
    session.onError((error) => errors.push(error));

    expect(session.usage.totalTokens).toBeUndefined();
    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId: createRequest.channelId,
      type: "usage_updated",
      sessionId: "thread_1",
      seq: 1,
      totalTokens: 12,
    });
    expect(session.usage.totalTokens).toBe(12);

    session.handleEvent({
      type: "usage_updated",
      channelId: createRequest.channelId,
      sessionId: "thread_1",
      totalTokens: 20,
    } as any);
    expect(session.usage.totalTokens).toBe(20);
    session.handleEvent({
      type: "usage_updated",
      channelId: createRequest.channelId,
      sessionId: "thread_1",
      totalTokens: 4,
    } as any);
    session.handleEvent({
      type: "usage_updated",
      channelId: createRequest.channelId,
      sessionId: "thread_1",
      totalTokens: -1,
    } as any);
    session.handleEvent({
      type: "usage_updated",
      channelId: createRequest.channelId,
      sessionId: "thread_1",
      totalTokens: Number.NaN,
    } as any);
    expect(session.usage.totalTokens).toBe(20);
    expect(statuses).toEqual([]);
    expect(chats).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("filters stale usage events by the session sequence cursor", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    const event = (seq: number, totalTokens: number) => pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId: createRequest.channelId,
      type: "usage_updated",
      sessionId: "thread_1",
      seq,
      totalTokens,
    });

    event(5, 50);
    event(4, 100);
    expect(session.usage.totalTokens).toBe(50);
    event(6, 60);
    expect(session.usage.totalTokens).toBe(60);
  });

  it("hydrates usage from a resume snapshot and preserves it when snapshots omit or lower it", async () => {
    const pedelec = new Pedelec();
    const resume = pedelec.resumeSession("thread_resume_usage");
    const request = pageWindow.lastSent();
    emitSnapshot(pageWindow, request, {
      threadId: "thread_resume_usage",
      status: "idle",
      latestSeq: 4,
      usage: { totalTokens: 42 },
    });
    respondOk(pageWindow, request, { sessionId: "thread_resume_usage" });
    const session = await resume;
    expect(session.usage.totalTokens).toBe(42);

    session.handleSnapshot({
      threadId: "thread_resume_usage",
      status: "idle",
      latestSeq: 5,
    } as any);
    expect(session.usage.totalTokens).toBe(42);
    session.handleSnapshot({
      threadId: "thread_resume_usage",
      status: "idle",
      latestSeq: 6,
      usage: { totalTokens: 7 },
    } as any);
    expect(session.usage.totalTokens).toBe(42);
  });

  it("resolves sendText only after operation_completed", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const statuses: string[] = [];
    session.onStatus((status) => statuses.push(status));

    let resolved = false;
    const send = session.sendText("hello").then(() => {
      resolved = true;
    });
    const request = pageWindow.lastSent();
    expect(request).toMatchObject({
      type: "send_text",
      sessionId: "thread_1",
      text: "hello",
    });

    respondOk(pageWindow, request);
    await nextTick();
    expect(resolved).toBe(false);

    emitEvent(pageWindow, request, { type: "operation_completed", sessionId: "thread_1", seq: 1 });
    await send;
    expect(resolved).toBe(true);
    expect(session.getStatus()).toBe("idle");
    expect(statuses).toEqual(["running", "idle"]);
  });

  it("dispatches materialized provider artifacts during the active user turn without completing it", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const received: Array<{ artifact: any; ctx: any }> = [];
    const statuses: string[] = [];
    session.onArtifact((artifact, ctx) => received.push({ artifact, ctx }));
    session.onStatus((status) => statuses.push(status));

    let resolved = false;
    const send = session.sendText("make an image").then(() => { resolved = true; });
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request);
    const artifact = {
      id: "art_abc123",
      provider: "codex",
      path: "/provider-artifacts/codex/thread_1/art_abc123-image-1.png",
      name: "image-1.png",
      mimeType: "image/png",
      sizeBytes: 42,
      kind: "image",
      source: "image_generation",
      providerArtifactId: "image-1",
    };
    expect(artifact.name).not.toBe(artifact.path.slice(artifact.path.lastIndexOf("/") + 1));

    emitEvent(pageWindow, request, {
      type: "provider_artifact",
      sessionId: "thread_1",
      seq: 1,
      artifact,
    });
    await nextTick();

    expect(received).toHaveLength(1);
    expect(received[0].artifact).toEqual(artifact);
    expect(received[0].artifact.name).toBe("image-1.png");
    expect(received[0].artifact.path).toBe("/provider-artifacts/codex/thread_1/art_abc123-image-1.png");
    expect(received[0].ctx).toMatchObject({
      type: "provider_artifact",
      source: "core",
      sessionId: "thread_1",
      provider: "codex",
      turnId: request.operationId,
      turnKind: "user",
    });
    expect(received[0].ctx.eventReceivedAt).toEqual(expect.any(Number));
    expect(received[0].ctx.eventEmittedAt).toEqual(expect.any(Number));
    expect(session.getStatus()).toBe("running");
    expect(resolved).toBe(false);

    // Core may repeat an event while recovering a subscription; seq dedupe keeps delivery once.
    emitEvent(pageWindow, request, {
      type: "provider_artifact",
      sessionId: "thread_1",
      seq: 1,
      artifact,
    });
    expect(received).toHaveLength(1);

    emitEvent(pageWindow, request, { type: "operation_completed", sessionId: "thread_1", seq: 2 });
    await send;
    expect(resolved).toBe(true);
    expect(statuses).toEqual(["running", "idle"]);
  });

  it("accepts Core collision-safe provider artifact paths whose basename differs from logical name", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const received: any[] = [];
    const errors: any[] = [];
    session.onArtifact((artifact) => received.push(artifact));
    session.onError((error) => errors.push(error));
    const artifact = {
      id: "art_abc123",
      provider: "codex",
      path: "/provider-artifacts/codex/thread_1/art_abc123-image.png",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 42,
      kind: "image",
      source: "image_generation",
    };
    expect(artifact.path.slice(artifact.path.lastIndexOf("/") + 1)).toBe("art_abc123-image.png");
    expect(artifact.name).toBe("image.png");

    const send = session.sendText("make an image");
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request);
    emitEvent(pageWindow, request, {
      type: "provider_artifact",
      sessionId: "thread_1",
      seq: 1,
      artifact,
    });

    expect(received).toEqual([artifact]);
    expect(errors).toEqual([]);
    expect(session.getStatus()).toBe("running");
    emitEvent(pageWindow, request, { type: "operation_completed", sessionId: "thread_1", seq: 2 });
    await send;
  });

  it("ignores stale operation artifacts and suppresses prepare-scoped artifacts", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const received: any[] = [];
    const errors: any[] = [];
    session.onArtifact((artifact) => received.push(artifact));
    session.onError((error) => errors.push(error));
    const artifact = {
      id: "artifact-1", provider: "codex", path: "/artifact.png", name: "artifact.png",
      mimeType: "image/png", sizeBytes: 1, kind: "image", source: "provider_artifact",
    };

    const send = session.sendText("first");
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request);
    emitEvent(pageWindow, request, {
      type: "provider_artifact", sessionId: "thread_1", seq: 1,
      operationId: "stale-operation", artifact,
    });
    expect(received).toEqual([]);
    expect(errors).toContainEqual(expect.objectContaining({ code: "SDK_PROTOCOL_ERROR" }));
    emitEvent(pageWindow, request, { type: "operation_completed", sessionId: "thread_1", seq: 2 });
    await send;

    const prepare = session.prepare();
    const prepareRequest = pageWindow.lastSent();
    respondOk(pageWindow, prepareRequest);
    emitEvent(pageWindow, prepareRequest, {
      type: "provider_artifact", sessionId: "thread_1", seq: 3, artifact,
    });
    expect(received).toEqual([]);
    emitEvent(pageWindow, prepareRequest, { type: "operation_completed", sessionId: "thread_1", seq: 4 });
    await prepare;
  });

  it("rejects malformed provider artifact metadata as SDK_PROTOCOL_ERROR", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const received: any[] = [];
    const errors: any[] = [];
    session.onArtifact((artifact) => received.push(artifact));
    session.onError((error) => errors.push(error));
    const valid = {
      id: "artifact-1", provider: "codex", path: "/image.png", name: "image.png",
      mimeType: "image/png", sizeBytes: 1, kind: "image", source: "image_generation",
    };
    const invalidArtifacts = [
      { ...valid, path: "/../image.png" },
      { ...valid, path: "/provider-artifacts/codex/../image.png" },
      { ...valid, path: "/provider-artifacts\\image.png" },
      { ...valid, path: "" },
      { ...valid, path: "image.png" },
      { ...valid, id: " " },
      { ...valid, provider: "unknown-provider" },
      { ...valid, kind: "document" },
      { ...valid, source: "unknown-source" },
      { ...valid, mimeType: " " },
      { ...valid, sizeBytes: 1.5 },
      { ...valid, sizeBytes: -1 },
      { ...valid, providerArtifactId: " " },
      { ...valid, toolCallId: 7 },
    ];

    const send = session.sendText("make files");
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request);
    invalidArtifacts.forEach((artifact, index) => {
      emitEvent(pageWindow, request, {
        type: "provider_artifact", sessionId: "thread_1", seq: index + 1, artifact,
      });
    });
    expect(received).toEqual([]);
    expect(errors).toHaveLength(invalidArtifacts.length);
    expect(errors.every((error) => error.code === "SDK_PROTOCOL_ERROR")).toBe(true);
    expect(session.getStatus()).toBe("running");
    emitEvent(pageWindow, request, {
      type: "operation_completed", sessionId: "thread_1", seq: invalidArtifacts.length + 1,
    });
    await send;
  });

  it("supports unsubscribing from provider artifacts", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    let calls = 0;
    const off = session.onArtifact(() => { calls += 1; });
    off();
    const send = session.sendText("make a file");
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request);
    emitEvent(pageWindow, request, {
      type: "provider_artifact", sessionId: "thread_1", seq: 1,
      artifact: {
        id: "artifact-1", provider: "codex", path: "/image.png", name: "image.png",
        mimeType: "image/png", sizeBytes: 1, kind: "image", source: "provider_artifact",
      },
    });
    emitEvent(pageWindow, request, { type: "operation_completed", sessionId: "thread_1", seq: 2 });
    await send;
    expect(calls).toBe(0);
  });

  it("rejects concurrent sendText with SESSION_BUSY", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);

    const first = session.sendText("one");
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request);

    await expect(session.sendText("two")).rejects.toMatchObject({
      code: "SESSION_BUSY",
    });

    emitEvent(pageWindow, request, { type: "operation_completed", sessionId: "thread_1", seq: 1 });
    await first;
  });

  it("checks availability without probing Desktop when the extension is unavailable", async () => {
    delete (globalThis as any).chrome;
    const availability = await new Pedelec().checkAvailability();

    expect(availability).toEqual({
      available: false,
      extension: { available: false },
      approval: { approved: false, origin: "https://app.example.test" },
      desktop: { available: false, launchAttempted: false },
    });
  });

  it("does not probe Desktop before the origin is approved", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.checkAvailability();
    const approvalRequest = pageWindow.lastSent();
    expect(approvalRequest).toMatchObject({ type: "get_approval_status" });
    respondOk(pageWindow, approvalRequest, { installed: true, approved: false, origin: "https://app.example.test", appConnected: true });

    await expect(promise).resolves.toMatchObject({
      available: false,
      extension: { available: true },
      approval: { approved: false },
      desktop: { available: true, launchAttempted: true },
    });
    expect(requestMessages(pageWindow.port)).toHaveLength(1);
  });

  it("probes Desktop after approval and resolves Desktop failures", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.checkAvailability();
    const approvalRequest = pageWindow.lastSent();
    respondOk(pageWindow, approvalRequest, { installed: true, approved: true, origin: "https://app.example.test", appConnected: false });
    await nextTick();
    const settingsRequest = pageWindow.lastSent();
    expect(settingsRequest).toMatchObject({ type: "get_settings" });
    respondError(pageWindow, settingsRequest, "NATIVE_HOST_UNAVAILABLE");

    await expect(promise).resolves.toMatchObject({
      available: false,
      extension: { available: true },
      approval: { approved: true },
      desktop: { available: false, launchAttempted: true },
      error: { code: "NATIVE_HOST_UNAVAILABLE" },
    });
    expect(requestMessages(pageWindow.port).map((request) => request.type)).toEqual(["get_approval_status", "get_settings"]);
  });

  it("reports availability only when the settings probe succeeds", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.checkAvailability();
    respondOk(pageWindow, pageWindow.lastSent(), { installed: true, approved: true, origin: "https://app.example.test", appConnected: true });
    await nextTick();
    respondSettings(pageWindow, pageWindow.lastSent());

    await expect(promise).resolves.toEqual({
      available: true,
      extension: { available: true },
      approval: { approved: true, origin: "https://app.example.test" },
      desktop: { available: true, launchAttempted: true },
    });
  });

  it("normalizes approval query failures without probing Desktop", async () => {
    const pedelec = new Pedelec();
    const promise = pedelec.checkAvailability();
    respondError(pageWindow, pageWindow.lastSent(), "APPROVAL_STORAGE_ERROR");

    await expect(promise).resolves.toMatchObject({
      available: false,
      extension: { available: true },
      approval: { approved: false },
      desktop: { available: false, launchAttempted: false },
      error: { code: "APPROVAL_STORAGE_ERROR" },
    });
    expect(requestMessages(pageWindow.port)).toHaveLength(1);
  });

  it("prepare sends prepare_session and suppresses prepare chat output", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const deltas: string[] = [];
    const messages: string[] = [];
    session.onChatDelta((delta) => deltas.push(delta));
    session.onChat((message) => messages.push(message));

    const prepare = session.prepare();
    const request = pageWindow.lastSent();
    expect(request).toMatchObject({
      type: "prepare_session",
      sessionId: "thread_1",
    });
    respondOk(pageWindow, request);
    emitEvent(pageWindow, request, {
      type: "chat_delta",
      sessionId: "thread_1",
      seq: 1,
      text: "PEDELEC_",
    });
    emitEvent(pageWindow, request, {
      type: "chat_message",
      sessionId: "thread_1",
      seq: 2,
      text: "PEDELEC_PREPARED",
    });
    emitEvent(pageWindow, request, { type: "operation_completed", sessionId: "thread_1", seq: 3 });

    await prepare;
    expect(deltas).toEqual([]);
    expect(messages).toEqual([]);
    expect(session.getStatus()).toBe("idle");
  });

  it("coalesces in-flight prepare calls and skips later prepare after success", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);

    const first = session.prepare();
    const second = session.prepare();
    expect(second).toBe(first);
    const request = pageWindow.lastSent();
    expect(request).toMatchObject({ type: "prepare_session" });
    respondOk(pageWindow, request);
    emitEvent(pageWindow, request, { type: "operation_completed", sessionId: "thread_1", seq: 1 });
    await Promise.all([first, second]);

    const sentCount = pageWindow.port.sent.length;
    await session.prepare();
    expect(pageWindow.port.sent.length).toBe(sentCount);
  });

  it("sendText waits for in-flight prepare and falls back after prepare failure", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);

    const prepare = session.prepare();
    const prepareRequest = pageWindow.lastSent();
    const send = session.sendText("after prepare");
    expect(pageWindow.lastSent()).toBe(prepareRequest);

    respondError(pageWindow, prepareRequest, "PREPARE_FAILED");
    await expect(prepare).rejects.toMatchObject({ code: "PREPARE_FAILED" });
    await nextTick();

    const sendRequest = pageWindow.lastSent();
    expect(sendRequest).toMatchObject({
      type: "send_text",
      sessionId: "thread_1",
      text: "after prepare",
    });
    respondOk(pageWindow, sendRequest);
    emitEvent(pageWindow, sendRequest, { type: "operation_completed", sessionId: "thread_1", seq: 1 });
    await send;
  });

  it("prepare error followed by idle does not poison later sendText", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);

    const prepare = session.prepare();
    const prepareRequest = pageWindow.lastSent();
    emitEvent(pageWindow, prepareRequest, {
      type: "error",
      sessionId: "thread_1",
      seq: 1,
      error: { code: "PROVIDER_COMMAND_FAILED", message: "prepare failed" },
    });
    emitEvent(pageWindow, prepareRequest, {
      type: "status_changed",
      sessionId: "thread_1",
      seq: 2,
      status: "idle",
    });
    respondError(pageWindow, prepareRequest, "PROVIDER_COMMAND_FAILED");

    await expect(prepare).rejects.toMatchObject({ code: "PROVIDER_COMMAND_FAILED" });
    expect(session.getStatus()).toBe("idle");

    const send = session.sendText("hello");
    const sendRequest = pageWindow.lastSent();
    expect(sendRequest).toMatchObject({ type: "send_text", text: "hello" });
    respondOk(pageWindow, sendRequest);
    emitEvent(pageWindow, sendRequest, { type: "operation_completed", sessionId: "thread_1", seq: 3 });
    await send;
  });

  it("rejects prepare on an invalid acknowledgment before idle and suppresses prepare chat", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const deltas: string[] = [];
    const messages: string[] = [];
    session.onChatDelta((delta) => deltas.push(delta));
    session.onChat((message) => messages.push(message));

    const prepare = session.prepare();
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request);
    emitEvent(pageWindow, request, {
      type: "chat_delta",
      sessionId: "thread_1",
      seq: 1,
      text: "Sure, PEDELEC_",
    });
    emitEvent(pageWindow, request, {
      type: "chat_message",
      sessionId: "thread_1",
      seq: 2,
      text: "Sure, PEDELEC_PREPARED",
    });
    emitEvent(pageWindow, request, {
      type: "error",
      sessionId: "thread_1",
      seq: 3,
      error: {
        code: "PREPARE_ACK_INVALID",
        message: "provider did not acknowledge session preparation",
        details: { assistantOutput: "Sure, PEDELEC_PREPARED" },
      },
    });
    emitEvent(pageWindow, request, {
      type: "status_changed",
      sessionId: "thread_1",
      seq: 4,
      status: "idle",
    });
    emitEvent(pageWindow, request, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 5,
      operationId: request.operationId,
      operationKind: "prepare",
      success: false,
      error: {
        code: "PREPARE_ACK_INVALID",
        message: "provider did not acknowledge session preparation",
      },
    });

    await expect(prepare).rejects.toMatchObject({ code: "PREPARE_ACK_INVALID" });
    expect(deltas).toEqual([]);
    expect(messages).toEqual([]);
    expect(session.getStatus()).toBe("idle");
  });

  it("prepare handles tool calls and includes prepare turn context", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const contexts: ToolCallContext[] = [];
    session.onTool("get_app_state", (_args, ctx) => {
      contexts.push(ctx);
      return { ok: true };
    });

    const prepare = session.prepare();
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request);
    emitEvent(pageWindow, request, {
      type: "tool_call",
      sessionId: "thread_1",
      seq: 1,
      toolRequestId: "tool_prepare",
      tool: "get_app_state",
      args: {},
    });
    await nextTick();
    expect(pageWindow.lastSent()).toMatchObject({
      type: "submit_tool_result",
      toolRequestId: "tool_prepare",
      result: { ok: true },
    });
    respondOk(pageWindow, pageWindow.lastSent());
    emitEvent(pageWindow, request, { type: "operation_completed", sessionId: "thread_1", seq: 2 });
    await prepare;
    expect(contexts[0]).toMatchObject({
      type: "tool_call",
      turnKind: "prepare",
    });
  });

  it("passes context metadata to completed chat and delta callbacks", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const chatTexts: string[] = [];
    const deltaTexts: string[] = [];
    const chatContexts: any[] = [];
    const deltaContexts: any[] = [];
    const statusContexts: any[] = [];
    session.onChat((text, ctx) => {
      chatTexts.push(text);
      chatContexts.push(ctx);
    });
    session.onChatDelta((text, ctx) => {
      deltaTexts.push(text);
      deltaContexts.push(ctx);
    });
    session.onStatus((_status, ctx) => statusContexts.push(ctx));

    const firstTurn = await startTurn(session, pageWindow);
    expect(statusContexts[0]).toMatchObject({
      type: "sdk_status_changed",
      source: "sdk",
      status: "running",
      previousStatus: "idle",
      sessionId: "thread_1",
      provider: "codex",
    });

    emitEvent(pageWindow, firstTurn.request, {
      type: "chat_delta",
      sessionId: "thread_1",
      seq: 1,
      text: "hel",
    });
    emitEvent(pageWindow, firstTurn.request, {
      type: "chat_message",
      sessionId: "thread_1",
      seq: 2,
      text: "hello",
    });
    emitEvent(pageWindow, firstTurn.request, { type: "operation_completed", sessionId: "thread_1", seq: 3 });
    await firstTurn.send;

    expect(deltaTexts).toEqual(["hel"]);
    expect(chatTexts).toEqual(["hello"]);
    const firstTurnId = statusContexts[0].turnId;
    expect(firstTurnId).toMatch(/^turn_/);
    expect(statusContexts[0].turnStartedAt).toEqual(expect.any(Number));
    expect(statusContexts[0].eventEmittedAt).toEqual(expect.any(Number));
    expect(deltaContexts[0]).toMatchObject({
      type: "chat_delta",
      source: "core",
      sessionId: "thread_1",
      turnId: firstTurnId,
      turnStartedAt: statusContexts[0].turnStartedAt,
      eventReceivedAt: expect.any(Number),
      eventEmittedAt: expect.any(Number),
    });
    expect(chatContexts[0]).toMatchObject({
      type: "chat_message",
      source: "core",
      sessionId: "thread_1",
      turnId: firstTurnId,
      turnStartedAt: statusContexts[0].turnStartedAt,
      eventReceivedAt: expect.any(Number),
      eventEmittedAt: expect.any(Number),
    });
    expect(statusContexts.at(-1)).toMatchObject({
      type: "status_changed",
      source: "core",
      status: "idle",
      previousStatus: "running",
      turnId: firstTurnId,
      turnStartedAt: statusContexts[0].turnStartedAt,
    });
    expect("seq" in deltaContexts[0]).toBe(false);
    expect("seq" in chatContexts[0]).toBe(false);

    const secondTurn = await startTurn(session, pageWindow);
    emitEvent(pageWindow, secondTurn.request, { type: "operation_completed", sessionId: "thread_1", seq: 4 });
    await secondTurn.send;
    expect(statusContexts.at(-2).turnId).not.toBe(firstTurnId);
  });

  it("routes both chat event types to the matching session and drops duplicate seq", async () => {
    const pedelec = new Pedelec();
    const { session: first } = await createProviderSession(pedelec, pageWindow, "codex", "thread_1");
    const { session: second, createRequest } = await createProviderSession(pedelec, pageWindow, "antigravity", "thread_2");
    const channelId = createRequest.channelId;
    const firstDeltas: string[] = [];
    const secondDeltas: string[] = [];
    const firstMessages: string[] = [];
    const secondMessages: string[] = [];
    first.onChatDelta((text) => firstDeltas.push(text));
    second.onChatDelta((text) => secondDeltas.push(text));
    first.onChat((text) => firstMessages.push(text));
    second.onChat((text) => secondMessages.push(text));

    const firstTurn = await startTurn(first, pageWindow);
    const secondTurn = await startTurn(second, pageWindow);
    pageWindow.emitFromExtension({ source: "pedelec-sdk-extension", channelId, type: "chat_delta", sessionId: "thread_1", seq: 1, operationId: firstTurn.request.operationId, text: "a" });
    pageWindow.emitFromExtension({ source: "pedelec-sdk-extension", channelId, type: "chat_delta", sessionId: "thread_2", seq: 1, operationId: secondTurn.request.operationId, text: "b" });
    pageWindow.emitFromExtension({ source: "pedelec-sdk-extension", channelId, type: "chat_delta", sessionId: "thread_1", seq: 1, operationId: firstTurn.request.operationId, text: "duplicate delta" });
    pageWindow.emitFromExtension({ source: "pedelec-sdk-extension", channelId, type: "chat_message", sessionId: "thread_1", seq: 2, operationId: firstTurn.request.operationId, text: "alpha" });
    pageWindow.emitFromExtension({ source: "pedelec-sdk-extension", channelId, type: "chat_message", sessionId: "thread_2", seq: 2, operationId: secondTurn.request.operationId, text: "beta" });
    pageWindow.emitFromExtension({ source: "pedelec-sdk-extension", channelId, type: "chat_message", sessionId: "thread_1", seq: 2, operationId: firstTurn.request.operationId, text: "duplicate message" });

    expect(firstDeltas).toEqual(["a"]);
    expect(secondDeltas).toEqual(["b"]);
    expect(firstMessages).toEqual(["alpha"]);
    expect(secondMessages).toEqual(["beta"]);

    emitEvent(pageWindow, firstTurn.request, { type: "operation_completed", sessionId: "thread_1", seq: 3 });
    emitEvent(pageWindow, secondTurn.request, { type: "operation_completed", sessionId: "thread_2", seq: 3 });
    await firstTurn.send;
    await secondTurn.send;
  });

  it("ignores messages from another source or channel", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    const text: string[] = [];
    session.onChatDelta((delta) => text.push(delta));

    pageWindow.emitFromOtherSource({
      source: "pedelec-sdk-extension",
      channelId: createRequest.channelId,
      type: "chat_delta",
      sessionId: "thread_1",
      seq: 1,
      text: "wrong source",
    });
    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId: "other_channel",
      type: "chat_delta",
      sessionId: "thread_1",
      seq: 2,
      text: "wrong channel",
    });

    expect(text).toEqual([]);
  });

  it("normalizes skills, registers inline handlers, and lets named onTool override them", async () => {
    const pedelec = new Pedelec();
    const inlineContexts: ToolCallContext[] = [];
    const namedContexts: ToolCallContext[] = [];
    const create = pedelec.createSession({
      provider: "codex",
      skills: {
        guidance: "Use update_counter.",
        tools: [
          defineTool({
            name: "update_counter",
            description: "Update counter.",
            argsSchema: {
              type: "object",
              properties: { delta: { type: "number" } },
              required: ["delta"],
            },
            timeoutMs: 3000,
            handler: (args: any, ctx) => {
              inlineContexts.push(ctx);
              return { source: "inline", delta: args.delta };
            },
          }),
        ],
      },
    });
    const createRequest = pageWindow.lastSent();
    expect(createRequest.input.skills).toEqual({
      guidance: "Use update_counter.",
      tools: [
        {
          name: "update_counter",
          description: "Update counter.",
          argsSchema: {
            type: "object",
            properties: { delta: { type: "number" } },
            required: ["delta"],
          },
          timeoutMs: 3000,
        },
      ],
    });
    expect(JSON.stringify(createRequest.input.skills)).not.toContain("handler");
    respondOk(pageWindow, createRequest, { sessionId: "thread_skills" });
    const session = await create;
    const disposeOverride = session.onTool("update_counter", (args: any, ctx) => {
      namedContexts.push(ctx);
      return {
        source: "named",
        delta: args.delta,
      };
    });

    const turn = await startTurn(session, pageWindow);
    emitEvent(pageWindow, createRequest, {
      type: "tool_call",
      sessionId: "thread_skills",
      seq: 1,
      operationId: turn.request.operationId,
      toolRequestId: "tool_override",
      tool: "update_counter",
      args: { delta: 2 },
    });
    await nextTick();
    expect(pageWindow.lastSent()).toMatchObject({
      type: "submit_tool_result",
      result: { source: "named", delta: 2 },
    });
    expect(namedContexts[0]).toMatchObject({
      type: "tool_call",
      source: "core",
      sessionId: "thread_skills",
      toolRequestId: "tool_override",
      tool: "update_counter",
      turnId: expect.stringMatching(/^turn_/),
      turnStartedAt: expect.any(Number),
      eventReceivedAt: expect.any(Number),
      eventEmittedAt: expect.any(Number),
    });
    expect("seq" in namedContexts[0]).toBe(false);
    respondOk(pageWindow, pageWindow.lastSent());

    disposeOverride();
    emitEvent(pageWindow, createRequest, {
      type: "tool_call",
      sessionId: "thread_skills",
      seq: 2,
      operationId: turn.request.operationId,
      toolRequestId: "tool_inline",
      tool: "update_counter",
      args: { delta: 3 },
    });
    await nextTick();
    expect(pageWindow.lastSent()).toMatchObject({
      type: "submit_tool_result",
      result: { source: "inline", delta: 3 },
    });
    expect(inlineContexts[0]).toMatchObject({
      type: "tool_call",
      source: "core",
      toolRequestId: "tool_inline",
      tool: "update_counter",
      turnId: namedContexts[0].turnId,
      turnStartedAt: namedContexts[0].turnStartedAt,
    });
    respondOk(pageWindow, pageWindow.lastSent());
    emitEvent(pageWindow, turn.request, { type: "operation_completed", sessionId: "thread_skills", seq: 3 });
    await turn.send;
  });

  it("rejects invalid skills at runtime", async () => {
    const pedelec = new Pedelec();
    const validBase = {
      guidance: "Use tools.",
      tools: [
        defineTool({
          name: "good_tool",
          description: "Good tool.",
          argsSchema: {
            type: "object",
            properties: {},
            required: [],
          },
        }),
      ],
    };

    await expect(
      pedelec.createSession({
        provider: "codex",
        skills: { ...validBase, tools: [{ ...validBase.tools[0], name: "bad/name" }] },
      } as any)
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      pedelec.createSession({
        provider: "codex",
        skills: { ...validBase, tools: [validBase.tools[0], validBase.tools[0]] },
      } as any)
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      pedelec.createSession({
        provider: "codex",
        skills: { ...validBase, tools: [{ ...validBase.tools[0], timeoutMs: 0 }] },
      } as any)
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    for (const preferStdinExecution of ["true", 1]) {
      await expect(
        pedelec.createSession({
          provider: "codex",
          skills: {
            ...validBase,
            denoModules: [{
              name: "invalid-preference",
              description: "Invalid preference.",
              entry: "./agent/invalid-preference.ts",
              usage: 'import "invalid-preference";',
              preferStdinExecution,
            }],
          },
        } as any)
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: "Deno Module preferStdinExecution must be a boolean",
      });
    }
  });

  it("deep clones argsSchema before sending the manifest", async () => {
    const pedelec = new Pedelec();
    const argsSchema = {
      type: "object",
      required: ["delta"],
      additionalProperties: false,
      properties: {
        delta: {
          type: "number",
          description: "Original delta.",
        },
        context: { type: "object", additionalProperties: true },
      },
    } as const;
    const create = pedelec.createSession({
      provider: "codex",
      skills: {
        guidance: "Use update_counter.",
        tools: [
          defineTool({
            name: "update_counter",
            description: "Update counter.",
            argsSchema,
          }),
        ],
      },
    });
    const createRequest = pageWindow.lastSent();
    (argsSchema.properties.delta as { description: string }).description = "Mutated delta.";

    expect(createRequest.input.skills.tools[0].argsSchema.properties.delta.description).toBe(
      "Original delta."
    );
    expect(createRequest.input.skills.tools[0].argsSchema.additionalProperties).toBe(false);
    expect(createRequest.input.skills.tools[0].argsSchema.properties.context.additionalProperties).toBe(true);
    respondOk(pageWindow, createRequest, { sessionId: "thread_clone" });
    await create;
  });

  it("rejects legacy input tool definitions at runtime", async () => {
    const pedelec = new Pedelec();

    await expect(
      pedelec.createSession({
        provider: "codex",
        skills: {
          guidance: "Use legacy_tool.",
          tools: [
            {
              name: "legacy_tool",
              description: "Legacy tool.",
              input: { delta: "number" },
              argsSchema: {
                type: "object",
                properties: {},
                required: [],
              },
            },
          ],
        },
      } as any)
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "tool input is no longer supported; use argsSchema",
    });
  });

  it("rejects missing, non-object, non-object-root, and non-serializable argsSchema values", async () => {
    const pedelec = new Pedelec();
    const circular: any = { type: "object" };
    circular.self = circular;

    const makeSkills = (argsSchema: unknown) => ({
      guidance: "Use bad_tool.",
      tools: [
        {
          name: "bad_tool",
          description: "Bad tool.",
          ...(argsSchema === undefined ? {} : { argsSchema }),
        },
      ],
    });

    await expect(
      pedelec.createSession({ provider: "codex", skills: makeSkills(undefined) } as any)
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "tool argsSchema must be an object",
    });
    await expect(
      pedelec.createSession({ provider: "codex", skills: makeSkills([]) } as any)
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "tool argsSchema must be an object",
    });
    await expect(
      pedelec.createSession({ provider: "codex", skills: makeSkills({ type: "array" }) } as any)
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "tool argsSchema must describe an object",
    });
    await expect(
      pedelec.createSession({ provider: "codex", skills: makeSkills({ type: "object", value: 1n }) } as any)
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "tool argsSchema must be serializable",
    });
    await expect(
      pedelec.createSession({ provider: "codex", skills: makeSkills(circular) } as any)
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "tool argsSchema must be serializable",
    });
  });

  it("submits async tool handler results", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    const channelId = createRequest.channelId;
    const contexts: ToolCallContext[] = [];
    session.onTool(async (tool, args, ctx) => {
      contexts.push(ctx);
      return { ok: true, tool, args };
    });

    const turn = await startTurn(session, pageWindow);
    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId,
      type: "tool_call",
      sessionId: "thread_1",
      seq: 1,
      operationId: turn.request.operationId,
      toolRequestId: "tool_1",
      tool: "get_current_page",
      args: { url: "https://example.test" },
    });
    await nextTick();

    expect(pageWindow.lastSent()).toMatchObject({
      type: "submit_tool_result",
      sessionId: "thread_1",
      toolRequestId: "tool_1",
      result: {
        ok: true,
        tool: "get_current_page",
        args: { url: "https://example.test" },
      },
    });
    expect(contexts[0]).toMatchObject({
      type: "tool_call",
      source: "core",
      sessionId: "thread_1",
      toolRequestId: "tool_1",
      tool: "get_current_page",
      turnId: expect.stringMatching(/^turn_/),
      turnStartedAt: expect.any(Number),
      eventReceivedAt: expect.any(Number),
      eventEmittedAt: expect.any(Number),
    });
    respondOk(pageWindow, pageWindow.lastSent());
    emitEvent(pageWindow, turn.request, { type: "operation_completed", sessionId: "thread_1", seq: 2 });
    await turn.send;
  });

  it("submits an error result when the tool handler is missing or throws", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    const channelId = createRequest.channelId;

    const turn = await startTurn(session, pageWindow);
    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId,
      type: "tool_call",
      sessionId: "thread_1",
      seq: 1,
      operationId: turn.request.operationId,
      toolRequestId: "tool_missing",
      tool: "missing",
      args: {},
    });
    await nextTick();
    expect(pageWindow.lastSent().result.error).toMatchObject({
      code: "TOOL_HANDLER_NOT_FOUND",
    });
    respondOk(pageWindow, pageWindow.lastSent());

    session.onTool(() => {
      throw new Error("boom");
    });
    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId,
      type: "tool_call",
      sessionId: "thread_1",
      seq: 2,
      operationId: turn.request.operationId,
      toolRequestId: "tool_throw",
      tool: "throws",
      args: {},
    });
    await nextTick();
    expect(pageWindow.lastSent().result.error).toMatchObject({
      code: "TOOL_HANDLER_ERROR",
      message: "boom",
    });
    respondOk(pageWindow, pageWindow.lastSent());
    emitEvent(pageWindow, turn.request, { type: "operation_completed", sessionId: "thread_1", seq: 3 });
    await turn.send;
  });

  it("blocks future sendText after ended", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    const channelId = createRequest.channelId;
    const ended: string[] = [];
    session.onEnded(() => ended.push("ended"));

    pageWindow.emitFromExtension({ source: "pedelec-sdk-extension", channelId, type: "ended", sessionId: "thread_1", seq: 1 });

    await expect(session.sendText("hello")).rejects.toMatchObject({
      code: "SESSION_ENDED",
    });
    expect(session.getStatus()).toBe("ended");
    expect(ended).toEqual(["ended"]);
  });

  it("fires onEnded once per transition into ended across repeated resume cycles", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    let endedCount = 0;
    session.onEnded(() => {
      endedCount += 1;
    });

    const firstEnd = session.end();
    const firstEndRequest = pageWindow.lastSent();
    respondOk(pageWindow, firstEndRequest);
    await firstEnd;
    expect(endedCount).toBe(1);

    const resume = session.resume();
    const resumeRequest = pageWindow.lastSent();
    emitSnapshot(pageWindow, resumeRequest, {
      threadId: session.sessionId,
      status: "idle",
      latestSeq: 2,
    });
    respondOk(pageWindow, resumeRequest, { sessionId: session.sessionId });
    await resume;
    expect(session.getStatus()).toBe("idle");

    const secondEnd = session.end();
    const secondEndRequest = pageWindow.lastSent();
    respondOk(pageWindow, secondEndRequest);
    await secondEnd;
    expect(endedCount).toBe(2);

    session.handleEvent({
      type: "ended",
      sessionId: session.sessionId,
      seq: 4,
    });
    expect(endedCount).toBe(2);
  });

  it("reactivates the same ended handle only after an authoritative idle snapshot", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const statuses: string[] = [];
    const chats: string[] = [];
    session.onStatus((status) => statuses.push(status));
    session.onChat((text) => chats.push(text));
    const prepared = session.prepare();
    const prepareRequest = pageWindow.lastSent();
    respondOk(pageWindow, prepareRequest);
    emitEvent(pageWindow, prepareRequest, {
      type: "operation_completed",
      sessionId: session.sessionId,
      seq: 1,
    });
    await prepared;
    const sessionCreatedAt = session.sessionCreatedAt;

    const end = session.end();
    const endRequest = pageWindow.lastSent();
    respondOk(pageWindow, endRequest);
    await end;

    const resume = session.resume();
    const resumeRequest = pageWindow.lastSent();
    expect(resumeRequest).toMatchObject({
      type: "reactivate_session",
      sessionId: session.sessionId,
      autoEndOnDisconnect: true,
    });
    expect(session.getStatus()).toBe("ended");

    emitSnapshot(pageWindow, resumeRequest, {
      threadId: session.sessionId,
      status: "idle",
      latestSeq: 3,
      usage: { totalTokens: 42 },
    });
    respondOk(pageWindow, resumeRequest, { sessionId: session.sessionId });
    await resume;

    expect(session.getStatus()).toBe("idle");
    expect(session.usage.totalTokens).toBe(42);
    expect(session.provider).toBe("codex");
    expect(session.effortLevel).toBe("default");
    expect(session.sessionCreatedAt).toBe(sessionCreatedAt);
    expect(statuses).toContain("ended");
    expect(statuses.at(-1)).toBe("idle");
    const sentBeforePreparedRetry = pageWindow.port.sent.length;
    await session.prepare();
    expect(pageWindow.port.sent.length).toBe(sentBeforePreparedRetry);
    expect(await session.resume()).toBeUndefined();
    const send = session.sendText("continue");
    const sendRequest = pageWindow.lastSent();
    respondOk(pageWindow, sendRequest);
    emitEvent(pageWindow, sendRequest, {
      type: "chat_message",
      sessionId: session.sessionId,
      operationId: sendRequest.operationId,
      seq: 4,
      text: "continued",
    });
    emitEvent(pageWindow, sendRequest, {
      type: "operation_completed",
      sessionId: session.sessionId,
      seq: 5,
    });
    await send;
    expect(chats).toEqual(["continued"]);
  });

  it("shares concurrent resume requests and clears the guard for a second cycle", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const firstEnd = session.end();
    respondOk(pageWindow, pageWindow.lastSent());
    await firstEnd;

    const first = session.resume();
    const firstResumeRequest = pageWindow.lastSent();
    expect(requestMessages(pageWindow.port).filter((request) => request.type === "reactivate_session")).toHaveLength(1);
    emitSnapshot(pageWindow, firstResumeRequest, {
      threadId: session.sessionId,
      status: "idle",
      latestSeq: 2,
    });
    const second = session.resume();
    expect(first).toBe(second);
    respondOk(pageWindow, firstResumeRequest, { sessionId: session.sessionId });
    await first;

    const secondEnd = session.end();
    respondOk(pageWindow, pageWindow.lastSent());
    await secondEnd;
    const third = session.resume();
    const secondResumeRequest = pageWindow.lastSent();
    expect(secondResumeRequest.type).toBe("reactivate_session");
    emitSnapshot(pageWindow, secondResumeRequest, {
      threadId: session.sessionId,
      status: "idle",
      latestSeq: 4,
    });
    respondOk(pageWindow, secondResumeRequest, { sessionId: session.sessionId });
    await third;
    expect(session.getStatus()).toBe("idle");
  });

  it("rejects deterministic reactivation failures without falsely setting idle", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const end = session.end();
    respondOk(pageWindow, pageWindow.lastSent());
    await end;

    const resume = session.resume();
    const request = pageWindow.lastSent();
    respondError(pageWindow, request, "WORKSPACE_OPEN_FAILED");
    await expect(resume).rejects.toMatchObject({ code: "WORKSPACE_OPEN_FAILED" });
    expect(session.getStatus()).toBe("ended");

    const retry = session.resume();
    expect(pageWindow.lastSent().type).toBe("reactivate_session");
    respondError(pageWindow, pageWindow.lastSent(), "WORKSPACE_OPEN_FAILED");
    await expect(retry).rejects.toMatchObject({ code: "WORKSPACE_OPEN_FAILED" });
  });

  it("delivers a core tool-validation error to onError without ending the active turn", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const errors: Array<{ error: any; context: any }> = [];
    session.onError((error, context) => errors.push({ error, context }));
    session.onTool("valid_tool", () => ({ ok: true }));

    const turn = await startTurn(session, pageWindow);
    emitEvent(pageWindow, turn.request, {
      type: "error",
      sessionId: "thread_1",
      seq: 1,
      operationId: turn.request.operationId,
      error: { code: "TOOL_ARGS_INVALID", message: "tool args do not match schema" },
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      error: { code: "TOOL_ARGS_INVALID" },
      context: { sessionId: "thread_1", source: "core", turnId: turn.request.operationId, type: "error" },
    });
    expect(session.getStatus()).toBe("running");

    emitEvent(pageWindow, turn.request, {
      type: "tool_call",
      sessionId: "thread_1",
      seq: 2,
      operationId: turn.request.operationId,
      toolRequestId: "valid_after_invalid",
      tool: "valid_tool",
      args: {},
    });
    await nextTick();
    expect(pageWindow.lastSent()).toMatchObject({
      type: "submit_tool_result",
      result: { ok: true },
    });
    respondOk(pageWindow, pageWindow.lastSent());

    emitEvent(pageWindow, turn.request, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 3,
      operationId: turn.request.operationId,
      operationKind: "user",
      success: true,
    });
    await expect(turn.send).resolves.toBeUndefined();
  });

  it("passes context metadata to error and ended callbacks", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    const errorContexts: any[] = [];
    const endedContexts: any[] = [];
    session.onError((_error, ctx) => errorContexts.push(ctx));
    session.onEnded((ctx) => endedContexts.push(ctx));

    const turn = await startTurn(session, pageWindow);
    emitEvent(pageWindow, turn.request, {
      type: "error",
      sessionId: "thread_1",
      seq: 1,
      operationId: turn.request.operationId,
      error: { code: "PROVIDER_ERROR", message: "provider failed" },
    });
    emitEvent(pageWindow, turn.request, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 2,
      operationId: turn.request.operationId,
      operationKind: "user",
      success: false,
      error: { code: "PROVIDER_ERROR", message: "provider failed" },
    });

    await expect(turn.send).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(errorContexts[0]).toMatchObject({
      type: "error",
      source: "core",
      sessionId: "thread_1",
      turnId: expect.stringMatching(/^turn_/),
      turnStartedAt: expect.any(Number),
      eventReceivedAt: expect.any(Number),
      eventEmittedAt: expect.any(Number),
    });

    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId: createRequest.channelId,
      type: "ended",
      sessionId: "thread_1",
      seq: 3,
    });

    expect(endedContexts[0]).toMatchObject({
      type: "ended",
      source: "core",
      sessionId: "thread_1",
      eventReceivedAt: expect.any(Number),
      eventEmittedAt: expect.any(Number),
    });
  });

  it("marks SDK local request failures with sdk_error context", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const contexts: any[] = [];
    session.onError((_error, ctx) => contexts.push(ctx));

    const send = expect(session.sendText("hello")).rejects.toMatchObject({ code: "THREAD_BUSY" });
    respondError(pageWindow, pageWindow.lastSent(), "THREAD_BUSY");

    await send;
    expect(contexts[0]).toMatchObject({
      type: "sdk_error",
      source: "sdk",
      sessionId: "thread_1",
      turnId: expect.stringMatching(/^turn_/),
      turnStartedAt: expect.any(Number),
      eventEmittedAt: expect.any(Number),
    });
    expect(contexts[0].eventReceivedAt).toBeUndefined();
  });

  it("marks local end() callbacks with sdk_ended context", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const contexts: any[] = [];
    session.onEnded((ctx) => contexts.push(ctx));

    const end = session.end();
    respondOk(pageWindow, pageWindow.lastSent());
    await end;

    expect(contexts[0]).toMatchObject({
      type: "sdk_ended",
      source: "sdk",
      sessionId: "thread_1",
      eventEmittedAt: expect.any(Number),
    });
    expect(contexts[0].turnId).toBeUndefined();
  });

  it("rejects pending sends and fires onError on extension disconnect", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const errors: string[] = [];
    session.onError((error) => errors.push(error.code));

    const send = session.sendText("hello");
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request);
    pageWindow.port.disconnect();

    await expect(send).rejects.toMatchObject({
      code: "EXTENSION_DISCONNECTED",
    });
    expect(errors).toEqual(["EXTENSION_DISCONNECTED"]);
  });

  it("rejects request failures and emits onError", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const errors: string[] = [];
    session.onError((error) => errors.push(error.code));

    const send = expect(session.sendText("hello")).rejects.toMatchObject({ code: "THREAD_BUSY" });
    respondError(pageWindow, pageWindow.lastSent(), "THREAD_BUSY");

    await send;
    expect(errors).toEqual(["THREAD_BUSY"]);
  });

  it("handles session error events before send_text response", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const send = expect(session.sendText("hello")).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
    });
    const request = pageWindow.lastSent();

    emitEvent(pageWindow, request, {
      type: "error",
      sessionId: "thread_1",
      seq: 1,
      operationId: request.operationId,
      error: { code: "PROVIDER_ERROR", message: "provider failed" },
    });
    respondOk(pageWindow, request);
    emitEvent(pageWindow, request, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 2,
      operationId: request.operationId,
      operationKind: "user",
      success: false,
      error: { code: "PROVIDER_ERROR", message: "provider failed" },
    });

    await send;
  });

  it("settles only from the matching operation completion and ignores stale tails", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);

    const first = session.sendText("first");
    const firstRequest = pageWindow.lastSent();
    respondOk(pageWindow, firstRequest);
    emitEvent(pageWindow, firstRequest, {
      type: "status_changed",
      sessionId: "thread_1",
      seq: 1,
      status: "idle",
    });
    let firstSettled = false;
    void first.then(() => { firstSettled = true; });
    await nextTick();
    expect(firstSettled).toBe(false);

    emitEvent(pageWindow, firstRequest, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 2,
      operationKind: "user",
      success: true,
    });
    await first;

    const second = session.sendText("second");
    const secondRequest = pageWindow.lastSent();
    respondOk(pageWindow, secondRequest);
    emitEvent(pageWindow, firstRequest, {
      type: "status_changed",
      sessionId: "thread_1",
      seq: 3,
      operationId: firstRequest.operationId,
      status: "idle",
    });
    emitEvent(pageWindow, firstRequest, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 4,
      operationId: firstRequest.operationId,
      operationKind: "user",
      success: true,
    });
    let secondSettled = false;
    void second.then(() => { secondSettled = true; });
    await nextTick();
    expect(secondSettled).toBe(false);

    emitEvent(pageWindow, secondRequest, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 5,
      operationKind: "user",
      success: true,
    });
    await second;
  });

  it("keeps an operation reserved when completion arrives before its request response", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const send = session.sendText("hello");
    const request = pageWindow.lastSent();

    emitEvent(pageWindow, request, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 1,
      operationKind: "user",
      success: true,
    });
    let settled = false;
    void send.then(() => { settled = true; });
    await nextTick();
    expect(settled).toBe(false);

    respondOk(pageWindow, request);
    await send;
  });

  it("hydrates resumeSession status and recovers a pending tool from the snapshot", async () => {
    const pedelec = new Pedelec();
    const resume = pedelec.resumeSession("thread_resume_active");
    const request = pageWindow.lastSent();
    emitSnapshot(pageWindow, request, {
      threadId: "thread_resume_active",
      status: "waitingToolResult",
      latestSeq: 12,
      activeOperation: {
        operationId: "core-operation",
        operationKind: "user",
        startedAt: new Date().toISOString(),
      },
      pendingToolRequest: {
        requestId: "tool-recovered",
        threadId: "thread_resume_active",
        operationId: "core-operation",
        toolName: "get_app_state",
        args: {},
        createdAt: new Date().toISOString(),
        timeoutMs: 30_000,
      },
    });
    respondOk(pageWindow, request, { sessionId: "thread_resume_active" });
    const session = await resume;
    expect(session.getStatus()).toBe("waiting_tool_result");

    session.onTool("get_app_state", () => ({ recovered: true }));
    await nextTick();
    const toolResultRequest = pageWindow.lastSent();
    expect(toolResultRequest).toMatchObject({
      type: "submit_tool_result",
      sessionId: "thread_resume_active",
      toolRequestId: "tool-recovered",
      result: { recovered: true },
    });
    respondOk(pageWindow, toolResultRequest);
  });

  it("retires an external active operation when a later snapshot is idle", async () => {
    const pedelec = new Pedelec();
    const resume = pedelec.resumeSession("thread_external_complete");
    const resumeRequest = pageWindow.lastSent();
    emitSnapshot(pageWindow, resumeRequest, {
      threadId: "thread_external_complete",
      status: "running",
      latestSeq: 1,
      activeOperation: {
        operationId: "operation-a",
        operationKind: "user",
        startedAt: new Date().toISOString(),
      },
    });
    respondOk(pageWindow, resumeRequest, { sessionId: "thread_external_complete" });
    const session = await resume;
    expect(session.getStatus()).toBe("running");

    emitSnapshot(pageWindow, resumeRequest, {
      threadId: "thread_external_complete",
      status: "idle",
      latestSeq: 2,
      lastCompletedOperation: {
        operationId: "operation-a",
        operationKind: "user",
        success: true,
        completedAt: new Date().toISOString(),
      },
    });
    expect(session.getStatus()).toBe("idle");

    const send = session.sendText("after recovery");
    const sendRequest = pageWindow.lastSent();
    expect(sendRequest).toMatchObject({ type: "send_text", text: "after recovery" });
    respondOk(pageWindow, sendRequest);
    emitEvent(pageWindow, sendRequest, {
      type: "operation_completed",
      sessionId: "thread_external_complete",
      seq: 3,
      success: true,
    });
    await send;
  });

  it("prunes an obsolete recovered tool before a handler is registered", async () => {
    const pedelec = new Pedelec();
    const resume = pedelec.resumeSession("thread_obsolete_tool");
    const resumeRequest = pageWindow.lastSent();
    emitSnapshot(pageWindow, resumeRequest, {
      threadId: "thread_obsolete_tool",
      status: "waitingToolResult",
      latestSeq: 1,
      activeOperation: {
        operationId: "operation-a",
        operationKind: "user",
        startedAt: new Date().toISOString(),
      },
      pendingToolRequest: {
        requestId: "tool-stale",
        threadId: "thread_obsolete_tool",
        operationId: "operation-a",
        toolName: "get_state",
        args: {},
        createdAt: new Date().toISOString(),
        timeoutMs: 30_000,
      },
    });
    respondOk(pageWindow, resumeRequest, { sessionId: "thread_obsolete_tool" });
    const session = await resume;

    emitSnapshot(pageWindow, resumeRequest, {
      threadId: "thread_obsolete_tool",
      status: "idle",
      latestSeq: 2,
      lastCompletedOperation: {
        operationId: "operation-a",
        operationKind: "user",
        success: true,
        completedAt: new Date().toISOString(),
      },
    });
    const sentBeforeHandler = requestMessages(pageWindow.port).length;
    session.onTool("get_state", () => ({ stale: true }));
    await nextTick();
    expect(requestMessages(pageWindow.port).length).toBe(sentBeforeHandler);
    expect(requestMessages(pageWindow.port).some((request) => request.type === "submit_tool_result")).toBe(false);
  });

  it("replaces an external operation and discards its recovered tool state", async () => {
    const pedelec = new Pedelec();
    const resume = pedelec.resumeSession("thread_operation_replace");
    const resumeRequest = pageWindow.lastSent();
    const snapshotTool = (operationId: string, requestId: string, toolName: string, latestSeq: number) => ({
      threadId: "thread_operation_replace",
      status: "waitingToolResult",
      latestSeq,
      activeOperation: {
        operationId,
        operationKind: "user" as const,
        startedAt: new Date().toISOString(),
      },
      pendingToolRequest: {
        requestId,
        threadId: "thread_operation_replace",
        operationId,
        toolName,
        args: {},
        createdAt: new Date().toISOString(),
        timeoutMs: 30_000,
      },
    });
    emitSnapshot(pageWindow, resumeRequest, snapshotTool("operation-a", "tool-a", "tool_a", 1));
    respondOk(pageWindow, resumeRequest, { sessionId: "thread_operation_replace" });
    const session = await resume;

    emitSnapshot(pageWindow, resumeRequest, snapshotTool("operation-b", "tool-b", "tool_b", 2));
    session.onTool("tool_a", () => ({ stale: true }));
    session.onTool("tool_b", () => ({ current: true }));
    await nextTick();
    const toolResultRequest = pageWindow.lastSent();
    expect(toolResultRequest).toMatchObject({ type: "submit_tool_result", toolRequestId: "tool-b" });
    expect(requestMessages(pageWindow.port).some((request) => request.toolRequestId === "tool-a")).toBe(false);
    respondOk(pageWindow, toolResultRequest);
  });

  it("reconciles local operations only from matching snapshot branches", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);

    const preserved = session.sendText("preserved");
    const preservedRequest = pageWindow.lastSent();
    respondOk(pageWindow, preservedRequest);
    emitSnapshot(pageWindow, preservedRequest, {
      threadId: "thread_1",
      status: "running",
      latestSeq: 1,
      activeOperation: {
        operationId: preservedRequest.operationId,
        operationKind: "user",
        startedAt: new Date().toISOString(),
      },
    });
    expect(session.getStatus()).toBe("running");
    let preservedSettled = false;
    void preserved.then(() => { preservedSettled = true; });
    await nextTick();
    expect(preservedSettled).toBe(false);

    emitSnapshot(pageWindow, preservedRequest, {
      threadId: "thread_1",
      status: "idle",
      latestSeq: 2,
      lastCompletedOperation: {
        operationId: preservedRequest.operationId,
        operationKind: "user",
        success: true,
        completedAt: new Date().toISOString(),
      },
    });
    await preserved;

    const mismatched = session.sendText("mismatched");
    const mismatchedRequest = pageWindow.lastSent();
    respondOk(pageWindow, mismatchedRequest);
    emitSnapshot(pageWindow, mismatchedRequest, {
      threadId: "thread_1",
      status: "running",
      latestSeq: 3,
      activeOperation: {
        operationId: "unrelated-operation",
        operationKind: "user",
        startedAt: new Date().toISOString(),
      },
    });
    await expect(mismatched).rejects.toMatchObject({ code: "SDK_LIFECYCLE_SYNC_ERROR" });
  });

  it("resolves listProviders after a delayed backend readiness response", async () => {
    const pedelec = new Pedelec();
    const providersPromise = pedelec.listProviders();
    const request = pageWindow.lastSent();
    let settled = false;
    void providersPromise.finally(() => {
      settled = true;
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);

    respondOk(pageWindow, request, [
      { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
    ]);
    await expect(providersPromise).resolves.toEqual([
      { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
    ]);
  });

  it("times out when the extension does not respond", async () => {
    const pedelec = new Pedelec({ bridgeTimeoutMs: 1 });
    const create = pedelec.createSession({ provider: "codex" });

    await expect(create).rejects.toMatchObject({
      code: "SDK_BRIDGE_TIMEOUT",
    });
  });

  it("openWorkspace supports explicit paths and picker cancellation", async () => {
    const pedelec = new Pedelec();
    const explicit = pedelec.openWorkspace("C:\\workspace\\project");
    const explicitRequest = pageWindow.lastSent();
    expect(explicitRequest).toMatchObject({
      type: "open_workspace",
      path: "C:\\workspace\\project",
      callerSdkVersion: SDK_VERSION,
    });
    respondOk(pageWindow, explicitRequest, {
      workspace: { workspaceId: "workspace_custom", path: "C:\\workspace\\project", futureField: true },
    });
    const workspace = await explicit;
    expect(workspace.path).toBe("C:\\workspace\\project");

    const picker = pedelec.openWorkspace();
    const pickerRequest = pageWindow.lastSent();
    expect(pickerRequest).toMatchObject({ type: "open_workspace", callerSdkVersion: SDK_VERSION });
    expect(pickerRequest.path).toBeUndefined();
    respondOk(pageWindow, pickerRequest, { workspace: null });
    await expect(picker).resolves.toBeNull();
  });

  it("openWorkspace ignores the bridge timeout while picker is open and rejects disconnect", async () => {
    const pedelec = new Pedelec({ bridgeTimeoutMs: 1 });
    const picker = pedelec.openWorkspace();
    await new Promise((resolve) => setTimeout(resolve, 10));
    pageWindow.port.disconnect();
    await expect(picker).rejects.toMatchObject({ code: "EXTENSION_DISCONNECTED" });
  });

  it("openWorkspace with an explicit path uses the normal bridge timeout", async () => {
    const pedelec = new Pedelec({ bridgeTimeoutMs: 1 });

    await expect(pedelec.openWorkspace("C:\\workspace\\project"))
      .rejects.toMatchObject({ code: "SDK_BRIDGE_TIMEOUT" });
  });

  it("normalizes Workspace list and run responses and disables the run bridge timer", async () => {
    const pedelec = new Pedelec({ bridgeTimeoutMs: 1 });
    const open = pedelec.openWorkspace("C:\\workspace\\project");
    const openRequest = pageWindow.lastSent();
    respondOk(pageWindow, openRequest, { workspace: { workspaceId: "workspace_methods", path: "C:\\workspace\\project" } });
    const workspace = await open;
    const files = workspace.listFiles();
    const filesRequest = pageWindow.lastSent();
    expect(filesRequest).toMatchObject({ type: "workspace_list_files", workspaceId: "workspace_methods" });
    respondOk(pageWindow, filesRequest, { paths: ["a.ts", "src/b.ts"], extra: true });
    await expect(files).resolves.toEqual(["a.ts", "src/b.ts"]);

    const run = workspace.run("console.log('hello')");
    const runRequest = pageWindow.lastSent();
    expect(runRequest).toMatchObject({ type: "workspace_run", workspaceId: "workspace_methods", script: "console.log('hello')" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    respondOk(pageWindow, runRequest, {
      exitCode: 3,
      stdout: "3",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      extra: true,
    });
    await expect(run).resolves.toMatchObject({ exitCode: 3, stdout: "3" });
    await expect(workspace.run("x", { timeoutMs: 0 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(workspace.run("x", { runtimeFullAccess: true })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("requires per-run Full Access and authoritative acknowledgment", async () => {
    const pedelec = new Pedelec({ runtimeFullAccess: true });
    const open = pedelec.openWorkspace("C:\\workspace\\project");
    respondOk(pageWindow, pageWindow.lastSent(), { workspace: { workspaceId: "workspace_modes", path: "C:\\workspace\\project" } });
    const workspace = await open;
    await expect(workspace.run("0", { runtimeFullAccess: "yes" as unknown as boolean })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const output = { exitCode: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false };
    for (const ack of [undefined, false, true]) {
      const run = workspace.run("0", { runtimeFullAccess: true });
      const request = pageWindow.lastSent();
      expect(request).toMatchObject({ type: "workspace_run", runtimeFullAccess: true });
      respondOk(pageWindow, request, { ...output, ...(ack === undefined ? {} : { runtimeFullAccessApplied: ack }) });
      if (ack) await expect(run).resolves.toEqual(output);
      else await expect(run).rejects.toMatchObject({ code: "SDK_PROTOCOL_ERROR" });
    }
    const sandbox = workspace.run("0");
    respondOk(pageWindow, pageWindow.lastSent(), { ...output, runtimeFullAccessApplied: true });
    await expect(sandbox).rejects.toMatchObject({ code: "SDK_PROTOCOL_ERROR" });
    const legacy = workspace.run("0", { runtimeFullAccess: false });
    respondOk(pageWindow, pageWindow.lastSent(), output);
    await expect(legacy).resolves.toEqual(output);
  });

  it.each(["runtimeModules", "denoModules"] as const)("prepares and uploads Workspace modules via %s", async (moduleKey) => {
    const previousFetch = globalThis.fetch;
    const fetchCalls: string[] = [];
    globalThis.fetch = async (input, init) => {
      fetchCalls.push(String(input));
      if (!(init?.body instanceof Blob)) throw new Error("module upload body was not a Blob");
      return new Response(JSON.stringify({ moduleName: "scene-tools", ready: true }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    };

    try {
      const pedelec = new Pedelec({ bridgeTimeoutMs: 1 });
      const open = pedelec.openWorkspace("C:\\workspace\\project");
      const openRequest = pageWindow.lastSent();
      respondOk(pageWindow, openRequest, {
        workspace: { workspaceId: "workspace_deno_modules", path: "C:\\workspace\\project" },
      });
      const workspace = await open;
      const module = preparedWorkspaceDenoModule();

      const firstRun = workspace.run(
        `import { buildScene } from "scene-tools";\nawait buildScene();`,
        { [moduleKey]: [module], timeoutMs: 60_000 },
      );
      const prepareRequest = pageWindow.lastSent();
      expect(prepareRequest).toMatchObject({
        type: "prepare_workspace_deno_modules",
        workspaceId: "workspace_deno_modules",
        moduleNames: ["scene-tools"],
      });
      respondOk(pageWindow, prepareRequest, { missingModuleNames: ["scene-tools"] });
      await nextTick();

      const uploadRequest = pageWindow.lastSent();
      expect(uploadRequest).toMatchObject({
        type: "create_workspace_deno_module_upload",
        workspaceId: "workspace_deno_modules",
        moduleName: "scene-tools",
      });
      respondOk(pageWindow, uploadRequest, {
        uploadId: "workspace_dmp_test",
        uploadUrl: "http://127.0.0.1:43123/deno-modules/workspace_dmp_test",
        token: "test-token",
        expiresAt: Date.now() + 60_000,
      });
      await nextTick();

      const runRequest = pageWindow.lastSent();
      expect(runRequest).toMatchObject({
        type: "workspace_run",
        workspaceId: "workspace_deno_modules",
        denoModules: ["scene-tools"],
        timeoutMs: 60_000,
      });
      expect(runRequest.denoModules).not.toContain("image-tools");
      respondOk(pageWindow, runRequest, {
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      await expect(firstRun).resolves.toMatchObject({ exitCode: 0, stdout: "ok" });
      expect(fetchCalls).toHaveLength(1);

      const secondRun = workspace.run("import 'scene-tools';", { [moduleKey]: [module] });
      const secondPrepareRequest = pageWindow.lastSent();
      expect(secondPrepareRequest).toMatchObject({
        type: "prepare_workspace_deno_modules",
        moduleNames: ["scene-tools"],
      });
      respondOk(pageWindow, secondPrepareRequest, { missingModuleNames: [] });
      await nextTick();
      const secondRunRequest = pageWindow.lastSent();
      expect(secondRunRequest).toMatchObject({
        type: "workspace_run",
        workspaceId: "workspace_deno_modules",
        denoModules: ["scene-tools"],
      });
      respondOk(pageWindow, secondRunRequest, {
        exitCode: 0,
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      await expect(secondRun).resolves.toMatchObject({ exitCode: 0 });
      expect(fetchCalls).toHaveLength(1);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it("lists assets without changing session state and validates the response", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const list = session.listAssets();
    const request = pageWindow.lastSent();
    expect(request).toMatchObject({ type: "list_assets", sessionId: "thread_1" });
    respondOk(pageWindow, request, { assets: [
      { name: "upl_file.txt", path: "/upl_file.txt", sizeBytes: 4, modifiedAt: 1, futureField: true },
      { name: "report.json", path: "/results/report.json", sizeBytes: 10, modifiedAt: 2 },
    ], futureField: true });
    await expect(list).resolves.toEqual([
      { name: "upl_file.txt", path: "/upl_file.txt", sizeBytes: 4, modifiedAt: 1 },
      { name: "report.json", path: "/results/report.json", sizeBytes: 10, modifiedAt: 2 },
    ]);
    expect(session.getStatus()).toBe("idle");

    for (const asset of [
      { name: "report.json", path: "/results/other.json", sizeBytes: 1, modifiedAt: 1 },
      { name: "report.json", path: "/results/../report.json", sizeBytes: 1, modifiedAt: 1 },
      { name: "report.json", path: "/results//report.json", sizeBytes: 1, modifiedAt: 1 },
      { name: "report.json", path: "/results\\report.json", sizeBytes: 1, modifiedAt: 1 },
      { name: "nested/report.json", path: "/results/report.json", sizeBytes: 1, modifiedAt: 1 },
    ]) {
      const invalid = session.listAssets();
      respondOk(pageWindow, pageWindow.lastSent(), { assets: [asset] });
      await expect(invalid).rejects.toMatchObject({ code: "SDK_PROTOCOL_ERROR", message: "list_assets response had an invalid shape" });
    }
  });

  it("rejects listAssets locally after session end", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    pageWindow.emitFromExtension({ source: "pedelec-sdk-extension", channelId: createRequest.channelId, type: "ended", sessionId: "thread_1", seq: 1 });
    const sent = pageWindow.port.sent.length;
    await expect(session.listAssets()).rejects.toMatchObject({ code: "SESSION_ENDED", details: { sessionId: "thread_1" } });
    expect(pageWindow.port.sent).toHaveLength(sent);
  });
});

describe("Pedelec.webmcp", () => {
  let pageWindow: MockWindow;

  beforeEach(() => {
    pageWindow = installWindowMock();
  });

  afterEach(() => {
    delete (globalThis as any).window;
    delete (globalThis as any).chrome;
  });

  it("returns an unavailable binding when WebMCP is missing and does not need the extension", async () => {
    const pedelec = new Pedelec();
    const sentBefore = requestMessages(pageWindow.port).length;
    const tool = webMcpPageTool("get_current_page", async () => ({ title: "Page" }));
    const binding = await pedelec.webmcp({ skills: { tools: [tool] } });

    expect(binding.available).toBe(false);
    expect(() => binding.dispose()).not.toThrow();
    expect(() => binding.dispose()).not.toThrow();
    expect(requestMessages(pageWindow.port)).toHaveLength(sentBefore);

    (pageWindow.document as any).modelContext = { registerTool: "unavailable" };
    const notAFunction = await new Pedelec().webmcp({ skills: { tools: [tool] } });
    expect(notAFunction.available).toBe(false);
    expect(() => notAFunction.dispose()).not.toThrow();

    (pageWindow as any).document = undefined;
    const missingDocument = await new Pedelec().webmcp({ skills: { tools: [tool] } });
    expect(missingDocument.available).toBe(false);

    delete (globalThis as any).window;
    const serverBinding = await new Pedelec().webmcp({ skills: { tools: [tool] } });
    expect(serverBinding.available).toBe(false);
    expect(() => serverBinding.dispose()).not.toThrow();
  });

  it("maps normalized tool fields onto one shared registration signal", async () => {
    const { registrations } = installWebMcp(pageWindow);
    const argsSchema = {
      type: "object" as const,
      properties: {
        id: { type: "string" as const, description: "Original id." },
      },
      required: ["id"],
    };
    const pedelec = new Pedelec();
    const binding = await pedelec.webmcp({
      skills: {
        tools: [
          defineTool({
            name: "load_item",
            description: "Load one item.",
            argsSchema,
            timeoutMs: 1500,
            handler: async (args: { id: string }) => ({ id: args.id }),
          }),
          webMcpPageTool("get_current_page", async () => ({ title: "Page" })),
        ],
      },
    });

    (argsSchema.properties.id as { description: string }).description = "Mutated id.";

    expect(binding.available).toBe(true);
    expect(registrations).toHaveLength(2);
    expect(registrations[0]?.options?.signal).toBeInstanceOf(AbortSignal);
    expect(registrations[1]?.options?.signal).toBe(registrations[0]?.options?.signal);
    expect(Object.keys(registrations[0]!.tool).sort()).toEqual([
      "description",
      "execute",
      "inputSchema",
      "name",
    ]);
    expect(registrations[0]!.tool).toMatchObject({
      name: "load_item",
      description: "Load one item.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Original id." },
        },
        required: ["id"],
      },
    });
    expect(typeof registrations[0]!.tool.execute).toBe("function");
    expect(registrations[0]!.tool.timeoutMs).toBeUndefined();
    expect(registrations[0]!.tool.handler).toBeUndefined();
    expect(JSON.stringify(registrations[0]!.tool)).not.toContain("guidance");
    expect(JSON.stringify(registrations[0]!.tool)).not.toContain("denoModules");
  });

  it("aborts only that binding's registrations when disposed", async () => {
    const first = installWebMcp(pageWindow);
    const pedelec = new Pedelec();
    const binding = await pedelec.webmcp({
      skills: {
        tools: [
          webMcpPageTool("get_current_page", async () => ({ title: "Page" })),
          webMcpPageTool("get_selection", async () => ({ text: "" })),
        ],
      },
    });
    const firstSignal = first.registrations[0]?.options?.signal;
    const secondRegistrations: CapturedWebMcpRegistration[] = [];
    (pageWindow.document as any).modelContext = {
      async registerTool(tool: CapturedWebMcpTool, options?: { signal?: AbortSignal }) {
        secondRegistrations.push({ tool, options });
      },
    };
    const other = await pedelec.webmcp({
      skills: { tools: [webMcpPageTool("replace_text", async () => ({ ok: true }))] },
    });

    expect(binding.available).toBe(true);
    expect(() => {
      binding.dispose();
      binding.dispose();
      binding.dispose();
    }).not.toThrow();
    expect(firstSignal?.aborted).toBe(true);
    expect(other.available).toBe(true);
    expect(secondRegistrations[0]?.options?.signal?.aborted).toBe(false);
    other.dispose();
    expect(secondRegistrations[0]?.options?.signal?.aborted).toBe(true);
  });

  it("calls the shared handler with args only and propagates throw or reject", async () => {
    const { registrations } = installWebMcp(pageWindow);
    const calls: unknown[][] = [];
    const pedelec = new Pedelec();
    const binding = await pedelec.webmcp({
      skills: {
        tools: [
          defineTool({
            name: "load_item",
            description: "Load one item.",
            argsSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
            handler(args: { id: string }) {
              calls.push(Array.from(arguments));
              return Promise.resolve({ id: args.id });
            },
          }),
          defineTool({
            name: "fail_sync",
            description: "Fail immediately.",
            argsSchema: { type: "object", properties: {}, required: [] },
            handler() {
              throw new Error("sync fail");
            },
          }),
          defineTool({
            name: "fail_async",
            description: "Fail asynchronously.",
            argsSchema: { type: "object", properties: {}, required: [] },
            handler: async () => {
              throw new Error("async fail");
            },
          }),
        ],
      },
    });

    const signal = new AbortController().signal;
    await expect(registrations[0]!.tool.execute({ id: "item-1" }, { signal })).resolves.toEqual({
      id: "item-1",
    });
    expect(calls).toEqual([[{ id: "item-1" }]]);
    await expect(registrations[1]!.tool.execute({}, { signal })).rejects.toThrow("sync fail");
    await expect(registrations[2]!.tool.execute({}, { signal })).rejects.toThrow("async fail");
    binding.dispose();
  });

  it("rejects a missing inline handler before registration", async () => {
    const { registrations } = installWebMcp(pageWindow);
    const pedelec = new Pedelec();

    await expect(
      pedelec.webmcp({
        skills: { tools: [webMcpPageTool("needs_handler")] },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "WebMCP tool handler must be a function",
      details: { toolName: "needs_handler" },
    });
    expect(registrations).toHaveLength(0);

    delete (pageWindow.document as any).modelContext;
    await expect(
      pedelec.webmcp({
        skills: { tools: [webMcpPageTool("still_required")] },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "WebMCP tool handler must be a function",
      details: { toolName: "still_required" },
    });
  });

  it("rejects WebMCP names longer than 128 characters and keeps Pedelec name rules", async () => {
    const { registrations } = installWebMcp(pageWindow);
    const pedelec = new Pedelec();
    const longName = `tool_${"a".repeat(124)}`;
    expect(longName).toHaveLength(129);

    await expect(
      pedelec.webmcp({
        skills: {
          tools: [webMcpPageTool(longName, async () => ({ ok: true }))],
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "WebMCP tool name must be at most 128 characters",
      details: { toolName: longName },
    });

    const acceptedName = `tool_${"a".repeat(123)}`;
    expect(acceptedName).toHaveLength(128);
    const accepted = await pedelec.webmcp({
      skills: { tools: [webMcpPageTool(acceptedName, async () => ({ ok: true }))] },
    });
    expect(accepted.available).toBe(true);
    accepted.dispose();

    for (const name of ["1tool", "bad/name", "has space"]) {
      await expect(
        pedelec.webmcp({
          skills: { tools: [webMcpPageTool(name, async () => ({ ok: true }))] },
        }),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: "tool name is invalid",
      });
    }

    const duplicate = webMcpPageTool("get_current_page", async () => ({ ok: true }));
    await expect(
      pedelec.webmcp({ skills: { tools: [duplicate, duplicate] } }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "duplicate tool name",
      details: { toolName: "get_current_page" },
    });
    await expect(
      pedelec.webmcp({
        skills: {
          tools: [
            defineTool({
              name: "blank_description",
              description: "   ",
              argsSchema: { type: "object", properties: {}, required: [] },
              handler: async () => ({ ok: true }),
            }),
          ],
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "tool description must be a non-empty string",
    });
    await expect(
      pedelec.webmcp({
        skills: {
          tools: [
            {
              name: "legacy_tool",
              description: "Legacy tool.",
              input: { id: "string" },
              argsSchema: { type: "object", properties: {}, required: [] },
              handler: async () => ({ ok: true }),
            } as any,
          ],
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "tool input is no longer supported; use argsSchema",
    });
    expect(registrations.map((registration) => registration.tool.name)).toEqual([acceptedName]);
  });

  it("aborts partial registration and preserves an underlying Pedelec error", async () => {
    let attempt = 0;
    const { registrations } = installWebMcp(pageWindow, () => {
      attempt += 1;
      if (attempt === 2) throw new Error("second tool failed");
    });
    const pedelec = new Pedelec();
    let returned = false;
    await expect(
      pedelec.webmcp({
        skills: {
          tools: [
            webMcpPageTool("first_tool", async () => ({ ok: true })),
            webMcpPageTool("second_tool", async () => ({ ok: true })),
          ],
        },
      }).then((binding) => {
        returned = binding.available;
        return binding;
      }),
    ).rejects.toMatchObject({
      code: "WEBMCP_REGISTRATION_FAILED",
      message: "second tool failed",
      details: { toolName: "second_tool" },
    });
    expect(returned).toBe(false);
    expect(registrations[0]?.options?.signal?.aborted).toBe(true);
    expect(registrations[1]?.options?.signal).toBe(registrations[0]?.options?.signal);

    (pageWindow.document as any).modelContext = {
      async registerTool() {
        throw { code: "PAGE_TOOL_CONFLICT", message: "already registered", details: { owner: "page" } };
      },
    };
    await expect(
      pedelec.webmcp({
        skills: { tools: [webMcpPageTool("conflict_tool", async () => ({ ok: true }))] },
      }),
    ).rejects.toMatchObject({
      code: "PAGE_TOOL_CONFLICT",
      message: "already registered",
      details: { owner: "page" },
    });
  });
});

describe("workspace file transfer", () => {
  let pageWindow: MockWindow;

  beforeEach(() => {
    pageWindow = installWindowMock();
  });

  afterEach(() => {
    delete (globalThis as any).window;
    delete (globalThis as any).chrome;
    delete (globalThis as any).fetch;
  });

  async function openWorkspace(pedelec: Pedelec) {
    const open = pedelec.openWorkspace("C:\\workspace\\project");
    const request = pageWindow.lastSent();
    respondOk(pageWindow, request, {
      workspace: { workspaceId: "workspace_files", path: "C:\\workspace\\project" },
    });
    return open;
  }

  it("uploads a root file without a generated prefix and reads it back", async () => {
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = async (input, init) => {
      fetchCalls.push({ url: String(input), init });
      if (init?.method === "PUT") {
        return new Response(JSON.stringify({ path: "hello.txt" }), { status: 201 });
      }
      return new Response(new Uint8Array([104, 101, 108, 108, 111]), {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    };
    const pedelec = new Pedelec();
    const workspace = await openWorkspace(pedelec);
    const file = new File(["hello"], "hello.txt", { type: "text/plain" });
    const upload = workspace.uploadFile(file);
    const request = pageWindow.lastSent();
    expect(request).toMatchObject({
      type: "create_workspace_file_upload",
      workspaceId: "workspace_files",
      filename: "hello.txt",
      sizeBytes: 5,
      mimeType: "text/plain",
    });
    expect(request.targetPath).toBeUndefined();
    respondOk(pageWindow, request, {
      uploadId: "upl_internal",
      uploadUrl: "http://127.0.0.1:9/uploads/upl_internal",
      token: "token",
    });
    await expect(upload).resolves.toBe("hello.txt");

    const text = workspace.readFile("hello.txt", "text");
    const download = pageWindow.lastSent();
    expect(download).toMatchObject({
      type: "create_workspace_file_download",
      workspaceId: "workspace_files",
      path: "hello.txt",
    });
    respondOk(pageWindow, download, {
      downloadId: "dnl_1",
      downloadUrl: "http://127.0.0.1:9/downloads/dnl_1",
      token: "token",
      path: "hello.txt",
      name: "hello.txt",
      sizeBytes: 5,
      modifiedAt: 123,
      mimeType: "text/plain",
    });
    await expect(text).resolves.toBe("hello");
    const parsed = workspace.readFile<{ ok: boolean }>("result.json", "json");
    respondOk(pageWindow, pageWindow.lastSent(), {
      downloadUrl: "http://127.0.0.1:9/downloads/dnl_2",
      token: "token",
      path: "result.json",
      name: "result.json",
      mimeType: "application/json",
      modifiedAt: 123,
    });
    globalThis.fetch = async () => new Response(new TextEncoder().encode('{"ok":true}'), { status: 200 });
    await expect(parsed).resolves.toEqual({ ok: true });
    expect(fetchCalls.length).toBeGreaterThan(0);
  });

  it("round-trips a nested target and rejects invalid paths and oversized files locally", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ path: "references/photo.png" }), { status: 201 });
    const pedelec = new Pedelec();
    const workspace = await openWorkspace(pedelec);
    const file = new File(["x"], "photo.png", { type: "image/png" });
    const upload = workspace.uploadFile(file, "references/photo.png");
    const request = pageWindow.lastSent();
    expect(request).toMatchObject({ targetPath: "references/photo.png" });
    respondOk(pageWindow, request, {
      uploadUrl: "http://127.0.0.1:9/uploads/upl_nested",
      token: "token",
    });
    await expect(upload).resolves.toBe("references/photo.png");

    const sent = pageWindow.port.sent.length;
    await expect(workspace.uploadFile(file, "/src/App.tsx")).rejects.toMatchObject({ code: "WORKSPACE_PATH_INVALID" });
    await expect(workspace.uploadFile(file, "../secret.txt")).rejects.toMatchObject({ code: "WORKSPACE_PATH_INVALID" });
    await expect(workspace.readFile("../secret.txt", "text")).rejects.toMatchObject({ code: "WORKSPACE_PATH_INVALID" });
    const huge = new File([new Uint8Array(1)], "huge.bin");
    Object.defineProperty(huge, "size", { value: 100 * 1024 * 1024 + 1 });
    await expect(workspace.uploadFile(huge)).rejects.toMatchObject({ code: "WORKSPACE_FILE_TOO_LARGE" });
    expect(pageWindow.port.sent).toHaveLength(sent);
  });

  it("rejects malformed tickets, protocol path mismatches, and HTTP failures", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: "WORKSPACE_FILE_UPLOAD_SIZE_MISMATCH", message: "size" } }), { status: 413 });
    const pedelec = new Pedelec();
    const workspace = await openWorkspace(pedelec);
    const file = new File(["x"], "photo.png");
    const badTicket = workspace.uploadFile(file);
    respondOk(pageWindow, pageWindow.lastSent(), {});
    await expect(badTicket).rejects.toMatchObject({ code: "SDK_PROTOCOL_ERROR" });

    const mismatch = workspace.uploadFile(file, "references/photo.png");
    respondOk(pageWindow, pageWindow.lastSent(), { uploadUrl: "http://127.0.0.1:9/uploads/upl", token: "token" });
    globalThis.fetch = async () => new Response(JSON.stringify({ path: "other.png" }), { status: 201 });
    await expect(mismatch).rejects.toMatchObject({ code: "SDK_PROTOCOL_ERROR" });

    const httpFailure = workspace.uploadFile(file);
    respondOk(pageWindow, pageWindow.lastSent(), { uploadUrl: "http://127.0.0.1:9/uploads/upl", token: "token" });
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: "WORKSPACE_FILE_UPLOAD_SIZE_MISMATCH", message: "size" } }), { status: 413 });
    await expect(httpFailure).rejects.toMatchObject({ code: "WORKSPACE_FILE_UPLOAD_SIZE_MISMATCH" });

    const badDownload = workspace.readFile("photo.png", "file");
    respondOk(pageWindow, pageWindow.lastSent(), { downloadUrl: "http://127.0.0.1:9/downloads/dnl" });
    await expect(badDownload).rejects.toMatchObject({ code: "SDK_PROTOCOL_ERROR" });

    globalThis.fetch = async () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 });
    const invalidUtf8 = workspace.readFile("photo.png", "text");
    respondOk(pageWindow, pageWindow.lastSent(), {
      downloadUrl: "http://127.0.0.1:9/downloads/dnl",
      token: "token",
      path: "photo.png",
      name: "photo.png",
      mimeType: "text/plain",
      modifiedAt: 1,
    });
    await expect(invalidUtf8).rejects.toMatchObject({ code: "WORKSPACE_FILE_TEXT_DECODE_FAILED" });

    globalThis.fetch = async () => new Response(new TextEncoder().encode("{"), { status: 200 });
    const invalidJson = workspace.readFile("photo.png", "json");
    respondOk(pageWindow, pageWindow.lastSent(), {
      downloadUrl: "http://127.0.0.1:9/downloads/dnl",
      token: "token",
      path: "photo.png",
      name: "photo.png",
      mimeType: "application/json",
      modifiedAt: 1,
    });
    await expect(invalidJson).rejects.toMatchObject({ code: "WORKSPACE_FILE_INVALID_JSON" });

    globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    const downloaded = workspace.readFile("photo.png", "file");
    respondOk(pageWindow, pageWindow.lastSent(), {
      downloadUrl: "http://127.0.0.1:9/downloads/dnl",
      token: "token",
      path: "photo.png",
      name: "photo.png",
      mimeType: "image/png",
      modifiedAt: 42,
    });
    const result = await downloaded;
    expect(result).toBeInstanceOf(File);
    expect(result.name).toBe("photo.png");
    expect(result.type).toBe("image/png");
    expect(result.lastModified).toBe(42);
  });

  it("allows multiple workspace uploads to stay pending", async () => {
    const pedelec = new Pedelec();
    const workspace = await openWorkspace(pedelec);
    const first = workspace.uploadFile(new File(["a"], "a.bin"), "a.bin");
    const second = workspace.uploadFile(new File(["b"], "b.bin"), "b.bin");
    const requests = pageWindow.port.sent.filter((message) => message.type === "create_workspace_file_upload");
    expect(requests).toHaveLength(2);
    respondOk(pageWindow, requests[0], { uploadUrl: "http://127.0.0.1:9/uploads/a", token: "a" });
    respondOk(pageWindow, requests[1], { uploadUrl: "http://127.0.0.1:9/uploads/b", token: "b" });
    globalThis.fetch = async (input) => new Response(JSON.stringify({ path: String(input).endsWith("/a") ? "a.bin" : "b.bin" }), { status: 201 });
    await expect(Promise.all([first, second])).resolves.toEqual(["a.bin", "b.bin"]);
  });

  it("keeps asset upload compatibility guards", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ path: "/upl_1234abcd-hello.txt" }), { status: 201 });
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    const file = new File(["hello"], "hello.txt", { type: "text/plain" });
    const upload = session.uploadAsset(file);
    const request = pageWindow.lastSent();
    expect(request).toMatchObject({ type: "create_asset_upload", sessionId: "thread_1", filename: "hello.txt" });
    expect(request.targetPath).toBeUndefined();
    const busy = session.uploadAsset(file);
    await expect(busy).rejects.toMatchObject({ code: "SESSION_BUSY" });
    respondOk(pageWindow, request, { uploadUrl: "http://127.0.0.1:9/uploads/upl", token: "token" });
    await expect(upload).resolves.toBe("/upl_1234abcd-hello.txt");

    const exact = session.uploadAsset(file, "/nested/hello.txt");
    respondOk(pageWindow, pageWindow.lastSent(), { uploadUrl: "http://127.0.0.1:9/uploads/upl2", token: "token" });
    globalThis.fetch = async () => new Response(JSON.stringify({ path: "/nested/hello.txt" }), { status: 201 });
    await expect(exact).resolves.toBe("/nested/hello.txt");

    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId: createRequest.channelId,
      type: "ended",
      sessionId: "thread_1",
      seq: 1,
    });
    await expect(session.uploadAsset(file)).rejects.toMatchObject({ code: "SESSION_ENDED" });
    await expect(session.readAsset("/hello.txt", "text")).rejects.toMatchObject({ code: "SESSION_ENDED" });
  });
});

describe("session.stop", () => {
  let pageWindow: MockWindow;

  beforeEach(() => {
    pageWindow = installWindowMock();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).window;
    delete (globalThis as any).chrome;
  });

  const interrupted = { code: "TURN_INTERRUPTED", message: "turn was interrupted" };

  function lastStopRequest() {
    const request = pageWindow.lastSent();
    expect(request).toMatchObject({ type: "stop_session", sessionId: "thread_1" });
    return request;
  }

  async function runningSession(onErrors: unknown[] = []) {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    session.onError((error) => onErrors.push(error));
    const { send, request } = await startTurn(session, pageWindow);
    return { pedelec, session, send, turnRequest: request };
  }

  function emitTerminal(request: any, seq: number, success: boolean, error?: unknown) {
    emitEvent(pageWindow, request, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq,
      operationKind: "user",
      success,
      ...(error ? { error } : {}),
    });
  }

  it("resolves after the interrupted terminal and leaves the session reusable", async () => {
    const errors: unknown[] = [];
    const { session, send, turnRequest } = await runningSession(errors);

    let stopped = false;
    const stop = session.stop().then(() => {
      stopped = true;
    });
    const request = lastStopRequest();
    expect(request.expectedOperationId).toBe(turnRequest.operationId);
    respondOk(pageWindow, request, { noOp: false, targetOperationId: turnRequest.operationId });
    await nextTick();
    expect(stopped).toBe(false);
    expect(session.getStatus()).toBe("running");

    emitTerminal(turnRequest, 1, false, interrupted);
    await stop;
    await expect(send).rejects.toMatchObject({ code: "TURN_INTERRUPTED" });
    expect(session.getStatus()).toBe("idle");
    expect(errors).toEqual([]);

    const next = session.sendText("continue");
    const nextRequest = pageWindow.lastSent();
    expect(nextRequest).toMatchObject({ type: "send_text", sessionId: "thread_1", text: "continue" });
    respondOk(pageWindow, nextRequest);
    await nextTick();
    emitEvent(pageWindow, nextRequest, { type: "operation_completed", sessionId: "thread_1", seq: 2 });
    await next;
  });

  it("handles a terminal that overtakes the stop acknowledgement", async () => {
    const { session, send, turnRequest } = await runningSession();
    const stop = session.stop();
    const request = lastStopRequest();
    emitTerminal(turnRequest, 1, false, interrupted);
    await nextTick();
    respondOk(pageWindow, request, { noOp: false, targetOperationId: turnRequest.operationId });
    await stop;
    await expect(send).rejects.toMatchObject({ code: "TURN_INTERRUPTED" });
  });

  it("does not surface an unhandled rejection when the caller awaits stop first", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { session, send, turnRequest } = await runningSession();
      const stop = session.stop();
      const request = lastStopRequest();
      emitTerminal(turnRequest, 1, false, interrupted);
      await new Promise((resolve) => setTimeout(resolve, 0));
      respondOk(pageWindow, request, { noOp: false, targetOperationId: turnRequest.operationId });
      await stop;
      await new Promise((resolve) => setTimeout(resolve, 0));
      await expect(send).rejects.toMatchObject({ code: "TURN_INTERRUPTED" });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("waits for the sendText response so the next sendText is not busy", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const send = session.sendText("hello");
    const turnRequest = pageWindow.lastSent();

    let stopped = false;
    const stop = session.stop().then(() => {
      stopped = true;
    });
    const request = lastStopRequest();
    respondOk(pageWindow, request, { noOp: false, targetOperationId: turnRequest.operationId });
    emitTerminal(turnRequest, 1, false, interrupted);
    await nextTick();
    expect(stopped).toBe(false);

    respondOk(pageWindow, turnRequest);
    await stop;
    await expect(send).rejects.toMatchObject({ code: "TURN_INTERRUPTED" });
  });

  it("resolves when the turn finishes on its own first", async () => {
    const errors: unknown[] = [];
    const { session, send, turnRequest } = await runningSession(errors);
    const stop = session.stop();
    const request = lastStopRequest();
    emitEvent(pageWindow, turnRequest, { type: "operation_completed", sessionId: "thread_1", seq: 1 });
    respondOk(pageWindow, request, { noOp: true, targetOperationId: turnRequest.operationId });
    await stop;
    await send;
    expect(session.getStatus()).toBe("idle");
    expect(errors).toEqual([]);
  });

  it("is a no-op while idle", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const stop = session.stop();
    const request = lastStopRequest();
    expect(request.expectedOperationId).toBeUndefined();
    respondOk(pageWindow, request, { noOp: true });
    await stop;
    expect(session.getStatus()).toBe("idle");
  });

  it("shares one request across repeated calls for a turn", async () => {
    const { session, send, turnRequest } = await runningSession();
    const first = session.stop();
    const sent = pageWindow.port.sent.length;
    const second = session.stop();
    expect(second).toBe(first);
    expect(pageWindow.port.sent.length).toBe(sent);
    respondOk(pageWindow, lastStopRequest(), { noOp: false, targetOperationId: turnRequest.operationId });
    emitTerminal(turnRequest, 1, false, interrupted);
    await Promise.all([first, second]);
    await expect(send).rejects.toMatchObject({ code: "TURN_INTERRUPTED" });
  });

  it("rejects with SESSION_BUSY while only prepare is running", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const prepare = session.prepare();
    const prepareRequest = pageWindow.lastSent();
    const sent = pageWindow.port.sent.length;
    await expect(session.stop()).rejects.toMatchObject({ code: "SESSION_BUSY" });
    expect(pageWindow.port.sent.length).toBe(sent);
    respondOk(pageWindow, prepareRequest);
    emitEvent(pageWindow, prepareRequest, {
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 1,
      operationKind: "prepare",
    });
    await prepare;
  });

  it("rejects with SESSION_ENDED once the session ended", async () => {
    const { session, send, turnRequest } = await runningSession();
    emitEvent(pageWindow, turnRequest, { type: "ended", sessionId: "thread_1", seq: 1 });
    await expect(send).rejects.toMatchObject({ code: "SESSION_ENDED" });
    await expect(session.stop()).rejects.toMatchObject({ code: "SESSION_ENDED" });
  });

  it("rejects when end wins the race", async () => {
    const { session, send, turnRequest } = await runningSession();
    const stop = session.stop();
    const request = lastStopRequest();
    respondOk(pageWindow, request, { noOp: false, targetOperationId: turnRequest.operationId });
    await nextTick();
    emitEvent(pageWindow, turnRequest, { type: "ended", sessionId: "thread_1", seq: 1 });
    await expect(stop).rejects.toMatchObject({ code: "SESSION_ENDED" });
    await expect(send).rejects.toMatchObject({ code: "SESSION_ENDED" });
  });

  it("maps Core's admission errors to session codes", async () => {
    const { session, send, turnRequest } = await runningSession();
    const stop = session.stop();
    respondError(pageWindow, lastStopRequest(), "THREAD_BUSY");
    await expect(stop).rejects.toMatchObject({ code: "SESSION_BUSY" });
    emitEvent(pageWindow, turnRequest, { type: "operation_completed", sessionId: "thread_1", seq: 1 });
    await send;
  });

  it("rejects and stays unusable when the stop cannot be confirmed", async () => {
    const { session, send, turnRequest } = await runningSession();
    const stop = session.stop();
    respondOk(pageWindow, lastStopRequest(), { noOp: false, targetOperationId: turnRequest.operationId });
    await nextTick();
    emitTerminal(turnRequest, 1, false, { code: "TURN_STOP_FAILED", message: "not confirmed" });
    await expect(stop).rejects.toMatchObject({ code: "TURN_STOP_FAILED" });
    await expect(send).rejects.toMatchObject({ code: "TURN_STOP_FAILED" });
    expect(session.getStatus()).toBe("error");
  });

  it("does not report a genuine provider failure as a stop", async () => {
    const { session, send, turnRequest } = await runningSession();
    const stop = session.stop();
    respondOk(pageWindow, lastStopRequest(), { noOp: false, targetOperationId: turnRequest.operationId });
    await nextTick();
    emitTerminal(turnRequest, 1, false, { code: "PROVIDER_REQUEST_FAILED", message: "boom" });
    await expect(stop).rejects.toMatchObject({ code: "PROVIDER_REQUEST_FAILED" });
    await expect(send).rejects.toMatchObject({ code: "PROVIDER_REQUEST_FAILED" });
    expect(session.getStatus()).toBe("error");
  });

  it("gives up on its own bounded wait without claiming the session is idle", async () => {
    const { session, turnRequest } = await runningSession();
    vi.useFakeTimers();
    const stop = session.stop();
    const rejected = expect(stop).rejects.toMatchObject({ code: "TURN_STOP_FAILED" });
    respondOk(pageWindow, lastStopRequest(), { noOp: false, targetOperationId: turnRequest.operationId });
    await vi.advanceTimersByTimeAsync(20_001);
    await rejected;
    expect(session.getStatus()).toBe("running");
  });

  it("retries when the stop overtook its own sendText", async () => {
    const pedelec = new Pedelec();
    const { session } = await createProviderSession(pedelec, pageWindow);
    const send = session.sendText("hello");
    const turnRequest = pageWindow.lastSent();
    const stop = session.stop();
    const first = lastStopRequest();
    respondOk(pageWindow, first, { noOp: true });
    await nextTick();
    expect(pageWindow.lastSent()).toBe(first);

    respondOk(pageWindow, turnRequest);
    await nextTick();
    const second = lastStopRequest();
    expect(second).not.toBe(first);
    respondOk(pageWindow, second, { noOp: false, targetOperationId: turnRequest.operationId });
    await nextTick();
    emitTerminal(turnRequest, 1, false, interrupted);
    await stop;
    await expect(send).rejects.toMatchObject({ code: "TURN_INTERRUPTED" });
  });

  it("does not submit a tool result that the stop has already cancelled", async () => {
    const errors: unknown[] = [];
    const { session, send, turnRequest } = await runningSession(errors);
    let finishTool: (value: unknown) => void = () => {};
    session.onTool(() => new Promise((resolve) => {
      finishTool = resolve;
    }));
    emitEvent(pageWindow, turnRequest, {
      type: "tool_call",
      sessionId: "thread_1",
      seq: 1,
      operationId: turnRequest.operationId,
      toolRequestId: "tool_1",
      tool: "get_page",
      args: {},
    });
    await nextTick();

    const stop = session.stop();
    const request = lastStopRequest();
    respondOk(pageWindow, request, { noOp: false, targetOperationId: turnRequest.operationId });
    await nextTick();
    finishTool({ ok: true });
    await nextTick();
    expect(pageWindow.port.sent.some((message: any) => message.type === "submit_tool_result")).toBe(false);

    emitTerminal(turnRequest, 2, false, interrupted);
    await stop;
    await expect(send).rejects.toMatchObject({ code: "TURN_INTERRUPTED" });
    expect(errors).toEqual([]);
  });

  it("settles from a snapshot after a reconnect missed the terminal", async () => {
    const { session, send, turnRequest } = await runningSession();
    const stop = session.stop();
    respondOk(pageWindow, lastStopRequest(), { noOp: false, targetOperationId: turnRequest.operationId });
    await nextTick();
    emitSnapshot(pageWindow, turnRequest, {
      threadId: "thread_1",
      status: "idle",
      latestSeq: 9,
      lastCompletedOperation: {
        operationId: turnRequest.operationId,
        operationKind: "user",
        success: false,
        error: interrupted,
        completedAt: new Date().toISOString(),
      },
    });
    await stop;
    await expect(send).rejects.toMatchObject({ code: "TURN_INTERRUPTED" });
    expect(session.getStatus()).toBe("idle");
  });

  it("stops a turn known only from Core, as after a page reload", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    emitSnapshot(pageWindow, createRequest, {
      threadId: "thread_1",
      status: "running",
      latestSeq: 3,
      activeOperation: {
        operationId: "operation_external",
        operationKind: "user",
        startedAt: new Date().toISOString(),
      },
    });
    const stop = session.stop();
    const request = lastStopRequest();
    expect(request.expectedOperationId).toBe("operation_external");
    respondOk(pageWindow, request, { noOp: false, targetOperationId: "operation_external" });
    await nextTick();
    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId: createRequest.channelId,
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 4,
      operationId: "operation_external",
      operationKind: "user",
      success: false,
      error: interrupted,
    });
    await stop;
    expect(session.getStatus()).toBe("idle");
  });

  it("adopts the turn Core reports when this SDK had none", async () => {
    const pedelec = new Pedelec();
    const { session, createRequest } = await createProviderSession(pedelec, pageWindow);
    const stop = session.stop();
    respondOk(pageWindow, lastStopRequest(), { noOp: false, targetOperationId: "operation_core" });
    await nextTick();
    pageWindow.emitFromExtension({
      source: "pedelec-sdk-extension",
      channelId: createRequest.channelId,
      type: "operation_completed",
      sessionId: "thread_1",
      seq: 1,
      operationId: "operation_core",
      operationKind: "user",
      success: false,
      error: interrupted,
    });
    await stop;
  });
});
