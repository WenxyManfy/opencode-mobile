// Responsive raw Context inspector, in the disposable Android copy only.
// Keep the original data APIs, encrypted placeholder, caches and wide layout.
// Exact anchors fail closed if the pinned Desktop changes.
type Adapt = (path: string, change: (src: string) => string) => void
type Edit = [string, string, number?]
const base = "plugins/context/"

function exact(src: string, before: string, after: string, count = 1): string {
  if (src.split(before).length !== count + 1)
    throw Error("Review raw context layout: " + before.slice(0, 100))
  return src.split(before).join(after)
}

function apply(src: string, edits: Edit[]): string {
  let out = src.replaceAll("\r\n", "\n")
  for (const [before, after, count] of edits) out = exact(out, before, after, count)
  return out
}

const modalEdits: Edit[] = [
  ["            selectedIdx: picked ? picked.idx : 0,",
   "            selectedIdx: picked ? picked.idx : (stableTarget || narrow ? -1 : 0),"],
  ["        const picked = items.length > 0 ? (targetItem ? findMatchingRawPart(items, targetItem) : items[0]) : null;",
   `        const narrow = env.Layout.Narrow();
        const targetRef = targetItem && targetItem.ref;
        const stableTarget = targetRef && typeof targetRef.messageID === "string" && targetRef.messageID;
        const stableFields = ["partID", "index", "name", "source", "toolName"];
        // The actual ledger uses messageID+index+name for reasoning (no
        // partID), and a tool's media can share its partID but has another
        // category/index/name. Never fetch a fuzzy replacement for an exact
        // message ref which disappeared, including during a width change.
        const matches = stableTarget ? items.filter((it) => {
            const ref = it.ref;
            return ref && typeof targetRef.kind === "string" && targetRef.kind &&
                ref.kind === targetRef.kind && ref.messageID === targetRef.messageID &&
                (!targetItem.cat || it.cat === targetItem.cat) &&
                (targetRef.index === undefined || (Number.isSafeInteger(targetRef.index) && targetRef.index >= 0)) &&
                stableFields.every((field) => targetRef[field] === undefined || ref[field] === targetRef[field]);
        }) : [];
        // Input/result of one exact tool are intentionally grouped by the
        // existing fetchItemText. Other ambiguous references stay unselected.
        const groupedTool = stableTarget && targetRef.kind === "part" &&
            typeof targetRef.partID === "string" && targetRef.partID &&
            typeof targetRef.toolName === "string" && targetRef.toolName &&
            targetRef.index === undefined && targetRef.name === undefined &&
            matches.length > 1 && matches.every((it) => it.cat !== "media" && it.cat === matches[0].cat &&
                stableFields.every((field) => it.ref[field] === matches[0].ref[field]));
        const picked = stableTarget
            ? (matches.length === 1 || groupedTool ? matches[0] : null)
            : items.length > 0 ? (targetItem ? findMatchingRawPart(items, targetItem) : items[0]) : null;`],
  [`function closeRawModal(env) {
    if (env.state.rawModal) {
        S.clearHover(env.state.rawModal);
        releaseRawPreviews(env, env.state.rawModal);
        env.state.rawModal = null;
        S.bump(env);
    }
}`,
   `function closeRawModal(env) {
    const opening = !!env.state.rawOpening;
    env.state.rawOpening = 0;
    if (env.state.rawModal) retireRawModal(env, env.state.rawModal);
    else if (opening) S.bump(env);
}`],
  [`            seq,
            sid,
            filter: "all",`,
   `            seq,
            sid,
            serverId,
            filter: "all",`],
  [`                            ui.row({ gap: 8, align: "center" }, S.compact([
                                selSt && ui.icon`,
   `                            ui.row(narrow ? { w: "full", minW: 0, gap: 8, align: "center" } : { gap: 8, align: "center" }, S.compact([
                                selSt && ui.icon`],
  ["return ui.box({ w: \"full\", grow: 1, center: true, px: 28 }, [ui.text(ps.error ?",
   "return ui.box({ w: \"full\", grow: 1, center: true, px: narrow ? 8 : 28 }, [ui.text(ps.error ?"],
  ["        const monoText = (txt, color) => ui.text(txt, { size: 12, mono: true, lineHeight: 20, wrap: true, selectable: true, color, opacity: bodyAlpha });",
   "        const monoText = (txt, color) => ui.text(txt, { size: 12, mono: true, lineHeight: 20, wrap: true, selectable: true, color, opacity: bodyAlpha, ...(narrow ? { w: \"full\", minW: 0 } : {}) });"],
  ["                const copyDisabled = !(ps && ps.status === \"ready\" && copyText);",
   `                const copyDisabled = !(ps && ps.status === "ready" && copyText &&
                    !rm.partLoading && ps.idx === sel.idx);`],
  ["                        onHover: hoverHandler(env, view, rm, it.idx),",
   "                        onHover: narrow ? undefined : hoverHandler(env, view, rm, it.idx),"],
  ["    if (!rm || !rm.data) {",
   `    const valid = rm && rawCurrent(env, rm);
    if (!valid && rm) retireRawModal(env, rm);
    if (!valid || !rm.data) {`],
  ["        if (env.state.rawOpening !== seq) return;",
   "        if (!openingCurrent(env, seq, sid, serverId)) return;", 2],
  [`function openRawModal(env, sid, targetItem) {
    if (!sid) return;`,
   `function openRawModal(env, sid, targetItem) {
    const route = env.Sessions.Routed();
    if (!sid || env.state.lastSid !== sid || !route || route.id !== sid ||
        typeof route.serverId !== "string" || !route.serverId) return;
    const serverId = route.serverId;`],
  ["        if (env.state.rawModal !== rm || rm.partSeq !== pSeq) return;",
   `        if (env.state.rawModal !== rm || rm.partSeq !== pSeq) return;
        if (!rawCurrent(env, rm)) { retireRawModal(env, rm); return; }`],
  [`function loadRawPart(env, rm, part, scrollIntoView) {
    if (!rm || !part || env.state.rawModal !== rm) return;`,
   `function loadRawPart(env, rm, part, scrollIntoView) {
    if (!part || !rawCurrent(env, rm)) return;`],
  [`function selectPartFromNav(env, rm, target) {
    if (env.state.rawModal !== rm) return;`,
   `// The mobile dialog is a two-page navigator, not another dialog or a new
// context request. All data still arrives through loadRawPart's existing guard.
function rawRouteMatches(env, sid, serverId) {
    // Existing tracked local route metadata; not a new server request.
    const route = env.Sessions.Routed();
    return !!route && route.id === sid && route.serverId === serverId && env.state.lastSid === sid;
}

function rawCurrent(env, rm) {
    return !!rm && env.state.rawModal === rm && rawRouteMatches(env, rm.sid, rm.serverId);
}

function openingCurrent(env, seq, sid, serverId) {
    if (env.state.rawOpening !== seq) return false;
    if (rawRouteMatches(env, sid, serverId)) return true;
    env.state.rawOpening = 0;
    S.bump(env);
    return false;
}

function retireRawModal(env, rm) {
    if (!rm || env.state.rawModal !== rm) return;
    S.clearHover(rm);
    releaseRawPreviews(env, rm);
    env.state.rawModal = null;
    S.bump(env);
}

function showRawPart(env, rm, part, scrollIntoView) {
    if (!part || !rawCurrent(env, rm)) return;
    const narrow = env.Layout.Narrow();
    const already = rm.selectedIdx === part.idx &&
        (rm.partLoading || (rm.partState && rm.partState.idx === part.idx && rm.partState.status === "ready"));
    rm.mobilePage = "detail";
    if (narrow) {
        S.clearHover(rm);
        // Returning to a cached/just-loading selection only reveals the pane.
        // No duplicate GET and no release/re-decode of a retained exact image.
        if (already) {
            S.bump(env);
            return;
        }
    }
    loadRawPart(env, rm, part, scrollIntoView);
}

function showRawParts(env, rm, selectedIdx, mobileEpoch) {
    if (!rawCurrent(env, rm) || !env.Layout.Narrow() || rm.mobilePage !== "detail" ||
        rm.selectedIdx !== selectedIdx || rm.mobileListEpoch !== mobileEpoch) return;
    S.clearHover(rm);
    rm.mobilePage = "parts";
    rm.mobileListEpoch++;
    rm.scrollToRow = getRailCache(rm, rm.data.items, rm.filter).partToRow[rm.selectedIdx];
    S.bump(env);
}

function selectPartFromNav(env, rm, target) {
    if (!rawCurrent(env, rm) || !target) return;`],
  [`    loadRawPart(env, rm, target, true);
}

function applyRawHover`,
   `    showRawPart(env, rm, target, true);
}

function applyRawHover`],
  [`            filter: "all",
            data: idxRes,`,
   `            filter: "all",
            mobilePage: targetItem && picked ? "detail" : "parts",
            mobileListEpoch: 0,
            data: idxRes,`],
  [`    const pal = palette.resolve(env.Theme);
    const data = rm.data;`,
   `    // Read the tracked layout fact outside memo boundaries; rotation changes
    // the presentation, never the selected session or cached data.
    const narrow = env.Layout.Narrow();
    const mobileEpoch = rm.mobileListEpoch;
    const railFilter = rm.filter;
    const renderedIdx = rm.selectedIdx;
    const renderedRev = rm.partRev;
    const renderedSeq = rm.partSeq;
    const mobileDetail = narrow && rm.mobilePage === "detail";
    const listVisible = !narrow || !mobileDetail;
    const readerVisible = !narrow || mobileDetail;
    const pal = palette.resolve(env.Theme);
    const data = rm.data;`],
  [`    const railNode = view.Memo(
        \`rm-rail-\${rm.filter}\`,
        \`\${rm.seq}:\${rm.filter}:\${pal.key}:\${localeId}:\${curSelRow}:\${curHovRow}:\${rm.scrollToRow ?? -1}\`,`,
   `    const railNode = listVisible ? view.Memo(
        \`rm-rail-\${rm.filter}\`,
        \`\${rm.seq}:\${rm.filter}:\${pal.key}:\${localeId}:\${curSelRow}:\${curHovRow}:\${rm.scrollToRow ?? -1}:\${narrow ? rm.mobileListEpoch + 1 : 0}\`,`],
  ["return ui.box({ w: 276, shrink: false, h: \"full\", py: 32, center: true }, [",
   `return ui.box(narrow
                    ? { w: "full", grow: 1, minH: 0, py: 32, center: true }
                    : { w: 276, shrink: false, h: "full", py: 32, center: true }, [`],
  ["if (!ent) return ui.box({ w: \"full\", h: 32 });",
   "if (!ent) return ui.box({ w: \"full\", h: narrow ? 44 : 32 });"],
  [`                        h: 32,
                        px: 8,
                        gap: 9,`,
   `                        h: narrow ? 44 : 32,
                        px: 8,
                        gap: 9,`],
  ["                        onPress: view.Handler(() => loadRawPart(env, rm, it, false)),",
   `                        onPress: view.Handler(() => {
                            if (!rawCurrent(env, rm) || env.Layout.Narrow() !== narrow ||
                                (narrow && (rm.mobilePage !== "parts" || rm.mobileListEpoch !== mobileEpoch || rm.filter !== railFilter))) return;
                            showRawPart(env, rm, it, false);
                        }),`],
  [`            return ui.col({ w: 276, h: "full", minH: 0, shrink: false }, [
                ui.virtualList({
                    key: \`rr-vlist-\${rm.filter}\`,`,
   `            return ui.col(narrow
                ? { w: "full", grow: 1, minH: 0, shrink: true }
                : { w: 276, h: "full", minH: 0, shrink: false }, [
                ui.virtualList({
                    key: narrow ? \`rr-vlist-mobile-\${rm.filter}-\${rm.mobileListEpoch}\` : \`rr-vlist-\${rm.filter}\`,`],
  ["                    estimatedRowHeight: 32,",
   "                    estimatedRowHeight: narrow ? 44 : 32,"],
  [`    );

    const sel = allItems[rm.selectedIdx] || rc.firstItem || null;
    const ps = rm.partState && sel && (rm.partState.idx === sel.idx || rm.partLoading) ? rm.partState : null;
    const isSwapping = !!rm.partLoading && (!rm.partState || (sel && rm.partState.idx !== sel.idx));`,
   `    ) : null;

    // The old two-pane view fades its previous body during a swap. On a
    // phone the detail must never show/copy the previous row under a new title.
    const mobilePos = mobileDetail ? allItems.findIndex((it) => it.idx === rm.selectedIdx) : -1;
    const sel = rm.selectedIdx < 0 ? null : narrow ? (mobilePos >= 0 ? allItems[mobilePos] : null) : allItems[rm.selectedIdx] || rc.firstItem || null;
    const ps = readerVisible && rm.partState && sel &&
        (narrow ? !rm.partLoading && rm.partState.idx === sel.idx : rm.partState.idx === sel.idx || rm.partLoading)
        ? rm.partState : null;
    const isSwapping = !narrow && !!rm.partLoading && (!rm.partState || (sel && rm.partState.idx !== sel.idx));`],
  [`    const bodyVer = \`\${rm.seq}:\${sel ? sel.idx : -1}:\${ps ? rm.partRev : 0}:\${tMode}:\${isSwapping ? 1 : 0}:\${imgSample.sig}:\${pal.key}:\${localeId}\`;
    const readerBody = view.Memo(bodyKey, bodyVer, () => {`,
   `    const bodyVer = \`\${rm.seq}:\${sel ? sel.idx : -1}:\${ps ? rm.partRev : 0}:\${rm.partSeq}:\${tMode}:\${isSwapping ? 1 : 0}:\${imgSample.sig}:\${pal.key}:\${localeId}:\${narrow ? mobileEpoch + 1 : 0}\`;
    const readerBody = readerVisible ? view.Memo(bodyKey, bodyVer, () => {`],
  ["        const imgCards = views.buildImagePreviews(env, S, ps.images, imgSample.states, bodyAlpha);",
   "        const imgCards = views.buildImagePreviews(env, S, ps.images, imgSample.states, bodyAlpha, narrow);"],
  [`                    if (env.state.rawModal !== rm) return;
                    const fy = ev && typeof ev.fy === "number" ? ev.fy : 0;`,
   `                    if (!rawCurrent(env, rm) || env.Layout.Narrow() !== narrow ||
                        (narrow && (rm.mobilePage !== "detail" || rm.mobileListEpoch !== mobileEpoch || rm.partState !== ps || rm.partLoading || rm.partRev !== renderedRev || rm.partSeq !== renderedSeq))) return;
                    const fy = ev && typeof ev.fy === "number" ? ev.fy : 0;`],
  ["                { key: `rp-body-${ps.idx}-${tMode}`, w: \"full\", grow: 1, minH: 0, scrollY: true, onScroll: scrollHandler, px: 24, py: 18, gap: 12 },",
   "                { key: `rp-body-${ps.idx}-${tMode}`, w: \"full\", grow: 1, minH: 0, ...(narrow ? { minW: 0, shrink: true } : {}), scrollY: true, onScroll: scrollHandler, px: narrow ? 8 : 24, py: narrow ? 8 : 18, gap: 12 },"],
  ["            { key: `rp-body-${ps.idx}`, w: \"full\", grow: 1, minH: 0, scrollY: true, px: 24, py: 18, gap: 14 },",
   "            { key: `rp-body-${ps.idx}`, w: \"full\", grow: 1, minH: 0, ...(narrow ? { minW: 0, shrink: true } : {}), scrollY: true, px: narrow ? 8 : 24, py: narrow ? 8 : 18, gap: 14 },"],
  [`    });

    const stickyBar = toolView
        ? view.Memo("rm-sticky-bar", \`\${rm.seq}:\${rm.partRev}:\${tMode}:\${rm.toolScrollSec}:\${pal.key}:\${localeId}\`, () => {`,
   `    }) : null;

    const stickyBar = readerVisible && toolView
        ? view.Memo("rm-sticky-bar", \`\${rm.seq}:\${rm.selectedIdx}:\${rm.partRev}:\${rm.partSeq}:\${rm.partLoading ? 1 : 0}:\${tMode}:\${rm.toolScrollSec}:\${pal.key}:\${localeId}:\${narrow ? mobileEpoch + 1 : 0}\`, () => {`],
  ["                    { key, label, h: 22, px: 6, gap: 5, radius: 4, active, transition: 0, onPress: () => { if (env.state.rawModal !== rm) return; rm.toolTab = id === \"all\" || active ? \"all\" : id; S.bump(env); } },",
   `                    { key, label, h: narrow ? 44 : 22, px: narrow ? 4 : 6, gap: 5, radius: 4, active, transition: 0, flex: narrow, onPress: () => {
                        if (!rawCurrent(env, rm) || env.Layout.Narrow() !== narrow || rm.selectedIdx !== renderedIdx ||
                            !ps || ps.idx !== renderedIdx || rm.partState !== ps || rm.partLoading ||
                            rm.partRev !== renderedRev || rm.partSeq !== renderedSeq || rm.toolTab !== tMode ||
                            (narrow && (rm.mobilePage !== "detail" || rm.mobileListEpoch !== mobileEpoch))) return;
                        rm.toolTab = id === "all" || active ? "all" : id; S.bump(env);
                    } },`],
  [`                        ui.text(label, { size: 11, weight: active || scrollHere ? "medium" : "regular", color: fg, noWrap: true }),
                        tok > 0 && ui.text(analyze.fmtTok(tok), { size: 10.5, tabular: true, color: "text-faint", opacity: active || scrollHere ? 0.9 : 0.6, noWrap: true }),`,
   `                        ui.text(label, { size: 11, weight: active || scrollHere ? "medium" : "regular", color: fg, ...(narrow ? { truncate: true, shrink: true, minW: 0 } : { noWrap: true }) }),
                        !narrow && tok > 0 && ui.text(analyze.fmtTok(tok), { size: 10.5, tabular: true, color: "text-faint", opacity: active || scrollHere ? 0.9 : 0.6, noWrap: true }),`],
  [`            return ui.row({ w: "full", h: 32, px: 18, gap: 4, align: "center", shrink: false }, [
                ui.row({ gap: 2, align: "center" }, S.compact([
                    secTab("ts-all", "all", I18n.T("rawModal.filter.all"), 0, false),
                    secTab("ts-in", "input", I18n.T("rawModal.section.input"), toolView.inTok, false),
                    secTab("ts-out", "output", I18n.T("rawModal.section.output"), toolView.outTok, false),
                    toolView.err && secTab("ts-err", "error", I18n.T("rawModal.section.error"), toolView.errTok, true),
                ])),
            ]);`,
   `            const tabs = S.compact([
                secTab("ts-all", "all", I18n.T("rawModal.filter.all"), 0, false),
                secTab("ts-in", "input", I18n.T("rawModal.section.input"), toolView.inTok, false),
                secTab("ts-out", "output", I18n.T("rawModal.section.output"), toolView.outTok, false),
                toolView.err && secTab("ts-err", "error", I18n.T("rawModal.section.error"), toolView.errTok, true),
            ]);
            return narrow
                ? ui.row({ w: "full", h: 44, px: 4, gap: 2, align: "center", shrink: false }, tabs)
                : ui.row({ w: "full", h: 32, px: 18, gap: 4, align: "center", shrink: false }, [
                    ui.row({ gap: 2, align: "center" }, tabs),
                ]);`],
  [`    const readerHeader = sel
        ? view.Memo(
            "rm-reader-hdr",
            \`\${rm.seq}:\${sel.idx}:\${ps ? rm.partRev : 0}:\${tMode}:\${pal.key}:\${localeId}\`,`,
   `    const readerHeader = readerVisible && sel
        ? view.Memo(
            "rm-reader-hdr",
            \`\${rm.seq}:\${sel.idx}:\${ps ? rm.partRev : 0}:\${rm.partSeq}:\${rm.partLoading ? 1 : 0}:\${tMode}:\${pal.key}:\${localeId}:\${narrow ? mobileEpoch + 1 : 0}\`,`],
  [`                const hasPrev = sel.idx > 0;
                const hasNext = sel.idx < allItems.length - 1;`,
   `                const position = narrow ? mobilePos : sel.idx;
                const hasPrev = position > 0;
                const hasNext = position < allItems.length - 1;`],
  ["                    { key, label, w: 26, disabled: !enabled, onPress: () => selectPartFromNav(env, rm, allItems[sel.idx + delta]) },",
   `                    { key, label, w: narrow ? 44 : 26, ...(narrow ? { h: 44 } : {}), disabled: !enabled, onPress: () => {
                        if (!rawCurrent(env, rm) || env.Layout.Narrow() !== narrow || rm.selectedIdx !== sel.idx || rm.partSeq !== renderedSeq ||
                            (narrow && (rm.mobilePage !== "detail" || rm.mobileListEpoch !== mobileEpoch))) return;
                        selectPartFromNav(env, rm, allItems[position + delta]);
                    } },`],
  [`                return ui.row(
                    { w: "full", h: 60, pl: 24, pr: 15, gap: 12, align: "center", justify: "between", shrink: false },
                    [
                        ui.col({ grow: 1, shrink: true, minW: 0, gap: 3 }, [`,
   `                return ui[narrow ? "col" : "row"](
                    narrow
                        ? { w: "full", px: 8, py: 4, gap: 2, minW: 0, shrink: false }
                        : { w: "full", h: 60, pl: 24, pr: 15, gap: 12, align: "center", justify: "between", shrink: false },
                    [
                        ui.col(narrow ? { w: "full", minW: 0, gap: 3, shrink: false } : { grow: 1, shrink: true, minW: 0, gap: 3 }, [`],
  [`                        ui.row({ gap: 4, align: "center", shrink: false }, [
                            stepBtn`,
   `                        ui.row(narrow ? { w: "full", gap: 4, align: "center", shrink: false } : { gap: 4, align: "center", shrink: false }, [
                            stepBtn`],
  [`                                    label: I18n.T(copyLabelKey),
                                    px: 9,
                                    gap: 5,
                                    disabled: copyDisabled,
                                    onPress: () => {
                                        if (env.state.rawModal !== rm || !copyText) return;`,
   `                                    label: I18n.T(copyLabelKey),
                                    px: 9,
                                    gap: 5,
                                    ...(narrow ? { h: 44, flex: true } : {}),
                                    disabled: copyDisabled,
                                    onPress: () => {
                                        if (!rawCurrent(env, rm) || copyDisabled || !copyText || env.Layout.Narrow() !== narrow ||
                                            rm.selectedIdx !== sel.idx || rm.partState !== ps || rm.partLoading ||
                                            rm.partRev !== renderedRev || rm.partSeq !== renderedSeq || rm.toolTab !== tMode ||
                                            (narrow && (rm.mobilePage !== "detail" || rm.mobileListEpoch !== mobileEpoch))) return;`],
  ["                                    ui.text(I18n.T(\"action.copy\"), { size: 11.5, tracking: -0.01, color: \"text-muted\", opacity: copyAlpha, noWrap: true }),",
   "                                    ui.text(I18n.T(\"action.copy\"), { size: 11.5, tracking: -0.01, color: \"text-muted\", opacity: copyAlpha, ...(narrow ? { truncate: true, shrink: true, minW: 0 } : { noWrap: true }) }),"],
  ["    const filterBar = view.Memo(\"rm-filter-bar\", `${rm.seq}:${rm.filter}:${pal.key}:${localeId}`, () => {",
   "    const filterBar = listVisible ? view.Memo(\"rm-filter-bar\", `${rm.seq}:${rm.filter}:${pal.key}:${localeId}:${narrow ? mobileEpoch + 1 : 0}`, () => {"],
  [`                    px: 8,
                    active,
                    onPress: () => {
                        if (env.state.rawModal !== rm) return;
                        S.clearHover(rm);
                        rm.filter = id;`,
   `                    px: 8,
                    active,
                    ...(narrow ? { h: 44, flex: true } : {}),
                    onPress: () => {
                        if (!rawCurrent(env, rm) || env.Layout.Narrow() !== narrow ||
                            (narrow && (rm.mobilePage !== "parts" || rm.mobileListEpoch !== mobileEpoch || rm.filter !== railFilter))) return;
                        S.clearHover(rm);
                        rm.filter = id;`],
  ["                [ui.text(label, { size: 12, tracking: -0.02, weight: active ? \"medium\" : \"regular\", color: active ? \"text-chrome\" : \"text-muted\", noWrap: true })]",
   "                [ui.text(label, { size: 12, tracking: -0.02, weight: active ? \"medium\" : \"regular\", color: active ? \"text-chrome\" : \"text-muted\", ...(narrow ? { truncate: true, shrink: true, minW: 0 } : { noWrap: true }) })]"],
  [`        return ui.row({ w: "full", h: 28, align: "center", justify: "between", gap: 12, shrink: false }, [
            ui.row({ gap: 2, align: "center" }, [
                filterTab("rm-f-all", "all", I18n.T("rawModal.filter.all"), true),
                filterTab("rm-f-sys", "system", I18n.T("category.system"), false),
                filterTab("rm-f-tls", "tools", I18n.T("rawModal.slot.tools"), false),
                filterTab("rm-f-msg", "messages", I18n.T("category.messages"), true),
            ]),
            ui.text(summaryText, { size: 11, tabular: true, color: "text-faint", opacity: 0.8, noWrap: true }),
        ]);
    });

    return ui.col({ key: "ctx-raw-dlg", w: "full", h: "full" }, [`,
   `        const tabs = [
            filterTab("rm-f-all", "all", I18n.T("rawModal.filter.all"), true),
            filterTab("rm-f-sys", "system", I18n.T("category.system"), false),
            filterTab("rm-f-tls", "tools", I18n.T("rawModal.slot.tools"), false),
            filterTab("rm-f-msg", "messages", I18n.T("category.messages"), true),
        ];
        const summary = ui.text(summaryText, { size: 11, tabular: true, color: "text-faint", opacity: 0.8, ...(narrow ? { w: "full", minW: 0, wrap: true } : { noWrap: true }) });
        return narrow
            ? ui.col({ w: "full", gap: 2, minW: 0, shrink: false }, [
                ui.row({ w: "full", gap: 2, align: "center" }, tabs.slice(0, 2)),
                ui.row({ w: "full", gap: 2, align: "center" }, tabs.slice(2)),
                summary,
            ])
            : ui.row({ w: "full", h: 28, align: "center", justify: "between", gap: 12, shrink: false }, [
                ui.row({ gap: 2, align: "center" }, tabs), summary,
            ]);
    }) : null;

    const readerPane = readerVisible ? ui.col(
        narrow
            ? { w: "full", grow: 1, minW: 0, minH: 0, shrink: true, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 0.5, pad: 0.5 }
            : { w: "full", grow: 1, minW: 0, h: "full", radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 0.5, pad: 0.5 },
        S.compact([
            readerHeader,
            sel && ui.box({ w: "full", h: 0.5, fill: "border-weak", shrink: false }),
            stickyBar,
            stickyBar && ui.box({ w: "full", h: 0.5, fill: "border-weak", opacity: 0.65, shrink: false }),
            readerBody,
        ])
    ) : null;

    if (narrow) {
        const back = mobileDetail ? views.pillBtn(view, {
            key: "rm-back-parts", label: env.I18n.T("rawModal.backToParts"),
            h: 44, px: 8, gap: 6, flex: true, onPress: () => showRawParts(env, rm, renderedIdx, mobileEpoch),
        }, [
            ui.text("\\u2039", { size: 16, color: "text-muted" }),
            ui.text(env.I18n.T("rawModal.backToParts"), { size: 12, color: "text-chrome", truncate: true, shrink: true, minW: 0 }),
        ]) : null;
        // A single visible pane: no fixed sibling rail, huge tape or image
        // width on the phone. Same dialog and data ownership as Desktop.
        return ui.col({ key: "ctx-raw-dlg", w: "full", h: "full" }, [
            dlgHeader,
            ui.col({ key: mobileDetail ? "rm-mobile-detail" : "rm-mobile-parts", w: "full", grow: 1, minH: 0, minW: 0, px: 8, pt: 2, pb: 8, gap: 6 },
                mobileDetail ? [ui.row({ w: "full", h: 44, shrink: false, align: "center" }, [back]), readerPane] : [filterBar, railNode]),
        ]);
    }

    return ui.col({ key: "ctx-raw-dlg", w: "full", h: "full" }, [`],
  [`                    ui.col(
                        { w: "full", grow: 1, minW: 0, h: "full", radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 0.5, pad: 0.5 },
                        S.compact([
                            readerHeader,
                            sel && ui.box({ w: "full", h: 0.5, fill: "border-weak", shrink: false }),
                            stickyBar,
                            stickyBar && ui.box({ w: "full", h: 0.5, fill: "border-weak", opacity: 0.65, shrink: false }),
                            readerBody,
                        ])
                    ),`,
   "                    readerPane,"],
]

const viewEdits: Edit[] = [
  [`            w: opts.w,
            h: opts.h || 26,`,
   `            w: opts.w,
            h: opts.h || 26,
            ...(opts.flex ? { grow: 1, shrink: true, minW: 0 } : {}),`],
  ["function buildImagePreviews(env, S, images, states, alpha) {",
   "function buildImagePreviews(env, S, images, states, alpha, narrow = false) {"],
  ["ui.image({ image: im.imageId, w: boxW, h: boxH, fit: \"contain\", radius: 4, opacity: op })",
   "ui.image({ image: im.imageId, w: narrow ? \"full\" : boxW, h: narrow ? Math.min(220, boxH) : boxH, fit: \"contain\", radius: 4, opacity: op })"],
]

function locale(src: string, value: string): string {
  const out = src.replaceAll("\r\n", "\n")
  const data = JSON.parse(out)
  if (Object.hasOwn(data, "rawModal.backToParts")) throw Error("Review raw context locale")
  const anchor = '  "rawModal.title":'
  return exact(out, anchor, '  "rawModal.backToParts": ' + JSON.stringify(value) + ',\n' + anchor)
}

export function contextRawLayout(adapt: Adapt): void {
  adapt(base + "raw_modal.js", (src) => apply(src, modalEdits))
  adapt(base + "raw_modal_views.js", (src) => apply(src, viewEdits))
  adapt(base + "locales/en.json", (src) => locale(src, "Back to parts"))
  adapt(base + "locales/fill/ru.json", (src) => locale(src, "К частям"))
}
