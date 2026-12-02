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
  const agentsPanel = read("../components/AgentsPanel.tsx");
  const projectView = read("../components/ProjectView.tsx");

  it("gives every grid item min-h-0 so content cannot size the row", () => {
    // The grid has three items: two asides and main. All three need min-h-0.
    const gridItems = app.match(/<aside[\s\S]*?>|<main[\s\S]*?>/g) ?? [];
    expect(gridItems.length).toBe(3);
    for (const item of gridItems) {
      expect(item).toContain("min-h-0");
    }
  });

  it("lets the graph shrink inside the flex column and disables browser touch scroll hijacking", () => {
    // The graph container must be allowed to shrink; h-full alone would give
    // it an automatic minimum size of its content.
    expect(graphView).toContain("min-h-0");
    expect(graphView).toContain("flex-1");
    expect(graphView).toContain("touch-none");
  });

  it("clips the app root so nothing can scroll the document", () => {
    expect(app).toContain("flex h-full flex-col overflow-hidden");
  });

  it("hides the rightmost task inspector panel and expands center column on lg+ in project and analytics views", () => {
    expect(app).toContain(
      '"grid-cols-1 lg:grid-cols-[276px_minmax(0,1fr)] xl:grid-cols-[288px_minmax(0,1fr)]"',
    );
    expect(app).toContain(
      '"grid-cols-1 lg:grid-cols-[276px_minmax(0,1fr)_360px] xl:grid-cols-[288px_minmax(0,1fr)_392px]"',
    );
    expect(app).toContain("max-h-[34vh] space-y-1 overflow-y-auto");
    expect(app).toMatch(/\{!isWideCenterView && \(\s*<aside/);
  });

  it("wires top-level AnalyticsView switcher into the console shell", () => {
    expect(app).toContain('setMainView("analytics")');
    expect(app).toContain("<AnalyticsView");
  });

  it("provides mobile single-pane switching and bottom navigation below lg", () => {
    expect(app).toContain('aria-label="移动端视图切换"');
    expect(app).toContain("lg:hidden");
    expect(app).toContain("effectiveMobilePane");
    expect(agentsPanel).toContain("md:flex-row");
    expect(agentsPanel).toContain("onSelectAgent(null)");
  });

  it("wires home auto-refresh controls and ProjectView refresh signal", () => {
    expect(app).toContain('aria-label="立即刷新主页"');
    expect(app).toContain('aria-label="主页自动刷新间隔"');
    expect(app).toContain("refreshSignal={projectRefreshSignal}");
    expect(projectView).toContain("lastRefreshSeqRef");
  });

  it("wires background task list and report tab into the main workspace tab bar", () => {
    const inspector = read("../components/InspectorPanel.tsx");
    expect(app).toContain('setTaskCenterTab("tasks")');
    expect(app).toContain('setTaskCenterTab("report")');
    expect(app).toContain("<BackgroundTasksPanel");
    expect(app).toContain("<ReportTab");
    expect(inspector).not.toContain('label="报告"');
  });
});
