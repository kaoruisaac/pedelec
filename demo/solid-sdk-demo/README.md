# Pedelec SDK Solid Demo

This demo is a small SolidJS playground for validating the browser `pedelec` SDK through the Pedelec Chrome extension.

The transcript follows the current SDK chat contract: `onChatDelta()` is used for best-effort incremental rendering, while `onChat()` supplies completed logical assistant messages and reconciles the final text.

It demonstrates:

- SDK initialization and extension diagnostics
- `createSession`, `resumeSession`, same-handle session resume, and explicit `prepare()` before the first user turn
- multiple independent sessions
- `sendText`, `session.stop()` for interrupting the current turn without ending the session, completed chat messages, streaming chat deltas, session errors, and ended sessions
- frontend tool handlers and tool result/error display
- per-session transcript, tool call log, error log, and debug event log
- the managed `Pedelec.createSession()` flow and explicit `PedelecWorkspace.createSession()` flow
- `session.workspace.path` visibility without exposing a Desktop-managed absolute path
- `workspace.listFiles()`, `workspace.listFolders()`, and `workspace.run()` with raw output/truncation flags
- a plain `workspace.run()` demo that creates or overwrites `.pedelec-runtime/assets/workspace-run-demo.txt`; the file records the execution minute and second
- an explicit `workspace.run(..., { runtimeModules })` demo that passes the `workspace-inspector` module and prints immediate Workspace files/folders

## Install

Build the local SDK first, then install demo dependencies:

```bash
cd ../../sdk
npm install
npm run build

cd ../demo/solid-sdk-demo
npm install
```

## Run

```bash
npm run dev
```

Open the Vite URL in Chrome. The Pedelec extension must be loaded and the desktop/native host must be running.

Production builds use this extension id:

```txt
ogccgaminlphbkeghldidiiimajfdpag
```

During `npm run dev`, the demo first reads `PEDELEC_DEV_CHROME_EXTENSION_ID` from the repo-root `.env.local` and falls back to the production id when the value is missing or invalid:

```txt
PEDELEC_DEV_CHROME_EXTENSION_ID=mifjcaefhmigmhmejhficbnhgnecfibk
```

## Demo Tools

The page registers these frontend tools:

- `get_current_page`: returns the current page title and URL
- `get_selected_text`: returns the user's current text selection
- `ask_user`: opens an in-page prompt and returns the submitted text
- `throw_error`: intentionally throws to demonstrate tool handler errors

Unknown tools return a structured `TOOL_HANDLER_NOT_FOUND` result.

## Stop demo

Use **Stop** beside **Send** while the active session is running or waiting for a tool. The button is disabled when there is no active turn or when preparation/resumption is in progress, and displays **Stopping...** during the request.

Stop interrupts the current turn without ending the session. After successful confirmation, the session can accept another message. Expected `TURN_INTERRUPTED` responses are recorded in the event log rather than as errors; stop failures are shown in Errors.

## Workspace flows

The Create Session panel makes the two public flows explicit:

- Leave the Workspace in managed mode to call `pedelec.createSession()`.
- Click Open explicit Workspace to call `pedelec.openWorkspace()`. Cancellation leaves the current selection unchanged; a selected `PedelecWorkspace` handle is retained and used for `selectedWorkspace.createSession()`.
- Click Use managed to switch future sessions back to the managed flow. Existing sessions keep their own `session.workspace` handle, so multiple sessions can share one explicit Workspace.

The Workspace API panel exercises the active/selected Workspace directly. Its list path is omitted when empty, and the script result displays `exitCode`, raw `stdout`/`stderr`, and both truncation flags without parsing stdout.

Workspace runs do not inherit the Session's `memory-manager` module. `memory-manager` remains the Session/Agent example, while `workspace-inspector` is supplied only to its direct Workspace run.

## Common Errors

- `Extension unavailable`: load the Pedelec extension and confirm the extension id matches the SDK.
- `Approval rejected`: approve this origin from the Pedelec extension popup before creating or resuming a session.
- `Session busy`: wait for the active session to finish before sending another message.
- `Session ended`: resume the ended active session or create/resume another session before sending text.

## Runtime permissions

The Demo uses `defineRuntimeModule` / `runtimeModules` and keeps the default Sandbox Instance and Sessions. It does not request Full Access. `workspace.run()` remains Sandbox regardless of other Threads. To build a separate privileged integration, require explicit Instance opt-in, Extension approval of both Agent Sessions and Full Runtime Access, and Session opt-in; see the SDK session and Runtime security documentation. Existing `defineDenoModule` / `denoModules` integrations remain supported deprecated aliases, covered by SDK compatibility tests.
