import GLib from 'gi://GLib'
import St from 'gi://St'
import Clutter from 'gi://Clutter'

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js'
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js'

// cairo (for the chart). Available as imports.gi.cairo in the shell context.
let CairoNS = null;
try { CairoNS = imports.gi.cairo; } catch (e) { CairoNS = null; }

const INTERVAL_MS = 2000;
// data older than this (ms) => OFFLINE
const STALE_MS = 6000;
const DATA_PATH = `${GLib.get_user_cache_dir()}/ai-rigtemps/data.json`;
const HIST_PATH = `${GLib.get_user_cache_dir()}/ai-rigtemps/history.json`;
// chart geometry: 3 stacked bands. Width also sets the dropdown width (the
// chart is the widest child). 600 = comfortable; legend has plenty of room.
const CHART_W = 600;
const CHART_H = 216;

function tempColor(val) {
    if (val >= 80) return '#e74c3c';
    if (val >= 65) return '#f39c12';
    return '#7ec699';
}

function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// color by utilization percent (0..100)
function pctColor(p) {
    if (p >= 85) return '#e74c3c';
    if (p >= 65) return '#f39c12';
    return '#7ec699';
}

function usedTotalGib(used, total) {
    if (used == null || total == null) return null;
    let u = used.toFixed(1);
    let t = Math.round(total).toString();
    return u + '/' + t + 'G';
}

// ---- chart helpers ----------------------------------------------------

// categorical palette; series within a band get distinct colors by sorted order
const PALETTE = ['#ff6b6b', '#ffa94d', '#ffd43b', '#69db7c', '#38d9a9',
                 '#4dabf7', '#66d9e8', '#b197fc', '#e599f7', '#f783ac'];

function hexToRGBA(hex) {
    return [parseInt(hex.slice(1, 3), 16) / 255,
            parseInt(hex.slice(3, 5), 16) / 255,
            parseInt(hex.slice(5, 7), 16) / 255, 1];
}

function readHistory() {
    try {
        let [ok, contents] = GLib.file_get_contents(HIST_PATH);
        if (!ok || !contents) return [];
        let d = JSON.parse(contents);
        return Array.isArray(d) ? d : [];
    } catch (e) {
        return [];
    }
}

// Build aligned series (one array per label, indexed by sample) from history.
// getter(sample) -> {label: value} | null
function buildSeries(hist, getter) {
    let order = [];
    let seen = new Set();
    let data = new Map();
    hist.forEach((s, idx) => {
        let d = getter(s);
        if (!d) return;
        for (let label of Object.keys(d)) {
            let v = d[label];
            if (v == null) continue;
            if (!seen.has(label)) {
                seen.add(label);
                order.push(label);
                data.set(label, new Array(hist.length).fill(null));
            }
            data.get(label)[idx] = v;
        }
    });
    order.sort();
    return order.map((label, i) => ({
        label, color: PALETTE[i % PALETTE.length], values: data.get(label),
    }));
}

function utilGetter(s) {
    let o = {};
    if (s.cpu != null) o.CPU = s.cpu;
    if (s.gpu != null) o.GPU = s.gpu;
    if (s.ram != null && s.ramT) o.RAM = 100 * s.ram / s.ramT;
    if (s.vram != null && s.vramT) o.VRAM = 100 * s.vram / s.vramT;
    return o;
}

// Draw one band: legend (wrapped, <=2 lines) + auto-scaled polylines + grid.
function drawBand(cr, y0, h, W, series, title, fixedRange, minSpan) {
    const fontSz = 8;
    const lineH = 10;
    const padX = 4;

    // --- y range ---
    let vmin = Infinity, vmax = -Infinity;
    if (fixedRange) {
        vmin = 0; vmax = fixedRange;
    } else {
        for (let s of series)
            for (let v of s.values)
                if (v != null) { if (v < vmin) vmin = v; if (v > vmax) vmax = v; }
        if (!isFinite(vmin)) { vmin = 0; vmax = 1; }
        if (vmax - vmin < minSpan) {
            let c = (vmin + vmax) / 2;
            vmin = c - minSpan / 2; vmax = c + minSpan / 2;
        }
        let pad = (vmax - vmin) * 0.08 || 1;
        vmin -= pad; vmax += pad;
    }
    const span = (vmax - vmin) || 1;
    const valY = v => y0 + h - ((v - vmin) / span) * h;

    // --- legend (wrapped) ---
    cr.setFontSize(fontSz);
    if (CairoNS) {
        try { cr.selectFontFace('Sans', CairoNS.FontSlant.NORMAL, CairoNS.FontWeight.NORMAL); }
        catch (e) {}
    }
    let items = [{ text: title, color: '#9a9a9a', dot: false }];
    for (let s of series) items.push({ text: s.label, color: s.color, dot: true });

    let x = padX, line = 0;
    const baseY = y0 + fontSz + 1;
    const dotSpace = 9;
    for (let it of items) {
        let tw = 0;
        try { tw = cr.textExtents(it.text).xAdvance; } catch (e) { tw = it.text.length * fontSz * 0.55; }
        let entryW = (it.dot ? dotSpace : 0) + tw + 8;
        if (x + entryW > W - padX && x > padX) {
            x = padX; line++;
            if (line >= 2) break; // drop overflow
        }
        let by = baseY + line * lineH;
        if (it.dot) {
            let [r, g, b] = hexToRGBA(it.color);
            cr.setSourceRGBA(r, g, b, 1);
            cr.arc(x + 3, by - fontSz * 0.32, 2.4, 0, Math.PI * 2);
            cr.fill();
            x += dotSpace;
        }
        let [r, g, b] = hexToRGBA(it.color);
        cr.setSourceRGBA(r, g, b, it.dot ? 1 : 0.9);
        cr.moveTo(x, by);
        cr.showText(it.text);
        x += tw + 8;
    }
    const legendH = (line + 1) * lineH + 2;

    // --- plot area ---
    let py0 = y0 + legendH;
    let ph = y0 + h - py0 - 1;
    if (ph <= 2) return;
    let plotX0 = padX, plotW = W - padX * 2;
    const N = series.length ? Math.max(...series.map(s => s.values.length)) : 0;
    const xAt = i => (N <= 1) ? plotX0 + plotW / 2 : plotX0 + (i / (N - 1)) * plotW;

    // faint grid (top / middle / bottom)
    cr.setLineWidth(1);
    cr.setSourceRGBA(1, 1, 1, 0.07);
    for (let gy of [py0, py0 + ph / 2, py0 + ph]) {
        cr.moveTo(plotX0, gy); cr.lineTo(plotX0 + plotW, gy);
    }
    cr.stroke();

    // series lines
    cr.setLineJoin(1); // round
    cr.setLineCap(1);
    cr.setLineWidth(1.4);
    for (let s of series) {
        let [r, g, b] = hexToRGBA(s.color);
        cr.setSourceRGBA(r, g, b, 1);
        let pen = false, lastX = 0, lastY = 0;
        for (let i = 0; i < s.values.length; i++) {
            let v = s.values[i];
            if (v == null) { pen = false; continue; }
            let px = xAt(i), py = valY(v);
            if (!pen) { cr.moveTo(px, py); pen = true; }
            else cr.lineTo(px, py);
            lastX = px; lastY = py;
        }
        cr.stroke();
        // current-value dot at the last valid sample
        if (pen) {
            cr.arc(lastX, lastY, 2, 0, Math.PI * 2);
            cr.fill();
        }
    }
}

function drawChart(cr, W, H, hist) {
    const bandH = H / 3;
    drawBand(cr, 0, bandH, W, buildSeries(hist, s => s.temps), 'TEMP °C', null, 10);
    drawBand(cr, bandH, bandH, W, buildSeries(hist, s => s.fans), 'FANS RPM', null, 200);
    drawBand(cr, 2 * bandH, bandH, W, buildSeries(hist, utilGetter), 'USE %', 100, 0);
}

// ---------------------------------------------------------------------------

// Build the bar as a list of {text,color} segments (CPU group | GPU group).
// Colors are applied via per-label CSS `style`, which is the reliable way to
// color text on GNOME Shell (Pango span markup on St.Label is unreliable).
function barSegments(data) {
    let pick = {};
    if (data.temps) {
        for (let t of data.temps) {
            let v = parseFloat(t.value);
            if (!isNaN(v)) pick[t.label] = v;
        }
    }
    let cpu = [];
    let gpu = [];
    let out = [];

    // CPU group: busy %, temp, VRM, system RAM
    if (typeof data.cpu_percent === 'number')
        cpu.push({ text: 'CPU ' + data.cpu_percent.toFixed(0) + '%', color: pctColor(data.cpu_percent) });
    if (pick.CPU !== undefined)
        cpu.push({ text: pick.CPU.toFixed(0) + '\u00b0', color: tempColor(pick.CPU) });
    if (pick.VRM_E !== undefined || pick.VRM_W !== undefined) {
        let vrm = Math.max(pick.VRM_E ?? 0, pick.VRM_W ?? 0);
        cpu.push({ text: 'VRM ' + vrm.toFixed(0) + '\u00b0', color: tempColor(vrm) });
    }
    let ram = usedTotalGib(data.ram_used_gib, data.ram_total_gib);
    if (ram) {
        let p = data.ram_total_gib ? 100 * data.ram_used_gib / data.ram_total_gib : 0;
        cpu.push({ text: 'RAM ' + ram, color: pctColor(p) });
    }

    // GPU group: busy %, temp, VRAM
    if (typeof data.gpu_percent === 'number')
        gpu.push({ text: 'GPU ' + data.gpu_percent.toFixed(0) + '%', color: pctColor(data.gpu_percent) });
    if (pick.GPU !== undefined)
        gpu.push({ text: pick.GPU.toFixed(0) + '\u00b0', color: tempColor(pick.GPU) });
    let vram = usedTotalGib(data.vram_used_gib, data.vram_total_gib);
    if (vram) {
        let p = data.vram_total_gib ? 100 * data.vram_used_gib / data.vram_total_gib : 0;
        gpu.push({ text: 'VRAM ' + vram, color: pctColor(p) });
    }

    // OUT group: outlet temp from the box
    if (pick.OUT !== undefined)
        out.push({ text: 'OUT ' + pick.OUT.toFixed(1) + '\u00b0C', color: tempColor(pick.OUT) });

    let groups = [];
    if (cpu.length) groups.push(cpu);
    if (gpu.length) groups.push(gpu);
    if (out.length) groups.push(out);
    if (!groups.length) return [{ text: 'ai-rig', color: '#888888' }];

    let segs = [];
    for (let gi = 0; gi < groups.length; gi++) {
        if (gi > 0) segs.push({ text: ' | ', color: '#666666' });
        for (let seg of groups[gi]) segs.push({ text: seg.text + ' ', color: seg.color });
    }
    return segs;
}

// read the cache file the background poller writes; returns data or null
function readData() {
    try {
        let [ok, contents] = GLib.file_get_contents(DATA_PATH);
        if (!ok || !contents) return null;
        return JSON.parse(contents);
    } catch (e) {
        return null;
    }
}

// epoch seconds -> ms, using the JS clock (matches the poller's time.time())
function nowEpochMs() {
    return Date.now();
}

function rebuildMenu(menu, data) {
    try {
        menu.removeAll();
    } catch (e) {
        return;
    }
    function row(markup) {
        let item = new PopupMenu.PopupMenuItem('');
        try { item.label.x_align = Clutter.ActorAlign.START; } catch (e) {}
        item.label.clutter_text.set_markup(markup);
        item.sensitive = false;
        menu.addMenuItem(item);
    }
    // usage block first
    let usage = [];
    if (typeof data.cpu_percent === 'number')
        usage.push('<span foreground="' + pctColor(data.cpu_percent) + '">' +
                   'CPU      ' + data.cpu_percent.toFixed(1) + '%</span>');
    if (typeof data.gpu_percent === 'number')
        usage.push('<span foreground="' + pctColor(data.gpu_percent) + '">' +
                   'GPU      ' + data.gpu_percent.toFixed(1) + '%</span>');
    let ram = usedTotalGib(data.ram_used_gib, data.ram_total_gib);
    if (ram)
        usage.push('<span foreground="' +
                   (data.ram_total_gib ? pctColor(100 * data.ram_used_gib / data.ram_total_gib) : '#5dade2') +
                   '">RAM      ' + ram + '</span>');
    let vram = usedTotalGib(data.vram_used_gib, data.vram_total_gib);
    if (vram)
        usage.push('<span foreground="' +
                   (data.vram_total_gib ? pctColor(100 * data.vram_used_gib / data.vram_total_gib) : '#5dade2') +
                   '">VRAM     ' + vram + '</span>');
    if (usage.length) {
        for (let u of usage) row(u);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
    }
    if (data.temps) {
        let w = 0;
        for (let t of data.temps) w = Math.max(w, String(t.label).length + 1);
        for (let t of data.temps) {
            let v = parseFloat(t.value);
            if (isNaN(v)) continue;
            row('<span foreground="' + tempColor(v) + '">' +
                esc(t.label).padEnd(w) + v.toFixed(1) + '\u00b0C</span>');
        }
    }
    menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
    if (data.fans) {
        let w = 0;
        for (let f of data.fans) w = Math.max(w, String(f.label).length + 1);
        for (let f of data.fans) {
            let suffix = f.unit === '%' ? '%' : ' RPM';
            row('<span foreground="#5dade2">' +
                esc(f.label).padEnd(w) + f.value + suffix + '</span>');
        }
    }
}

export default class AIRigTemps extends Extension {
    constructor(metadata) {
        super(metadata);
        this._indicator = null;
        this._barBox = null;
        this._chart = null;
        this._timerId = null;
        this._history = [];
        this._lastGoodTs = 0;
    }

    enable() {
        this._install();
    }

    disable() {
        this._uninstall();
    }

    _install() {
        let rightBox = null;
        let panel = Main.panel;
        if (panel) rightBox = panel._rightBox || panel.rightBox || null;
        if (!rightBox) return;

        this._indicator = new PanelMenu.Button(1.0, 'AI-Rig Temps');
        this._indicator.tooltip_text = 'ai-rig temperatures & fans';

        this._barBox = new St.BoxLayout({
            // HORIZONTAL is the St.BoxLayout default (St.Orientation is
            // unavailable in this GNOME build).
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'padding: 0 2px;',
        });
        this._indicator.add_child(this._barBox);

        // first (leftmost) item in the right box => "widget | system icons"
        rightBox.insert_child_at_index(this._indicator.container, 0);

        // chart lives in the popup's box; removeAll() only destroys
        // PopupMenuItems, so this persists across the per-tick rebuild.
        this._chart = new St.DrawingArea({ x_expand: true });
        this._sizeChart(CHART_W, CHART_H);
        this._chart.connect('repaint', () => this._drawChart());

        this._tick();
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, INTERVAL_MS,
            () => { this._tick(); return true; });
    }

    _uninstall() {
        if (this._timerId !== null) {
            GLib.source_remove(this._timerId);
            this._timerId = null;
        }
        if (this._indicator) {
            try { if (this._indicator.menu) this._indicator.menu.removeAll(); } catch (e) {}
            this._indicator.destroy();
            this._indicator = null;
        }
        this._barBox = null;
        this._chart = null;
    }

    // Ensure the chart is parented into the popup box (menu may be lazy).
    _ensureChartInMenu() {
        if (!this._chart || !this._indicator || !this._indicator.menu) return;
        let box = this._indicator.menu.box;
        if (box && this._chart.get_parent() !== box)
            box.add_child(this._chart);
    }

    // Rebuild the bar from a list of {text,color} segments, each its own
    // St.Label colored via CSS `style`.
    _setBar(segs) {
        if (!this._barBox) return;
        try {
            if (this._barBox.destroy_all_children)
                this._barBox.destroy_all_children();
            let add = (c) => {
                if (this._barBox.add) this._barBox.add(c);
                else this._barBox.add_child(c);
            };
            for (let seg of segs) {
                let lbl = new St.Label({
                    text: seg.text,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                lbl.style = 'color: ' + seg.color + ';';
                add(lbl);
            }
        } catch (e) {
            log('ai-rigtemps _setBar failed: ' + e.message);
        }
    }

    _drawChart() {
        if (!this._chart) return;
        try {
            let cr = this._chart.get_context();
            let [W, H] = this._chart.get_surface_size();
            if (W < 4 || H < 4) return;
            drawChart(cr, W, H, this._history || []);
        } catch (e) {
            log('ai-rigtemps _drawChart failed: ' + e.message);
        }
    }

    // GNOME 50 (mutter 18) removed St set_size_request(); size the DrawingArea
    // via whichever of the available APIs exist. All attempts are guarded so a
    // missing method can never crash the extension.
    _sizeChart(w, h) {
        const da = this._chart;
        if (!da) return;
        const trySet = (fn) => { try { fn(); } catch (e) {} };
        trySet(() => { if (da.set_size_request) da.set_size_request(w, h); });
        trySet(() => { if (da.set_size) da.set_size(w, h); });
        trySet(() => { if (da.set_width) { da.set_width(w); da.set_height(h); } });
        trySet(() => { da.width = w; da.height = h; });
        trySet(() => { da.set_property('min-width', w); da.set_property('min-height', h); });
        trySet(() => { da.set_property('natural-width', w); da.set_property('natural-height', h); });
    }

    _tick() {
        let data = readData();
        let now = nowEpochMs();
        let fresh = data && (now - (data.ts * 1000)) < STALE_MS;

        this._ensureChartInMenu();
        this._history = readHistory();

        if (!fresh) {
            this._setBar([{ text: 'ai-rig OFFLINE', color: '#e74c3c' }]);
            if (this._chart) this._chart.queue_repaint();
            return;
        }

        this._lastGoodTs = now;
        this._setBar(barSegments(data));
        if (this._chart) this._chart.queue_repaint();
        try {
            if (this._indicator && this._indicator.menu)
                rebuildMenu(this._indicator.menu, data);
        } catch (e) {
            log('ai-rigtemps rebuildMenu error: ' + e.message);
        }
    }
}