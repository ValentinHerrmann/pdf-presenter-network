export interface ScribblePoint {
  x: number;
  y: number;
}

export interface ScribbleStroke {
  id: string;
  points: ScribblePoint[];
  width?: number;
}

export function isScribble(points: ScribblePoint[], width: number, height: number): boolean;

export function findScribbleTargets(
  scribble: ScribbleStroke,
  strokes: ScribbleStroke[],
  width: number,
  height: number,
): string[];
