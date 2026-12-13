import { ExtensionContext } from "vscode";
import * as vscode from "vscode";
import {
  LanguageClient as NodeLanguageClient,
  ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";
import { PassThrough, Transform } from "stream";
import { Worker as WorkerThread } from "worker_threads";
import {
  applyFormatOnTypeDefaults,
  buildClientOptions,
  registerFsHandlers,
  setupBroadcastLogging,
  setupVirtualDocProvider,
} from "./common";

import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { download } from "./download";

const VERSION_REGEX = /version=([^ ]*)/;
const REPO = "SemanticWebLanguageServer/swls";
const PLAIN = "swls";
const BINARY_NAME = os.platform() === "win32" ? "swls.exe" : "swls";

function getTarget(): string {
  const platform = os.platform();
  const arch = os.arch();

  if (platform === "win32" && arch === "x64") {
    return "windows-x86_64.exe";
  }
  if (platform === "win32" && arch === "arm64") {
    return "windows-arm64.exe";
  }
  if (platform === "linux" && arch === "x64") {
    return "linux-x86_64";
  }
  if (platform === "linux" && arch === "arm64") {
    return "linux-aarch64";
  }
  if (platform === "darwin" && arch === "x64") {
    return "macos-x86_64";
  }
  if (platform === "darwin" && arch === "arm64") {
    return "macos-arm64";
  }

  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}

function getCurrentVersion(
  command: string,
  channel: vscode.OutputChannel,
): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, ["--version"], (error, stdout) => {
      if (error) {
        channel.appendLine(`Error ${error}`);
        return resolve("");
      }

      channel.appendLine(stdout);
      const result = VERSION_REGEX.exec(stdout);
      resolve((result && result[1]) || "");
    });
  });
}

async function currentCommand(
  context: vscode.ExtensionContext,
): Promise<string> {
  const cfg = vscode.workspace.getConfiguration("swls");
  const userCommand = cfg.get<string>("command", "").trim();
  if (userCommand) {
    return userCommand;
  }

  const binaryPath = path.join(context.extensionPath, BINARY_NAME);
  if (fs.existsSync(binaryPath)) {
    return binaryPath;
  }

  throw new Error("Binary not found");
}

async function install(
  context: vscode.ExtensionContext,
  channel: vscode.OutputChannel,
  version?: string,
): Promise<string> {
  version = version ?? (await getLatestRelease("stable")).tag;

  const binaryPath = path.join(context.extensionPath, BINARY_NAME);
  const tmpPath = path.join(context.extensionPath, `${BINARY_NAME}.tmp`);

  const target = getTarget();
  const url = `https://github.com/${REPO}/releases/download/${version}/${PLAIN}-${target}`;
  channel.appendLine(`Downloading from ${url} to ${tmpPath}`);

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Installing LSP...",
      },
      async (progress) => {
        channel.appendLine(`Starting download`);
        await download(url, tmpPath, progress);
        channel.appendLine(`Download is done`);
      },
    );
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }

  if (os.platform() !== "win32") {
    fs.chmodSync(tmpPath, 0o755);
  }

  fs.renameSync(tmpPath, binaryPath);
  channel.appendLine(`Installed to ${binaryPath}`);

  return binaryPath;
}

/** A release to install: its tag (for the download URL) and the version the
 *  binary it contains reports (to compare with the installed one). */
interface Release {
  tag: string;
  version: string;
}

/** `stable` follows the `swls-vX.Y.Z` releases, `nightly` the rolling
 *  `nightly` release that is rebuilt on every push to main. */
type Channel = "stable" | "nightly";

async function getLatestRelease(channel: Channel): Promise<Release> {
  if (channel === "nightly") {
    const res = await fetch(
      `https://api.github.com/repos/${REPO}/releases/tags/nightly`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) {
      throw new Error(`No nightly release found (status ${res.status})`);
    }
    const json: { tag_name: string; name?: string } = await res.json();
    // The release is named after the build ("nightly-f8d8ea8"), which is
    // also the version its binaries report.
    if (!json.name) {
      throw new Error("The nightly release has no name");
    }
    return { tag: json.tag_name, version: json.name };
  }

  const res = await fetch(`https://api.github.com/repos/${REPO}/releases`, {
    signal: AbortSignal.timeout(10_000),
  });
  const json: { tag_name: string }[] = await res.json();
  // Match only the main binary releases (swls-vX.Y.Z), not the per-language
  // sub-crate tags (swls-lang-*, swls-core-*) which also start with "swls-",
  // nor the rolling nightly release.
  const latest = json.find((x) => /^swls-v\d/.test(x.tag_name ?? ""));
  if (!latest) {
    throw new Error("No valid release found");
  }
  // `swls --version` reports a bare semver (e.g. "0.3.0") or the release tag
  // ("swls-v0.3.0"); both are normalized to the bare semver.
  return {
    tag: latest.tag_name,
    version: latest.tag_name.replace(/^swls-v/, ""),
  };
}

async function checkForUpdates(
  autoUpdate: boolean,
  context: vscode.ExtensionContext,
  channel: vscode.OutputChannel,
): Promise<void> {
  let currentVersion = "";
  try {
    const cmd = await currentCommand(context);
    currentVersion = await getCurrentVersion(cmd, channel);
  } catch {
    // no binary installed yet
  }
  // The binary may report its version as a bare semver ("0.4.0") or as the
  // release tag ("swls-v0.4.0"), depending on build. Normalize the same way
  // as `latestVersion` below so equal versions actually compare equal.
  currentVersion = currentVersion.replace(/^swls-v/, "");

  const releaseChannel =
    vscode.workspace.getConfiguration("swls").get<Channel>("channel") ??
    "stable";
  let latest: Release;
  try {
    latest = await getLatestRelease(releaseChannel);
  } catch (err) {
    channel.appendLine(`Failed to fetch latest ${releaseChannel} release: ${err}`);
    return;
  }
  const latestVersion = latest.version;

  if (currentVersion === latestVersion) {
    channel.appendLine(`Already at latest ${releaseChannel} version: ${currentVersion}`);
    return;
  }

  const isInstall = currentVersion === "";
  let doUpdate = autoUpdate;
  if (!doUpdate) {
    const label = isInstall ? "Install" : "Update";
    const message = isInstall
      ? "swls language server is available. Install it now?"
      : `swls update available: ${currentVersion} → ${latestVersion}`;
    const choice = await vscode.window.showInformationMessage(
      message,
      label,
      "Cancel",
    );
    doUpdate = choice === label;
  }

  if (!doUpdate) {return;}

  try {
    await install(context, channel, latest.tag);
  } catch (err) {
    channel.appendLine(`Failed to install: ${err}`);
    vscode.window.showWarningMessage(`swls: installation failed. (${err})`);
    return;
  }

  const choice = await vscode.window.showInformationMessage(
    isInstall
      ? "swls language server installed. Reload window to use native binary."
      : "swls updated. Reload window to apply.",
    "Reload",
    "Later",
  );
  if (choice === "Reload") {
    vscode.commands.executeCommand("workbench.action.reloadWindow");
  }
}

let client: NodeLanguageClient | undefined;

// Bridges a worker_threads Worker to the LSP StreamInfo interface.
// The worker sends/receives parsed JSON objects (no framing), so we add
// Content-Length framing on the way out and strip it on the way in.
function createWorkerTransport(worker: WorkerThread) {
  const reader = new PassThrough();

  worker.on("message", (msg: unknown) => {
    const json = JSON.stringify(msg);
    const len = Buffer.byteLength(json, "utf8");
    reader.push(`Content-Length: ${len}\r\n\r\n${json}`);
  });

  let buf = Buffer.alloc(0);
  const writer = new Transform({
    transform(chunk: Buffer, _enc, done) {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep === -1) {break;}
        const header = buf.subarray(0, sep).toString("ascii");
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) {
          buf = buf.subarray(sep + 4);
          continue;
        }
        const len = Number(m[1]);
        const start = sep + 4;
        if (buf.length < start + len) {break;}
        worker.postMessage(
          JSON.parse(buf.subarray(start, start + len).toString("utf8")),
        );
        buf = buf.subarray(start + len);
      }
      done();
    },
  });

  return { reader, writer };
}

async function startWasm(
  context: vscode.ExtensionContext,
  clientOptions: ReturnType<typeof buildClientOptions>,
  channel: vscode.OutputChannel,
): Promise<void> {
  setupBroadcastLogging(channel);
  setupVirtualDocProvider();

  const shimPath = context.asAbsolutePath("server/dist/nodeWorkerShim.js");
  const worker = new WorkerThread(shimPath);

  await new Promise<void>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("online", resolve);
  });
  worker.removeAllListeners("error");

  worker.on("error", (err) => channel.appendLine("WASM worker error: " + err));
  worker.postMessage({ context: context.extensionUri.toString() });

  const { reader, writer } = createWorkerTransport(worker);
  const wasmClient = new NodeLanguageClient(
    "semantic-web-lsp",
    "semantic-web-lsp",
    (): Promise<{ reader: PassThrough; writer: Transform }> =>
      Promise.resolve({ reader, writer }),
    clientOptions,
  );
  registerFsHandlers(wasmClient, channel);

  await new Promise((res) => setTimeout(res, 200));
  await wasmClient.start();
  client = wasmClient;
  channel.appendLine("WASM client started");
}

export async function activate(context: ExtensionContext) {
  const channel = vscode.window.createOutputChannel("swls");
  applyFormatOnTypeDefaults(context, channel).catch((err) => {
    channel.appendLine(`Failed to apply formatOnType defaults: ${err}`);
  });
  const cfg = vscode.workspace.getConfiguration("swls");
  const clientOptions = buildClientOptions(cfg);
  const checkUpdate = cfg.get<boolean>("checkUpdate") ?? true;
  const autoUpdate = cfg.get<boolean>("automaticUpdate") ?? false;
  const forceWasm = cfg.get<boolean>("forceWasm") ?? false;

  // Start immediately with whatever is locally available, unless the user
  // forces the bundled WASM server.
  let startedNative = false;
  if (forceWasm) {
    channel.appendLine("swls.forceWasm enabled; skipping native binary");
  } else {
    try {
      const serverBin = await currentCommand(context);
      channel.appendLine("Attempting to start native binary: " + serverBin);
      const nodeClient = new NodeLanguageClient(
        "semantic-web-lsp",
        "semantic-web-lsp",
        {
          command: serverBin,
          transport: TransportKind.stdio,
        } satisfies ServerOptions,
        clientOptions,
      );
      try {
        await nodeClient.start();
        client = nodeClient;
        startedNative = true;
        channel.appendLine("Native binary started");
      } catch (err) {
        await nodeClient.stop().catch(() => {});
        channel.appendLine("Failed to start native binary: " + err);
      }
    } catch (err) {
      channel.appendLine("No local binary found: " + err);
    }
  }

  if (!startedNative) {
    channel.appendLine("Starting WASM worker");
    try {
      await startWasm(context, clientOptions, channel);
    } catch (err) {
      vscode.window.showWarningMessage(`swls: Failed to start WASM. (${err})`);
    }
  }

  // Background: check for updates / prompt to install. Skipped under forceWasm,
  // since the native binary it would install is never used.
  if (checkUpdate && !forceWasm) {
    checkForUpdates(autoUpdate, context, channel).catch((err) => {
      channel.appendLine(`Update check failed: ${err}`);
    });
  }

  // Switching between stable and nightly offers the other channel's build
  // right away instead of at the next start.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("swls.channel")) {
        return;
      }
      const cfg = vscode.workspace.getConfiguration("swls");
      if (cfg.get<boolean>("forceWasm") || cfg.get<string>("command", "").trim()) {
        return;
      }
      checkForUpdates(
        cfg.get<boolean>("automaticUpdate") ?? false,
        context,
        channel,
      ).catch((err) => {
        channel.appendLine(`Update check failed: ${err}`);
      });
    }),
  );
}

export async function deactivate(): Promise<void> {
  await client?.stop();
}
