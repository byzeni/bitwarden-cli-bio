import { spawn } from "node:child_process";
import packageJson from "../package.json";
import { attemptBiometricUnlock } from "./biometrics";
import { isPassthroughCommand } from "./passthrough";
import {
  clearStoredUserKey,
  generateSessionKey,
  storeUserKeyForSession,
} from "./session-storage";

function writeLn(s: string): void {
  if (process.env.BW_QUIET !== "true") {
    process.stdout.write(`${s}\n`);
  }
}

/**
 * Get the path to the official bw CLI.
 *
 * Shell aliases don't apply when spawning via child_process,
 * so aliasing bwbio as bw won't cause a conflict here.
 */
function getBwPath(): string {
  return "bw";
}

/**
 * Execute the official bw CLI with the given arguments.
 *
 * @param args - Command line arguments to pass to bw
 * @param sessionKey - Optional BW_SESSION value to set
 * @returns Exit code from bw
 */
async function executeBw(args: string[], sessionKey?: string): Promise<number> {
  return new Promise((resolve) => {
    const env = { ...process.env };

    if (sessionKey) {
      env.BW_SESSION = sessionKey;
    }

    // On Windows, spawn needs shell to resolve .cmd wrappers (e.g. bw.cmd).
    // Use string form (no args array) to avoid DEP0190: passing args with
    // shell:true is deprecated because they are concatenated, not escaped.
    const child =
      process.platform === "win32"
        ? spawn([getBwPath(), ...args].join(" "), {
            stdio: "inherit",
            env,
            shell: true,
          })
        : spawn(getBwPath(), args, { stdio: "inherit", env });

    // Keep bwbio alive until bw exits so cleanup still runs. Ctrl-C reaches
    // bw directly through the terminal's process group; forward the rest.
    const forward = (signal: NodeJS.Signals) => () => {
      if (signal !== "SIGINT") {
        child.kill(signal);
      }
    };
    const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(
      (signal) => [signal, forward(signal)] as const,
    );
    for (const [signal, handler] of handlers) {
      process.on(signal, handler);
    }
    const done = (code: number) => {
      for (const [signal, handler] of handlers) {
        process.off(signal, handler);
      }
      resolve(code);
    };

    child.on("error", (err) => {
      console.error(`Failed to execute bw: ${err.message}`);
      done(1);
    });

    child.on("close", (code) => {
      done(code ?? 0);
    });
  });
}

/**
 * Handle the 'unlock' command specially to output BW_SESSION export.
 */
async function handleUnlock(
  args: string[],
  sessionKey: string,
): Promise<number> {
  // Check if --raw flag is present
  const isRaw = args.includes("--raw");

  if (isRaw) {
    writeLn(sessionKey);
  } else {
    const greenBright = "\x1b[92m";
    const reset = "\x1b[0m";
    writeLn(`${greenBright}Your vault is now unlocked!${reset}\n`);
    writeLn(
      "To unlock your vault, set your session key to the `BW_SESSION` environment variable. ex:",
    );
    writeLn(`$ export BW_SESSION="${sessionKey}"`);
    writeLn(`> $env:BW_SESSION="${sessionKey}"\n`);
    writeLn(
      "You can also pass the session key to any command with the `--session` option. ex:",
    );
    writeLn(`$ bw list items --session ${sessionKey}`);
  }

  return 0;
}

/**
 * Main entry point for the CLI wrapper.
 *
 * Attempts biometric unlock via the Desktop app, then delegates to bw.
 * Skips biometrics when BW_SESSION is set, in non-interactive mode, or for passthrough commands.
 */
export async function main(args: string[]): Promise<number> {
  if (args.includes("--bwbio-version")) {
    writeLn(packageJson.version);
    return 0;
  }

  // Mirror --quiet and --nointeraction flags to env vars (same as bw CLI)
  if (args.includes("--quiet")) {
    process.env.BW_QUIET = "true";
  }
  if (args.includes("--nointeraction")) {
    process.env.BW_NOINTERACTION = "true";
  }

  // Skip biometric unlock when not needed or not possible.
  // Note: explicit 'unlock' command always attempts biometrics, even if BW_SESSION
  // is set (e.g. after lock → unlock in the same shell session).
  const isUnlockCommand = args[0] === "unlock";
  if (
    (process.env.BW_SESSION && !isUnlockCommand) ||
    process.env.BW_NOINTERACTION === "true" ||
    isPassthroughCommand(args)
  ) {
    return executeBw(args);
  }

  // Attempt biometric unlock
  const result = await attemptBiometricUnlock();

  if (result.success) {
    // Generate a new session key and store the user key
    const sessionKey = generateSessionKey();
    storeUserKeyForSession(result.userKeyB64, result.userId, sessionKey);

    // Check if this is an explicit 'unlock' command
    if (args[0] === "unlock") {
      return handleUnlock(args, sessionKey);
    }

    // Execute the requested command with a session that only lives for it,
    // so the next command asks for biometrics again
    try {
      return await executeBw(args, sessionKey);
    } finally {
      if (process.env.BWBIO_KEEP_SESSION !== "true") {
        clearStoredUserKey(result.userId, sessionKey);
      }
    }
  }

  // Biometric unlock failed or unavailable - fall back to regular bw CLI
  return executeBw(args);
}
