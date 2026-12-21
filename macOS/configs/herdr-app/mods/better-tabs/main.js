import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, layout, settings, agents } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// The sidebar's agent-row colours, so a tab and its row read the same. Only a
// wash here: a tab is a chip already. The finished green drains over ten minutes.
const HUE = {
  working: { wash: "#d5e2f8" },
  blocked: { wash: "#f5d4ca", dot: "#b85a44" },
  done: { wash: "#d1e8d9" },
};
const DONE_FADE = 10 * 60000;
const GAP = 3;
const TAB_H = 29;
const alpha = (hex, f) => hex + Math.round(Math.max(0, Math.min(1, f)) * 255).toString(16).padStart(2, "0");
// Herdr's `since` for the tab's done agent is when it finished.
const doneAt = (tabId) => agents().find((a) => a.tab === tabId && a.status === "done")?.since ?? null;

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.drag = null;
    this.widths = {};
    this.stripWidth = 0;
    this.barHeight = 42;
    this.autoScrollOn = false;
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    // A done tab fades over ten minutes: redraw while any is draining.
    cx.timer.every(10000, (cx) => { if (this.fading) cx.notify(); });
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (this.drag || this.pressed) return;
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // While a tab is dragged near either edge of a scrolled strip, reveal the
  // next clipped tab every few ticks so offscreen slots can be reached.
  autoScroll(cx) {
    if (!this.drag || this.drag.released) {
      this.autoScrollOn = false;
      return;
    }
    if (window()?.visible === false) {
      this.drag = null;
      this.pressed = null;
      this.autoScrollOn = false;
      cx.notify();
      return;
    }
    const d = this.drag;
    const tabs = spaces().find(p => p.active)?.tabs ?? [];
    if (!tabs.some(c => c.id === d.id)) {
      this.drag = null;
      this.autoScrollOn = false;
      cx.notify();
      return;
    }
    const stripW = this.stripWidth || 0;
    const pad = d.pad ?? 0;
    const now = Date.now();
    if (stripW > 0 && now - (d.lastScroll ?? 0) >= 90) {
      const edge = 24;
      const px = d.pointerRootX;
      if (px > pad + stripW - edge || px < pad + edge) {
        const leftAt = (i) => {
          let x = 0;
          for (let j = 0; j < i; j++) x += (this.widths[tabs[j].id] ?? 100) + GAP;
          return x;
        };
        const sx = this.scroll.offset().x;
        let target = -1;
        if (px > pad + stripW - edge) {
          for (let i = 0; i < tabs.length; i++) {
            const right = leftAt(i) + (this.widths[tabs[i].id] ?? 100);
            if (right > sx + stripW + 0.5) { target = i; break; }
          }
        } else {
          for (let i = 0; i < tabs.length; i++) {
            if (leftAt(i) < sx - 0.5) target = i;
          }
        }
        if (target >= 0) {
          d.lastScroll = now;
          this.scroll.scroll_to_item(target);
          cx.notify();
        }
      }
    }
    cx.timer.after(40, (cx) => this.autoScroll(cx));
  }

  startAutoScroll(cx) {
    if (this.autoScrollOn) return;
    this.autoScrollOn = true;
    cx.timer.after(40, (cx) => this.autoScroll(cx));
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    if (this.drag?.released && Date.now() - this.drag.releasedAt > 600) this.drag = null;
    let dragIndex = this.drag ? shown.findIndex(c => c.id === this.drag.id) : -1;
    if (this.drag && dragIndex < 0) { this.drag = null; this.pressed = null; dragIndex = -1; }
    this.fading = shown.some(c => HUE[c.status] && (c.status !== "done" || Date.now() - (doneAt(c.id) ?? 0) < DONE_FADE));
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    // Following the active tab's identity, not its index: reordering keeps
    // the strip where the person left it.
    if (selected !== this.selected) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    } else {
      this.selectedIndex = active;
    }
    const zoom = settings().zoom || 1;
    const widthOf = (i) => this.widths[shown[i].id] ?? 100;
    const leftOf = (k) => {
      let x = 0;
      for (let j = 0; j < k && j < shown.length; j++)
        x += widthOf(j) + (j < shown.length - 1 ? GAP : 0);
      return x;
    };
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const stripW = this.stripWidth || 0;
    const clampRoot = (x, width) => {
      const min = lightsPadding;
      const max = stripW > 0 ? lightsPadding + stripW - width : x;
      return Math.max(min, Math.min(Math.max(min, max), x));
    };
    const slotFor = (idx, rootLeft) => {
      const d = this.drag;
      const sx = this.scroll.offset().x;
      const contentW = leftOf(shown.length);
      const left = rootLeft - lightsPadding + sx;
      // At a clamped strip edge a tab wider than its neighbour can never move
      // its center past that neighbour's center, so name the edge slot itself.
      if (left <= 0.5) return 0;
      if (stripW > 0 && rootLeft + d.width >= lightsPadding + stripW - 0.5 && sx + stripW >= contentW - 0.5)
        return Math.max(0, shown.length - 1);
      const center = left + d.width / 2;
      let slot = 0;
      for (let j = 0; j < shown.length; j++) {
        if (j === idx) continue;
        if (leftOf(j) + widthOf(j) / 2 < center) slot++;
      }
      return slot;
    };
    let targetSlot = dragIndex;
    if (this.drag) {
      const d = this.drag;
      if (d.released) {
        d.ghostRootLeft = d.releaseRootLeft;
        targetSlot = d.targetSlot;
      } else {
        d.ghostRootLeft = clampRoot(d.pointerRootX - d.grab, d.width);
        targetSlot = slotFor(dragIndex, d.ghostRootLeft);
        d.targetSlot = targetSlot;
      }
    }
    const moved = Boolean(this.drag?.released && dragIndex === this.drag.targetSlot);
    const dragging = Boolean(this.drag && !this.drag.released);
    const offsetOf = (i) => {
      const d = this.drag;
      if (!d || moved || i === dragIndex) return 0;
      const shift = d.width + GAP;
      if (dragIndex < targetSlot && i > dragIndex && i <= targetSlot) return -shift;
      if (dragIndex > targetSlot && i >= targetSlot && i < dragIndex) return shift;
      return 0;
    };
    const ghostTop = Math.max(0, ((this.barHeight || 42) - 1 - TAB_H) / 2);
    const viewW = this.stripWidth || this.scroll.viewport_size().width;
    const contentX = this.scroll.offset().x;
    const clippedLeft = contentX > 0.5;
    const clippedRight = this.scroll.content_size().width > contentX + viewW + 0.5;
    const rect = PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
    const fade = (side) => div().absolute().top(0).h_full().w(28).flex_none()
      .left(side === "left" ? lightsPadding : lightsPadding + viewW - 28)
      .child(globalThis.window.paint_path(rect, Background.linear_gradient(side === "left" ? 270 : 90, `${t.chrome}00`, t.chrome)).absolute().top(0).left(0).size_full());
    const tabView = (c, i, ghost = false, hide = false) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      const hue = HUE[c.status];
      const f = c.status === "done" ? 1 - (Date.now() - (doneAt(c.id) ?? 0)) / DONE_FADE : 1;
      const lit = Boolean(hue) && f > 0.01;
      return h_flex().id(ghost ? `tab-drag-${c.id}` : `tab-${c.id}`).h(TAB_H).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        .when(ghost, el => el.absolute().top(ghostTop)
          .left(this.drag?.ghostRootLeft ?? 0)
          .when(Boolean(this.drag?.released), el => el.transition("left", { duration: 150, easing: "ease-out" }))
          .shadow_md())
        .when(!ghost, el => el.relative().left(offsetOf(i))
          .when(dragging, el => el.transition("left", { duration: 180, easing: "ease-out" }))
          .cursor_pointer())
        .when(!ghost && hide, el => el.opacity(0))
        // Measure every tab so the drag knows where slots are; a rename or
        // status dot on this or an earlier tab can push the active one out.
        .when(!ghost, el => el.on_size_change((size, cx) => {
          const width = size.width / (settings().zoom || 1);
          const prev = this.widths[c.id];
          if (prev === undefined || Math.abs(prev - width) > 0.25) {
            this.widths[c.id] = width;
            if (this.drag) cx.notify();
          }
          if (!this.drag && i <= active) {
            this.scroll.scroll_to_item(active);
            cx.notify();
          }
        }))
        .when(ghost, el => el.on_size_change((size, cx) => {
          if (!this.drag || this.drag.released) return;
          const width = size.width / (settings().zoom || 1);
          if (Math.abs(this.drag.width - width) > 0.25) {
            this.drag.width = width;
            this.widths[this.drag.id] = width;
            cx.notify();
          }
        }))
        .border(1).border_color(ghost ? t.input : c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .when(lit, el => el.bg(alpha(hue.wash, (c.active ? 1 : 0.75) * f)))
        .when(!ghost && !this.drag, el => el.hover(s => s.bg(t.hover)))
        .when(!ghost, el => el
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            if (this.drag) { this.drag = null; cx.notify(); }
            const localX = (e.local_position?.x ?? 0) / zoom;
            const barTop = typeof e.bounds?.y === "number" ? e.bounds.y - ghostTop * zoom : null;
            this.pressed = { id: c.id, startX: e.position.x, startY: e.position.y, localX, noDrag: e.click_count === 2, barTop };
            if (e.click_count === 2) run("tab.rename", { id: c.id });
          })
          .on_mouse_down("right", (_e, cx) => {
            cx.stop_propagation();
            const had = Boolean(this.drag || this.pressed);
            this.drag = null;
            this.pressed = null;
            if (had) cx.notify();
            openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } });
          }))
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color("#335f9e").spin(900)))
        .when(Boolean(hue?.dot), el => el.child(div().size(6).rounded(3).bg(alpha(hue.dot, f))))
        .when(c.active, el => el.child(
          div().text_color(t.dim)
            .when(!ghost, d => d.id(`close-${c.id}`)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }))
            .child(svg("mods/pane/close.svg").size(12)),
        ));
    };
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    const cancelPress = (cx) => {
      this.pressed = null;
      if (this.drag && !this.drag.released) {
        this.drag = null;
        cx.notify();
      }
    };
    const draggedTab = this.drag ? shown.find(c => c.id === this.drag.id) : null;
    return h_flex().relative().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_size_change((size) => {
        const h = size.height / zoom;
        if (Math.abs((this.barHeight || 0) - h) > 0.5) this.barHeight = h;
      })
      .on_window_mouse_move((e, cx) => {
        if (this.drag?.released) return;
        const press = this.pressed;
        if (!press) return;
        if (e.pressed_button !== "left") { cancelPress(cx); return; }
        const dxWin = e.position.x - press.startX;
        if (!this.drag && !press.noDrag && Math.abs(dxWin) > 4 * zoom) {
          const fromIndex = shown.findIndex(c => c.id === press.id);
          const measured = fromIndex >= 0 && (this.widths[press.id] ?? 0) > 0;
          if (measured) {
            const width = widthOf(fromIndex);
            const tabLeft = leftOf(fromIndex);
            const sx = this.scroll.offset().x;
            const rootLeft = lightsPadding + tabLeft - sx;
            this.drag = {
              id: press.id, width, startX: press.startX,
              grab: press.localX,
              rootLeft0: rootLeft,
              pointerRootX: rootLeft + press.localX + dxWin / zoom,
              ghostRootLeft: rootLeft,
              released: false, targetSlot: fromIndex, pad: lightsPadding,
            };
            this.startAutoScroll(cx);
          }
        }
        if (this.drag) {
          const d = this.drag;
          d.pointerRootX = d.rootLeft0 + d.grab + (e.position.x - press.startX) / zoom;
          cx.notify();
        }
      })
      .on_window_mouse_up("left", (e, cx) => {
        const press = this.pressed;
        const d = this.drag;
        this.pressed = null;
        if (d) {
          if (d.released) return;
          const idx = shown.findIndex(c => c.id === d.id);
          const left = clampRoot(d.pointerRootX - d.grab, d.width);
          const slotNow = idx >= 0 ? slotFor(idx, left) : idx;
          const barH = this.barHeight || 42;
          const barTop = press?.barTop;
          const farY = press && typeof e?.position?.y === "number" && (
            typeof barTop === "number"
              ? e.position.y < barTop - 8 * zoom || e.position.y > barTop + barH * zoom + 8 * zoom
              : Math.abs(e.position.y - press.startY) > barH * zoom
          );
          if (idx >= 0 && !farY && slotNow !== idx) {
            const others = shown.filter((_, j) => j !== idx);
            let contentLeft = 0;
            for (let k = 0; k < slotNow; k++) contentLeft += (this.widths[others[k].id] ?? 100) + GAP;
            d.releaseRootLeft = clampRoot(lightsPadding + contentLeft - this.scroll.offset().x, d.width);
            d.targetSlot = slotNow;
            d.released = true;
            d.releasedAt = Date.now();
            run("tab.move", { id: d.id, index: slotNow + 1 });
            const finish = (cx2) => {
              if (!this.drag || this.drag.releasedAt !== d.releasedAt) return;
              const at = spaces().find(p => p.active)?.tabs.findIndex(c => c.id === d.id);
              const elapsed = Date.now() - d.releasedAt;
              const done = at === d.targetSlot;
              if (elapsed >= 175 && (done || elapsed >= 450)) {
                this.drag = null;
                cx2.notify();
                return;
              }
              cx2.timer.after(50, (cx3) => finish(cx3));
            };
            cx.timer.after(175, (cx2) => finish(cx2));
          } else {
            this.drag = null;
            if (idx >= 0 && !farY) run("tab.select", { id: d.id });
          }
          cx.notify();
        } else if (press) {
          run("tab.select", { id: press.id });
          cx.notify();
        }
      })
      .on_scroll_wheel((e, cx) => { this.wheel(e); cx.notify(); })
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(GAP).overflow_x_scroll().track_scroll(this.scroll)
        .on_size_change((size, cx) => {
          const width = size.width / zoom;
          if (!this.stripWidth || Math.abs(this.stripWidth - width) > 0.5) {
            this.stripWidth = width;
            if (this.drag) cx.notify();
          }
          if (!this.drag && active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); }
        })
        .children(shown.map((c, i) => {
          if (this.drag && !moved && c.id === this.drag.id)
            return div().id(`tab-slot-${c.id}`).w(this.drag.width).h(TAB_H).flex_none();
          return tabView(c, i, false, moved && c.id === this.drag.id);
        })))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/better-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/better-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/better-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))))
      .when(clippedLeft, el => el.child(fade("left")))
      .when(clippedRight, el => el.child(fade("right")))
      .when(Boolean(draggedTab), el => el.child(tabView(draggedTab, dragIndex, true)));
  }
}
