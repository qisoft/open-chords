import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

const require = createRequire(import.meta.url);

it("keeps the macOS containment root out of the signed executable folder", () => {
  const root = mkdtempSync(join(tmpdir(), "open-chords-forge-packaging-"));
  const application = join(root, "Open Chords.app");
  const buildPath = join(application, "Contents", "Resources", "app");
  const containment = join(root, "containment");
  const service = join(containment, "OpenChordsAnalysisService.xpc");
  const runtime = join(root, "open-chords-analysis");
  const acquisition = join(root, "acquisition");
  mkdirSync(acquisition);
  writeFileSync(join(acquisition, "extractor"), "verified-extractor");
  const fusion = join(root, "open-chords-fusion");
  mkdirSync(fusion);
  writeFileSync(join(fusion, "entry.py"), "verified-entry");
  mkdirSync(join(service, "Contents"), { recursive: true });
  mkdirSync(buildPath, { recursive: true });
  writeFileSync(join(service, "Contents", "Info.plist"), "signed-service");
  writeFileSync(join(containment, "open-chords-containment-bridge"), "signed-bridge");
  mkdirSync(runtime);
  writeFileSync(join(runtime, "open-chords-analysis"), "signed-runtime");

  const packagingModule: unknown = require("../tools/forge-packaging.cjs");
  if (typeof packagingModule !== "object" || packagingModule === null) {
    throw new TypeError("Forge packaging module is unavailable");
  }
  const install = Reflect.get(packagingModule, "installStagedMacOSContainment");
  if (typeof install !== "function") throw new TypeError("macOS packaging hook is unavailable");
  let signedService = "";
  Reflect.apply(install, undefined, [
    {},
    buildPath,
    "43.4.0",
    "darwin",
    containment,
    runtime,
    "/fixtures/service-entitlements.plist",
    (path: string) => {
      signedService = path;
      expect(
        readFileSync(join(path, "Contents/Resources/open-chords-acquisition/extractor"), "utf8"),
      ).toBe("verified-extractor");
      expect(
        readFileSync(join(path, "Contents/Resources/open-chords-fusion/entry.py"), "utf8"),
      ).toBe("verified-entry");
    },
    undefined,
    acquisition,
    fusion,
  ]);

  expect(
    readFileSync(
      join(
        application,
        "Contents",
        "XPCServices",
        "OpenChordsAnalysisService.xpc",
        "Contents",
        "Info.plist",
      ),
      "utf8",
    ),
  ).toBe("signed-service");
  expect(
    readFileSync(
      join(
        application,
        "Contents",
        "XPCServices",
        "OpenChordsAnalysisService.xpc",
        "Contents",
        "Resources",
        "open-chords-analysis",
        "open-chords-analysis",
      ),
      "utf8",
    ),
  ).toBe("signed-runtime");
  expect(signedService).toBe(
    join(application, "Contents", "XPCServices", "OpenChordsAnalysisService.xpc"),
  );
  expect(existsSync(join(application, "Contents", "MacOS", "containment"))).toBe(false);
  expect(
    readFileSync(join(application, "Contents", "MacOS", "open-chords-containment-bridge"), "utf8"),
  ).toBe("signed-bridge");
});

it("scopes unsigned library compatibility to Electron process bundles", () => {
  const packagingModule: unknown = require("../tools/forge-packaging.cjs");
  if (typeof packagingModule !== "object" || packagingModule === null) {
    throw new TypeError("Forge packaging module is unavailable");
  }
  const needsEntitlement = Reflect.get(
    packagingModule,
    "needsUnsignedLibraryValidationEntitlement",
  );
  if (typeof needsEntitlement !== "function") {
    throw new TypeError("macOS app filter is unavailable");
  }

  expect(Reflect.apply(needsEntitlement, undefined, ["/output/Open Chords.app"])).toBe(true);
  expect(
    Reflect.apply(needsEntitlement, undefined, [
      "/output/Open Chords.app/Contents/Frameworks/Open Chords Helper.app",
    ]),
  ).toBe(true);
  expect(
    Reflect.apply(needsEntitlement, undefined, [
      "/output/Open Chords.app/Contents/Frameworks/Open Chords Helper (Renderer).app",
    ]),
  ).toBe(true);
  expect(
    Reflect.apply(needsEntitlement, undefined, [
      "/output/Open Chords.app/Contents/Frameworks/Open Chords Helper (Plugin).app",
    ]),
  ).toBe(false);
  expect(
    Reflect.apply(needsEntitlement, undefined, [
      "/output/Open Chords.app/Contents/XPCServices/OpenChordsAnalysisService.xpc",
    ]),
  ).toBe(false);
});

it("preserves separately signed and hashed containment payloads", () => {
  const packagingModule: unknown = require("../tools/forge-packaging.cjs");
  if (typeof packagingModule !== "object" || packagingModule === null) {
    throw new TypeError("Forge packaging module is unavailable");
  }
  const ignores = Reflect.get(packagingModule, "isPreverifiedContainmentPath");
  if (typeof ignores !== "function") throw new TypeError("macOS signing filter is unavailable");

  expect(
    Reflect.apply(ignores, undefined, [
      "/Open Chords.app/Contents/Resources/open-chords-analysis/open-chords-analysis",
    ]),
  ).toBe(true);
  expect(
    Reflect.apply(ignores, undefined, [
      "/Open Chords.app/Contents/Resources/containment/containment-manifest.json",
    ]),
  ).toBe(true);
  expect(
    Reflect.apply(ignores, undefined, [
      "/Open Chords.app/Contents/MacOS/open-chords-containment-bridge",
    ]),
  ).toBe(true);
  expect(
    Reflect.apply(ignores, undefined, [
      "/Open Chords.app/Contents/XPCServices/OpenChordsAnalysisService.xpc/Contents/MacOS/service",
    ]),
  ).toBe(true);
  expect(
    Reflect.apply(ignores, undefined, [
      "/Open Chords.app/Contents/Frameworks/Open Chords Helper.app",
    ]),
  ).toBe(false);
});

it.skipIf(process.platform !== "darwin")(
  "bounds file descriptors during parallel macOS signing scans",
  () => {
    const detector = require.resolve("isbinaryfile", {
      paths: [require.resolve("@electron/osx-sign")],
    });
    const probe = `
    const {isBinaryFile} = require(process.argv[1]);
    const assert = require("node:assert/strict");
    (async () => {
      const missing = await Promise.allSettled(Array.from({ length: 64 }, () => isBinaryFile(process.argv[1] + ".missing")));
      assert(missing.every(result => result.status === "rejected" && result.reason.code === "ENOENT"));
      const results = await Promise.all(Array.from({ length: 1024 }, (_, i) => isBinaryFile(i % 2 ? process.execPath : process.argv[1])));
      assert(results.every((binary,i)=>binary === Boolean(i % 2)));
      console.log("complete");
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
    expect(
      execFileSync(
        "/bin/sh",
        ["-c", 'ulimit -Sn 128 && exec "$@"', "scan", process.execPath, "-e", probe, detector],
        { encoding: "utf8", timeout: 10000 },
      ).trim(),
    ).toBe("complete");
  },
);
