/**
 * Where the persona block sits inside the canvas. Ported from
 * PersonaLayout.swift so pointer input and rendering agree.
 */
export class PersonaLayout {
  static readonly headY = -0.19;
  static readonly headHeight = 0.42;

  readonly width: number;
  readonly height: number;
  readonly unit: number;
  readonly centerX: number;
  readonly centerY: number;

  constructor(width: number, height: number, verticalBias = 0) {
    this.width = width;
    this.height = height;
    this.unit = Math.max(1, Math.min(height * 0.68, width * 1.15));
    this.centerX = width / 2;
    this.centerY = height * (0.5 + verticalBias);
  }

  get headCenterX(): number {
    return this.centerX;
  }

  get headCenterY(): number {
    return this.centerY + PersonaLayout.headY * this.unit;
  }

  /** Canvas pixels (origin top-left) to -1..1 look space (+y up). */
  lookTarget(x: number, y: number): { x: number; y: number } {
    return {
      x: (x - this.headCenterX) / (0.55 * this.unit),
      y: -(y - this.headCenterY) / (0.55 * this.unit),
    };
  }

  isOnHead(x: number, y: number): boolean {
    const dx = x - this.headCenterX;
    const dy = y - this.headCenterY;
    const rx = 0.17 * this.unit;
    const ry = PersonaLayout.headHeight * 0.55 * this.unit;
    return (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1;
  }
}
