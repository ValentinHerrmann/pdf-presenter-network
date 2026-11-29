// Ink storage shared by presenter and audience.
//
// Strokes are always stored under the PDF page they were drawn on (as the
// server keeps them). The annotation mode only decides which pages' ink is
// visible on the current page, so switching modes never loses anything:
//   page  — ink of this page only
//   label — ink of every page with the same page label (Beamer overlays)
//   all   — ink of every page

export const ANNOTATION_MODES = ["page", "label", "all"];
export const DEFAULT_ANNOTATION_MODE = "label";

/** Page labels from the PDF, or null when it has none. */
export async function readPageLabels(pdf) {
  try {
    const labels = await pdf.getPageLabels();
    return Array.isArray(labels) && labels.length > 0 ? labels : null;
  } catch {
    return null;
  }
}

export function createAnnotationStore({ labels = null } = {}) {
  /** page → strokes, in drawing order */
  const byPage = new Map();
  let mode = DEFAULT_ANNOTATION_MODE;

  function labelOf(page) {
    const label = labels?.[page - 1];
    // Without a label a page is its own group, i.e. "label" acts like "page".
    return typeof label === "string" && label !== "" ? `l:${label}` : `p:${page}`;
  }

  function isVisible(strokePage, page) {
    if (mode === "all") return true;
    if (mode === "label") return labelOf(strokePage) === labelOf(page);
    return strokePage === page;
  }

  function strokesOf(page) {
    return byPage.get(page) ?? [];
  }

  return {
    mode: () => mode,
    setMode(next) {
      if (!ANNOTATION_MODES.includes(next)) return false;
      const changed = next !== mode;
      mode = next;
      return changed;
    },
    load(strokesBySlide) {
      byPage.clear();
      for (const [slide, strokes] of Object.entries(strokesBySlide ?? {})) {
        if (Array.isArray(strokes)) byPage.set(Number(slide), [...strokes]);
      }
    },
    upsert(page, stroke) {
      const strokes = strokesOf(page);
      const index = strokes.findIndex((item) => item.id === stroke.id);
      const stored = { ...stroke, slide: page };
      if (index >= 0) strokes[index] = stored;
      else strokes.push(stored);
      byPage.set(page, strokes);
    },
    remove(page, ids) {
      const gone = new Set(ids);
      byPage.set(page, strokesOf(page).filter((stroke) => !gone.has(stroke.id)));
    },
    clear(page) {
      byPage.delete(page);
    },
    isVisible,
    /** Strokes shown on `page`, ordered by page and then drawing order. */
    visible(page) {
      if (mode === "page") return strokesOf(page);
      const pages = [...byPage.keys()].filter((p) => isVisible(p, page)).sort((a, b) => a - b);
      return pages.flatMap((p) => strokesOf(p));
    },
    /** Group stroke ids by the page they are stored on. */
    groupByPage(ids, fallbackPage) {
      const wanted = new Set(ids);
      const groups = new Map();
      for (const [page, strokes] of byPage) {
        for (const stroke of strokes) {
          if (!wanted.has(stroke.id)) continue;
          wanted.delete(stroke.id);
          if (!groups.has(page)) groups.set(page, []);
          groups.get(page).push(stroke.id);
        }
      }
      if (wanted.size > 0) {
        groups.set(fallbackPage, [...(groups.get(fallbackPage) ?? []), ...wanted]);
      }
      return groups;
    },
  };
}
