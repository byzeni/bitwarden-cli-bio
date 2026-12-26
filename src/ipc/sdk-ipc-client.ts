import { logDebug } from "../log";
import { IpcSocketService } from "./ipc-socket.service";

type Sdk = typeof import("@bitwarden/sdk-internal");
type IpcClient = import("@bitwarden/sdk-internal").IpcClient;
type UserId = import("@bitwarden/sdk-internal").UserId;

/**
 * Biometrics status as reported over the SDK IPC channel.
 * Mirrors the SDK's `BiometricsStatus` enum.
 */
export enum SdkBiometricsStatus {
  Available = 0,
  UnlockNeeded = 1,
  HardwareUnavailable = 2,
  NotEnabled = 3,
}

const STATUS_TIMEOUT_MS = 5000;
const UNLOCK_TIMEOUT_MS = 60000;

let sdkPromise: Promise<Sdk> | null = null;

/**
 * Load the Bitwarden SDK lazily: its WASM module is large, and the legacy
 * protocol path does not need it.
 */
function loadSdk(): Promise<Sdk> {
  if (sdkPromise == null) {
    sdkPromise = import("@bitwarden/sdk-internal").then((mod) => {
      // The package is CommonJS; named exports may only be on `default`
      const sdk = ((mod as { default?: Sdk }).default ?? mod) as Sdk;
      try {
        sdk.init_sdk(sdk.LogLevel.Error);
      } catch (err) {
        logDebug(`init_sdk failed (continuing): ${String(err)}`);
      }
      return sdk;
    });
  }
  return sdkPromise;
}

interface WireIpcMessage {
  type: "bitwarden-ipc-message" | "forwarded-bitwarden-ipc-message";
  message: {
    destination: unknown;
    payload: number[];
    topic?: string | null;
  };
  originalSource?: unknown;
}

function isWireIpcMessage(message: unknown): message is WireIpcMessage {
  if (message == null || typeof message !== "object") {
    return false;
  }
  const m = message as Partial<WireIpcMessage>;
  return (
    (m.type === "bitwarden-ipc-message" ||
      m.type === "forwarded-bitwarden-ipc-message") &&
    m.message != null &&
    Array.isArray(m.message.payload)
  );
}

/**
 * Client for the Bitwarden SDK IPC protocol used by Desktop 2026.11+.
 *
 * Desktop routes frames from a client that announced itself as `cli` to its
 * renderer, which answers biometric RPCs registered through the SDK's
 * `ipcRegisterBiometricsHandlers`. Payloads are encrypted end to end by the
 * SDK's IPC session layer; this class only moves frames over the socket.
 */
export class SdkIpcClient {
  private readonly socket = new IpcSocketService();
  private readonly abort = new AbortController();
  private sdk: Sdk | null = null;
  private client: IpcClient | null = null;

  async connect(): Promise<void> {
    const sdk = await loadSdk();
    this.sdk = sdk;

    const backend = new sdk.IpcCommunicationBackend({
      send: async (message) => {
        this.socket.sendMessage({
          type: "bitwarden-ipc-message",
          message: {
            destination: message.destination,
            payload: [...message.payload],
            topic: message.topic,
          },
        });
      },
    });

    this.socket.onMessage((message) => {
      if (!isWireIpcMessage(message)) {
        logDebug("Ignoring non-SDK IPC frame");
        return;
      }
      try {
        backend.receive(
          new sdk.IncomingMessage(
            new Uint8Array(message.message.payload),
            message.message.destination as never,
            (message.originalSource ?? "DesktopRenderer") as never,
            message.message.topic,
          ),
        );
      } catch (err) {
        logDebug(`Failed to deliver SDK IPC frame: ${String(err)}`);
      }
    });

    await this.socket.connect();

    this.client = sdk.IpcClient.newWithSdkInMemorySessions(backend);
    await this.client.start(this.abort.signal);
  }

  private requireClient(): { sdk: Sdk; client: IpcClient } {
    if (this.sdk == null || this.client == null) {
      throw new Error("Not connected to desktop app");
    }
    return { sdk: this.sdk, client: this.client };
  }

  async getBiometricsStatus(userId: string): Promise<SdkBiometricsStatus> {
    const { sdk, client } = this.requireClient();
    const status = await sdk.ipcRequestGetBiometricsStatus(
      client,
      userId as unknown as UserId,
      AbortSignal.any([
        this.abort.signal,
        AbortSignal.timeout(STATUS_TIMEOUT_MS),
      ]),
    );
    return status as unknown as SdkBiometricsStatus;
  }

  /**
   * Prompt for biometrics on the Desktop app and return the user key (base64),
   * or null if the prompt was canceled or failed.
   */
  async unlockWithBiometrics(userId: string): Promise<string | null> {
    const { sdk, client } = this.requireClient();
    const response = await sdk.ipcRequestUnlockBiometrics(
      client,
      userId as unknown as UserId,
      AbortSignal.any([
        this.abort.signal,
        AbortSignal.timeout(UNLOCK_TIMEOUT_MS),
      ]),
    );
    return response?.user_key ?? null;
  }

  disconnect(): void {
    this.abort.abort();
    this.socket.disconnect();
    try {
      this.client?.free();
    } catch {
      // already freed
    }
    this.client = null;
  }
}
