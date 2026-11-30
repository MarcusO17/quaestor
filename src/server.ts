import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_MODEL = "Qwen/Qwen3-VL-2B-Instruct-GGUF:Q8_0";
export const DEFAULT_REFINE_MODEL = "ggml-org/Qwen3.5-4B-GGUF:Q4_K_M";
export const DEFAULT_PORT = 8080;

export interface ServerConfig {
  binary: string;
  model: string;
  port: number;
  startupTimeoutMs: number;
}

export function defaultServerConfig(): ServerConfig {
  return {
    binary: resolveDefaultBinary(),
    model: DEFAULT_MODEL,
    port: DEFAULT_PORT,
    startupTimeoutMs: 180_000,
  };
}

export function resolveDefaultBinary(): string {
  const isWin = process.platform === "win32";
  const exeName = isWin ? "llama-server.exe" : "llama-server";

  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  if (isWin) {
    const fallbacks = [
      "E:\\001Programs\\Llamaserver\\llama-server.exe",
      "C:\\Program Files\\llama.cpp\\llama-server.exe",
    ];
    if (process.env.LOCALAPPDATA) {
      fallbacks.push(
        path.join(
          process.env.LOCALAPPDATA,
          "Programs",
          "llama.cpp",
          "llama-server.exe",
        ),
      );
    }
    for (const candidate of fallbacks) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }

  return "llama-server";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findSiblingMmproj(modelPath: string): string | null {
  try {
    const dir = path.dirname(modelPath);
    const entries = fs.readdirSync(dir);
    const mmproj = entries.find(
      (f) => f.toLowerCase().includes("mmproj") && f.toLowerCase().endsWith(".gguf"),
    );
    return mmproj ? path.join(dir, mmproj) : null;
  } catch {
    return null;
  }
}

export function buildServerArgs(config: ServerConfig): string[] {
  const isLocalFile =
    config.model.toLowerCase().endsWith(".gguf") &&
    fs.existsSync(config.model) &&
    fs.statSync(config.model).isFile();

  if (isLocalFile) {
    const args = ["-m", config.model];
    const mmproj = findSiblingMmproj(config.model);
    if (mmproj) {
      args.push("--mmproj", mmproj);
    }
    args.push("--port", String(config.port), "--temp", "0");
    return args;
  }

  return ["-hf", config.model, "--port", String(config.port), "--temp", "0"];
}

/**
 * On-demand `llama-server` child process manager.
 * Always call `stop()` in a `finally` block so no background daemon remains.
 */
export class LlamaServer {
  private child: ChildProcess;
  private readonly port: number;
  private exited = false;
  private exitCode: number | null = null;
  private spawnError: Error | null = null;
  private readonly onProcessExit: () => void;

  private constructor(child: ChildProcess, port: number) {
    this.child = child;
    this.port = port;
    this.onProcessExit = () => this.stop();
    process.once("exit", this.onProcessExit);

    child.on("error", (err) => {
      this.spawnError = err;
      this.exited = true;
    });
    child.on("exit", (code) => {
      this.exitCode = code;
      this.exited = true;
    });
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get isRunning(): boolean {
    return !this.exited && !this.child.killed;
  }

  static async start(
    config: ServerConfig,
    signal?: AbortSignal,
    onLog?: (line: string) => void,
  ): Promise<LlamaServer> {
    const child = spawn(config.binary, buildServerArgs(config), {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const attachStream = (stream: NodeJS.ReadableStream | null) => {
      if (!stream || !onLog) return;
      let buffer = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const raw of lines) {
          const line = raw.trim();
          if (line) {
            onLog(line);
          }
        }
      });
    };

    attachStream(child.stdout);
    attachStream(child.stderr);

    const server = new LlamaServer(child, config.port);
    try {
      await server.waitUntilHealthy(config.startupTimeoutMs, signal);
      return server;
    } catch (err) {
      server.stop();
      throw err;
    }
  }

  private async waitUntilHealthy(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const healthUrl = `${this.baseUrl}/health`;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      if (signal?.aborted) {
        throw new Error("server startup cancelled");
      }
      if (this.spawnError) {
        throw new Error(
          `failed to launch '${this.child.spawnfile}': ${this.spawnError.message}`,
        );
      }
      if (this.exited) {
        throw new Error(
          `llama-server exited before becoming ready (code ${this.exitCode ?? "unknown"})`,
        );
      }

      try {
        const res = await fetch(healthUrl, {
          signal: AbortSignal.timeout(2000),
        });
        if (res.status === 200) {
          return;
        }
      } catch {
        // Still booting
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `llama-server did not pass /health within ${Math.round(timeoutMs / 1000)}s`,
        );
      }

      await sleep(400);
    }
  }

  stop(): void {
    process.removeListener("exit", this.onProcessExit);
    if (!this.exited && !this.child.killed) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        try {
          this.child.kill();
        } catch {
          // Ignore already exited
        }
      }
    }
  }

  /**
   * Stops the child process and waits until it exits so VRAM and the TCP port
   * are fully released before launching the Pass 2 model.
   */
  async stopAndWait(timeoutMs = 5000): Promise<void> {
    if (this.exited) {
      process.removeListener("exit", this.onProcessExit);
      return;
    }

    const exitPromise = new Promise<void>((resolve) => {
      const done = () => resolve();
      this.child.once("exit", done);
      this.child.once("close", done);
    });

    this.stop();

    await Promise.race([
      exitPromise,
      sleep(timeoutMs).then(() => {
        if (!this.exited) {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }),
    ]);
    // Brief grace pause on Windows for socket & VRAM release
    await sleep(250);
  }
}
