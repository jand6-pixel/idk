// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

describe("setup-jetson script", () => {
  it("checks the minimum supported Node.js version before Docker mutations", () => {
    const source = fs.readFileSync(
      path.join(import.meta.dirname, "..", "scripts", "setup-jetson.sh"),
      "utf-8",
    );

    expect(source).toMatch(/MIN_NODE_VERSION="22\.16\.0"/);
    expect(source).toMatch(/command -v node/);
    expect(source).toMatch(/NODE_VERSION_RAW="\$\(node --version 2>\/dev\/null \|\| true\)"/);
    expect(source).toMatch(/version_gte "\$NODE_VERSION" "\$MIN_NODE_VERSION"/);

    const nodeCheckIndex = source.indexOf("command -v node");
    const dockerGroupIndex = source.indexOf("# ── 1. Docker group");
    expect(nodeCheckIndex).toBeGreaterThan(-1);
    expect(dockerGroupIndex).toBeGreaterThan(nodeCheckIndex);
  });
});
