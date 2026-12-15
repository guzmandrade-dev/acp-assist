/**
 * Integration tests for LyxServerClient against the mock LyXServer: the
 * full LFUN choreography used by the app's paragraph-addressed actions,
 * exercised over real pipes (with LyX's reply-then-disconnect quirk).
 * The mock transport is PowerShell named pipes on Windows and Node FIFOs
 * on Linux/macOS, so the suite runs everywhere.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { LyxServerClient, LyxPipeError } from '../src/lyxserver/client.js';
import { MockLyxServer } from './mock-lyx-server.js';

// Integration suites drive dozens of real pipe round-trips (each ends the
// connection and reconnects, like live LyX); under parallel test load the
// default 5s can be too tight.
vi.setConfig({ testTimeout: 20_000 });

const activeMocks: Array<{ mock: MockLyxServer; client: LyxServerClient }> = [];

async function startMock(paragraphs?: Array<{ layout: string; text: string }>) {
  const mock = new MockLyxServer({ paragraphs });
  await mock.start();
  // Small probe window: the mock never echoes the hello, so a healthy
  // start() always waits it out (the deaf case resolves instantly).
  // Generous round-trip budget: the transport's pipe pairing lags on a
  // busy CI runner while all test files start in parallel.
  const client = new LyxServerClient({ pipeBase: mock.pipeBase, deafProbeMs: 60, timeoutMs: 30_000 });
  activeMocks.push({ mock, client });
  await client.start();
  return { mock, client };
}

  it('a dead pipe fails with a clean "connection lost" error, not a raw EPIPE (live-found 2026-12-08: LyX crashed mid-run)', async () => {
    const { mock, client } = await startMock();
    await mock.stop(); // simulate LyX crashing: the pipe disappears
    activeMocks.pop(); // already stopped
    await expect(client.request('server-get-filename', '', 2_000)).rejects.toThrow(LyxPipeError);
    await expect(client.request('server-get-filename', '', 2_000)).rejects.toThrow(/connection lost/);
  });

afterEach(async () => {
  for (const { mock, client } of activeMocks.splice(0)) {
    client.stop();
    await mock.stop();
  }
});

// The named-pipe/FIFO transport suites are skippable via LYX_SKIP_PIPE_MOCK
// (set for the windows-latest CI job: the PowerShell named-pipe transport has
// repeatedly wedged that job — see AGENTS.md 'CI hang on windows-latest').
// The wire protocol stays covered on ubuntu CI (FIFO transport) and on local
// Windows runs.
const describePipe = process.env.LYX_SKIP_PIPE_MOCK ? describe.skip : describe;

describePipe('LyXServerClient against mock LyX', () => {
  it('handshakes and round-trips filename and layout', async () => {
    const { client } = await startMock([{ layout: 'Standard', text: 'Hello mock' }]);
    expect(client.mode).toBe('pipe');
    expect(await client.getFilename()).toBe('C:/mock/doc.lyx');
    expect(await client.getLayout()).toBe('Standard');
  });

  it('serializes overlapping same-func requests', async () => {
    // Replies match by client:func only; without per-func serialization
    // two overlapping same-func requests cross-resolve (one reply releases
    // both waiters' race, the other times out). Default 8s budget: each
    // round-trip ends the .out connection, which can lag on a slow
    // CI runner.
    const { client } = await startMock([{ layout: 'Standard', text: 'Hello mock' }]);
    const [a, b] = await Promise.all([
      client.request('server-get-filename'),
      client.request('server-get-filename'),
    ]);
    expect(a).toContain('INFO:');
    expect(b).toContain('INFO:');
  });

  it('reports empty selection stats and tolerates a disabled copy', async () => {
    const { client } = await startMock([{ layout: 'Standard', text: 'Hello mock' }]);
    expect(await client.getSelectionStats()).toEqual([0, 0, 0]);
    // No selection: LyX replies "Command disabled"; copySelection -> false.
    expect(await client.copySelection()).toBe(false);
  });

  it('paragraph-goto jumps directly to a pit id and rejects out-of-range', async () => {
    const { mock, client } = await startMock([
      { layout: 'Title', text: 'Doc title' },
      { layout: 'Standard', text: 'First body' },
      { layout: 'Standard', text: 'Second body' },
    ]);
    // Direct jump to pit 2 (=[p3]) without the buffer-begin + 2x down walk.
    expect(await client.paragraphGoto(2, 0)).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(mock.clipboardText).toBe('Second body');
    // Out-of-range pit is rejected by LyX ("Command disabled") -> false.
    expect(await client.paragraphGoto(99, 0)).toBe(false);
  });

  // retry: 2 with a fresh mock per attempt — on a saturated CI runner a
  // single reply-then-reconnect cycle over the FIFO pipe transport can
  // stretch past any fixed budget (CI 2026-12-15 runs 49464854945 and
  // 49661810053 both failed inside this test), and a wedged pipe state
  // must not carry into the next attempt. startMock mints a fresh pipe
  // base per call, so each retry gets clean transports.
  it(
    'paragraphDownBulk dispatches the whole walk in one write and lands on the target row',
    { timeout: 300_000, retry: 2 },
    async () => {
      const { mock, client } = await startMock(
        Array.from({ length: 12 }, (_, i) => ({ layout: 'Standard', text: `Para ${i + 1}` })),
      );
      expect(await client.beginOfDocument()).toBe(true);
      // 6 downs in ONE pipe write: the cursor lands on the 7th paragraph.
      // Explicit per-call budget: walkBulk's default is max(timeoutMs=30s,
      // count*50+2s) — on a saturated CI runner each reply-then-reconnect
      // cycle over the FIFO transport can stretch to seconds even though
      // the replies were re-queued, not lost. Kept small on purpose: fewer
      // bulk commands = fewer reply cycles = less exposure to runner load.
      expect(await client.paragraphDownBulk(6, 60_000)).toBe(true);
      expect(await client.paragraphSelect()).toBe(true);
      expect(await client.copySelection()).toBe(true);
      expect(mock.clipboardText).toBe('Para 7');
      // count 0 is a no-op success.
      expect(await client.paragraphDownBulk(0)).toBe(true);
      // Walking back up with paragraph-up in one write lands two rows up.
      expect(await client.walkBulk('paragraph-up', 2, 60_000)).toBe(true);
      expect(await client.paragraphSelect()).toBe(true);
      expect(await client.copySelection()).toBe(true);
      expect(mock.clipboardText).toBe('Para 5');
      // Overshooting the last row gets an ERROR reply -> false.
      expect(await client.paragraphDownBulk(13, 60_000)).toBe(false);
    },
  );

  it('executes the insert-after pN choreography', async () => {
    const { mock, client } = await startMock([
      { layout: 'Title', text: 'Doc title' },
      { layout: 'Standard', text: 'First body' },
      { layout: 'Standard', text: 'Second body' },
    ]);

    // Walk: buffer-begin -> cursor at p0; paragraph-down -> p1.
    expect(await client.beginOfDocument()).toBe(true);
    expect(await client.paragraphDown()).toBe(true);
    // Select + copy the paragraph for verification.
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(mock.clipboardText).toBe('First body');
    // Collapse to the end of the selection, then break a fresh paragraph.
    expect(await client.collapseSelectionForward()).toBe(true);
    expect(await client.breakParagraph()).toBe(true);
    // Paste lands in the fresh empty paragraph below 'First body'.
    mock.clipboardText = 'NEW SECTION';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual([
      'Doc title',
      'First body',
      'NEW SECTION',
      'Second body',
    ]);
  });

  it('executes the insert-before pN choreography (fresh paragraph above pN)', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'First body' },
      { layout: 'Section', text: 'Second body' },
      { layout: 'Standard', text: 'Third body' },
    ]);

    // insert-before p3 reuses insert-after on p2: walk to p2 (buffer-begin
    // sits on p1, one paragraph-down -> p2), select + copy it for
    // verification, collapse to its end, break a fresh paragraph below
    // p2 — i.e. above p3 — and paste there.
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(mock.clipboardText).toBe('Second body');
    expect(await client.collapseSelectionForward()).toBe(true);
    expect(await client.breakParagraph()).toBe(true);
    mock.clipboardText = 'NEW INTRO';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual([
      'First body',
      'Second body',
      'NEW INTRO',
      'Third body',
    ]);
  });

  it('executes the rewrite choreography: paste replaces the selection', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'old text' },
      { layout: 'Standard', text: 'keep me' },
    ]);
    await client.beginOfDocument();
    await client.paragraphSelect();
    mock.clipboardText = 'new text';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['new text', 'keep me']);
  });

  it('insert-top: break at buffer-begin leaves an empty paragraph above', async () => {
    const { mock, client } = await startMock([{ layout: 'Standard', text: 'body text' }]);
    await client.beginOfDocument();
    await client.breakParagraph();
    mock.clipboardText = 'TITLE';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['TITLE', 'body text']);
  });

  it('paragraph-down at the last paragraph is disabled', async () => {
    const { client } = await startMock([{ layout: 'Standard', text: 'only' }]);
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(false);
  });

  it('undo tolerates "Command disabled" (nothing to undo)', async () => {
    const { mock, client } = await startMock([{ layout: 'Standard', text: 'only' }]);
    mock.nextUndoDisabled = true;
    await client.undo(); // must not throw
    await client.undo(); // normal reply also fine
  });

  it('selection stats reflect the active selection', async () => {
    const { client } = await startMock([{ layout: 'Standard', text: 'one two three' }]);
    await client.beginOfDocument();
    await client.paragraphSelect();
    const [words] = await client.getSelectionStats();
    expect(words).toBe(3);
  });

  it('executes the merge pN pM choreography (select, collapse, delete-forward)', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'alpha' },
      { layout: 'Standard', text: 'beta' },
      { layout: 'Standard', text: 'third' },
    ]);
    // Walk to p2, select, collapse to the end of p2, delete-forward
    // merges p3's text into p2.
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.collapseSelectionForward()).toBe(true);
    expect(await client.mergeWithNextParagraph()).toBe(true);
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['alpha', 'betathird']);
    // Merging at the very end of the document is disabled (the cursor must
    // sit at the END of the paragraph: select + collapse puts it there).
    const { client: c2 } = await startMock([{ layout: 'Standard', text: 'only' }]);
    await c2.beginOfDocument();
    expect(await c2.paragraphSelect()).toBe(true);
    expect(await c2.collapseSelectionForward()).toBe(true);
    expect(await c2.mergeWithNextParagraph()).toBe(false);
  });

  it('executes the delete-at pN choreography', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'first' },
      { layout: 'Standard', text: 'delete me' },
      { layout: 'Standard', text: 'third' },
    ]);
    // Walk to p2, select, delete the text, merge the empty paragraph away.
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.deleteSelection()).toBe(true);
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['first', '', 'third']);
    await client.mergeAwayParagraph();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['first', 'third']);
    // Deleting the FIRST paragraph merges it into the next one instead.
    const { mock: m2, client: c2 } = await startMock([
      { layout: 'Standard', text: 'gone' },
      { layout: 'Standard', text: 'kept' },
    ]);
    await c2.beginOfDocument();
    await c2.paragraphSelect();
    await c2.deleteSelection();
    await c2.mergeAwayParagraph();
    expect(m2.paragraphs.map((p) => p.text)).toEqual(['kept']);
  });

  it('executes the move pN pM choreography (p3 -> after p1)', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'alpha' },
      { layout: 'Standard', text: 'beta' },
      { layout: 'Section', text: 'gamma' }, // moves to after p1
    ]);
    // 1. Walk to p3, select, copy (verification/capture).
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(mock.clipboardText).toBe('gamma');
    // 2. Delete p3 (delete-at choreography).
    expect(await client.deleteSelection()).toBe(true);
    await client.mergeAwayParagraph();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['alpha', 'beta']);
    // 3. Destination adjusted for the removal: after old p1 = new p1
    //    (buffer-begin already sits on it). Select, verify, collapse,
    //    break a fresh paragraph below it.
    await client.beginOfDocument();
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true); // verification copy
    expect(await client.collapseSelectionForward()).toBe(true);
    expect(await client.breakParagraph()).toBe(true);
    // 4. Paste the captured paragraph there.
    mock.clipboardText = 'gamma';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['alpha', 'gamma', 'beta']);
    // (Layout preservation is exercised only against live LyX: the mock's
    // clipboard is text-only, while the real paste carries application/x-lyx.)
  });

  it('executes the move-to-top choreography (p2 -> p0)', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'alpha' },
      { layout: 'Title', text: 'beta' },
    ]);
    // Select + copy p2, delete it, then re-insert at the top.
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(await client.deleteSelection()).toBe(true);
    await client.mergeAwayParagraph();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['alpha']);
    // insert-top choreography: buffer-break leaves an empty paragraph above.
    await client.beginOfDocument();
    expect(await client.breakParagraph()).toBe(true);
    mock.clipboardText = 'beta';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['beta', 'alpha']);
  });
});