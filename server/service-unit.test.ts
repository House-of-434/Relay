import { describe, expect, it } from "vitest";

import { launchdPlist, serviceCommand, servicePlan, systemdUnit, unstableInstallWarning, type ServiceSpec } from "./service-unit.ts";

const spec: ServiceSpec = {
  node: "/usr/bin/node",
  script: "/usr/lib/node_modules/relay/cli.js",
  serveArgs: ["--port", "8799", "--data-dir", "/home/relay/.relay", "--domain", "relay.example.com", "--no-pair"],
  dataDir: "/home/relay/.relay",
  user: "relay",
  home: "/home/relay",
  bindsLowPorts: true,
  label: "agentada",
};

describe("service units", () => {
  it("runs the same serve command, with strip-types only for a checkout", () => {
    expect(serviceCommand(spec)).toEqual(["/usr/bin/node", "/usr/lib/node_modules/relay/cli.js", "serve", ...spec.serveArgs]);
    expect(serviceCommand({ ...spec, script: "/srv/Relay/server/relay.ts" })[1]).toBe("--experimental-strip-types");
  });

  it("renders a systemd unit that restarts, runs as the user, and grants low ports only for --domain", () => {
    const unit = systemdUnit(spec);
    expect(unit).toContain("Description=Relay (agentada)");
    expect(unit).toContain("User=relay");
    expect(unit).toContain("Environment=RELAY_DATA_DIR=/home/relay/.relay");
    expect(unit).toContain("ExecStart=/usr/bin/node /usr/lib/node_modules/relay/cli.js serve --port 8799 --data-dir /home/relay/.relay --domain relay.example.com --no-pair");
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("AmbientCapabilities=CAP_NET_BIND_SERVICE");
    expect(unit).toContain("WantedBy=multi-user.target");
    const local = systemdUnit({ ...spec, bindsLowPorts: false, serveArgs: ["--port", "8799", "--data-dir", "/home/relay/.relay"] });
    expect(local).not.toContain("CAP_NET_BIND_SERVICE");
    // a path with a space is quoted for systemd
    expect(systemdUnit({ ...spec, dataDir: "/home/relay/My Data", serveArgs: ["--data-dir", "/home/relay/My Data"] })).toContain('ExecStart=/usr/bin/node /usr/lib/node_modules/relay/cli.js serve --data-dir "/home/relay/My Data"');
  });

  it("renders a launchd agent that keeps the server alive and logs under the data dir", () => {
    const plist = launchdPlist({ ...spec, home: "/Users/relay", dataDir: "/Users/relay/.relay" });
    expect(plist).toContain("<string>com.relay.serve</string>");
    expect(plist).toContain("<string>/usr/bin/node</string>");
    expect(plist).toContain("<string>serve</string>");
    expect(plist).toContain("<string>relay.example.com</string>");
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain("/Users/relay/.relay/logs/service.log");
    expect(launchdPlist({ ...spec, serveArgs: ["--label", "a & b <c>"] })).toContain("<string>a &amp; b &lt;c&gt;</string>");
  });

  it("refuses to point a service at an npx cache, and knows where each platform's file goes", () => {
    expect(unstableInstallWarning("/home/relay/.npm/_npx/abc123/node_modules/relay/cli.js")).toMatch(/npm install -g relay/);
    expect(unstableInstallWarning("/usr/lib/node_modules/relay/cli.js")).toBeNull();
    const linux = servicePlan("linux", "/home/relay/.relay");
    expect(linux?.installed).toBe("/etc/systemd/system/relay.service");
    expect(linux?.activate.join("\n")).toContain("systemctl enable --now relay");
    const mac = servicePlan("darwin", "/Users/relay/.relay", "/Users/relay");
    expect(mac?.installed).toBe("/Users/relay/Library/LaunchAgents/com.relay.serve.plist");
    expect(mac?.activate.join("\n")).toContain("launchctl bootstrap gui/$(id -u)");
    expect(servicePlan("win32", "C:\\x")).toBeNull();
  });
});
