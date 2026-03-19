// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "vitest";
import nim from "../bin/lib/nim";

// Detect GPU once for conditional test gating.
const detectedGpu = nim.detectGpu();
const isDiscreteNvidia = detectedGpu && detectedGpu.type === "nvidia" && !detectedGpu.jetson;
const isJetson = detectedGpu && detectedGpu.type === "nvidia" && detectedGpu.jetson;
const isApple = detectedGpu && detectedGpu.type === "apple";

describe("nim", () => {
  describe("listModels", () => {
    it("returns 5 models", () => {
      expect(nim.listModels().length).toBe(5);
    });

    it("each model has name, image, and minGpuMemoryMB", () => {
      for (const m of nim.listModels()) {
        expect(m.name).toBeTruthy();
        expect(m.image).toBeTruthy();
        expect(typeof m.minGpuMemoryMB === "number").toBeTruthy();
        expect(m.minGpuMemoryMB > 0).toBeTruthy();
      }
    });
  });

  describe("getImageForModel", () => {
    it("returns correct image for known model", () => {
      expect(nim.getImageForModel("nvidia/nemotron-3-nano-30b-a3b")).toBe("nvcr.io/nim/nvidia/nemotron-3-nano:latest");
    });

    it("returns null for unknown model", () => {
      expect(nim.getImageForModel("bogus/model")).toBe(null);
    });
  });

  describe("containerName", () => {
    it("prefixes with nemoclaw-nim-", () => {
      expect(nim.containerName("my-sandbox")).toBe("nemoclaw-nim-my-sandbox");
    });
  });

  describe("detectGpu", () => {
    it("returns object or null", () => {
      const gpu = nim.detectGpu();
      if (gpu !== null) {
        expect(gpu.type).toBeTruthy();
        expect(typeof gpu.count === "number").toBeTruthy();
        expect(typeof gpu.totalMemoryMB === "number").toBeTruthy();
        expect(typeof gpu.nimCapable === "boolean").toBeTruthy();
      }
    });

    it("nvidia (discrete) type is nimCapable", { skip: !isDiscreteNvidia }, () => {
      expect(detectedGpu.nimCapable).toBe(true);
    });

    it("nvidia (jetson) type is not nimCapable", { skip: !isJetson }, () => {
      expect(detectedGpu.nimCapable).toBe(false);
      expect(detectedGpu.name).toBeTruthy();
      expect(detectedGpu.jetson).toBe(true);
      expect(detectedGpu.totalMemoryMB).toBeGreaterThan(0);
    });

    it("apple type is not nimCapable", { skip: !isApple }, () => {
      expect(detectedGpu.nimCapable).toBe(false);
      expect(detectedGpu.name).toBeTruthy();
    });
  });

  describe("nimStatus", () => {
    it("returns not running for nonexistent container", () => {
      const st = nim.nimStatus("nonexistent-test-xyz");
      expect(st.running).toBe(false);
    });
  });
});
