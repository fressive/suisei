import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Layout contract for the operator console.
 *
 * The console is a fixed-viewport app: the graph takes the middle, the two
 * side panels scroll independently. If the layout lets content size the grid
 * rows instead of being clipped by them, the document grows past the
 * viewport and the whole page scrolls — which is what `min-h-0` on the grid
 * items prevents.
 *
 * These are CSS class assertions rather than rendered measurements: they
 * encode the *intent* (which element must be allowed to shrink), and they
 * fail loudly if someone drops the class.
 */

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

describe("layout classes", () => {
  const app = read("../App.tsx");
  const graphView = read("../components/GraphView.tsx");

  it("gives every grid item min-h-0 so content cannot size the row", () => {
    // The grid has three items: two asides and main. All three need min-h-0.
    const gridItems = app.match(/<aside className="[^"]*"|<main className="[^"]*"/g) ?? [];
    expect(gridItems.length).toBe(3);
    for (const item of gridItems) {
      expect(item).toContain("min-h-0");
    }
  });

  it("lets the graph shrink inside the flex column", () => {
    // The graph container must be allowed to shrink; h-full alone would give
    // it an automatic minimum size of its content.
    expect(graphView).toContain("min-h-0");
    expect(graphView).toContain("flex-1");
  });

  it("clips the app root so nothing can scroll the document", () => {
    expect(app).toContain("flex h-full flex-col overflow-hidden");
  });

  it("hides the rightmost task inspector panel and expands center column in project view", () => {
    expect(app).toContain(
      'isProjectView ? "grid-cols-[296px_1fr]" : "grid-cols-[296px_1fr_360px]"',
    );
    expect(app).toContain('max-h-[34vh] space-y-1 overflow-y-auto');
    expect(app).toMatch(/\{!isProjectView && \(\s*<aside/);
  });
});
