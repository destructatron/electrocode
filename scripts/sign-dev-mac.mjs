// macOS only: give the *dev* Electron.app a real (ad-hoc) code signature so
// desktop notifications are delivered. Electron 42+ posts macOS notifications
// through UNNotification, which refuses anything but a signed app — the
// bundle Electron ships with carries only the linker's ad-hoc signature
// (flags=0x20002 adhoc,linker-signed), which UNNotification rejects with
// "UNErrorDomain error 1". Re-signing drops that flag and the banner appears.
//
// Opt-in on purpose: it rewrites a file under node_modules (npm install puts it
// back), and because an ad-hoc signature has no stable identity, macOS may ask
// for the "Electron Safe Storage" keychain item once per re-sign. For a
// prompt-free dev loop, create a self-signed *code signing* certificate
// (Keychain Access → Certificate Assistant → Create a Certificate, identity
// type Self-Signed Root, codeSigning) and sign with its name instead:
//
//   npm run sign:dev -- "My Dev Certificate"
//
// Verified: with the linker-signed flag gone, a finished turn's notification
// turns up in Notification Center; before signing, show() emitted
// UNErrorDomain error 1 and nothing was delivered.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));

if (process.platform !== "darwin") {
  console.log("sign:dev is macOS only — nothing to do.");
  process.exit(0);
}

const app = join(projectRoot, "node_modules", "electron", "dist", "Electron.app");
if (!existsSync(app)) {
  console.error(`sign:dev found no Electron bundle at ${app} — run npm install first.`);
  process.exit(1);
}

const identity = process.argv[2] ?? "-";
const signed = spawnSync("codesign", ["--force", "--deep", "--sign", identity, app], {
  stdio: "inherit"
});
if (signed.status !== 0) process.exit(signed.status ?? 1);

const verify = spawnSync("codesign", ["-dv", app], { encoding: "utf8" });
const flags = String(verify.stderr ?? "").split("\n").find((line) => line.includes("flags="));
console.log(`Signed the dev app with "${identity}". ${flags?.trim() ?? ""}`);
console.log(
  "What matters is the linker-signed flag being gone: flags=0x2(adhoc) delivers notifications, " +
    "flags=0x20002(adhoc,linker-signed) does not."
);