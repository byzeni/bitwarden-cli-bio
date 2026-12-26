import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearStoredUserKey,
  generateSessionKey,
  isEncryptedWithSessionKey,
  storeUserKeyForSession,
} from "./session-storage";

const userId = "00000000-0000-0000-0000-000000000001";
const storageKey = `__PROTECTED__${userId}_user_auto`;
const userKey = crypto.randomBytes(64).toString("base64");

describe("session storage cleanup", () => {
  let dir: string;
  let previous: string | undefined;

  const read = () =>
    JSON.parse(fs.readFileSync(path.join(dir, "data.json"), "utf8"));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bwbio-test-"));
    previous = process.env.BITWARDENCLI_APPDATA_DIR;
    process.env.BITWARDENCLI_APPDATA_DIR = dir;
  });

  afterEach(() => {
    if (previous === undefined) {
      delete process.env.BITWARDENCLI_APPDATA_DIR;
    } else {
      process.env.BITWARDENCLI_APPDATA_DIR = previous;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("recognizes data encrypted with the session key", () => {
    const sessionKey = generateSessionKey();
    storeUserKeyForSession(userKey, userId, sessionKey);
    const stored = read()[storageKey];

    expect(isEncryptedWithSessionKey(stored, sessionKey)).toBe(true);
    expect(isEncryptedWithSessionKey(stored, generateSessionKey())).toBe(false);
    expect(isEncryptedWithSessionKey(undefined, sessionKey)).toBe(false);
  });

  it("clears the key stored for its own session", () => {
    const sessionKey = generateSessionKey();
    storeUserKeyForSession(userKey, userId, sessionKey);

    clearStoredUserKey(userId, sessionKey);

    expect(read()[storageKey]).toBeUndefined();
  });

  it("keeps a key another session stored in the meantime", () => {
    const mine = generateSessionKey();
    const theirs = generateSessionKey();
    storeUserKeyForSession(userKey, userId, mine);
    storeUserKeyForSession(userKey, userId, theirs);

    clearStoredUserKey(userId, mine);

    expect(isEncryptedWithSessionKey(read()[storageKey], theirs)).toBe(true);
  });
});
