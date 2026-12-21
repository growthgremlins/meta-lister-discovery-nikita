// Page-loss watch for scripts/measure-headed-browser.mjs, kept here so it can be tested off Linux.

/**
 * Calls report(reason) once when this page is lost, until the returned stop function is called: a renderer crash
 * ('crash'), the page closing, or its browser context closing. The measure script opens persistent contexts, which have
 * no Browser object to emit 'disconnected', so a browser main-process exit shows up only as a page or context 'close'.
 * Call stop before a deliberate kill or teardown, which closes the page on purpose.
 */
export function watchPageLoss(page, report) {
  const context = page.context();
  let done = false;
  const once = (reason) => () => {
    if (done) return;
    done = true;
    report(reason);
  };
  const onCrash = once('renderer crashed');
  const onPageClose = once('page closed');
  const onContextClose = once('browser closed');
  page.on('crash', onCrash);
  page.on('close', onPageClose);
  context.on('close', onContextClose);
  return () => {
    done = true;
    page.off('crash', onCrash);
    page.off('close', onPageClose);
    context.off('close', onContextClose);
  };
}
