import { describe, expect, test } from 'bun:test';
import { imageFileType } from '../src/file-links.ts';
import * as outbox from '../src/web/outbox.ts';
import { HeldUrls, LatestClick, answers, batches, counted, settle, dedupe, localPictureMode, nextZoom, pendingGallery, pictureNote, stepGallery, stepPast, type Gallery } from '../src/web/image-gallery.ts';

const gallery = (index: number): Gallery => ({
  index,
  items: ['a', 'b', 'c'].map((name) => ({ src: `/api/attachments/${name}`, name, open: `/api/attachments/${name}` })),
});

describe('image preview', () => {
  describe('pictures in the message box', () => {
    const files = [
      { key: 'file-1', name: 'before.png', preview: 'blob:http://127.0.0.1:8800/one' },
      { key: 'file-2', name: 'notes.pdf', preview: null },
      { key: 'file-3', name: 'after.png', preview: 'blob:http://127.0.0.1:8800/two' },
    ];

    test('open among the box\'s pictures, from the copy in this browser', () => {
      const gallery = pendingGallery(files, 'file-3')!;
      expect(gallery.items.map((item) => item.name)).toEqual(['before.png', 'after.png']);
      expect(gallery.index).toBe(1);
      // Never the server's address: a picture still uploading has none yet.
      expect(gallery.items.map((item) => item.src)).toEqual(['blob:http://127.0.0.1:8800/one', 'blob:http://127.0.0.1:8800/two']);
      expect(counted(gallery, new Set())).toEqual({ position: 2, total: 2 });
      expect(stepPast(gallery, -1, new Set()).index).toBe(0);
      expect(pendingGallery(files, 'file-1')!.index).toBe(0);
    });

    test('a picture whose upload fails while it is shown keeps its URL until the preview lets go of it', () => {
      const revoked: string[] = [];
      const held = new HeldUrls((url) => revoked.push(url));
      const gallery = pendingGallery(files, 'file-1')!;
      held.show(gallery);
      // The upload fails (503): the file leaves the box, but the preview still shows it, so Download still works.
      held.release('blob:http://127.0.0.1:8800/one');
      expect(revoked).toEqual([]);
      // Stepping to the other picture keeps the gallery, and so the URL.
      held.show({ ...gallery, index: 1 });
      expect(revoked).toEqual([]);
      // Closing the preview lets go of it: nothing is left behind.
      held.show(null);
      expect(revoked).toEqual(['blob:http://127.0.0.1:8800/one']);
      held.show(null);
      expect(revoked).toEqual(['blob:http://127.0.0.1:8800/one']);
    });

    test('a picture not on screen is let go at once, and the chat going away lets go of the rest', () => {
      const revoked: string[] = [];
      const held = new HeldUrls((url) => revoked.push(url));
      held.release('blob:http://127.0.0.1:8800/two');
      expect(revoked).toEqual(['blob:http://127.0.0.1:8800/two']);
      held.show(pendingGallery(files, 'file-1'));
      held.release('blob:http://127.0.0.1:8800/one');
      // Opening another gallery that no longer has it lets go too.
      held.show({ items: [{ src: '/api/attachments/x', name: 'x', open: '/api/attachments/x' }], index: 0 });
      expect(revoked).toEqual(['blob:http://127.0.0.1:8800/two', 'blob:http://127.0.0.1:8800/one']);
      held.show(pendingGallery(files, 'file-3'));
      held.release('blob:http://127.0.0.1:8800/two');
      held.dispose();
      expect(revoked.at(-1)).toBe('blob:http://127.0.0.1:8800/two');
    });

    test('the gallery comes from the message box as it is now, not as it was drawn', () => {
      const boxes = new outbox.Boxes<(typeof files)[number]>();
      boxes.change('kit', (now) => ({ ...now, files: [...files] }));
      const drawn = boxes.box('kit').files;
      // An upload fails after the box was drawn: its file leaves the box.
      boxes.change('kit', (now) => ({ ...now, files: now.files.filter((file) => file.key !== 'file-1') }));
      expect(pendingGallery(drawn, 'file-1')).not.toBeNull();
      expect(pendingGallery(boxes.box('kit').files, 'file-1')).toBeNull();
      expect(pendingGallery(boxes.box('kit').files, 'file-3')!.items.map((item) => item.name)).toEqual(['after.png']);
    });

    test('a file that is not a picture does not open', () => {
      expect(pendingGallery(files, 'file-2')).toBeNull();
      expect(pendingGallery(files, 'gone')).toBeNull();
      expect(pendingGallery([], 'file-1')).toBeNull();
    });
  });

  test('steps through a message\'s pictures and stops at either end', () => {
    expect(stepGallery(gallery(0), 1).index).toBe(1);
    expect(stepGallery(gallery(2), -1).index).toBe(1);
    expect(stepGallery(gallery(0), -1)).toEqual(gallery(0));
    expect(stepGallery(gallery(2), 1)).toEqual(gallery(2));
  });

  test('toggles between fitted and the picture\'s own size', () => {
    // A large picture shrunk to fit goes to its own size, and back.
    expect(nextZoom(0.25, 0.25, 'toggle')).toBe(1);
    expect(nextZoom(1, 0.25, 'toggle')).toBeNull();
    // A small picture already at its own size goes to twice that.
    expect(nextZoom(1, 1, 'toggle')).toBe(2);
    expect(nextZoom(2, 1, 'toggle')).toBeNull();
  });

  test('zooms in and out in steps, never past 8x or under fitted', () => {
    expect(nextZoom(0.5, 0.5, 'in')).toBeCloseTo(0.75);
    expect(nextZoom(0.75, 0.5, 'out')).toBeNull();
    expect(nextZoom(1.5, 0.5, 'out')).toBeCloseTo(1);
    expect(nextZoom(7, 0.5, 'in')).toBe(8);
  });

  test('knows picture files by their extension, not SVG', () => {
    expect(imageFileType('/Users/me/shot.PNG')).toBe('image/png');
    expect(imageFileType('~/Desktop/photo.jpeg:12')).toBe('image/jpeg');
    expect(imageFileType('media/clip.webp')).toBe('image/webp');
    expect(imageFileType('C:\\pics\\cat.gif')).toBe('image/gif');
    expect(imageFileType('logo.svg')).toBeNull();
    expect(imageFileType('notes.txt')).toBeNull();
    expect(imageFileType('.png')).toBeNull();
    expect(imageFileType('/tmp/folder')).toBeNull();
  });

  test('shows a picture and a link to the same file once, on the one clicked', () => {
    const item = (src: string, name = src) => ({ src, name, open: src });
    const gallery = dedupe([item('/a', 'inline'), item('/b'), item('/a', 'link'), item('/c')], '/c');
    expect(gallery.items.map((each) => each.name)).toEqual(['inline', '/b', '/c']);
    expect(gallery.index).toBe(2);
    expect(dedupe([item('/a'), item('/a')], '/a')).toEqual({ items: [item('/a')], index: 0 });
  });

  test('one rule decides whether a picture file a reply names is a picture or a link', () => {
    const mode = (path: string, previews: boolean, messageId: string | null, previewable: boolean | undefined) =>
      localPictureMode(path, { previews, messageId, previewable });
    // The server said it would serve it for this message: a picture (a link, an inline picture or inline code alike).
    expect(mode('shots/a.png', true, 'm1', true)).toBe('preview');
    expect(mode('relative-snapshot.png', true, 'm1', true)).toBe('preview');
    // Remote, or Kansei not on loopback: a file link with a note, never a gallery stop.
    expect(mode('shots/a.png', false, 'm1', true)).toBe('link');
    // Not asked yet, or refused (missing, out of the Workspace, too large, not really a picture): a plain link.
    expect(mode('shots/a.png', true, 'm1', undefined)).toBe('link');
    expect(mode('shots/huge.png', true, 'm1', false)).toBe('link');
    expect(mode('notes.txt', true, 'm1', true)).toBe('link');
    expect(mode('shots/a.png', true, null, true)).toBe('link');
    expect(pictureNote(false, 'darwin')).toBe('On your Mac');
    expect(pictureNote(true, 'darwin')).toBe('Opens on your Mac');
  });

  test('asks about any number of pictures in batches, and never takes an unanswered one as refused', () => {
    const paths = Array.from({ length: 250 }, (_, index) => `shots/${index}.png`);
    expect(batches(paths).map((batch) => batch.length)).toEqual([100, 100, 50]);
    // An answer covers only what the server says it checked; the rest stays unknown (no entry), not "no".
    const answered = answers(['a.png', 'b.png', 'c.png'], { checked: ['a.png', 'b.png'], previewable: ['a.png'] });
    expect([...answered]).toEqual([['a.png', true], ['b.png', false]]);
    expect(answered.has('c.png')).toBe(false);
    // An older server that does not say what it checked: only its yeses count.
    expect([...answers(['a.png', 'b.png'], { previewable: ['b.png'] })]).toEqual([['b.png', true]]);
    // Unknown renders as a plain link, which still asks on click.
    expect(localPictureMode('c.png', { previews: true, messageId: 'm1', previewable: answered.get('c.png') })).toBe('link');
  });

  test('a picture that does not load in the preview is passed over and not counted', () => {
    const gallery = { ...galleryOf('/a', '/b', '/c', '/d'), index: 0 };
    const gone = new Set(['/b']);
    expect(counted(gallery, gone)).toEqual({ position: 1, total: 3 });
    expect(stepPast(gallery, 1, gone).index).toBe(2);
    expect(counted({ ...gallery, index: 2 }, gone)).toEqual({ position: 2, total: 3 });
    expect(stepPast({ ...gallery, index: 2 }, -1, gone).index).toBe(0);
    // The one on screen failed: no place, shown calmly; the others still count.
    expect(counted({ ...gallery, index: 1 }, gone)).toEqual({ position: null, total: 3 });
    expect(stepPast({ ...gallery, index: 3 }, 1, gone).index).toBe(3);
  });

  describe('only the latest click on a picture link acts', () => {
    /** A server answer the test holds back, then releases. */
    const held = () => {
      let release!: (value: string) => void;
      const answer = new Promise<string>((resolve) => { release = resolve; });
      return { answer, release };
    };
    /** What a click does once told, as openPicture does: preview when told yes, open on the Mac otherwise. */
    const run = async (clicks: LatestClick, name: string, answer: Promise<string>, done: string[]) => {
      const click = clicks.start();
      const told = await settle(click, answer);
      if (told.stale) return click;
      done.push(told.value === 'yes' ? `preview ${name}` : `open ${name} on the Mac`);
      return click;
    };

    test('A, then B, then A answers: B stays', async () => {
      const clicks = new LatestClick();
      const done: string[] = [];
      const a = held();
      const b = held();
      const first = run(clicks, 'A', a.answer, done);
      const second = run(clicks, 'B', b.answer, done);
      b.release('yes');
      await second;
      a.release('yes');
      const clickA = await first;
      expect(done).toEqual(['preview B']);
      expect(clickA.signal.aborted).toBe(true);
    });

    test('A, then Escape (or closing the preview), then A answers: nothing opens', async () => {
      const clicks = new LatestClick();
      const done: string[] = [];
      const a = held();
      const first = run(clicks, 'A', a.answer, done);
      clicks.end();
      a.release('yes');
      await first;
      expect(done).toEqual([]);
    });

    test('A, then a chat switch, then A answers "no": no open on the Mac either', async () => {
      const clicks = new LatestClick();
      const done: string[] = [];
      const a = held();
      const first = run(clicks, 'A', a.answer, done);
      clicks.end();
      a.release('no');
      await first;
      expect(done).toEqual([]);
    });

    test('A, then any other action in the chat (Cmd-click B, a plain file link, a web link), then A answers: only that action', async () => {
      for (const action of ['Cmd-click B', 'plain file link', 'web link']) {
        const clicks = new LatestClick();
        const done: string[] = [];
        const a = held();
        const first = run(clicks, 'A', a.answer, done);
        // The chat's capture-phase handler ends the waiting click before the action's own handler runs.
        clicks.end();
        done.push(`${action} opens`);
        a.release('yes');
        await first;
        expect(done).toEqual([`${action} opens`]);
      }
    });

    test('an aborted request of an ended click does nothing; a failed request of the current one opens on the Mac', async () => {
      const clicks = new LatestClick();
      const click = clicks.start();
      const request = new Promise<string>((_, reject) => click.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      clicks.end();
      expect(await settle(click, request)).toEqual({ stale: true });
      const done: string[] = [];
      await run(clicks, 'C', Promise.reject(new Error('offline')), done);
      expect(done).toEqual(['open C on the Mac']);
    });
  });
});

function galleryOf(...srcs: string[]): Gallery {
  return { index: 0, items: srcs.map((src) => ({ src, name: src, open: src })) };
}
