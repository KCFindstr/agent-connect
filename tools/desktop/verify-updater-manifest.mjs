#!/usr/bin/env node
/**
 * Verifies every platform entry in Tauri's generated `latest.json` against the
 * minisign public key embedded in `apps/desktop/src-tauri/tauri.conf.json`.
 *
 * Usage:
 *   node tools/desktop/verify-updater-manifest.mjs <release-assets-dir> <tauri.conf.json>
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function decodeMinisignPubkey(encoded) {
  const text = Buffer.from(encoded.trim(), "base64").toString("utf8");
  const lines = text.trim().split(/\r?\n/);
  const keyB64 = lines.length >= 2 ? lines[1].trim() : lines[0].trim();
  const bin = Buffer.from(keyB64, "base64");
  if (bin.length !== 42) {
    throw new Error(`Invalid minisign public key length: expected 42 bytes, got ${bin.length}`);
  }
  const alg = bin.subarray(0, 2).toString("ascii");
  if (alg !== "Ed" && alg !== "ED") {
    throw new Error(`Unsupported minisign public key algorithm: ${alg}`);
  }
  const keyId = bin.subarray(2, 10);
  const rawPub = bin.subarray(10, 42);
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]),
    format: "der",
    type: "spki",
  });
  return { keyId, publicKey };
}

function decodeMinisignSignature(encoded) {
  const raw = encoded.trim();
  const text = raw.includes("\n")
    ? raw
    : Buffer.from(raw, "base64").toString("utf8");
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 4) {
    throw new Error(`Invalid minisign signature format: expected 4 lines, got ${lines.length}`);
  }
  const bin1 = Buffer.from(lines[1].trim(), "base64");
  if (bin1.length !== 74) {
    throw new Error(`Invalid minisign signature payload length: expected 74 bytes, got ${bin1.length}`);
  }
  const trustedLine = lines[2];
  if (!trustedLine.startsWith("trusted comment: ")) {
    throw new Error("Missing minisign trusted comment line");
  }
  const globalSig = Buffer.from(lines[3].trim(), "base64");
  if (globalSig.length !== 64) {
    throw new Error(`Invalid minisign global signature length: expected 64 bytes, got ${globalSig.length}`);
  }
  const alg = bin1.subarray(0, 2).toString("ascii");
  if (alg !== "Ed" && alg !== "ED") {
    throw new Error(`Unsupported minisign signature algorithm: ${alg}`);
  }
  return {
    isPrehashed: alg === "ED",
    keyId: bin1.subarray(2, 10),
    signature: bin1.subarray(10, 74),
    trustedComment: trustedLine.slice("trusted comment: ".length),
    globalSig,
  };
}

function extractSignedVersion(trustedComment) {
  for (const field of trustedComment.split("\t")) {
    if (field.startsWith("version:")) {
      const value = field.slice("version:".length).trim();
      if (value.length > 0) return value;
    }
  }
  return null;
}

export function verifyArtifactSignature(filePath, signatureText, pubkeyEncoded, expectedVersion) {
  const { keyId: pubKeyId, publicKey } = decodeMinisignPubkey(pubkeyEncoded);
  const sig = decodeMinisignSignature(signatureText);

  if (!pubKeyId.equals(sig.keyId)) {
    throw new Error(
      `Signing key ID mismatch for ${path.basename(filePath)}: pubkey=${pubKeyId.toString("hex")}, sig=${sig.keyId.toString("hex")}`,
    );
  }

  const fileBytes = fs.readFileSync(filePath);
  const payload = sig.isPrehashed
    ? crypto.createHash("blake2b512").update(fileBytes).digest()
    : fileBytes;

  if (!crypto.verify(null, payload, publicKey, sig.signature)) {
    throw new Error(`Invalid minisign artifact signature for ${path.basename(filePath)}`);
  }

  const globalMsg = Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, "utf8")]);
  if (!crypto.verify(null, globalMsg, publicKey, sig.globalSig)) {
    throw new Error(`Invalid minisign global signature for ${path.basename(filePath)}`);
  }

  // Only inspect trustedComment AFTER verifying the global signature above.
  const signedVersion = extractSignedVersion(sig.trustedComment);
  if (!signedVersion) {
    throw new Error(
      `Signature for ${path.basename(filePath)} is missing a signed version in its trusted comment (trusted comment: ${sig.trustedComment})`,
    );
  }
  if (expectedVersion) {
    const normSigned = signedVersion.replace(/^v/i, "");
    const normExpected = expectedVersion.replace(/^v/i, "");
    if (normSigned !== normExpected) {
      throw new Error(
        `Signed version mismatch for ${path.basename(filePath)}: signed=${signedVersion}, manifest=${expectedVersion}`,
      );
    }
  }
}

export function verifyManifestDir(assetsDir, tauriConfPath) {
  const conf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
  const pubkey = conf?.plugins?.updater?.pubkey;
  if (typeof pubkey !== "string" || pubkey.trim().length === 0) {
    throw new Error(`Missing plugins.updater.pubkey in ${tauriConfPath}`);
  }

  const manifestPath = path.join(assetsDir, "latest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const expectedVersion = typeof manifest?.version === "string" ? manifest.version.trim() : "";
  if (!expectedVersion) {
    throw new Error("latest.json is missing a valid version string");
  }
  const platforms = manifest?.platforms ?? {};
  const entries = Object.entries(platforms);
  if (entries.length === 0) {
    throw new Error("latest.json contains no platform entries");
  }

  const verifiedBundles = new Set();
  for (const [target, entry] of entries) {
    if (!entry || typeof entry.url !== "string" || typeof entry.signature !== "string") {
      throw new Error(`Malformed platform entry for ${target}`);
    }
    const parsedUrl = new URL(entry.url);
    const filename = path.basename(parsedUrl.pathname);
    const bundlePath = path.join(assetsDir, filename);
    if (!fs.existsSync(bundlePath)) {
      throw new Error(`Bundle referenced by latest.json (${target}) not found: ${bundlePath}`);
    }
    if (!verifiedBundles.has(bundlePath)) {
      verifyArtifactSignature(bundlePath, entry.signature, pubkey, expectedVersion);
      verifiedBundles.add(bundlePath);
      console.log(`Verified minisign signature + version (${expectedVersion}): ${filename} (${target})`);
    }
  }
  return verifiedBundles.size;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("verify-updater-manifest.mjs")) {
  const [assetsDir, tauriConfPath] = process.argv.slice(2);
  if (!assetsDir || !tauriConfPath) {
    console.error("Usage: node tools/desktop/verify-updater-manifest.mjs <release-assets-dir> <tauri.conf.json>");
    process.exit(1);
  }
  const count = verifyManifestDir(assetsDir, tauriConfPath);
  console.log(`All ${count} signed updater artifact(s) verified against embedded pubkey.`);
}
