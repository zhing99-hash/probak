const { isDeepStrictEqual } = require('node:util');

/** Read a fixed cold cut backwards through the real Host pager, without gaps, overlap or a moving cursor. */
async function readHostHistory(controller, sessionId, expected, signal) {
  const cursor = expected.at(-1)?.seq ?? -1, pages = [];
  let beforeSeq, nextEnd = expected.length;
  for (let count = 0; count < 2001; count++) {
    const page = await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 50,
      ...(beforeSeq === undefined ? {} : { beforeSeq }), ...(cursor < 0 ? {} : { throughSeq: cursor }) }, signal);
    if (page.cursor !== cursor || !Array.isArray(page.records) || typeof page.hasMore !== 'boolean') throw new Error('host cursor');
    const rows = page.records.map(record => {
      if (record.type !== 'event' || !record.event) throw new Error('host record');
      return record.event;
    });
    const start = nextEnd - rows.length;
    if (start < 0 || !isDeepStrictEqual(rows,expected.slice(start,nextEnd))) throw new Error('host history changed');
    if (page.hasMore && (rows.length === 0 || start === 0) || !page.hasMore && start !== 0) throw new Error('host page gap');
    pages.push(rows); nextEnd = start;
    if (!page.hasMore) return { events: pages.reverse().flat(), pages: pages.length };
    beforeSeq = rows[0].seq;
  }
  throw new Error('host page limit');
}
module.exports = { readHostHistory };
