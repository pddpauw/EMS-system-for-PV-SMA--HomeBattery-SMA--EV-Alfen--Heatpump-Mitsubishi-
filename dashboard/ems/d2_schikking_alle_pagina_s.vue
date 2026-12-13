<!-- Node-RED ui-template node "D2 schikking (alle pagina's)" (id d2_masonry) -->
<template><div style="display:none"></div></template>
<script>
export default {
    mounted() {
        // D2 masonry: groups keep their width (6 = 1/4, 12 = 1/2 of a laptop screen) but each group is only
        // as tall as its content; the next group moves up into free space (like the old dashboard).
        // Works on the page grid of Dashboard 2.0: rows of 4 px, every group spans ceil(height / 4) rows.
        (function () {
            if (window.__d2masonry === 'v16') return;   // v16: an older version in an open tab may keep running; it only sets the same row spans
            window.__d2masonry = 'v16';
            const ROW = 4;
            const BOTTOM_IDS = ['nrdb-ui-group-d2g_0de36c095b0db19e'];   // Momentwaarden (Financieel & analyse)
            const apply = () => {
                document.querySelectorAll('.nrdb-layout--grid').forEach(g => {
                    const gap = parseFloat(getComputedStyle(g).getPropertyValue('--group-gap')) || 10;
                    g.style.setProperty('display', 'grid', 'important');
                    g.style.gridAutoRows = ROW + 'px';
                    g.style.gridAutoFlow = 'row dense';
                    g.style.rowGap = '0px';
                    g.style.alignItems = 'start';
                    const bottom = [];
                    [...g.children].forEach(c => {
                        if (!c.classList.contains('nrdb-ui-group')) return;
                        // v16: groups marked d2-bottom go below every other group of the page
                        if (c.classList.contains('d2-bottom') || BOTTOM_IDS.indexOf(c.id) >= 0) { bottom.push(c); c.style.gridRowStart = 'auto'; }
                        c.style.alignSelf = 'start';
                        c.style.margin = '0';
                        const h = c.getBoundingClientRect().height;
                        const span = Math.max(1, Math.ceil((h + gap) / ROW));
                        if (c.style.gridRowEnd !== 'span ' + span) c.style.gridRowEnd = 'span ' + span;
                    });
                    if (bottom.length) {
                        // the bottom groups are last in page order: the others are placed first, so their rows do not depend on them
                        const top0 = g.getBoundingClientRect().top + (parseFloat(getComputedStyle(g).paddingTop) || 0);
                        let end = 1;
                        [...g.children].forEach(c => {
                            if (!c.classList.contains('nrdb-ui-group') || bottom.indexOf(c) >= 0) return;
                            const r = c.getBoundingClientRect();
                            if (r.height <= 0) return;
                            end = Math.max(end, Math.round((r.top - top0) / ROW) + 1 + Math.ceil((r.height + gap) / ROW));
                        });
                        bottom.forEach(c => { c.style.gridRowStart = String(end); });
                    }
                });
            };
            let pending = false;
            const schedule = () => { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; apply(); }); } };
            const ro = new ResizeObserver(schedule);
            const watch = () => {
                document.querySelectorAll('.nrdb-ui-group').forEach(c => { if (!c.__d2ro) { c.__d2ro = true; ro.observe(c); } });
                schedule();
            };
            new MutationObserver(watch).observe(document.body, { childList: true, subtree: true });
            window.addEventListener('resize', schedule);
            watch();
        })();
    }
};
</script>
