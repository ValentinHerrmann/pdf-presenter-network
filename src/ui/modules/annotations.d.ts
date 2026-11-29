export type AnnotationMode = "page" | "label" | "all";

export interface AnnotationStroke {
  id: string;
  slide?: number;
  points: Array<{ x: number; y: number }>;
  color?: string;
  width?: number;
}

export const ANNOTATION_MODES: AnnotationMode[];
export const DEFAULT_ANNOTATION_MODE: AnnotationMode;

export function readPageLabels(pdf: { getPageLabels(): Promise<string[] | null> }): Promise<string[] | null>;

export interface AnnotationStore {
  mode(): AnnotationMode;
  setMode(mode: string): boolean;
  load(strokesBySlide: Record<string, AnnotationStroke[]> | undefined): void;
  upsert(page: number, stroke: AnnotationStroke): void;
  remove(page: number, ids: string[]): void;
  clear(page: number): void;
  isVisible(strokePage: number, page: number): boolean;
  visible(page: number): AnnotationStroke[];
  groupByPage(ids: string[], fallbackPage: number): Map<number, string[]>;
}

export function createAnnotationStore(options?: { labels?: string[] | null }): AnnotationStore;
