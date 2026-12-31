import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ZsMapDrawElementState } from '@zskarte/types';
import type { ZsMapStateService } from '../../../state/state.service';
import { ZsMapBaseDrawElement } from './base-draw-element';

class TestElement extends ZsMapBaseDrawElement {
  protected _initialize(): void {}
}

function setup() {
  const drawElements: Record<string, Partial<ZsMapDrawElementState>> = { a: {}, b: {} };
  const map = new BehaviorSubject({ drawElements });
  const updateMapState = vi.fn((edit: (draft: typeof map.value) => void) => edit(map.value));
  const state = { observeMapState: () => map, updateMapState } as unknown as ZsMapStateService;
  return { a: new TestElement('a', state), b: new TestElement('b', state), drawElements, map, updateMapState };
}

function rename(element: TestElement, name: string) {
  element.updateElementState((draft) => {
    draft.name = name;
  }, 'name');
}

describe('draw element updates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    if (typeof window === 'undefined') vi.stubGlobal('window', globalThis);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps independent deadlines for fields on one element', () => {
    const { a, drawElements } = setup();
    rename(a, 'alpha');
    vi.advanceTimersByTime(100);
    a.setCoordinates([1, 2]);
    vi.advanceTimersByTime(150);
    expect(drawElements['a']).toEqual({ name: 'alpha' });
    vi.advanceTimersByTime(100);
    expect(drawElements['a']).toEqual({ name: 'alpha', coordinates: [1, 2] });
  });

  it('keeps the same field independent across elements', () => {
    const { a, b, drawElements } = setup();
    rename(a, 'alpha');
    rename(b, 'beta');
    vi.advanceTimersByTime(250);
    expect(drawElements).toEqual({ a: { name: 'alpha' }, b: { name: 'beta' } });
  });

  it('writes only the latest value after 250 ms of inactivity', () => {
    const { a, drawElements, updateMapState } = setup();
    rename(a, 'first');
    vi.advanceTimersByTime(100);
    rename(a, 'last');
    vi.advanceTimersByTime(249);
    expect(updateMapState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(updateMapState).toHaveBeenCalledTimes(1);
    expect(drawElements['a'].name).toBe('last');
  });

  it('preserves the rest of a batch when one field changes again', () => {
    const { a, drawElements, updateMapState } = setup();
    a.updateElementFields({
      name: (draft) => {
        draft.name = 'first';
      },
      rotation: (draft) => {
        draft.rotation = 45;
      },
      color: (draft) => {
        draft.color = '#123456';
      },
    });
    vi.advanceTimersByTime(100);
    rename(a, 'last');
    vi.advanceTimersByTime(150);
    expect(drawElements['a']).toEqual({ rotation: 45, color: '#123456' });
    expect(updateMapState).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(drawElements['a'].name).toBe('last');
    expect(updateMapState).toHaveBeenCalledTimes(2);
  });

  it('flushes merge inputs once without advancing unrelated edits', () => {
    const { a, drawElements, updateMapState } = setup();
    a.updateElementFields({
      name: (draft) => {
        draft.name = 'A | B';
      },
      color: (draft) => {
        draft.color = 'blue';
      },
    });
    a.setCoordinates([1, 2]);
    vi.advanceTimersByTime(50);
    a.flushElementFields(['name', 'coordinates']);
    expect(drawElements['a']).toEqual({ name: 'A | B', coordinates: [1, 2] });
    expect(updateMapState).toHaveBeenCalledTimes(1);
    rename(a, 'A | B | C');
    vi.advanceTimersByTime(200);
    expect(drawElements['a'].color).toBe('blue');
    expect(drawElements['a'].name).toBe('A | B');
    vi.advanceTimersByTime(50);
    expect(drawElements['a'].name).toBe('A | B | C');
    expect(updateMapState).toHaveBeenCalledTimes(3);
  });

  it('skips a missing element even before the deletion notification', () => {
    const { a, drawElements } = setup();
    rename(a, 'old');
    delete drawElements['a'];
    vi.advanceTimersByTime(250);
    expect(drawElements['a']).toBeUndefined();
  });

  it('does not edit a replacement with the deleted ID', () => {
    const { a, drawElements, map } = setup();
    rename(a, 'old');
    delete drawElements['a'];
    map.next({ drawElements });
    drawElements['a'] = {};
    vi.advanceTimersByTime(250);
    expect(drawElements['a']).toEqual({});
  });

  it('cancels pending writes on element teardown', () => {
    const { a, updateMapState } = setup();
    rename(a, 'old');
    a.setCoordinates([3, 4]);
    a.unsubscribe();
    rename(a, 'stale');
    vi.advanceTimersByTime(250);
    expect(updateMapState).not.toHaveBeenCalled();
  });
});
