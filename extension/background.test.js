const test = require("node:test");
const assert = require("node:assert/strict");
const backgroundModule = require("./background.js");
const { parseMajorMinor, isPeerVersionOutdated } = backgroundModule;

function createBackground(runtimeChrome, options = {}) {
  return backgroundModule.createBackground(runtimeChrome, {
    sdkHandshakeTimeoutMs: 60_000,
    ...options,
  });
}

class MockPort {
  constructor() {
    this.sent = [];
    this.messageListeners = [];
    this.disconnectListeners = [];
    this.disconnectCount = 0;
    this.onMessage = {
      addListener: (listener) => this.messageListeners.push(listener),
    };
    this.onDisconnect = {
      addListener: (listener) => this.disconnectListeners.push(listener),
    };
  }

  postMessage(message) {
    if (typeof this.postMessageError === "function") {
      const error = this.postMessageError(message);
      if (error) throw error;
    }
    this.sent.push(message);
  }

  emit(message) {
    for (const listener of this.messageListeners) listener(message);
  }

  disconnect() {
    this.disconnectCount += 1;
    for (const listener of this.disconnectListeners.slice()) listener();
  }
}

function tabsForQuery(chrome, queryInfo) {
  if (queryInfo?.active === true && queryInfo?.lastFocusedWindow === true) {
    if (chrome.currentTab) return [chrome.currentTab];
    if (chrome.currentTabId == null) return [];
    return [{ id: chrome.currentTabId }];
  }
  if (queryInfo?.active === true && queryInfo?.currentWindow === true && chrome.activeTab) {
    return [chrome.activeTab];
  }
  return [];
}

function setCurrentBrowserTab(chrome, tabId, tab = null) {
  chrome.currentTabId = tabId;
  chrome.currentTab = tab;
}

function lastFocusedTabQueries(chrome) {
  return chrome.tabsQueries.filter((query) => query?.lastFocusedWindow === true);
}

function createStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    get(key, callback) {
      const result = key === null ? { ...data } : { [key]: data[key] };
      callback(result);
    },
    set(value, callback) {
      Object.assign(data, value);
      callback?.();
    },
    remove(key, callback) {
      delete data[key];
      callback?.();
    },
  };
}

function createChrome({ approved = true } = {}) {
  const externalListeners = [];
  const nativePorts = [];
  const nativePortQueue = [];
  const local = createStorage({
    approvedOrigins: approved ? [{ origin: "https://app.example.test", approvedAt: 1 }] : [],
  });
  const session = createStorage();
  const chrome = {
    nativePorts,
    nativePortQueue,
    openPopupCalls: 0,
    storage: { local, session },
    action: {
      openPopup: async () => {
        chrome.openPopupCalls += 1;
      },
    },
    i18n: { getMessage: () => "Unknown provider error" },
    tabsQueryCalls: 0,
    tabsQueries: [],
    currentTabId: null,
    currentTab: null,
    tabsQueryError: null,
    tabsQueryThrow: false,
    tabs: {
      query: (queryInfo, callback) => {
        chrome.tabsQueryCalls += 1;
        chrome.tabsQueries.push(queryInfo);
        if (chrome.tabsQueryThrow) {
          throw new Error("tabs.query failed");
        }
        if (chrome.tabsQueryError) {
          chrome.runtime.lastError = chrome.tabsQueryError;
          callback?.();
          return;
        }
        chrome.runtime.lastError = null;
        const tabs = tabsForQuery(chrome, queryInfo);
        if (typeof callback === "function") callback(tabs);
        return Promise.resolve(tabs);
      },
    },
    runtime: {
      lastError: null,
      onConnect: { addListener: () => {} },
      onConnectExternal: { addListener: (listener) => externalListeners.push(listener) },
      connectNative: () => {
        const port = nativePortQueue.shift();
        if (!port) {
          throw new Error("Native host unavailable");
        }
        nativePorts.push(port);
        return port;
      },
      getManifest: () => ({ version: chrome.manifestVersion || "0.2.12" }),
    },
    connectExternal(port) {
      for (const listener of externalListeners) listener(port);
    },
  };
  return chrome;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, message = "condition was not reached") {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await flush();
  }
  assert.fail(message);
}

function connectExternal(chrome, senderUrl = "https://app.example.test/page", tabId = null) {
  const port = new MockPort();
  port.name = "pedelec-sdk-external";
  port.sender = { url: senderUrl };
  if (tabId != null) {
    port.sender.tab = { id: tabId };
  }
  chrome.connectExternal(port);
  return port;
}

function connectPopup(background) {
  const popup = new MockPort();
  popup.name = "popup";
  background.handlePopupConnect(popup);
  return popup;
}

function lastProviderErrorState(popup) {
  return [...popup.sent].reverse().find((message) => message.type === "provider_error_state");
}

function lastSdkVersionWarningState(popup) {
  return [...popup.sent].reverse().find((message) => message.type === "sdk_version_warning_state");
}

function lastDesktopVersionWarningState(popup) {
  return [...popup.sent].reverse().find((message) => message.type === "desktop_version_warning_state");
}

async function waitForProviderErrorState(popup, expected) {
  await waitFor(() => {
    const message = lastProviderErrorState(popup);
    if (!message) return false;
    if (expected == null) return message.providerError == null;
    return (
      message.providerError?.provider === expected.provider &&
      message.providerError?.message === expected.message
    );
  }, "provider_error_state was not reached");
}

async function waitForSdkVersionWarning(popup, outdated) {
  await waitFor(() => lastSdkVersionWarningState(popup)?.warning?.outdated === outdated, "sdk version warning state was not reached");
}

async function waitForDesktopVersionWarning(popup, outdated) {
  await waitFor(() => lastDesktopVersionWarningState(popup)?.warning?.outdated === outdated, "desktop version warning state was not reached");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emitSdkHello(port, sdkVersion) {
  port.emit({ type: "sdk_hello", sdkVersion });
}

async function runtimeFixture({ approved = true, fullGrant = false, fullInstance = true, backgroundOptions = {} } = {}) {
  const chrome = createChrome({ approved });
  if (fullGrant) chrome.storage.local.data.approvedOrigins[0].runtimeFullAccess = true;
  chrome.activeTab = chrome.currentTab = { id: 9, url: "https://app.example.test/page" };
  chrome.currentTabId = 9;
  const background = createBackground(chrome, { disableReconnect: true, ...backgroundOptions });
  background.start();
  const sdk = connectExternal(chrome, chrome.activeTab.url, 9);
  sdk.emit({ type: "sdk_hello", sdkVersion: "0.2.12", runtimeFullAccess: fullInstance });
  await flush();
  const popup = connectPopup(background);
  await waitFor(() => popup.sent.some((entry) => entry.type === "approval_state"));
  return { chrome, background, sdk, popup };
}

function approvalState(popup) {
  return popup.sent.filter((entry) => entry.type === "approval_state").at(-1)?.approvalState;
}

async function requestRuntimeApproval(fixture, runtimeFullAccess = false) {
  const { sdk, popup, background } = fixture;
  sdk.emit({ type: "create_session", requestId: "runtime-create", channelId: "runtime-channel",
    input: { provider: "codex", runtimeFullAccess } });
  await waitFor(() => background.getPendingApproval() != null);
  await waitFor(() => approvalState(popup)?.pending === true);
  return approvalState(popup);
}

test("Workspace Full Access uses the trusted per-run Native envelope", async () => {
  const fixture = await runtimeFixture({ fullGrant: true });
  const native = new MockPort();
  fixture.chrome.nativePortQueue.push(native);
  fixture.sdk.emit({ type: "workspace_run", requestId: "workspace-full", channelId: "runtime-channel",
    workspaceId: "workspace-full", script: "0", runtimeFullAccess: true,
    nativeRuntimeGrant: { origin: "https://forged.example" } });
  const request = await respondToNativeType(fixture.background, native, "workspace_run", {
    exitCode: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false,
    runtimeFullAccessApplied: true,
  });
  assert.equal(request.runtimeFullAccess, true);
  assert.equal(request.nativeRuntimeGrant.origin, "https://app.example.test");
  assert.equal(request.nativeRuntimeGrant.runtimeFullAccessApproved, true);
  await waitFor(() => fixture.sdk.sent.some((entry) => entry.requestId === "workspace-full"));
  assert.equal(fixture.sdk.sent.find((entry) => entry.requestId === "workspace-full").ok, true);
});

test("legacy grant does not authorize a Full Instance; status reflects both scopes", async () => {
  const { sdk } = await runtimeFixture();
  sdk.emit({ type: "get_approval_status", requestId: "status", channelId: "runtime-channel" });
  await waitFor(() => sdk.sent.some((entry) => entry.requestId === "status"));
  const status = sdk.sent.find((entry) => entry.requestId === "status").result;
  assert.equal(status.approved, false);
  assert.equal(status.agentSessionsApproved, true);
  assert.equal(status.runtimeFullAccessApproved, false);
});

for (const sessionFull of [false, true]) {
  test(`partial approval rejects Full Instance create_session (Session flag ${sessionFull})`, async () => {
    const fixture = await runtimeFixture({ approved: false });
    const target = await requestRuntimeApproval(fixture, sessionFull);
    fixture.popup.emit({ type: "approve_origin", origin: target.origin, approvalId: target.approvalId,
      agentSessions: true, runtimeFullAccess: false });
    await waitFor(() => fixture.sdk.sent.some((entry) => entry.requestId === "runtime-create"));
    assert.equal(fixture.sdk.sent.at(-1).error.code, "CREATE_SESSION_NOT_APPROVED");
    assert.equal(fixture.chrome.storage.local.data.approvedOrigins[0].runtimeFullAccess, false);
    await waitFor(() => approvalState(fixture.popup)?.pending === false);
    assert.equal(approvalState(fixture.popup).approved, false);
    assert.equal(approvalState(fixture.popup).agentSessionsApproved, true);
  });

  test(`both grants authorize Full Instance with Session flag ${sessionFull}`, async () => {
    const fixture = await runtimeFixture({ fullGrant: true });
    const native = new MockPort();
    fixture.chrome.nativePortQueue.push(native);
    fixture.sdk.emit({ type: "create_session", requestId: "create", channelId: "runtime-channel",
      runtimeFullAccessApproved: true, callerOrigin: "https://forged.example.test",
      nativeRuntimeGrant: { version: 1, origin: "https://forged.example.test", instanceId: "stolen" },
      input: { provider: "codex", runtimeFullAccess: sessionFull,
        nativeRuntimeGrant: { origin: "https://forged.example.test" } } });
    const request = await respondToNativeType(fixture.background, native, "create_thread", {
      threadId: "full-thread", workspaceId: "workspace-full", explicitModelConfigApplied: true,
      runtimeFullAccessApplied: sessionFull,
    });
    assert.equal(request.runtimeFullAccess, sessionFull);
    assert.equal(request.nativeRuntimeGrant?.runtimeFullAccessApproved, sessionFull ? true : undefined);
    assert.equal(request.callerOrigin, "https://app.example.test");
    if (sessionFull) {
      assert.equal(request.nativeRuntimeGrant.instanceRequested, true);
      assert.equal(request.nativeRuntimeGrant.origin, "https://app.example.test");
      assert.notEqual(request.nativeRuntimeGrant.instanceId, "stolen");
    }
    await respondToNativeType(fixture.background, native, "subscribe_thread", {
      snapshot: { threadId: "full-thread", status: "idle", latestSeq: 0 },
      workspace: { workspaceId: "workspace-full", path: null },
    });
    await waitFor(() => fixture.sdk.sent.some((entry) => entry.requestId === "create"));
    const response = fixture.sdk.sent.find((entry) => entry.requestId === "create");
    assert.equal(response.ok, true);
    assert.equal(response.result.runtimeFullAccessApplied, sessionFull);
  });
}

test("a Standard Instance cannot elevate a Session even with both Origin grants", async () => {
  const { sdk, background } = await runtimeFixture({ fullGrant: true, fullInstance: false });
  sdk.emit({ type: "create_session", requestId: "invalid", channelId: "runtime-channel",
    input: { runtimeFullAccess: true, runtimeFullAccessApproved: true } });
  await waitFor(() => sdk.sent.some((entry) => entry.requestId === "invalid"));
  assert.equal(sdk.sent.at(-1).error.code, "CREATE_SESSION_NOT_APPROVED");
  assert.equal(background.getPendingApproval(), null);
});

test("first Hello fixes the Port requirement; duplicate Hello cannot upgrade a Standard Instance", async () => {
  const { sdk } = await runtimeFixture({ fullGrant: true, fullInstance: false });
  sdk.emit({ type: "sdk_hello", sdkVersion: "0.2.12", runtimeFullAccess: true });
  sdk.emit({ type: "create_session", requestId: "invalid", channelId: "runtime-channel",
    input: { runtimeFullAccess: true } });
  await waitFor(() => sdk.sent.some((entry) => entry.requestId === "invalid"));
  assert.equal(sdk.sent.at(-1).error.code, "CREATE_SESSION_NOT_APPROVED");
});

test("same Origin Standard and Full Instances have independent approval status", async () => {
  const { chrome, sdk, popup } = await runtimeFixture();
  const standard = connectExternal(chrome, chrome.activeTab.url, 9);
  standard.emit({ type: "sdk_hello", sdkVersion: "0.2.12" });
  for (const port of [sdk, standard]) {
    port.emit({ type: "get_approval_status", requestId: "status", channelId: "channel" });
  }
  await waitFor(() => [sdk, standard].every((port) => port.sent.some((entry) => entry.requestId === "status")));
  assert.equal(sdk.sent.find((entry) => entry.requestId === "status").result.approved, false);
  assert.equal(standard.sent.find((entry) => entry.requestId === "status").result.approved, true);
  await waitFor(() => approvalState(popup)?.runtimeFullAccess === false);
});

for (const competitor of ["port", "channel", "origin"]) {
  test(`pending approval cannot mix a different ${competitor}`, async () => {
    const fixture = await runtimeFixture({ approved: false });
    const target = await requestRuntimeApproval(fixture);
    const other = competitor === "channel" ? fixture.sdk : connectExternal(fixture.chrome,
      competitor === "origin" ? "https://other.example.test" : fixture.chrome.activeTab.url, 9);
    other.emit({ type: "create_session", requestId: "competing", channelId: competitor === "channel" ? "other" : "runtime-channel",
      input: {} });
    await waitFor(() => other.sent.some((entry) => entry.requestId === "competing"));
    assert.equal(other.sent.find((entry) => entry.requestId === "competing").ok, false);
    assert.equal(fixture.background.getPendingApproval().approvalId, target.approvalId);
    assert.equal(fixture.background.getPendingApproval().requestCount, 1);
  });
}

test("pending target wins over the active tab and rejects forged/stale popup approvals", async () => {
  const fixture = await runtimeFixture({ approved: false });
  const target = await requestRuntimeApproval(fixture);
  fixture.chrome.activeTab = { id: 30, url: "https://other.example.test" };
  for (const message of [
    { origin: "https://other.example.test", approvalId: target.approvalId },
    { origin: target.origin, approvalId: "stale" },
    { origin: target.origin },
  ]) {
    fixture.popup.emit({ type: "approve_origin", agentSessions: true, runtimeFullAccess: true, ...message });
    await flush();
    assert.deepEqual(fixture.chrome.storage.local.data.approvedOrigins, []);
  }
  assert.equal(fixture.background.getPendingApproval().approvalId, target.approvalId);
  fixture.popup.emit({ type: "reject_pending_approval", approvalId: target.approvalId });
  await waitFor(() => fixture.sdk.sent.some((entry) => entry.requestId === "runtime-create"));
  assert.equal(fixture.sdk.sent.at(-1).error.code, "APPROVAL_REJECTED");
});

test("approving both grants replays the pending request through Native mode confirmation", async () => {
  const fixture = await runtimeFixture({ approved: false });
  const target = await requestRuntimeApproval(fixture, true);
  const native = new MockPort();
  fixture.chrome.nativePortQueue.push(native);
  fixture.popup.emit({ type: "approve_origin", origin: target.origin, approvalId: target.approvalId,
    agentSessions: true, runtimeFullAccess: true });
  await respondToNativeType(fixture.background, native, "create_thread", {
    threadId: "approved-full", workspaceId: "w", explicitModelConfigApplied: true, runtimeFullAccessApplied: true,
  });
  await respondToNativeType(fixture.background, native, "subscribe_thread", {
    snapshot: { threadId: "approved-full", status: "idle", latestSeq: 0 }, workspace: { workspaceId: "w", path: null },
  });
  await waitFor(() => fixture.sdk.sent.some((entry) => entry.requestId === "runtime-create"));
  assert.equal(fixture.sdk.sent.at(-1).result.runtimeFullAccessApplied, true);
});

for (const acknowledgment of [undefined, false]) {
  test(`Full Access rejects Native acknowledgment ${acknowledgment} and aborts setup`, async () => {
    const fixture = await runtimeFixture({ fullGrant: true });
    const native = new MockPort();
    fixture.chrome.nativePortQueue.push(native);
    fixture.sdk.emit({ type: "create_session", requestId: "create", channelId: "channel", input: { runtimeFullAccess: true } });
    await respondToNativeType(fixture.background, native, "create_thread", {
      threadId: "unconfirmed", workspaceId: "w", explicitModelConfigApplied: true, runtimeFullAccessApplied: acknowledgment,
    });
    await respondToNativeType(fixture.background, native, "abort_session_setup", {});
    await waitFor(() => fixture.sdk.sent.some((entry) => entry.requestId === "create"));
    assert.equal(fixture.sdk.sent.at(-1).ok, false);
    assert.equal(native.sent.some((entry) => entry.type === "subscribe_thread"), false);
    assert.equal(fixture.background.getActiveThreadCount(), 0);
  });
}

for (const type of ["revoke_runtime_full_access", "revoke_origin"]) {
  test(`${type} persists correct grants and notifies Native for the verified Origin`, async () => {
    const fixture = await runtimeFixture({ fullGrant: true });
    const target = approvalState(fixture.popup);
    const native = new MockPort();
    fixture.chrome.nativePortQueue.push(native);
    fixture.popup.emit({ type, origin: target.origin, approvalId: target.approvalId });
    const request = await respondToNativeType(fixture.background, native, "revoke_runtime_full_access", { revoked: true });
    assert.equal(request.callerOrigin, target.origin);
    const records = fixture.chrome.storage.local.data.approvedOrigins;
    assert.equal(records.length, type === "revoke_origin" ? 0 : 1);
    if (records.length) assert.equal(records[0].runtimeFullAccess, false);
    await waitFor(() => fixture.chrome.storage.local.data.runtimeFullAccessRevocations.length === 0);
  });
}

test("a disconnected Full Instance cannot transfer its pending approval to a replacement Port", async () => {
  const fixture = await runtimeFixture({ approved: false });
  const old = await requestRuntimeApproval(fixture);
  fixture.sdk.disconnect();
  assert.equal(fixture.background.getPendingApproval(), null);
  const replacement = connectExternal(fixture.chrome, fixture.chrome.activeTab.url, 9);
  replacement.emit({ type: "sdk_hello", sdkVersion: "0.2.12", runtimeFullAccess: true });
  replacement.emit({ type: "create_session", requestId: "replacement", channelId: "runtime-channel", input: {} });
  await waitFor(() => fixture.background.getPendingApproval() != null);
  await waitFor(() => approvalState(fixture.popup)?.approvalId !== old.approvalId);
  fixture.popup.emit({ type: "approve_origin", origin: old.origin, approvalId: old.approvalId, runtimeFullAccess: true });
  await flush();
  assert.deepEqual(fixture.chrome.storage.local.data.approvedOrigins, []);
  assert.notEqual(fixture.background.getPendingApproval().approvalId, old.approvalId);
});

test("unacknowledged revocation survives restart and is retried before SDK Native actions", async () => {
  const fixture = await runtimeFixture({ fullGrant: true });
  const target = approvalState(fixture.popup);
  fixture.popup.emit({ type: "revoke_runtime_full_access", origin: target.origin, approvalId: target.approvalId });
  await waitFor(() => fixture.chrome.storage.local.data.runtimeFullAccessRevocations?.length === 1);
  await flush();
  const restored = createBackground(fixture.chrome, { disableReconnect: true });
  const sdk = new MockPort();
  sdk.name = "pedelec-sdk-external";
  sdk.sender = { url: target.origin };
  restored.handleSdkExternalConnect(sdk);
  const native = new MockPort();
  fixture.chrome.nativePortQueue.push(native);
  sdk.emit({ type: "open_workspace", requestId: "after-restart", channelId: "channel" });
  await respondToNativeType(restored, native, "revoke_runtime_full_access", { revoked: true });
  await respondToNativeType(restored, native, "open_workspace", { workspace: null });
  await waitFor(() => sdk.sent.some((entry) => entry.requestId === "after-restart"));
  assert.equal(native.sent[0].type, "revoke_runtime_full_access");
  assert.equal(sdk.sent.at(-1).ok, true);
});

test("revocation racing a Native create invalidates the acknowledgment and aborts the thread", async () => {
  const fixture = await runtimeFixture({ fullGrant: true });
  const native = new MockPort();
  fixture.chrome.nativePortQueue.push(native);
  fixture.sdk.emit({ type: "create_session", requestId: "racing", channelId: "channel", input: { runtimeFullAccess: true } });
  await waitFor(() => native.sent.some((entry) => entry.type === "create_thread"));
  const target = approvalState(fixture.popup);
  fixture.popup.emit({ type: "revoke_runtime_full_access", origin: target.origin, approvalId: target.approvalId });
  await respondToNativeType(fixture.background, native, "revoke_runtime_full_access", { revoked: true });
  await respondToNativeType(fixture.background, native, "create_thread", {
    threadId: "racing-thread", workspaceId: "w", explicitModelConfigApplied: true, runtimeFullAccessApplied: true,
  });
  await respondToNativeType(fixture.background, native, "abort_session_setup", {});
  await waitFor(() => fixture.sdk.sent.some((entry) => entry.requestId === "racing"));
  assert.equal(fixture.sdk.sent.at(-1).ok, false);
  assert.equal(fixture.background.getActiveThreadCount(), 0);
});

for (const finish of ["close", "timeout"]) {
  test(`Full Instance approval ${finish} preserves rejection behavior`, async () => {
    const fixture = await runtimeFixture({ approved: false, backgroundOptions: { approvalTimeoutMs: 20 } });
    await requestRuntimeApproval(fixture);
    if (finish === "close") fixture.popup.disconnect();
    else await delay(30);
    await waitFor(() => fixture.sdk.sent.some((entry) => entry.requestId === "runtime-create"));
    assert.equal(fixture.sdk.sent.at(-1).error.code, finish === "close" ? "APPROVAL_REJECTED" : "APPROVAL_TIMEOUT");
    assert.equal(fixture.background.getPendingApproval(), null);
  });
}

test("Native revocation timeout keeps the retry durable and releases the request", async () => {
  const fixture = await runtimeFixture({ fullGrant: true, backgroundOptions: { runtimeRevocationTimeoutMs: 10 } });
  const native = new MockPort();
  fixture.chrome.nativePortQueue.push(native);
  const target = approvalState(fixture.popup);
  fixture.popup.emit({ type: "revoke_runtime_full_access", origin: target.origin, approvalId: target.approvalId });
  await waitFor(() => native.sent.some((entry) => entry.type === "revoke_runtime_full_access"));
  await delay(20);
  assert.equal(fixture.background.getNativeRequestCount(), 0);
  assert.deepEqual(fixture.chrome.storage.local.data.runtimeFullAccessRevocations, [target.origin]);
  assert.match(fixture.background.getState().error, /timed out/);
});

test("a queued revocation for a different Origin does not block this Origin's Sandbox work", async () => {
  const fixture = await runtimeFixture({ fullInstance: false });
  fixture.chrome.storage.local.data.runtimeFullAccessRevocations = ["https://other.example.test"];
  const native = new MockPort();
  fixture.chrome.nativePortQueue.push(native);
  fixture.sdk.emit({ type: "open_workspace", requestId: "unrelated", channelId: "channel" });
  await waitFor(() => native.sent.some((entry) => entry.type === "revoke_runtime_full_access"));
  const revocation = native.sent.find((entry) => entry.type === "revoke_runtime_full_access");
  fixture.background.handleNativeMessage({ type: "response", requestId: revocation.requestId, ok: false,
    error: { code: "UNSUPPORTED", message: "Old Native" } });
  await respondToNativeType(fixture.background, native, "open_workspace", { workspace: null });
  await waitFor(() => fixture.sdk.sent.some((entry) => entry.requestId === "unrelated"));
  assert.equal(fixture.sdk.sent.at(-1).ok, true);
  assert.deepEqual(fixture.chrome.storage.local.data.runtimeFullAccessRevocations, ["https://other.example.test"]);
});

test("revoking a legacy Agent Sessions grant does not require new Native support", async () => {
  const fixture = await runtimeFixture({ fullInstance: false });
  const target = approvalState(fixture.popup);
  fixture.popup.emit({ type: "revoke_origin", origin: target.origin, approvalId: target.approvalId });
  await waitFor(() => fixture.chrome.storage.local.data.approvedOrigins.length === 0);
  assert.deepEqual(fixture.chrome.storage.local.data.runtimeFullAccessRevocations, []);
  assert.equal(fixture.background.getState().error, null);
});

test("a forged popup sender cannot receive state or change grants", async () => {
  const fixture = await runtimeFixture({ approved: false });
  const fake = new MockPort();
  fake.name = "popup";
  fake.sender = { id: "external", url: "https://app.example.test" };
  fixture.background.handlePopupConnect(fake);
  fake.emit({ type: "approve_origin", origin: "https://app.example.test", runtimeFullAccess: true });
  await flush();
  assert.deepEqual(fake.sent, []);
  assert.deepEqual(fixture.chrome.storage.local.data.approvedOrigins, []);
});

async function respondToNativeType(background, nativePort, type, result, ok = true) {
  await waitFor(() => nativePort.sent.some((message) => message.type === type), `${type} was not sent`);
  const request = [...nativePort.sent].reverse().find((message) => message.type === type);
  background.handleNativeMessage({
    type: "response",
    requestId: request.requestId,
    ok,
    result: ok ? result : undefined,
    error: ok ? result : undefined,
  });
  await flush();
  return request;
}

function storedProviderError(chrome, tabId) {
  return chrome.storage.session.data.providerErrorByTab?.[String(tabId)] || null;
}

async function waitForStoredTabError(chrome, tabId, expected) {
  await waitFor(() => {
    const value = storedProviderError(chrome, tabId);
    if (expected == null) return value == null;
    return value?.provider === expected.provider && value?.message === expected.message;
  }, `stored provider error for tab ${tabId} was not reached`);
}

function providerErrorEvent(threadId, provider = "codex", message = "provider failed", seq = 1) {
  return {
    type: "error",
    source: "provider",
    threadId,
    provider,
    seq,
    error: { code: "PROVIDER_ERROR", message },
  };
}

function subscriptionRequests(nativePort, threadId = null) {
  return nativePort.sent.filter((message) =>
    message.type === "subscribe_thread" && (threadId == null || message.threadId === threadId)
  );
}

function emitPageActivity(port, active) {
  port.emit({ type: "page_activity", active });
}

async function respondToNative(background, nativePort, result, minimumMessageCount = 1) {
  await waitFor(() => nativePort.sent.length >= minimumMessageCount, "native request was not sent");
  const request = nativePort.sent.at(-1);
  let normalizedResult = result;
  if (request.type === "create_thread" && result && typeof result === "object" && !Array.isArray(result) &&
      typeof result.threadId === "string") {
    normalizedResult = {
      explicitModelConfigApplied: true,
      workspaceId: result.workspaceId ?? `workspace-${result.threadId}`,
      workspacePath: result.workspacePath ?? null,
      ...result,
    };
  } else if (request.type === "subscribe_thread" && result && typeof result === "object" &&
      result.snapshot && !result.workspace) {
    normalizedResult = {
      ...result,
      workspace: {
        workspaceId: `workspace-${result.snapshot.threadId}`,
        path: null,
      },
    };
  }
  background.handleNativeMessage({
    type: "response",
    requestId: request.requestId,
    ok: true,
    result: normalizedResult,
  });
  await flush();
  return request;
}

async function createSdkSession(background, sdkPort, nativePort, sessionId, autoEndOnDisconnect = true, channelId = "channel_a") {
  const requestId = `create_${sessionId}`;
  const minimumMessageCount = nativePort.sent.length + 1;
  sdkPort.emit({
    channelId,
    requestId,
    type: "create_session",
    input: { provider: "codex", autoEndOnDisconnect },
  });
  await respondToNative(background, nativePort, { threadId: sessionId }, minimumMessageCount);
  await respondToNative(background, nativePort, {
    snapshot: { threadId: sessionId, status: "idle", latestSeq: 0 },
  }, minimumMessageCount + 1);
  await waitFor(() => sdkPort.sent.some((message) => message.requestId === requestId));
  return sdkPort.sent.find((message) => message.requestId === requestId);
}

test("create_session does not forward the removed workspace path input", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({
    channelId: "channel_a",
    requestId: "create_custom",
    type: "create_session",
    input: {
      provider: "codex",
      autoEndOnDisconnect: true,
    },
  });
  const nativeCreate = await respondToNative(background, native, { threadId: "thread_custom" });
  assert.equal(nativeCreate.workspace, undefined);

  await respondToNative(background, native, {
    snapshot: { threadId: "thread_custom", status: "idle", latestSeq: 0 },
  }, 2);
  await waitFor(() => sdk.sent.some((message) => message.requestId === "create_custom"));

  const defaultSdk = connectExternal(chrome);
  defaultSdk.emit({
    channelId: "channel_b",
    requestId: "create_default",
    type: "create_session",
    input: { provider: "codex" },
  });
  const nativeDefault = await respondToNative(background, native, { threadId: "thread_default" }, 3);
  assert.equal(nativeDefault.workspace, undefined);
  assert.equal(nativeDefault.model, undefined);
  await respondToNative(background, native, {
    snapshot: { threadId: "thread_default", status: "idle", latestSeq: 0 },
  }, 4);
});

test("create_session forwards profile and explicit model effort configuration", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({
    channelId: "channel_a",
    requestId: "create_effort",
    type: "create_session",
    input: { provider: "codex", model: "explicit-model", effort: "max" },
  });
  const nativeCreate = await respondToNative(background, native, {
    threadId: "thread_effort",
    explicitModelConfigApplied: true,
  });
  assert.equal(nativeCreate.effortLevel, undefined);
  assert.equal(nativeCreate.model, "explicit-model");
  assert.equal(nativeCreate.effort, "max");
  await respondToNative(background, native, {
    snapshot: { threadId: "thread_effort", status: "idle", latestSeq: 0 },
  }, 2);
  await waitFor(() => sdk.sent.some((message) => message.requestId === "create_effort"));
  const response = sdk.sent.find((message) => message.requestId === "create_effort");
  assert.deepEqual(response.result, {
    sessionId: "thread_effort",
    workspace: { workspaceId: "workspace-thread_effort", path: null },
    explicitModelConfigApplied: true,
  });
});

test("SDK settings projection strips provider settings and effort args", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "settings_projection", type: "get_settings" });
  const request = await respondToNative(background, native, {
    defaultProvider: "codex",
    defaultModels: { codex: "future-model" },
    providerSettings: { codex: { effortsArgs: { default: ["-m", "secret-model"] } } },
    futureField: true,
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "settings_projection"));
  const response = sdk.sent.find((message) => message.requestId === "settings_projection");
  assert.deepEqual(response.result, { defaultProvider: "codex" });
  assert.equal(request.type, "get_settings");
});

test("SDK provider projection forwards isDefault", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "providers_default", type: "list_providers" });
  const request = await respondToNativeType(background, native, "list_providers", [
    { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
  ]);
  await waitFor(() => sdk.sent.some((message) => message.requestId === "providers_default"));

  assert.equal(request.type, "list_providers");
  assert.deepEqual(sdk.sent.find((message) => message.requestId === "providers_default").result, [
    { name: "Codex", code: "codex", available: true, isDefault: true, error: null },
  ]);
});

test("SDK provider projection accepts legacy providers and does not leak extra metadata", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "providers_legacy", type: "list_providers" });
  await respondToNativeType(background, native, "list_providers", [
    {
      name: "Codex",
      code: "codex",
      available: true,
      error: null,
      futureField: true,
      scanned: true,
      version: "1.0.0",
      path: "C:\\providers\\codex.exe",
      providerSettings: { credentials: "secret" },
    },
  ]);
  await waitFor(() => sdk.sent.some((message) => message.requestId === "providers_legacy"));

  assert.equal(sdk.sent.find((message) => message.requestId === "providers_legacy").ok, true);
  assert.deepEqual(sdk.sent.find((message) => message.requestId === "providers_legacy").result, [
    { name: "Codex", code: "codex", available: true, error: null },
  ]);
});

test("SDK provider projection does not forward an invalid isDefault value", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "providers_invalid_default", type: "list_providers" });
  await respondToNativeType(background, native, "list_providers", [
    { name: "Codex", code: "codex", available: true, isDefault: "yes", error: null },
  ]);
  await waitFor(() => sdk.sent.some((message) => message.requestId === "providers_invalid_default"));

  assert.equal(sdk.sent.find((message) => message.requestId === "providers_invalid_default").ok, true);
  assert.deepEqual(sdk.sent.find((message) => message.requestId === "providers_invalid_default").result, [
    { name: "Codex", code: "codex", available: true, error: null },
  ]);
});

test("approved open_workspace forwards the origin and projects a Workspace capability", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "open_path", type: "open_workspace", callerSdkVersion: "mock-sdk" });
  const request = await respondToNative(background, native, {
    workspace: { workspaceId: "workspace_custom", path: "C:\\workspace\\project" },
  });
  assert.deepEqual(
    { type: request.type, callerOrigin: request.callerOrigin, callerSdkVersion: request.callerSdkVersion },
    { type: "open_workspace", callerOrigin: "https://app.example.test", callerSdkVersion: "mock-sdk" },
  );
  await waitFor(() => sdk.sent.some((message) => message.requestId === "open_path"));
  assert.deepEqual(sdk.sent.find((message) => message.requestId === "open_path").result, {
    workspace: { workspaceId: "workspace_custom", path: "C:\\workspace\\project" },
  });
  assert.deepEqual(background.getState().events, []);
  assert.equal(background.getState().error, null);
});

test("Workspace Deno Module setup and run requests preserve origin and strip artifacts", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  const uploadNative = new MockPort();
  const runNative = new MockPort();
  chrome.nativePortQueue.push(native, uploadNative, runNative);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({
    channelId: "channel_a",
    requestId: "workspace_prepare",
    type: "prepare_workspace_deno_modules",
    workspaceId: "workspace_custom",
    moduleNames: ["scene-tools"],
  });
  const prepareRequest = await respondToNativeType(
    background,
    native,
    "prepare_workspace_deno_modules",
    { missingModuleNames: ["scene-tools"] },
  );
  assert.deepEqual(
    {
      callerOrigin: prepareRequest.callerOrigin,
      workspaceId: prepareRequest.workspaceId,
      moduleNames: prepareRequest.moduleNames,
      runtimeSource: prepareRequest.runtimeSource,
    },
    {
      callerOrigin: "https://app.example.test",
      workspaceId: "workspace_custom",
      moduleNames: ["scene-tools"],
      runtimeSource: undefined,
    },
  );

  sdk.emit({
    channelId: "channel_a",
    requestId: "workspace_upload",
    type: "create_workspace_deno_module_upload",
    workspaceId: "workspace_custom",
    moduleName: "scene-tools",
    expectedSizeBytes: 128,
    runtimeSource: "must-not-forward",
  });
  const uploadRequest = await respondToNativeType(
    background,
    uploadNative,
    "create_workspace_deno_module_upload",
    { uploadId: "dmp_1", uploadUrl: "http://127.0.0.1:1/deno-modules/dmp_1", token: "t" },
  );
  assert.deepEqual(
    {
      callerOrigin: uploadRequest.callerOrigin,
      workspaceId: uploadRequest.workspaceId,
      moduleName: uploadRequest.moduleName,
      expectedSizeBytes: uploadRequest.expectedSizeBytes,
      runtimeSource: uploadRequest.runtimeSource,
    },
    {
      callerOrigin: "https://app.example.test",
      workspaceId: "workspace_custom",
      moduleName: "scene-tools",
      expectedSizeBytes: 128,
      runtimeSource: undefined,
    },
  );

  sdk.emit({
    channelId: "channel_a",
    requestId: "workspace_run_modules",
    type: "workspace_run",
    workspaceId: "workspace_custom",
    script: "import 'scene-tools';",
    denoModules: ["scene-tools"],
  });
  const runRequest = await respondToNativeType(
    background,
    runNative,
    "workspace_run",
    { exitCode: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false },
  );
  assert.deepEqual(
    {
      callerOrigin: runRequest.callerOrigin,
      workspaceId: runRequest.workspaceId,
      script: runRequest.script,
      denoModules: runRequest.denoModules,
    },
    {
      callerOrigin: "https://app.example.test",
      workspaceId: "workspace_custom",
      script: "import 'scene-tools';",
      denoModules: ["scene-tools"],
    },
  );
});

test("workspace file transfer forwards workspace identity without a session", async () => {
  const chrome = createChrome();
  const uploadNative = new MockPort();
  const downloadNative = new MockPort();
  chrome.nativePortQueue.push(uploadNative, downloadNative);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({
    channelId: "channel_a",
    requestId: "workspace_file_upload",
    type: "create_workspace_file_upload",
    workspaceId: "workspace_custom",
    filename: "photo.png",
    sizeBytes: 4,
    mimeType: "image/png",
    targetPath: "references/photo.png",
    sessionId: "must-not-forward",
    threadId: "must-not-forward",
  });
  const uploadRequest = await respondToNativeType(
    background,
    uploadNative,
    "create_workspace_file_upload",
    { uploadId: "upl_1", uploadUrl: "http://127.0.0.1:1/uploads/upl_1", token: "t" },
  );
  assert.deepEqual(
    {
      callerOrigin: uploadRequest.callerOrigin,
      workspaceId: uploadRequest.workspaceId,
      filename: uploadRequest.filename,
      sizeBytes: uploadRequest.sizeBytes,
      mimeType: uploadRequest.mimeType,
      targetPath: uploadRequest.targetPath,
      sessionId: uploadRequest.sessionId,
      threadId: uploadRequest.threadId,
    },
    {
      callerOrigin: "https://app.example.test",
      workspaceId: "workspace_custom",
      filename: "photo.png",
      sizeBytes: 4,
      mimeType: "image/png",
      targetPath: "references/photo.png",
      sessionId: undefined,
      threadId: undefined,
    },
  );

  sdk.emit({
    channelId: "channel_a",
    requestId: "workspace_file_download",
    type: "create_workspace_file_download",
    workspaceId: "workspace_other",
    path: "README.md",
    sessionId: "must-not-forward",
  });
  await waitFor(() => downloadNative.sent.length === 1);
  assert.equal(downloadNative.sent[0].type, "create_workspace_file_download");
  assert.equal(downloadNative.sent[0].path, "README.md");
  assert.equal(downloadNative.sent[0].threadId, undefined);
  assert.equal(downloadNative.sent[0].sessionId, undefined);
  background.handleNativeMessage({
    type: "response",
    requestId: downloadNative.sent[0].requestId,
    ok: false,
    error: { code: "WORKSPACE_ACCESS_DENIED", message: "workspace is not accessible to this caller" },
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "workspace_file_download"));
  const denied = sdk.sent.find((message) => message.requestId === "workspace_file_download");
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "WORKSPACE_ACCESS_DENIED");
});

test("unapproved workspace file upload waits for origin approval", async () => {
  const chrome = createChrome({ approved: false });
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { approvalTimeoutMs: 1000, disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({
    channelId: "channel_a",
    requestId: "workspace_file_approval",
    type: "create_workspace_file_upload",
    workspaceId: "workspace_custom",
    filename: "hello.txt",
    sizeBytes: 1,
    mimeType: "text/plain",
  });
  await waitFor(() => background.getPendingApproval()?.requestCount === 1);
  assert.equal(native.sent.length, 0);

  const popup = new MockPort();
  popup.name = "popup";
  background.handlePopupConnect(popup);
  popup.emit({ type: "approve_origin", origin: "https://app.example.test" });
  const request = await respondToNative(background, native, {
    uploadId: "upl_1",
    uploadUrl: "http://127.0.0.1:1/uploads/upl_1",
    token: "t",
  });
  assert.equal(request.type, "create_workspace_file_upload");
  assert.equal(request.threadId, undefined);
  assert.equal(request.workspaceId, "workspace_custom");
  await waitFor(() => sdk.sent.some((message) => message.requestId === "workspace_file_approval"));
});

test("open_workspace picker cancellation is forwarded as a successful null result", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "open_cancel", type: "open_workspace" });
  await waitFor(() => native.sent.length === 1);
  assert.equal(background.getNativeRequestCount(), 1);
  assert.equal(native.disconnectCount, 0);
  await respondToNative(background, native, { workspace: null });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "open_cancel"));
  const response = sdk.sent.find((message) => message.requestId === "open_cancel");
  assert.equal(response.ok, true);
  assert.deepEqual(response.result, { workspace: null });
  assert.equal(native.disconnectCount, 1);
});

test("unapproved open_workspace enters approval and replays after approval", async () => {
  const chrome = createChrome({ approved: false });
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { approvalTimeoutMs: 1000, disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "open_approval", type: "open_workspace" });
  await waitFor(() => background.getPendingApproval()?.requestCount === 1);
  assert.equal(native.sent.length, 0);

  const popup = new MockPort();
  popup.name = "popup";
  background.handlePopupConnect(popup);
  popup.emit({ type: "approve_origin", origin: "https://app.example.test" });
  const request = await respondToNative(background, native, { workspace: null });
  assert.equal(request.type, "open_workspace");
  assert.equal(request.callerOrigin, "https://app.example.test");
  await waitFor(() => sdk.sent.some((message) => message.requestId === "open_approval"));
});

test("open_workspace native failures are returned as SDK errors without changing extension state", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "open_failed", type: "open_workspace" });
  await waitFor(() => native.sent.length === 1);
  const request = native.sent[0];
  background.handleNativeMessage({
    type: "response",
    requestId: request.requestId,
    ok: false,
    error: { code: "DIRECTORY_PICKER_FAILED", message: "dialog failed" },
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "open_failed"));
  const response = sdk.sent.find((message) => message.requestId === "open_failed");
  assert.equal(response.ok, false);
  assert.equal(response.error.code, "DIRECTORY_PICKER_FAILED");
  assert.deepEqual(background.getState().events, []);
  assert.equal(background.getState().error, null);
});

test("create_session forwards SDK version metadata separately from consumer input", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({
    channelId: "channel_a",
    requestId: "create_version",
    type: "create_session",
    callerSdkVersion: "mock-sdk-version",
    input: {
      provider: "codex",
    },
  });
  const request = await respondToNative(background, native, { threadId: "thread_version" });
  assert.equal(request.callerSdkVersion, "mock-sdk-version");
  assert.equal(request.workspace, undefined);
  await respondToNative(background, native, {
    snapshot: { threadId: "thread_version", status: "idle", latestSeq: 0 },
  }, 2);
});

test("legacy pick_sandbox_folder SDK request is rejected", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "pick_old", type: "pick_sandbox_folder" });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "pick_old"));
  const response = sdk.sent.find((message) => message.requestId === "pick_old");
  assert.equal(response.ok, false);
  assert.equal(native.sent.length, 0);
});

test("native idle shutdown is preserved and the next SDK request reconnects lazily", async () => {
  const chrome = createChrome();
  const nativeA = new MockPort();
  const nativeB = new MockPort();
  chrome.nativePortQueue.push(nativeA, nativeB);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({ channelId: "channel_a", requestId: "approval_a", type: "get_approval_status" });
  await respondToNative(background, nativeA, { connected: true });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "approval_a"));
  assert.equal(nativeA.disconnectCount, 1);
  assert.equal(background.getState().connected, false);

  sdk.emit({ channelId: "channel_a", requestId: "approval_b", type: "get_approval_status" });
  await respondToNative(background, nativeB, { connected: true });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "approval_b"));
  assert.equal(chrome.nativePorts.length, 2);
});

test("a replacement external Port still enforces origin approval", async () => {
  const chrome = createChrome({ approved: false });
  const background = createBackground(chrome, { approvalTimeoutMs: 50, disableReconnect: true });
  background.start();

  const portA = connectExternal(chrome);
  portA.emit({ channelId: "channel_a", requestId: "settings_a", type: "get_settings" });
  await waitFor(() => background.getPendingApproval()?.origin === "https://app.example.test");
  assert.equal(chrome.nativePorts.length, 0);
  portA.disconnect();
  assert.equal(background.getPendingApproval(), null);

  const portB = connectExternal(chrome);
  portB.emit({ channelId: "channel_b", requestId: "settings_b", type: "get_settings" });
  await waitFor(() => background.getPendingApproval()?.requestCount === 1);
  assert.equal(chrome.nativePorts.length, 0);
  portB.disconnect();
});

test("disconnecting an SDK Port removes its route and auto-ends the default session", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  await createSdkSession(background, sdk, native, "thread_auto_end", true);
  assert.equal(background.getSdkRouteCount(), 1);
  sdk.disconnect();
  await waitFor(() => native.sent.some((message) => message.type === "end_thread"));
  await respondToNative(background, native, {});
  await waitFor(() => background.getSdkRouteCount() === 0 && background.getActiveThreadCount() === 0);
});

test("autoEndOnDisconnect false keeps the native session but requires explicit resume", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const portA = connectExternal(chrome);

  await createSdkSession(background, portA, native, "thread_resume", false);
  portA.disconnect();
  await flush();
  assert.equal(background.getSdkRouteCount(), 0);
  assert.equal(background.getActiveThreadCount(), 1);

  const portB = connectExternal(chrome);
  const nativeMessagesBeforeResume = native.sent.length;
  portB.emit({ channelId: "channel_b", requestId: "resume_1", type: "resume_session", sessionId: "thread_resume" });
  await respondToNative(background, native, {
    duplicate: true,
    snapshot: { threadId: "thread_resume", status: "idle", latestSeq: 0 },
  }, nativeMessagesBeforeResume + 1);
  await waitFor(() => portB.sent.some((message) => message.requestId === "resume_1"));
  assert.equal(background.getSdkRouteCount(), 1);

  background.dispatchSdkThreadEvent({ threadId: "thread_resume", type: "assistant_delta", seq: 1, text: "res" });
  assert.deepEqual(portB.sent.at(-1), {
    channelId: "channel_b",
    sessionId: "thread_resume",
    seq: 1,
    type: "chat_delta",
    text: "res",
  });

  background.dispatchSdkThreadEvent({ threadId: "thread_resume", type: "assistant_message", seq: 2, text: "resumed" });
  assert.deepEqual(portB.sent.at(-1), {
    channelId: "channel_b",
    sessionId: "thread_resume",
    seq: 2,
    type: "chat_message",
    text: "resumed",
  });
});

test("reactivate_session subscribes before Core resume and dispatches idle before resolving", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({
    channelId: "channel_a",
    requestId: "reactivate_order",
    type: "reactivate_session",
    sessionId: "thread_reactivate_order",
    autoEndOnDisconnect: false,
  });

  const subscribe = await respondToNative(background, native, {
    duplicate: true,
    snapshot: { threadId: "thread_reactivate_order", status: "ended", latestSeq: 4 },
  });
  assert.equal(subscribe.type, "subscribe_thread");
  await waitFor(() => native.sent.some((message) => message.type === "resume_thread"));
  const resume = native.sent.find((message) => message.type === "resume_thread");
  assert.deepEqual(native.sent.slice(-2).map((message) => message.type), ["subscribe_thread", "resume_thread"]);

  await respondToNative(background, native, {
    snapshot: { threadId: "thread_reactivate_order", status: "idle", latestSeq: 5 },
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "reactivate_order"));
  const response = sdk.sent.find((message) => message.requestId === "reactivate_order");
  assert.equal(response.ok, true);
  assert.equal(response.result.autoEndOnDisconnect, false);
  assert.equal(sdk.sent.find((message) => message.type === "session_snapshot")?.snapshot.status, "ended");
  assert.equal(sdk.sent.filter((message) => message.type === "session_snapshot").at(-1).snapshot.status, "idle");
  assert.equal(resume.threadId, "thread_reactivate_order");
  assert.equal(background.getSdkRouteCount(), 1);
  assert.equal(background.getActiveThreadCount(), 1);
});

async function createSdkSessionWithDenoModules(background, sdkPort, nativePort, sessionId, autoEndOnDisconnect = true) {
  const requestId = `create_${sessionId}`;
  const minimumMessageCount = nativePort.sent.length + 1;
  sdkPort.emit({
    channelId: "channel_a",
    requestId,
    type: "create_session",
    input: {
      provider: "codex",
      autoEndOnDisconnect,
      skills: {
        guidance: "",
        tools: [],
        denoModules: [{
          name: "sprite-tools",
          description: "Sprite helpers",
          usage: 'import { preview } from "sprite-tools";',
        }],
      },
    },
  });
  await respondToNative(background, nativePort, { threadId: sessionId }, minimumMessageCount);
  await respondToNative(background, nativePort, {
    snapshot: { threadId: sessionId, status: "idle", latestSeq: 0 },
  }, minimumMessageCount + 1);
  await waitFor(() => sdkPort.sent.some((message) => message.requestId === requestId));
  return sdkPort.sent.find((message) => message.requestId === requestId);
}

test("complete_session_setup posts before leaving setup-pending so disconnect uses end_thread", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  await createSdkSessionWithDenoModules(background, sdk, native, "thread_setup_complete");
  sdk.emit({
    channelId: "channel_a",
    requestId: "complete_setup",
    type: "complete_session_setup",
    sessionId: "thread_setup_complete",
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "complete_setup"));
  assert.equal(sdk.sent.find((message) => message.requestId === "complete_setup").ok, true);

  sdk.disconnect();
  await waitFor(() => native.sent.some((message) => message.type === "end_thread"));
  assert.equal(native.sent.some((message) => message.type === "abort_session_setup"), false);
  await respondToNativeType(background, native, "end_thread", {});
  await waitFor(() => background.getSdkRouteCount() === 0 && background.getActiveThreadCount() === 0);
});

test("complete_session_setup keeps setup-pending when posting the success response throws", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  await createSdkSessionWithDenoModules(background, sdk, native, "thread_setup_post_fail");
  sdk.postMessageError = (message) => {
    if (message.requestId === "complete_setup") {
      return new Error("sdk port closed");
    }
    return null;
  };
  sdk.emit({
    channelId: "channel_a",
    requestId: "complete_setup",
    type: "complete_session_setup",
    sessionId: "thread_setup_post_fail",
  });
  await waitFor(() => native.sent.some((message) => message.type === "abort_session_setup"));
  assert.equal(native.sent.some((message) => message.type === "end_thread"), false);
  await respondToNativeType(background, native, "abort_session_setup", {});
  await waitFor(() => background.getSdkRouteCount() === 0 && background.getActiveThreadCount() === 0);
});

test("completed sessions still honor autoEndOnDisconnect false after setup finishes", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  await createSdkSessionWithDenoModules(background, sdk, native, "thread_setup_keep", false);
  sdk.emit({
    channelId: "channel_a",
    requestId: "complete_keep",
    type: "complete_session_setup",
    sessionId: "thread_setup_keep",
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "complete_keep"));

  sdk.disconnect();
  await flush();
  assert.equal(native.sent.some((message) => message.type === "end_thread"), false);
  assert.equal(native.sent.some((message) => message.type === "abort_session_setup"), false);
  assert.equal(background.getSdkRouteCount(), 0);
  assert.equal(background.getActiveThreadCount(), 1);
});

test("reactivate_session removes temporary bookkeeping on deterministic Core failure", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({
    channelId: "channel_a",
    requestId: "reactivate_failure",
    type: "reactivate_session",
    sessionId: "thread_missing_workspace",
  });
  await respondToNative(background, native, {
    snapshot: { threadId: "thread_missing_workspace", status: "ended", latestSeq: 2 },
  });
  await waitFor(() => native.sent.some((message) => message.type === "resume_thread"));
  const resume = native.sent.find((message) => message.type === "resume_thread");
  background.handleNativeMessage({
    type: "response",
    requestId: resume.requestId,
    ok: false,
    error: { code: "WORKSPACE_OPEN_FAILED", message: "workspace is gone" },
  });

  await waitFor(() => sdk.sent.some((message) => message.requestId === "reactivate_failure"));
  const response = sdk.sent.find((message) => message.requestId === "reactivate_failure");
  assert.equal(response.ok, false);
  assert.equal(response.error.code, "WORKSPACE_OPEN_FAILED");
  assert.equal(background.getSdkRouteCount(), 0);
  assert.equal(background.getActiveThreadCount(), 0);
});

test("reactivation retries a duplicate Native Host subscription without affecting another active thread", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  await createSdkSession(background, sdk, native, "thread_survivor", false);
  const beforeFirstReactivation = native.sent.length;
  sdk.emit({
    channelId: "channel_a",
    requestId: "reactivate_retry_first",
    type: "reactivate_session",
    sessionId: "thread_retry_target",
  });
  await respondToNative(background, native, {
    duplicate: true,
    snapshot: { threadId: "thread_retry_target", status: "ended", latestSeq: 10 },
  }, beforeFirstReactivation + 1);
  await waitFor(() => native.sent.some(
    (message) => message.type === "resume_thread" && message.threadId === "thread_retry_target",
  ));
  const firstResume = [...native.sent].reverse().find(
    (message) => message.type === "resume_thread" && message.threadId === "thread_retry_target",
  );
  background.handleNativeMessage({
    type: "response",
    requestId: firstResume.requestId,
    ok: false,
    error: { code: "WORKSPACE_OPEN_FAILED", message: "workspace is gone" },
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "reactivate_retry_first"));
  assert.equal(background.getActiveThreadCount(), 1);
  assert.equal(background.getSdkRouteCount(), 1);

  const beforeRetry = native.sent.length;
  sdk.emit({
    channelId: "channel_a",
    requestId: "reactivate_retry_second",
    type: "reactivate_session",
    sessionId: "thread_retry_target",
  });
  await respondToNative(background, native, {
    duplicate: true,
    snapshot: { threadId: "thread_retry_target", status: "ended", latestSeq: 12 },
  }, beforeRetry + 1);
  await waitFor(() => native.sent.filter(
    (message) => message.type === "resume_thread" && message.threadId === "thread_retry_target",
  ).length === 2);
  const secondResume = [...native.sent].reverse().find(
    (message) => message.type === "resume_thread" && message.threadId === "thread_retry_target",
  );
  background.handleNativeMessage({
    type: "response",
    requestId: secondResume.requestId,
    ok: true,
    result: { snapshot: { threadId: "thread_retry_target", status: "idle", latestSeq: 13 } },
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "reactivate_retry_second"));

  assert.equal(background.getActiveThreadCount(), 2);
  assert.equal(background.getSdkRouteCount(), 2);
  assert.equal(subscriptionRequests(native, "thread_survivor").length, 1);
  assert.equal(subscriptionRequests(native, "thread_retry_target").length, 2);
  assert.equal(sdk.sent.find((message) => message.requestId === "reactivate_retry_second").ok, true);

  background.dispatchSdkThreadEvent({
    threadId: "thread_retry_target",
    type: "assistant_message",
    seq: 14,
    text: "after resume",
  });
  assert.deepEqual(sdk.sent.at(-1), {
    channelId: "channel_a",
    sessionId: "thread_retry_target",
    seq: 14,
    type: "chat_message",
    text: "after resume",
  });

  background.dispatchSdkThreadEvent({
    threadId: "thread_survivor",
    type: "assistant_message",
    seq: 1,
    text: "survivor remains routed",
  });
  assert.deepEqual(sdk.sent.at(-1), {
    channelId: "channel_a",
    sessionId: "thread_survivor",
    seq: 1,
    type: "chat_message",
    text: "survivor remains routed",
  });
});

test("subscription recovery after reactivation only resubscribes the closed thread", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, {
    disableReconnect: true,
    threadRecoveryInitialDelayMs: 5,
  });
  background.start();
  const sdk = connectExternal(chrome);

  await createSdkSession(background, sdk, native, "thread_healthy", false);
  const beforeReactivation = native.sent.length;
  sdk.emit({
    channelId: "channel_a",
    requestId: "reactivate_recovery",
    type: "reactivate_session",
    sessionId: "thread_reactivated",
    autoEndOnDisconnect: false,
  });
  await respondToNative(background, native, {
    duplicate: true,
    snapshot: { threadId: "thread_reactivated", status: "ended", latestSeq: 4 },
  }, beforeReactivation + 1);
  await waitFor(() => native.sent.some(
    (message) => message.type === "resume_thread" && message.threadId === "thread_reactivated",
  ));
  const resume = [...native.sent].reverse().find(
    (message) => message.type === "resume_thread" && message.threadId === "thread_reactivated",
  );
  background.handleNativeMessage({
    type: "response",
    requestId: resume.requestId,
    ok: true,
    result: { snapshot: { threadId: "thread_reactivated", status: "idle", latestSeq: 5 } },
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "reactivate_recovery"));

  background.handleNativeMessage({
    type: "thread_subscription_closed",
    threadId: "thread_reactivated",
    error: { code: "IPC_CLOSED", message: "subscription closed" },
  });
  await waitFor(() => subscriptionRequests(native, "thread_reactivated").length === 2);
  assert.equal(subscriptionRequests(native, "thread_healthy").length, 1);
  const recovery = subscriptionRequests(native, "thread_reactivated").at(-1);
  background.handleNativeMessage({
    type: "response",
    requestId: recovery.requestId,
    ok: true,
    result: { snapshot: { threadId: "thread_reactivated", status: "idle", latestSeq: 6 } },
  });
  await flush();

  background.dispatchSdkThreadEvent({
    threadId: "thread_reactivated",
    type: "assistant_message",
    seq: 7,
    text: "after recovery",
  });
  assert.deepEqual(sdk.sent.at(-1), {
    channelId: "channel_a",
    sessionId: "thread_reactivated",
    seq: 7,
    type: "chat_message",
    text: "after recovery",
  });
  assert.equal(background.getActiveThreadCount(), 2);
});

test("stop_session forwards the expected operation and returns Core's acknowledgement", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  await createSdkSession(background, sdk, native, "thread_stop", false);
  sdk.emit({
    channelId: "channel_a",
    requestId: "stop_turn",
    type: "stop_session",
    sessionId: "thread_stop",
    expectedOperationId: "operation_stop",
  });
  await waitFor(() => native.sent.some((message) => message.type === "stop_thread"));
  const request = native.sent.find((message) => message.type === "stop_thread");
  assert.equal(request.threadId, "thread_stop");
  assert.equal(request.expectedOperationId, "operation_stop");
  assert.equal(native.sent.some((message) => message.type === "end_thread"), false);

  await respondToNativeType(background, native, "stop_thread", {
    threadId: "thread_stop",
    noOp: false,
    targetOperationId: "operation_stop",
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "stop_turn"));
  const response = sdk.sent.find((message) => message.requestId === "stop_turn");
  assert.equal(response.ok, true);
  assert.deepEqual(response.result, { noOp: false, targetOperationId: "operation_stop" });
  assert.equal(background.getActiveThreadCount(), 1);
});

test("resume_session reattaches an ended thread without issuing Core resume", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  await createSdkSession(background, sdk, native, "thread_ended_reattach", false);
  sdk.emit({
    channelId: "channel_a",
    requestId: "end_reattach",
    type: "end_session",
    sessionId: "thread_ended_reattach",
  });
  await respondToNativeType(background, native, "end_thread", {});
  await waitFor(() => sdk.sent.some((message) => message.requestId === "end_reattach"));
  await waitFor(() => background.getSdkRouteCount() === 0 && background.getActiveThreadCount() === 0);

  const nativeB = new MockPort();
  chrome.nativePortQueue.push(nativeB);
  const nativeMessageCount = nativeB.sent.length;
  sdk.emit({
    channelId: "channel_b",
    requestId: "reattach_ended",
    type: "resume_session",
    sessionId: "thread_ended_reattach",
  });
  const subscribe = await respondToNative(background, nativeB, {
    snapshot: { threadId: "thread_ended_reattach", status: "ended", latestSeq: 3 },
  }, nativeMessageCount + 1);

  assert.equal(subscribe.type, "subscribe_thread");
  assert.equal(nativeB.sent.slice(nativeMessageCount).some((message) => message.type === "resume_thread"), false);
  await waitFor(() => sdk.sent.some((message) => message.requestId === "reattach_ended"));
  const response = sdk.sent.find((message) => message.requestId === "reattach_ended");
  assert.equal(response.ok, true);
  assert.equal(background.getSdkRouteCount(), 1);
  assert.equal(background.getActiveThreadCount(), 1);
});

test("reactivation restores autoEndOnDisconnect lifecycle policy", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdk = connectExternal(chrome);

  sdk.emit({
    channelId: "channel_a",
    requestId: "reactivate_policy",
    type: "reactivate_session",
    sessionId: "thread_reactivate_policy",
    autoEndOnDisconnect: false,
  });
  await respondToNative(background, native, {
    snapshot: { threadId: "thread_reactivate_policy", status: "ended", latestSeq: 1 },
  });
  await respondToNative(background, native, {
    snapshot: { threadId: "thread_reactivate_policy", status: "idle", latestSeq: 2 },
  });
  await waitFor(() => sdk.sent.some((message) => message.requestId === "reactivate_policy"));

  sdk.disconnect();
  await flush();
  assert.equal(native.sent.some((message) => message.type === "end_thread"), false);
  assert.equal(background.getActiveThreadCount(), 1);
});

test("maps normalized usage events without changing the token total", () => {
  const background = createBackground(createChrome());
  assert.deepEqual(background.sdkEventFromThreadEvent({
    threadId: "thread_usage",
    seq: 9,
    type: "usage_updated",
    totalTokens: 123456,
  }), {
    sessionId: "thread_usage",
    seq: 9,
    type: "usage_updated",
    totalTokens: 123456,
  });
});

test("routes provider artifacts as metadata to the matching session and deduplicates their sequence", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const sdkA = connectExternal(chrome);
  const sdkB = connectExternal(chrome);
  await createSdkSession(background, sdkA, native, "thread_artifact_a", false, "channel_a");
  await createSdkSession(background, sdkB, native, "thread_artifact_b", false, "channel_b");

  const artifact = {
    id: "artifact-1",
    provider: "codex",
    path: "/provider-artifacts/codex/thread_artifact_a/image.png",
    name: "image.png",
    mimeType: "image/png",
    sizeBytes: 42,
    kind: "image",
    source: "image_generation",
  };
  const event = {
    threadId: "thread_artifact_a",
    operationId: "operation-a",
    seq: 1,
    type: "provider_artifact",
    artifact,
  };
  const mapped = background.sdkEventFromThreadEvent(event);
  assert.deepEqual(mapped, {
    sessionId: "thread_artifact_a",
    operationId: "operation-a",
    seq: 1,
    type: "provider_artifact",
    artifact,
  });
  assert.equal(mapped.artifact, artifact);

  background.handleNativeMessage({ type: "thread_event", event });
  const delivered = sdkA.sent.filter((message) => message.type === "provider_artifact");
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0], { ...mapped, channelId: "channel_a" });
  assert.equal(sdkB.sent.some((message) => message.type === "provider_artifact"), false);
  assert.equal(sdkA.sent.some((message) => message.type === "chat_message"), false);

  background.handleNativeMessage({ type: "thread_event", event });
  assert.equal(sdkA.sent.filter((message) => message.type === "provider_artifact").length, 1);
});

test("failed per-thread recovery retries on the connected Native Host and preserves caller origin", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, {
    disableReconnect: true,
    threadRecoveryInitialDelayMs: 5,
  });
  background.start();
  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);

  await createSdkSession(background, sdk, native, "thread_recovery");
  background.handleNativeMessage({
    type: "thread_subscription_closed",
    threadId: "thread_recovery",
    error: { code: "IPC_CLOSED", message: "subscription closed" },
  });
  await waitFor(() => subscriptionRequests(native, "thread_recovery").length === 2);
  const failed = subscriptionRequests(native, "thread_recovery").at(-1);
  assert.equal(failed.callerOrigin, "https://app.example.test");
  background.handleNativeMessage({
    type: "response",
    requestId: failed.requestId,
    ok: false,
    error: { code: "IPC_UNAVAILABLE", message: "temporary failure" },
  });

  await delay(15);
  await waitFor(() => subscriptionRequests(native, "thread_recovery").length === 3);
  const retry = subscriptionRequests(native, "thread_recovery").at(-1);
  assert.equal(retry.callerOrigin, "https://app.example.test");
  background.handleNativeMessage({
    type: "response",
    requestId: retry.requestId,
    ok: true,
    result: { snapshot: { threadId: "thread_recovery", status: "idle", latestSeq: 2 } },
  });
  await flush();
  await delay(15);
  assert.equal(subscriptionRequests(native, "thread_recovery").length, 3);
  assert.equal(background.getState().connected, true);
});

test("per-thread recovery does not create a retry storm", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, {
    disableReconnect: true,
    threadRecoveryInitialDelayMs: 5,
  });
  background.start();
  const sdk = connectExternal(chrome);
  await createSdkSession(background, sdk, native, "thread_no_storm");

  const closed = {
    type: "thread_subscription_closed",
    threadId: "thread_no_storm",
    error: { code: "IPC_CLOSED", message: "subscription closed" },
  };
  background.handleNativeMessage(closed);
  background.handleNativeMessage(closed);
  await waitFor(() => subscriptionRequests(native, "thread_no_storm").length === 2);
  const firstRecovery = subscriptionRequests(native, "thread_no_storm").at(-1);
  background.handleNativeMessage({
    type: "response",
    requestId: firstRecovery.requestId,
    ok: false,
    error: { code: "IPC_UNAVAILABLE", message: "temporary failure" },
  });
  background.handleNativeMessage(closed);
  background.handleNativeMessage(closed);
  assert.equal(subscriptionRequests(native, "thread_no_storm").length, 2);

  await delay(15);
  await waitFor(() => subscriptionRequests(native, "thread_no_storm").length === 3);
  assert.equal(subscriptionRequests(native, "thread_no_storm").length, 3);
});

test("removing a thread cancels its pending recovery retry", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, {
    disableReconnect: true,
    threadRecoveryInitialDelayMs: 5,
  });
  background.start();
  const sdk = connectExternal(chrome);
  await createSdkSession(background, sdk, native, "thread_removed");

  background.handleNativeMessage({
    type: "thread_subscription_closed",
    threadId: "thread_removed",
    error: { code: "IPC_CLOSED", message: "subscription closed" },
  });
  await waitFor(() => subscriptionRequests(native, "thread_removed").length === 2);
  const failed = subscriptionRequests(native, "thread_removed").at(-1);
  background.handleNativeMessage({
    type: "response",
    requestId: failed.requestId,
    ok: false,
    error: { code: "IPC_UNAVAILABLE", message: "temporary failure" },
  });
  const requestCount = subscriptionRequests(native, "thread_removed").length;
  background.handleNativeMessage({
    type: "thread_event",
    event: { threadId: "thread_removed", type: "ended", seq: 1 },
  });
  await delay(15);
  assert.equal(subscriptionRequests(native, "thread_removed").length, requestCount);
  assert.equal(background.getActiveThreadCount(), 0);
});

test("recovering one thread does not resubscribe a healthy unrelated thread", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, {
    disableReconnect: true,
    threadRecoveryInitialDelayMs: 5,
  });
  background.start();
  const sdk = connectExternal(chrome);
  await createSdkSession(background, sdk, native, "thread_unhealthy");
  await createSdkSession(background, sdk, native, "thread_healthy", true, "channel_b");
  const healthyCount = subscriptionRequests(native, "thread_healthy").length;

  background.handleNativeMessage({
    type: "thread_subscription_closed",
    threadId: "thread_unhealthy",
    error: { code: "IPC_CLOSED", message: "subscription closed" },
  });
  await waitFor(() => subscriptionRequests(native, "thread_unhealthy").length === 2);
  const failed = subscriptionRequests(native, "thread_unhealthy").at(-1);
  background.handleNativeMessage({
    type: "response",
    requestId: failed.requestId,
    ok: false,
    error: { code: "IPC_UNAVAILABLE", message: "temporary failure" },
  });
  await delay(15);
  await waitFor(() => subscriptionRequests(native, "thread_unhealthy").length === 3);
  assert.equal(subscriptionRequests(native, "thread_healthy").length, healthyCount);
  const retry = subscriptionRequests(native, "thread_unhealthy").at(-1);
  background.handleNativeMessage({
    type: "response",
    requestId: retry.requestId,
    ok: true,
    result: { snapshot: { threadId: "thread_unhealthy", status: "idle", latestSeq: 2 } },
  });
});

test("external SDK port captures tab identity without tabs permission API lookup", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const queriesBefore = chrome.tabsQueryCalls;
  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  emitPageActivity(sdk, true);
  assert.equal(background.getActiveSdkTabId(), 17);
  assert.equal(chrome.tabsQueryCalls, queriesBefore);
  assert.equal(sdk.sent.some((message) => message.type === "response" && !message.ok), false);
});

test("page activity selects the active Pedelec tab", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();
  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  emitPageActivity(tabA, true);
  assert.equal(background.getActiveSdkTabId(), 11);
  emitPageActivity(tabB, true);
  assert.equal(background.getActiveSdkTabId(), 22);
  emitPageActivity(tabB, false);
  assert.equal(background.getActiveSdkTabId(), null);
});

test("two tabs on the same origin keep independent provider errors", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await createSdkSession(background, tabA, native, "thread_a");
  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(tabB, true);
  await createSdkSession(background, tabB, native, "thread_b");

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "tab a failed"),
  });
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "ollama", "tab b failed"),
  });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "tab a failed" });
  await waitForStoredTabError(chrome, 22, { provider: "ollama", message: "tab b failed" });

  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, { provider: "ollama", message: "tab b failed" });
  emitPageActivity(tabB, false);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await waitForProviderErrorState(popup, { provider: "codex", message: "tab a failed" });
});

test("multiple SDK ports in the same tab share one provider-error context", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const portA = connectExternal(chrome, "https://app.example.test/page", 17);
  const portB = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(portA, true);
  emitPageActivity(portB, true);
  await createSdkSession(background, portA, native, "thread_one");
  await createSdkSession(background, portB, native, "thread_two", true, "channel_b");

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_two", "codex", "second session failed"),
  });
  await waitForStoredTabError(chrome, 17, { provider: "codex", message: "second session failed" });

  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, { provider: "codex", message: "second session failed" });

  portA.disconnect();
  await flush();
  assert.equal(background.getActiveSdkTabId(), 17);
  await waitForStoredTabError(chrome, 17, { provider: "codex", message: "second session failed" });
});

test("active-tab provider errors are visible to popup and open the popup", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_active");
  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, null);

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_active", "codex", "quota exceeded"),
  });
  await waitForProviderErrorState(popup, { provider: "codex", message: "quota exceeded" });
  await waitFor(() => chrome.openPopupCalls === 1, "openPopup was not called for the active tab");
  assert.deepEqual(sdk.sent.at(-1), {
    channelId: "channel_a",
    sessionId: "thread_active",
    seq: 1,
    type: "error",
    source: "provider",
    provider: "codex",
    error: { code: "PROVIDER_ERROR", message: "quota exceeded" },
  });
});

test("inactive-tab provider errors are retained without replacing the active popup or opening it", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await createSdkSession(background, tabA, native, "thread_a");
  await createSdkSession(background, tabB, native, "thread_b", true, "channel_b");
  assert.equal(background.getActiveSdkTabId(), 11);

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "active error"),
  });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "active error" });
  await waitFor(() => chrome.openPopupCalls === 1);

  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, { provider: "codex", message: "active error" });

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "ollama", "background error"),
  });
  await waitForStoredTabError(chrome, 22, { provider: "ollama", message: "background error" });
  await waitForProviderErrorState(popup, { provider: "codex", message: "active error" });
  assert.equal(chrome.openPopupCalls, 1);

  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(tabB, true);
  await waitForProviderErrorState(popup, { provider: "ollama", message: "background error" });
  await waitFor(() => chrome.openPopupCalls === 2, "retained inactive-tab error did not auto-open on reactivation");
  assert.equal(background.getActiveSdkTabId(), 22);
});

test("switching to a non-Pedelec tab clears popup provider-error state", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a"),
  });
  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, { provider: "codex", message: "provider failed" });

  setCurrentBrowserTab(chrome, 99);
  emitPageActivity(sdk, false);
  await waitForProviderErrorState(popup, null);
  assert.equal(background.getActiveSdkTabId(), null);
  await waitForStoredTabError(chrome, 17, { provider: "codex", message: "provider failed" });
});

test("a session routed to multiple tabs stores the provider error on every routed tab", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  emitPageActivity(tabA, true);
  await createSdkSession(background, tabA, native, "thread_shared", false);
  const nativeMessagesBeforeResume = native.sent.length;
  tabB.emit({
    channelId: "channel_b",
    requestId: "resume_shared",
    type: "resume_session",
    sessionId: "thread_shared",
  });
  await respondToNative(background, native, {
    snapshot: { threadId: "thread_shared", status: "idle", latestSeq: 0 },
  }, nativeMessagesBeforeResume + 1);
  await waitFor(() => tabB.sent.some((message) => message.requestId === "resume_shared"));

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_shared", "codex", "shared failure"),
  });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "shared failure" });
  await waitForStoredTabError(chrome, 22, { provider: "codex", message: "shared failure" });
});

test("unrouted provider errors do not become popup state and still dispatch later events", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_routed");
  const sentBefore = sdk.sent.length;

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_unknown", "codex", "unrouted"),
  });
  await flush();
  assert.equal(storedProviderError(chrome, 17), null);
  assert.equal(chrome.storage.session.data.latestProviderError, undefined);
  assert.equal(sdk.sent.length, sentBefore);
  assert.equal(chrome.openPopupCalls, 0);

  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, null);

  background.handleNativeMessage({
    type: "thread_event",
    event: { threadId: "thread_routed", type: "assistant_delta", seq: 2, text: "still routed" },
  });
  await waitFor(() => sdk.sent.some((message) => message.type === "chat_delta" && message.text === "still routed"));
});

test("dismiss clears only the currently active tab provider error", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await createSdkSession(background, tabA, native, "thread_a");
  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(tabB, true);
  await createSdkSession(background, tabB, native, "thread_b");

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "keep me"),
  });
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "ollama", "dismiss me"),
  });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "keep me" });
  await waitForStoredTabError(chrome, 22, { provider: "ollama", message: "dismiss me" });

  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, { provider: "ollama", message: "dismiss me" });
  popup.emit({ type: "dismiss_provider_error" });
  await waitForProviderErrorState(popup, null);
  await waitForStoredTabError(chrome, 22, null);
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "keep me" });
});

test("disconnecting the last SDK port for a tab clears its retained provider error", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a"),
  });
  await waitForStoredTabError(chrome, 17, { provider: "codex", message: "provider failed" });

  sdk.disconnect();
  await waitForStoredTabError(chrome, 17, null);
  assert.equal(background.getActiveSdkTabId(), null);

  const reconnected = connectExternal(chrome, "https://app.example.test/page", 17);
  emitPageActivity(reconnected, true);
  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, null);
  assert.equal(storedProviderError(chrome, 17), null);
});

test("provider-error storage failures remain non-fatal to thread event routing", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  chrome.storage.session.set = () => {
    throw new Error("session storage failed");
  };

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "still dispatched"),
  });
  await waitFor(() =>
    sdk.sent.some(
      (message) =>
        message.type === "error" &&
        message.sessionId === "thread_a" &&
        message.error?.message === "still dispatched"
    )
  );
  background.handleNativeMessage({
    type: "thread_event",
    event: { threadId: "thread_a", type: "assistant_delta", seq: 2, text: "after storage failure" },
  });
  await waitFor(() =>
    sdk.sent.some((message) => message.type === "chat_delta" && message.text === "after storage failure")
  );
});

test("ports without a tab id cannot participate in popup provider-error routing", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome);
  emitPageActivity(sdk, true);
  assert.equal(background.getActiveSdkTabId(), null);
  await createSdkSession(background, sdk, native, "thread_untabbed");
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_untabbed"),
  });
  await waitFor(() =>
    sdk.sent.some((message) => message.type === "error" && message.sessionId === "thread_untabbed")
  );
  await flush();
  assert.equal(chrome.storage.session.data.providerErrorByTab, undefined);
  assert.equal(chrome.storage.session.data.latestProviderError, undefined);
  assert.equal(chrome.openPopupCalls, 0);

  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, null);
});

test("a newer provider error replaces the previous error for the same tab", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  await createSdkSession(background, sdk, native, "thread_b");
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "first"),
  });
  await waitForStoredTabError(chrome, 17, { provider: "codex", message: "first" });
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "ollama", "second"),
  });
  await waitForStoredTabError(chrome, 17, { provider: "ollama", message: "second" });
});

test("stale SDK activity in an unfocused window does not leak provider errors into the current tab", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/a", 11);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "window a failed"),
  });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "window a failed" });
  assert.equal(background.getActiveSdkTabId(), 11);

  setCurrentBrowserTab(chrome, 99);
  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, null);
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "window a failed" });
  assert.equal(background.getActiveSdkTabId(), 11);
  assert.deepEqual(lastFocusedTabQueries(chrome).at(-1), { active: true, lastFocusedWindow: true });

  const openPopupCalls = chrome.openPopupCalls;
  setCurrentBrowserTab(chrome, 11);
  const returnedPopup = connectPopup(background);
  await waitForProviderErrorState(returnedPopup, { provider: "codex", message: "window a failed" });
  assert.equal(chrome.openPopupCalls, openPopupCalls);
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "window a failed" });
});

test("provider errors from an unfocused Pedelec tab are stored without auto-opening", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/a", 11);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  assert.equal(background.getActiveSdkTabId(), 11);

  setCurrentBrowserTab(chrome, 99);
  const sentBefore = sdk.sent.length;
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "background window failed"),
  });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "background window failed" });
  await waitFor(() =>
    sdk.sent.some(
      (message) =>
        message.type === "error" &&
        message.sessionId === "thread_a" &&
        message.error?.message === "background window failed"
    )
  );
  assert.ok(sdk.sent.length > sentBefore);
  assert.equal(chrome.openPopupCalls, 0);
  assert.equal(background.getActiveSdkTabId(), 11);
});

test("toolbar page blur still resolves popup provider errors from the current tab", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 11);
  const sensitiveTab = {
    id: 11,
    get url() {
      throw new Error("url should not be read");
    },
    get pendingUrl() {
      throw new Error("pendingUrl should not be read");
    },
    get title() {
      throw new Error("title should not be read");
    },
    get favIconUrl() {
      throw new Error("favIconUrl should not be read");
    },
  };
  setCurrentBrowserTab(chrome, 11, sensitiveTab);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "keep visible"),
  });
  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, { provider: "codex", message: "keep visible" });

  const statesBeforeBlur = popup.sent.filter((message) => message.type === "provider_error_state").length;
  emitPageActivity(sdk, false);
  await waitFor(() => background.getActiveSdkTabId() === null);
  await waitFor(
    () => popup.sent.filter((message) => message.type === "provider_error_state").length > statesBeforeBlur,
    "blur did not refresh popup provider-error state"
  );
  await waitForProviderErrorState(popup, { provider: "codex", message: "keep visible" });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "keep visible" });
});

test("dismiss targets the actual current browser tab instead of stale SDK activity", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await createSdkSession(background, tabA, native, "thread_a");
  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(tabB, true);
  await createSdkSession(background, tabB, native, "thread_b");
  emitPageActivity(tabB, false);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  assert.equal(background.getActiveSdkTabId(), 11);

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "keep tab 11"),
  });
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "ollama", "tab 22 error"),
  });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "keep tab 11" });
  await waitForStoredTabError(chrome, 22, { provider: "ollama", message: "tab 22 error" });

  setCurrentBrowserTab(chrome, 99);
  const otherTabPopup = connectPopup(background);
  await waitForProviderErrorState(otherTabPopup, null);
  otherTabPopup.emit({ type: "dismiss_provider_error" });
  await waitForProviderErrorState(otherTabPopup, null);
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "keep tab 11" });
  await waitForStoredTabError(chrome, 22, { provider: "ollama", message: "tab 22 error" });
  assert.equal(background.getActiveSdkTabId(), 11);

  setCurrentBrowserTab(chrome, 22);
  const tabBPopup = connectPopup(background);
  await waitForProviderErrorState(tabBPopup, { provider: "ollama", message: "tab 22 error" });
  tabBPopup.emit({ type: "dismiss_provider_error" });
  await waitForProviderErrorState(tabBPopup, null);
  await waitForStoredTabError(chrome, 22, null);
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "keep tab 11" });
});

test("current tab query failure fails closed without affecting SDK routing", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 11);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  assert.equal(background.getActiveSdkTabId(), 11);

  chrome.tabsQueryError = { message: "tabs.query failed" };
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "still stored"),
  });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "still stored" });
  await waitFor(() =>
    sdk.sent.some(
      (message) =>
        message.type === "error" &&
        message.sessionId === "thread_a" &&
        message.error?.message === "still stored"
    )
  );
  assert.equal(chrome.openPopupCalls, 0);

  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, null);
  popup.emit({ type: "dismiss_provider_error" });
  await waitForProviderErrorState(popup, null);
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "still stored" });

  background.handleNativeMessage({
    type: "thread_event",
    event: { threadId: "thread_a", type: "assistant_delta", seq: 2, text: "still routed" },
  });
  await waitFor(() => sdk.sent.some((message) => message.type === "chat_delta" && message.text === "still routed"));

  chrome.tabsQueryError = null;
  chrome.tabsQueryThrow = true;
  const throwingPopup = connectPopup(background);
  await waitForProviderErrorState(throwingPopup, null);
  throwingPopup.emit({ type: "dismiss_provider_error" });
  await waitForProviderErrorState(throwingPopup, null);
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "still stored" });
});

test("active-tab provider errors auto-open immediately once and do not reopen on reactivation", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_active");

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_active", "codex", "quota exceeded"),
  });
  await waitForStoredTabError(chrome, 17, { provider: "codex", message: "quota exceeded" });
  await waitFor(() => chrome.openPopupCalls === 1, "openPopup was not called for the active tab");
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, true);

  emitPageActivity(sdk, false);
  setCurrentBrowserTab(chrome, 99);
  emitPageActivity(sdk, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);

  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);
  await waitForStoredTabError(chrome, 17, { provider: "codex", message: "quota exceeded" });
});

test("inactive-tab provider errors auto-open once when the tab becomes active", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await createSdkSession(background, tabA, native, "thread_a");
  await createSdkSession(background, tabB, native, "thread_b", true, "channel_b");

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "ollama", "background error"),
  });
  await waitForStoredTabError(chrome, 22, { provider: "ollama", message: "background error" });
  assert.equal(chrome.openPopupCalls, 0);
  assert.equal(storedProviderError(chrome, 22)?.autoPopupConsumed, false);

  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(tabB, true);
  await waitFor(() => chrome.openPopupCalls === 1, "openPopup was not called after reactivation");
  assert.equal(storedProviderError(chrome, 22)?.autoPopupConsumed, true);

  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, { provider: "ollama", message: "background error" });
  assert.deepEqual(Object.keys(lastProviderErrorState(popup).providerError).sort(), ["message", "provider"]);

  emitPageActivity(tabB, false);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(tabB, true);
  emitPageActivity(tabB, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);
  await waitForProviderErrorState(popup, { provider: "ollama", message: "background error" });
});

test("a newer provider error can auto-open again even with identical text", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "same message", 1),
  });
  await waitFor(() => chrome.openPopupCalls === 1);
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, true);

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "same message", 2),
  });
  await waitFor(() => chrome.openPopupCalls === 2, "identical text with a new occurrence did not auto-open");
  assert.equal(storedProviderError(chrome, 17)?.seq, 2);
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, true);

  emitPageActivity(sdk, false);
  setCurrentBrowserTab(chrome, 99);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 2);
});

test("only the latest inactive-tab provider error auto-opens on reactivation", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await createSdkSession(background, tabA, native, "thread_a");
  await createSdkSession(background, tabB, native, "thread_b", true, "channel_b");

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "codex", "first inactive", 1),
  });
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "ollama", "latest inactive", 2),
  });
  await waitForStoredTabError(chrome, 22, { provider: "ollama", message: "latest inactive" });
  assert.equal(chrome.openPopupCalls, 0);
  assert.equal(storedProviderError(chrome, 22)?.seq, 2);

  const popup = connectPopup(background);
  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(tabB, true);
  await waitFor(() => chrome.openPopupCalls === 1, "latest inactive error did not auto-open once");
  await waitForProviderErrorState(popup, { provider: "ollama", message: "latest inactive" });
  assert.equal(storedProviderError(chrome, 22)?.autoPopupConsumed, true);

  emitPageActivity(tabB, false);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(tabB, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);
});

test("stale page activity from an unfocused window does not consume a pending auto-popup", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/a", 11);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");

  setCurrentBrowserTab(chrome, 99);
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "unfocused failure"),
  });
  await waitForStoredTabError(chrome, 11, { provider: "codex", message: "unfocused failure" });
  assert.equal(chrome.openPopupCalls, 0);

  emitPageActivity(sdk, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 0);
  assert.equal(storedProviderError(chrome, 11)?.autoPopupConsumed, false);

  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(sdk, true);
  await waitFor(() => chrome.openPopupCalls === 1, "pending error did not auto-open after becoming current");
  assert.equal(storedProviderError(chrome, 11)?.autoPopupConsumed, true);

  emitPageActivity(sdk, false);
  setCurrentBrowserTab(chrome, 99);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(sdk, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);
});

test("dismiss and last-port disconnect clear auto-popup notification metadata", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await createSdkSession(background, tabA, native, "thread_a");
  await createSdkSession(background, tabB, native, "thread_b", true, "channel_b");

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "dismiss me"),
  });
  await waitFor(() => chrome.openPopupCalls === 1);

  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, { provider: "codex", message: "dismiss me" });
  popup.emit({ type: "dismiss_provider_error" });
  await waitForStoredTabError(chrome, 11, null);
  await waitForProviderErrorState(popup, null);

  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(tabB, true);
  emitPageActivity(tabB, false);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);
  assert.equal(storedProviderError(chrome, 11), null);

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "ollama", "cleared by disconnect", 3),
  });
  await waitForStoredTabError(chrome, 22, { provider: "ollama", message: "cleared by disconnect" });
  assert.equal(storedProviderError(chrome, 22)?.autoPopupConsumed, false);

  tabB.disconnect();
  await waitForStoredTabError(chrome, 22, null);

  const reconnected = connectExternal(chrome, "https://app.example.test/b", 22);
  emitPageActivity(tabA, false);
  setCurrentBrowserTab(chrome, 22);
  emitPageActivity(reconnected, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);
  assert.equal(storedProviderError(chrome, 22), null);
});

test("one-shot auto-popup state survives in-memory cache reconstruction", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "persisted once"),
  });
  await waitFor(() => chrome.openPopupCalls === 1);
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, true);

  const reconstructed = createBackground(chrome, { disableReconnect: true });
  const resumed = new MockPort();
  resumed.name = "pedelec-sdk-external";
  resumed.sender = { url: "https://app.example.test/page", tab: { id: 17 } };
  reconstructed.handleSdkExternalConnect(resumed);
  setCurrentBrowserTab(chrome, 17);
  const popup = connectPopup(reconstructed);
  await waitForProviderErrorState(popup, { provider: "codex", message: "persisted once" });
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, true);

  emitPageActivity(resumed, false);
  setCurrentBrowserTab(chrome, 99);
  emitPageActivity(resumed, true);
  await waitForProviderErrorState(popup, null);
  assert.equal(chrome.openPopupCalls, 1);

  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(resumed, true);
  await waitForProviderErrorState(popup, { provider: "codex", message: "persisted once" });
  assert.equal(chrome.openPopupCalls, 1);
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, true);
});

test("failed openPopup leaves an unseen error eligible for a later auto-open", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  chrome.action.openPopup = async () => {
    chrome.openPopupCalls += 1;
    throw new Error("popup unavailable");
  };
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_a");
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_a", "codex", "retry me"),
  });
  await waitFor(() => chrome.openPopupCalls === 1);
  await waitForStoredTabError(chrome, 17, { provider: "codex", message: "retry me" });
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, false);

  chrome.action.openPopup = async () => {
    chrome.openPopupCalls += 1;
  };
  emitPageActivity(sdk, false);
  setCurrentBrowserTab(chrome, 99);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await waitFor(() => chrome.openPopupCalls === 2, "failed openPopup was not retried on reactivation");
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, true);
});

test("manual popup display does not consume a pending auto-popup", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const tabA = connectExternal(chrome, "https://app.example.test/a", 11);
  const tabB = connectExternal(chrome, "https://app.example.test/b", 22);
  setCurrentBrowserTab(chrome, 11);
  emitPageActivity(tabA, true);
  await createSdkSession(background, tabA, native, "thread_a");
  await createSdkSession(background, tabB, native, "thread_b", true, "channel_b");

  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_b", "ollama", "pending until active"),
  });
  await waitForStoredTabError(chrome, 22, { provider: "ollama", message: "pending until active" });

  setCurrentBrowserTab(chrome, 22);
  const popup = connectPopup(background);
  await waitForProviderErrorState(popup, { provider: "ollama", message: "pending until active" });
  assert.equal(chrome.openPopupCalls, 0);
  assert.equal(storedProviderError(chrome, 22)?.autoPopupConsumed, false);

  emitPageActivity(tabA, false);
  emitPageActivity(tabB, true);
  await waitFor(() => chrome.openPopupCalls === 1, "manual popup open consumed the auto-popup opportunity");
  assert.equal(storedProviderError(chrome, 22)?.autoPopupConsumed, true);
});

test("provider-error reconciliation does not add tabs or host permissions", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "manifest.json"), "utf8"));
  assert.equal(manifest.permissions.includes("tabs"), false);
  assert.equal(Array.isArray(manifest.host_permissions), false);
  assert.equal("host_permissions" in manifest, false);
  assert.equal(manifest.permissions.includes("activeTab"), true);
});

test("parseMajorMinor extracts major and minor from semver-like versions", () => {
  assert.deepEqual(parseMajorMinor("0.2.12"), [0, 2]);
  assert.deepEqual(parseMajorMinor("0.2.0"), [0, 2]);
  assert.deepEqual(parseMajorMinor("1.0.0"), [1, 0]);
  assert.deepEqual(parseMajorMinor("0.3.0-beta.1"), [0, 3]);
  assert.deepEqual(parseMajorMinor("1.2.3+build"), [1, 2]);
  assert.equal(parseMajorMinor(""), null);
  assert.equal(parseMajorMinor(undefined), null);
  assert.equal(parseMajorMinor("not-a-version"), null);
  assert.equal(parseMajorMinor("1"), null);
  assert.equal(parseMajorMinor("v0.2.12"), null);
});

test("isPeerVersionOutdated compares [major, minor] and treats invalid peers as legacy", () => {
  assert.equal(isPeerVersionOutdated("0.2.12", "0.2.0"), false);
  assert.equal(isPeerVersionOutdated("0.2.12", "0.2.99"), false);
  assert.equal(isPeerVersionOutdated("0.2.12", "0.1.99"), true);
  assert.equal(isPeerVersionOutdated("0.2.12", "0.3.0"), false);
  assert.equal(isPeerVersionOutdated("0.2.12", "1.0.0"), false);
  assert.equal(isPeerVersionOutdated("0.2.12", undefined), true);
  assert.equal(isPeerVersionOutdated("0.2.12", ""), true);
  assert.equal(isPeerVersionOutdated("0.2.12", "bogus"), true);
});

test("active tab with an outdated SDK warns once and auto-opens the popup", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.1.0");
  await waitFor(() => chrome.openPopupCalls === 1, "openPopup was not called for the outdated SDK");

  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, true);
  await waitForDesktopVersionWarning(popup, false);
});

test("active tab with a compatible SDK does not warn or auto-open", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.0");
  await flush();
  await delay(20);
  assert.equal(chrome.openPopupCalls, 0);
  assert.equal(sdk.sent.some((message) => message.type === "error"), false);

  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, false);
});

test("inactive-tab outdated SDK retains the warning and auto-opens once on activation", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 99);
  emitSdkHello(sdk, "0.1.0");
  await flush();
  await delay(20);
  assert.equal(chrome.openPopupCalls, 0);

  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await waitFor(() => chrome.openPopupCalls === 1, "activating the outdated SDK tab did not auto-open");

  emitPageActivity(sdk, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);

  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, true);
});

test("dismissing the SDK warning hides the current occurrence until reconnect", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.1.0");
  await waitFor(() => chrome.openPopupCalls === 1);

  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, true);
  popup.emit({ type: "dismiss_sdk_version_warning" });
  await waitForSdkVersionWarning(popup, false);

  emitPageActivity(sdk, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);
  assert.equal(lastSdkVersionWarningState(popup).warning.outdated, false);

  popup.disconnect();
  sdk.disconnect();
  const reconnected = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(reconnected, "0.1.0");
  await waitFor(() => chrome.openPopupCalls === 2, "a new outdated SDK connection did not become eligible again");
});

test("any outdated SDK port in a tab keeps the warning until the last outdated port disconnects", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const outdated = connectExternal(chrome, "https://app.example.test/page", 17);
  const compatible = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(compatible, "0.2.12");
  emitSdkHello(outdated, "0.1.0");
  await waitFor(() => chrome.openPopupCalls === 1);

  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, true);

  outdated.disconnect();
  await waitForSdkVersionWarning(popup, false);
  assert.equal(chrome.openPopupCalls, 1);
});

test("an old SDK without a handshake becomes outdated after the grace timeout", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true, sdkHandshakeTimeoutMs: 20 });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  await delay(50);
  await waitFor(() => chrome.openPopupCalls === 1, "legacy SDK was not classified outdated after handshake timeout");

  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, true);
});

test("outdated SDK warning is not blocked by an unanswered desktop ping", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.1.0");
  await waitFor(() => chrome.openPopupCalls === 1, "SDK warning was blocked by unanswered desktop ping");
  await waitFor(() => native.sent.some((message) => message.type === "ping"), "desktop ping was not sent");
  await delay(20);
  assert.equal(chrome.openPopupCalls, 1);
  assert.equal(native.sent.filter((message) => message.type === "ping").length, 1);

  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, true);
  await waitForDesktopVersionWarning(popup, false);
});

test("legacy SDK timeout warning is not blocked by an unanswered desktop ping", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true, sdkHandshakeTimeoutMs: 20 });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  await delay(50);
  await waitFor(() => chrome.openPopupCalls === 1, "legacy SDK warning was blocked by unanswered desktop ping");
  await waitFor(() => native.sent.some((message) => message.type === "ping"), "desktop ping was not sent");
  await delay(20);
  assert.equal(chrome.openPopupCalls, 1);

  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, true);
  await waitForDesktopVersionWarning(popup, false);
});

test("a timely new SDK handshake does not flash a false outdated warning", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true, sdkHandshakeTimeoutMs: 20 });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  const popup = connectPopup(background);
  emitSdkHello(sdk, "0.2.12");
  await delay(50);
  assert.equal(chrome.openPopupCalls, 0);
  assert.equal(
    popup.sent.some((message) => message.type === "sdk_version_warning_state" && message.warning?.outdated === true),
    false
  );
  await waitForSdkVersionWarning(popup, false);
});

test("successful desktop ping with a lower major/minor shows a desktop warning", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, native, "ping", { connected: true, version: "0.1.99" });
  await waitFor(() => chrome.openPopupCalls === 1, "outdated Desktop did not auto-open");

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, true);
  await waitForSdkVersionWarning(popup, false);
});

test("successful desktop ping with the same major/minor does not warn", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, native, "ping", { connected: true, version: "0.2.99" });
  await flush();
  assert.equal(chrome.openPopupCalls, 0);

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, false);
});

test("successful desktop ping without a version is treated as legacy/outdated", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, native, "ping", { connected: true });
  await waitFor(() => chrome.openPopupCalls === 1);

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, true);
});

test("successful desktop ping with a malformed version is treated as legacy/outdated", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, native, "ping", { connected: true, version: "not-a-version" });
  await waitFor(() => chrome.openPopupCalls === 1);

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, true);
});

test("failed desktop ping does not manufacture an outdated warning", async () => {
  const chrome = createChrome();
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await flush();
  await delay(20);
  assert.equal(chrome.openPopupCalls, 0);
  assert.equal(sdk.sent.some((message) => message.type === "error"), false);

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, false);
  await waitForSdkVersionWarning(popup, false);
});

test("dismissing desktop warning is preserved across repeated pings of the same process", async () => {
  const chrome = createChrome();
  const nativeA = new MockPort();
  const nativeB = new MockPort();
  chrome.nativePortQueue.push(nativeA, nativeB);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, nativeA, "ping", { connected: true, version: "0.1.0", processId: 10 });
  await waitFor(() => chrome.openPopupCalls === 1);
  await waitFor(() => nativeA.disconnectCount === 1, "idle native port was not disconnected");

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, true);
  popup.emit({ type: "dismiss_desktop_version_warning" });
  await waitForDesktopVersionWarning(popup, false);

  popup.disconnect();
  const reconnected = connectExternal(chrome, "https://app.example.test/page", 17);
  emitSdkHello(reconnected, "0.2.12");
  await respondToNativeType(background, nativeB, "ping", { connected: true, version: "0.1.0", processId: 10 });
  await flush();
  await delay(20);
  assert.equal(chrome.openPopupCalls, 1);

  const laterPopup = connectPopup(background);
  await waitForDesktopVersionWarning(laterPopup, false);
});

test("a different desktop processId creates a new outdated warning occurrence", async () => {
  const chrome = createChrome();
  const nativeA = new MockPort();
  const nativeB = new MockPort();
  chrome.nativePortQueue.push(nativeA, nativeB);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, nativeA, "ping", { connected: true, version: "0.1.0", processId: 10 });
  await waitFor(() => chrome.openPopupCalls === 1);

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, true);
  popup.emit({ type: "dismiss_desktop_version_warning" });
  await waitForDesktopVersionWarning(popup, false);
  popup.disconnect();
  await waitFor(() => nativeA.disconnectCount === 1, "idle native port was not disconnected");

  const reconnected = connectExternal(chrome, "https://app.example.test/page", 17);
  emitSdkHello(reconnected, "0.2.12");
  await respondToNativeType(background, nativeB, "ping", { connected: true, version: "0.1.0", processId: 20 });
  await waitFor(() => chrome.openPopupCalls === 2, "a new Desktop process did not re-arm the outdated warning");

  const laterPopup = connectPopup(background);
  await waitForDesktopVersionWarning(laterPopup, true);
});

test("desktop process identity change from outdated to compatible clears the warning", async () => {
  const chrome = createChrome();
  const nativeA = new MockPort();
  const nativeB = new MockPort();
  chrome.nativePortQueue.push(nativeA, nativeB);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, nativeA, "ping", { connected: true, version: "0.1.0", processId: 10 });
  await waitFor(() => chrome.openPopupCalls === 1);
  await waitFor(() => nativeA.disconnectCount === 1);

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, true);

  const reconnected = connectExternal(chrome, "https://app.example.test/page", 17);
  emitSdkHello(reconnected, "0.2.12");
  await respondToNativeType(background, nativeB, "ping", { connected: true, version: "0.2.12", processId: 20 });
  await waitForDesktopVersionWarning(popup, false);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);
});

test("a new SDK handshake re-probes desktop even when a cached result exists", async () => {
  const chrome = createChrome();
  const nativeA = new MockPort();
  const nativeB = new MockPort();
  chrome.nativePortQueue.push(nativeA, nativeB);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, nativeA, "ping", { connected: true, version: "0.2.12", processId: 10 });
  await flush();
  await waitFor(() => nativeA.disconnectCount === 1, "idle native port was not disconnected");
  assert.equal(chrome.openPopupCalls, 0);

  const next = connectExternal(chrome, "https://app.example.test/page", 17);
  emitSdkHello(next, "0.2.12");
  await waitFor(() => nativeB.sent.some((message) => message.type === "ping"), "cached desktop status skipped the new handshake probe");
  await respondToNativeType(background, nativeB, "ping", { connected: true, version: "0.1.0", processId: 10 });
  await waitFor(() => chrome.openPopupCalls === 1, "re-probed outdated Desktop did not become visible");

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, true);
});

test("intentional native idle disconnect does not create a new desktop warning occurrence", async () => {
  const chrome = createChrome();
  const nativeA = new MockPort();
  const nativeB = new MockPort();
  chrome.nativePortQueue.push(nativeA, nativeB);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, nativeA, "ping", { connected: true, version: "0.1.0", processId: 10 });
  await waitFor(() => chrome.openPopupCalls === 1);

  const popup = connectPopup(background);
  await waitForDesktopVersionWarning(popup, true);
  popup.emit({ type: "dismiss_desktop_version_warning" });
  await waitForDesktopVersionWarning(popup, false);
  await waitFor(() => nativeA.disconnectCount === 1, "idle native port was not disconnected");
  assert.equal(chrome.openPopupCalls, 1);

  popup.disconnect();
  emitPageActivity(sdk, true);
  await flush();
  await delay(20);
  assert.equal(chrome.openPopupCalls, 1);
  assert.equal(nativeB.sent.length, 0);

  const laterPopup = connectPopup(background);
  await waitForDesktopVersionWarning(laterPopup, false);
});

test("desktop warning waits for an SDK-backed tab before auto-opening", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 99);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, native, "ping", { connected: true, version: "0.1.0" });
  await flush();
  assert.equal(chrome.openPopupCalls, 0);

  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await waitFor(() => chrome.openPopupCalls === 1, "Desktop warning did not auto-open after SDK tab activation");
});

test("an already-open popup receives desktop warning without a redundant openPopup", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  const popup = connectPopup(background);
  emitSdkHello(sdk, "0.2.12");
  await respondToNativeType(background, native, "ping", { connected: true, version: "0.1.0" });
  await waitForDesktopVersionWarning(popup, true);
  assert.equal(chrome.openPopupCalls, 0);
});

test("simultaneous SDK and Desktop outdated states do not double-open the popup", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitSdkHello(sdk, "0.1.0");
  await waitFor(() => chrome.openPopupCalls === 1, "outdated SDK did not auto-open");
  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, true);
  await respondToNativeType(background, native, "ping", { connected: true, version: "0.1.0", processId: 10 });
  await waitForDesktopVersionWarning(popup, true);
  await flush();
  assert.equal(chrome.openPopupCalls, 1);
});

test("provider error and version warning share in-flight openPopup arbitration", async () => {
  const chrome = createChrome();
  const native = new MockPort();
  chrome.nativePortQueue.push(native);
  let releaseOpen = null;
  chrome.action.openPopup = () => {
    chrome.openPopupCalls += 1;
    return new Promise((resolve) => {
      releaseOpen = resolve;
    });
  };
  const background = createBackground(chrome, { disableReconnect: true });
  background.start();

  const sdk = connectExternal(chrome, "https://app.example.test/page", 17);
  setCurrentBrowserTab(chrome, 17);
  emitPageActivity(sdk, true);
  await createSdkSession(background, sdk, native, "thread_active");

  const outdated = connectExternal(chrome, "https://app.example.test/page", 17);
  emitSdkHello(outdated, "0.1.0");
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_active", "codex", "quota exceeded"),
  });

  await waitFor(() => chrome.openPopupCalls === 1, "openPopup was not started for the racing notifications");
  await delay(20);
  assert.equal(chrome.openPopupCalls, 1, "concurrent notification paths issued a second in-flight openPopup");
  assert.equal(typeof releaseOpen, "function");
  releaseOpen();

  await waitFor(() => storedProviderError(chrome, 17)?.autoPopupConsumed === true, "provider error was not consumed after the shared open");
  const popup = connectPopup(background);
  await waitForSdkVersionWarning(popup, true);
  await waitForProviderErrorState(popup, { provider: "codex", message: "quota exceeded" });
  await waitForDesktopVersionWarning(popup, false);
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, true);

  chrome.action.openPopup = async () => {
    chrome.openPopupCalls += 1;
  };
  background.handleNativeMessage({
    type: "thread_event",
    event: providerErrorEvent("thread_active", "codex", "quota exceeded", 2),
  });
  await waitFor(() => chrome.openPopupCalls === 2, "a later provider-error occurrence could not auto-open");
  await waitForStoredTabError(chrome, 17, { provider: "codex", message: "quota exceeded" });
  assert.equal(storedProviderError(chrome, 17)?.seq, 2);
  assert.equal(storedProviderError(chrome, 17)?.autoPopupConsumed, true);
});
