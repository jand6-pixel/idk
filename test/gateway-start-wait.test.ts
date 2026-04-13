// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  buildGatewayBootstrapSecretsScript,
  getGatewayBootstrapRepairPlan,
  getGatewayHealthWaitConfig,
} = require("../dist/lib/onboard");

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("gateway startup wait config", () => {
  it("extends the health wait when gateway start exits non-zero but the container is still starting", () => {
    process.env.NEMOCLAW_HEALTH_POLL_COUNT = "5";
    process.env.NEMOCLAW_HEALTH_POLL_INTERVAL = "2";
    process.env.NEMOCLAW_GATEWAY_START_POLL_COUNT = "60";
    process.env.NEMOCLAW_GATEWAY_START_POLL_INTERVAL = "5";

    expect(getGatewayHealthWaitConfig(1, "starting")).toEqual({
      count: 60,
      interval: 5,
      extended: true,
      containerState: "starting",
    });
  });

  it("treats a running container without a health state as a slow-start case", () => {
    process.env.NEMOCLAW_GATEWAY_START_POLL_COUNT = "12";
    process.env.NEMOCLAW_GATEWAY_START_POLL_INTERVAL = "4";

    expect(getGatewayHealthWaitConfig(1, "running")).toEqual({
      count: 12,
      interval: 4,
      extended: true,
      containerState: "running",
    });
  });

  it("extends the wait for other live container states such as created or unhealthy", () => {
    process.env.NEMOCLAW_GATEWAY_START_POLL_COUNT = "9";
    process.env.NEMOCLAW_GATEWAY_START_POLL_INTERVAL = "6";

    expect(getGatewayHealthWaitConfig(1, "created")).toEqual({
      count: 9,
      interval: 6,
      extended: true,
      containerState: "created",
    });
    expect(getGatewayHealthWaitConfig(1, "running unhealthy")).toEqual({
      count: 9,
      interval: 6,
      extended: true,
      containerState: "running unhealthy",
    });
  });

  it("still uses the extended wait when start exits non-zero before container metadata appears", () => {
    process.env.NEMOCLAW_GATEWAY_START_POLL_COUNT = "7";
    process.env.NEMOCLAW_GATEWAY_START_POLL_INTERVAL = "3";

    expect(getGatewayHealthWaitConfig(1, "missing")).toEqual({
      count: 7,
      interval: 3,
      extended: true,
      containerState: "missing",
    });
  });

  it("keeps the short wait only when the start command succeeded", () => {
    process.env.NEMOCLAW_HEALTH_POLL_COUNT = "7";
    process.env.NEMOCLAW_HEALTH_POLL_INTERVAL = "3";

    expect(getGatewayHealthWaitConfig(0, "missing")).toEqual({
      count: 7,
      interval: 3,
      extended: false,
      containerState: "missing",
    });
  });
});

describe("gateway bootstrap secret repair", () => {
  it("repairs the client CA and client TLS secrets together", () => {
    expect(
      getGatewayBootstrapRepairPlan(["openshell-client-tls"]),
    ).toEqual({
      missingSecrets: ["openshell-client-tls"],
      needsRepair: true,
      needsServerTls: false,
      needsClientBundle: true,
      needsHandshake: false,
    });
  });

  it("emits a script that creates all missing bootstrap secrets", () => {
    const script = buildGatewayBootstrapSecretsScript([
      "openshell-server-tls",
      "openshell-server-client-ca",
      "openshell-client-tls",
      "openshell-ssh-handshake",
    ]);

    expect(script).toContain("openshell-server-tls");
    expect(script).toContain("openshell-server-client-ca");
    expect(script).toContain("openshell-client-tls");
    expect(script).toContain("openshell-ssh-handshake");
    expect(script).toContain('CN=openshell-client-ca');
    expect(script).toContain('CN=openshell-client');
    expect(script).toContain("subjectAltName=DNS:openshell");
  });

  it("skips secret generation when nothing is missing", () => {
    expect(buildGatewayBootstrapSecretsScript([]).trim()).toBe("exit 0");
  });
});
