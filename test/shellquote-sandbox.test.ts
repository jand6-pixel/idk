// @ts-nocheck
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Verify shellQuote is applied to sandboxName in shell commands
import fs from "fs";
import path from "path";
import { describe, it, expect } from "vitest";

describe("sandboxName shell quoting in onboard.js", () => {
  const src = fs.readFileSync(
    path.join(import.meta.dirname, "..", "src", "lib", "onboard.ts"),
    "utf-8",
  );

  it("routes openshell sandbox exec through an argv array instead of shell interpolation", () => {
    expect(src).toMatch(
      /\[openshellBin, "sandbox", "exec", sandboxName, "curl", "-sf", `http:\/\/localhost:\$\{DASHBOARD_PORT\}\//,
    );
  });

  it("routes setup-dns-proxy.sh through an argv array instead of shell interpolation", () => {
    expect(src).toMatch(
      /run\(\s*\["bash", path\.join\(SCRIPTS, "setup-dns-proxy\.sh"\), GATEWAY_NAME, sandboxName\]/,
    );
  });

  it("does not have unquoted sandboxName in runCapture or run calls", () => {
    // Match run()/runCapture() calls that span multiple lines and contain
    // template literals, so multiline invocations are not missed.
    const callPattern = /\b(run|runCapture)\s*\(\s*`([^`]*)`/g;
    const violations = [];
    let match;
    while ((match = callPattern.exec(src)) !== null) {
      const template = match[2];
      if (template.includes("${sandboxName}") && !template.includes("shellQuote(sandboxName)")) {
        const line = src.slice(0, match.index).split("\n").length;
        violations.push(`Line ${line}: ${match[0].slice(0, 120).trim()}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
