#!/usr/bin/env node
// social-reel CLI: probe local media into sheets, render one EDL to one MP4,
// and verify the result. Run from the thread working folder.

import { probeAssets } from "./lib/probe.mjs";
import { renderReel } from "./lib/render.mjs";
import { verifyOutput } from "./lib/verify.mjs";

const HELP = `Usage: node reel.mjs <command> [options]

  probe   --work <dir> [--assets <file>]
          Probe assets.json (default <work>/assets.json) and write
          <work>/index.json plus contact sheets under <work>/sheets/.

  render  --edl <file> --out <file>
          Render the EDL to one H.264/AAC MP4 in a single ffmpeg pass.

  verify  --edl <file> --out <file>
          Check the rendered MP4 against the EDL. Exits 1 on failure.
`;

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      options[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      options[key] = next;
      index++;
    } else {
      options[key] = true;
    }
  }
  return { positional, options };
}

function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  const cwd = process.cwd();
  if (!command || command === "help" || options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (command === "probe") {
    const work = typeof options.work === "string" ? options.work : "reel/work";
    const assets = typeof options.assets === "string" ? options.assets : `${work.replace(/\/+$/, "")}/assets.json`;
    const summary = probeAssets({ cwd, assetsPath: assets, workDir: work, log: (line) => process.stderr.write(`${line}\n`) });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  if (command === "render") {
    if (typeof options.edl !== "string" || typeof options.out !== "string") {
      throw new Error("render needs --edl <file> --out <file>");
    }
    const summary = renderReel({ cwd, edlPath: options.edl, outPath: options.out });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  if (command === "verify") {
    if (typeof options.edl !== "string" || typeof options.out !== "string") {
      throw new Error("verify needs --edl <file> --out <file>");
    }
    const result = verifyOutput({ cwd, edlPath: options.edl, outPath: options.out });
    for (const check of result.checks) {
      process.stdout.write(`${check.ok ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}\n`);
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  throw new Error(`unknown command: ${command}`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`reel: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
